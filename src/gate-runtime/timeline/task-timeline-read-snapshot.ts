import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    normalizeBoundedJsonlTailLimits,
    readBoundedJsonlTailBuffer,
    type BoundedJsonlTailLimits,
    type BoundedJsonlTailResult
} from '../../core/bounded-jsonl-tail';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead, registerInvocationDependency } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { assertCanonicalTaskId } from '../../core/task-ids';
import { isPathInside, isPromiseLike, normalizeSnapshotKey, sameSnapshotFileIdentity } from './snapshot-file-identity';
import {
    appendTaskTimelineLineWithAuthority,
    assertTaskTimelineAppendAuthorityCurrent,
    buildTaskTimelineAppendBytes,
    captureTaskTimelineAppendAuthority,
    TASK_TIMELINE_FILE_CREATE_MODE,
    type TaskTimelineAppendAuthority,
    taskTimelineAppendExceedsSnapshotLimit,
    writeTaskTimelineAppendBytes
} from './task-timeline-append-authority';
import { readAuthenticatedTaskTimelineBoundedJsonlTail } from './task-timeline-bounded-tail';
import {
    type CachedTaskTimelineRead,
    captureTaskTimelineRead,
    failChangedSnapshot,
    revalidateCachedRead
} from './task-timeline-cached-read';
import {
    captureEventsRootBoundary,
    closeTaskTimelineDescriptor,
    MAX_TASK_TIMELINE_SNAPSHOT_BYTES,
    readAuthenticatedDescriptorIdentity,
    sameNodeIdentity,
    type TaskTimelineLocation
} from './task-timeline-file-authority';
import {
    createTaskTimelineMemoizationKey,
    deepFreezeMemoizedValue,
    memoizeTaskTimelineValue,
    type TaskTimelineDeepReadonly,
    type TaskTimelineMemoizationKey
} from './task-timeline-memoization';
import { isWindowsAclEvidenceUnavailable, type WindowsAclBatchScope } from './windows-acl-batch';

export {
    assertTaskTimelineAppendAuthorityCurrent,
    captureTaskTimelineAppendAuthority,
    taskTimelineAppendExceedsSnapshotLimit,
    type TaskTimelineAppendAuthority
} from './task-timeline-append-authority';
export { assertTaskTimelinePathMatchesTaskId, MAX_TASK_TIMELINE_SNAPSHOT_BYTES } from './task-timeline-file-authority';
export {
    createTaskTimelineMemoizationKey,
    type TaskTimelineDeepReadonly,
    type TaskTimelineMemoizationKey
} from './task-timeline-memoization';
export { windowsAclOutputHasExplicitWriteGrant } from './windows-acl-authority';

interface ActiveTaskTimelineReadSnapshot extends TaskTimelineLocation {
    depth: number;
    cachedRead: CachedTaskTimelineRead | null;
}

export interface TaskTimelineFileReadSnapshot {
    active: boolean;
    exists: boolean;
    valid: boolean;
    content: Buffer | null;
    sha256: string | null;
}

export type TaskTimelineFileMetadataSnapshot = Omit<TaskTimelineFileReadSnapshot, 'content'>;

export interface TaskTimelineMemoizedRead<T> {
    readonly active: boolean;
    readonly exists: boolean;
    readonly valid: boolean;
    readonly byteLength: number | null;
    readonly value: TaskTimelineDeepReadonly<T> | null;
}

const taskTimelineReadSnapshotStorage = new AsyncLocalStorage<Map<string, ActiveTaskTimelineReadSnapshot>>();
const INVOCATION_TIMELINE_SNAPSHOTS = createInvocationReadMemoKey<Map<string, ActiveTaskTimelineReadSnapshot>>('retained-timeline-owners');
function retainedInvocationTimelineSnapshots(): Map<string, ActiveTaskTimelineReadSnapshot> | null {
    return isInvocationReadObservationActive()
        ? memoizeInvocationRead(INVOCATION_TIMELINE_SNAPSHOTS, '', () => new Map<string, ActiveTaskTimelineReadSnapshot>()).value
        : null;
}

const TASK_TIMELINE_TEXT_MEMOIZATION_KEY = createTaskTimelineMemoizationKey<string>('utf8-text');
const TASK_TIMELINE_BOUNDED_TAIL_MEMOIZATION_KEY = createTaskTimelineMemoizationKey<
    BoundedJsonlTailResult<unknown>
>('bounded-jsonl-tail');

function getActiveSnapshot(filePath: string): ActiveTaskTimelineReadSnapshot | null {
    return taskTimelineReadSnapshotStorage.getStore()?.get(normalizeSnapshotKey(filePath))
        || retainedInvocationTimelineSnapshots()?.get(normalizeSnapshotKey(filePath)) || null;
}

export function isTaskTimelineReadSnapshotActive(filePath: string): boolean {
    return getActiveSnapshot(filePath) !== null;
}

function getCachedRead(snapshot: ActiveTaskTimelineReadSnapshot): CachedTaskTimelineRead {
    if (!snapshot.cachedRead) {
        snapshot.cachedRead = captureTaskTimelineRead(snapshot);
    } else if (!isInvocationReadObservationActive()) {
        revalidateCachedRead(snapshot, snapshot.cachedRead);
    }
    if (snapshot.cachedRead.state !== 'invalid') {
        // Retain the owner after nested snapshot release. Authenticated appends
        // replace cachedRead only after proving their exact post-write bytes.
        registerInvocationDependency(snapshot, () => {
            if (!snapshot.cachedRead) throw new Error(`Task timeline snapshot is unavailable: ${snapshot.timelinePath}`);
            revalidateCachedRead(snapshot, snapshot.cachedRead);
            if (snapshot.cachedRead.state === 'invalid') {
                throw new Error(`Task timeline snapshot is unavailable: ${snapshot.timelinePath}`);
            }
        });
    }
    return snapshot.cachedRead;
}

function invokeWithinTaskTimelineSnapshot<T>(
    activeSnapshots: Map<string, ActiveTaskTimelineReadSnapshot>,
    snapshot: ActiveTaskTimelineReadSnapshot,
    snapshotKey: string,
    callback: () => T
): T {
    const release = () => {
        snapshot.depth -= 1;
        if (snapshot.depth <= 0 && !isInvocationReadObservationActive()) {
            activeSnapshots.delete(snapshotKey);
        }
    };

    let result: T;
    try {
        result = callback();
    } catch (error: unknown) {
        release();
        throw error;
    }
    if (isPromiseLike(result)) {
        return Promise.resolve(result).finally(release) as T;
    }
    release();
    return result;
}

export function withTaskTimelineFileReadSnapshot<T>(filePath: string, callback: () => T): T {
    return withTaskTimelineFileReadSnapshotInternal(filePath, callback);
}

// Public snapshot callbacks acquire the file ACL lazily at the first file read.
function withTaskTimelineFileReadSnapshotInternal<T>(filePath: string, callback: () => T, batchScope?: WindowsAclBatchScope): T {
    const timelinePath = path.resolve(filePath);
    const resolvedEventsRoot = path.dirname(timelinePath);
    const snapshotKey = normalizeSnapshotKey(timelinePath);
    const activeSnapshots = taskTimelineReadSnapshotStorage.getStore();
    if (!activeSnapshots) {
        const invocationSnapshots = retainedInvocationTimelineSnapshots() || new Map<string, ActiveTaskTimelineReadSnapshot>();
        return taskTimelineReadSnapshotStorage.run(invocationSnapshots, () => (
            withTaskTimelineFileReadSnapshotInternal(timelinePath, callback, batchScope)
        ));
    }
    const existing = activeSnapshots.get(snapshotKey);
    if (existing) {
        existing.depth += 1;
        return invokeWithinTaskTimelineSnapshot(activeSnapshots, existing, snapshotKey, callback);
    }

    const eventsRootBoundary = captureEventsRootBoundary(resolvedEventsRoot, true, batchScope ? timelinePath : undefined, batchScope);
    const snapshot: ActiveTaskTimelineReadSnapshot = {
        depth: 1,
        eventsRoot: eventsRootBoundary.eventsRoot,
        realEventsRoot: eventsRootBoundary.realEventsRoot,
        eventsRootIdentity: eventsRootBoundary.eventsRootIdentity,
        timelinePath,
        cachedRead: null
    };
    activeSnapshots.set(snapshotKey, snapshot);
    return invokeWithinTaskTimelineSnapshot(activeSnapshots, snapshot, snapshotKey, callback);
}

export function withTaskTimelineReadSnapshot<T>(
    eventsRoot: string,
    taskId: string,
    callback: () => T
): T {
    const safeTaskId = assertCanonicalTaskId(taskId);
    const resolvedEventsRoot = path.resolve(eventsRoot);
    const timelinePath = path.resolve(resolvedEventsRoot, `${safeTaskId}.jsonl`);
    if (!isPathInside(timelinePath, resolvedEventsRoot)) {
        throw new Error('Task timeline path must remain inside the events root.');
    }
    return withTaskTimelineFileReadSnapshot(timelinePath, callback);
}

export function readTaskTimelineFileSnapshot(filePath: string): TaskTimelineFileReadSnapshot {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        return { active: false, exists: false, valid: false, content: null, sha256: null };
    }
    let cachedRead: CachedTaskTimelineRead;
    try {
        cachedRead = getCachedRead(snapshot);
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return { active: true, exists: false, valid: false, content: null, sha256: null };
    }
    return {
        active: true,
        exists: cachedRead.state === 'valid',
        valid: cachedRead.state !== 'invalid',
        content: cachedRead.content ? Buffer.from(cachedRead.content) : null,
        sha256: cachedRead.sha256
    };
}

export function readTaskTimelineFileMetadataSnapshot(filePath: string): TaskTimelineFileMetadataSnapshot {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        return { active: false, exists: false, valid: false, sha256: null };
    }
    let cachedRead: CachedTaskTimelineRead;
    try {
        cachedRead = getCachedRead(snapshot);
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return { active: true, exists: false, valid: false, sha256: null };
    }
    return {
        active: true,
        exists: cachedRead.state === 'valid',
        valid: cachedRead.state !== 'invalid',
        sha256: cachedRead.sha256
    };
}

export function taskTimelineAwareFileExists(filePath: string, batchScope: WindowsAclBatchScope = 'bounded-tree'): boolean {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        return withTaskTimelineFileReadSnapshotInternal(filePath, () => taskTimelineAwareFileExists(filePath), batchScope);
    }
    const cachedRead = getCachedRead(snapshot);
    if (cachedRead.state === 'invalid') {
        throw new Error(`Task timeline snapshot is unavailable: ${snapshot.timelinePath}`);
    }
    return cachedRead.state === 'valid';
}

export function captureTaskTimelineReadSnapshotSha256(filePath: string): string {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        throw new Error(`Task timeline read snapshot is not active: ${path.resolve(filePath)}`);
    }
    const cachedRead = getCachedRead(snapshot);
    if (cachedRead.state !== 'valid' || !cachedRead.sha256) {
        throw new Error(`Task timeline snapshot is unavailable: ${snapshot.timelinePath}`);
    }
    return cachedRead.sha256;
}

export function assertTaskTimelineReadSnapshotCurrent(
    filePath: string,
    expectedSha256: string
): void {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        throw new Error(`Task timeline read snapshot is not active: ${path.resolve(filePath)}`);
    }
    const cachedRead = getCachedRead(snapshot);
    if (
        cachedRead.state !== 'valid'
        || !cachedRead.sha256
        || cachedRead.sha256 !== expectedSha256
    ) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }
}

/**
 * Revalidate an already captured timeline immediately before a writer mutates it.
 * This deliberately checks metadata and path identity only; the append's
 * post-write authentication performs the bounded second payload capture.
 */
export function assertTaskTimelineAppendPrecondition(filePath: string): void {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot || !snapshot.cachedRead) {
        return;
    }

    const cachedRead = snapshot.cachedRead;
    revalidateCachedRead(snapshot, cachedRead);
    if (cachedRead.state === 'invalid') {
        throw new Error(`Task timeline snapshot changed while reading: ${snapshot.timelinePath}`);
    }
}

function assertAppendDescriptorIdentity(
    snapshot: ActiveTaskTimelineReadSnapshot,
    cachedRead: CachedTaskTimelineRead,
    fileDescriptor: number
): void {
    const descriptorIdentity = readAuthenticatedDescriptorIdentity(snapshot, fileDescriptor);
    if (
        !descriptorIdentity
        || (cachedRead.state === 'valid'
            && (!cachedRead.identity || !sameSnapshotFileIdentity(cachedRead.identity, descriptorIdentity)))
    ) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }
}

function assertAppendDescriptorPostWriteIdentity(
    snapshot: ActiveTaskTimelineReadSnapshot,
    cachedRead: CachedTaskTimelineRead,
    fileDescriptor: number,
    expectedSize: number
): fs.Stats {
    const descriptorIdentity = readAuthenticatedDescriptorIdentity(snapshot, fileDescriptor);
    if (
        !descriptorIdentity
        || descriptorIdentity.size !== expectedSize
        || (cachedRead.state === 'valid'
            && (!cachedRead.identity || !sameNodeIdentity(cachedRead.identity, descriptorIdentity)))
    ) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }
    return descriptorIdentity;
}

/**
 * Append through an authenticated descriptor while a read snapshot is active.
 * The descriptor is opened after the precondition and all path/identity checks
 * are repeated on that descriptor before any event bytes are transferred.
 */
export function appendTaskTimelineLineSync(
    filePath: string,
    serializedLine: string,
    appendAuthority?: TaskTimelineAppendAuthority
): void {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        const authority = appendAuthority || captureTaskTimelineAppendAuthority(filePath);
        assertTaskTimelineAppendAuthorityCurrent(filePath, authority);
        appendTaskTimelineLineWithAuthority(authority, serializedLine);
        return;
    }

    if (appendAuthority) {
        assertTaskTimelineAppendAuthorityCurrent(filePath, appendAuthority);
    }
    const cachedRead = getCachedRead(snapshot);
    assertTaskTimelineAppendPrecondition(filePath);
    if (cachedRead.state === 'invalid') {
        throw new Error(`Task timeline snapshot changed while reading: ${snapshot.timelinePath}`);
    }

    const existingSize = cachedRead.state === 'valid'
        ? cachedRead.identity?.size
        : 0;
    const existingContent = cachedRead.state === 'valid'
        ? cachedRead.content
        : Buffer.alloc(0);
    if (!existingContent) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }
    const appendBytes = buildTaskTimelineAppendBytes(existingContent, serializedLine);
    if (
        existingSize == null
        || taskTimelineAppendExceedsSnapshotLimit(existingSize, appendBytes.length)
    ) {
        throw new Error(
            `Task timeline append exceeds the ${MAX_TASK_TIMELINE_SNAPSHOT_BYTES} byte snapshot limit: `
            + snapshot.timelinePath
        );
    }
    const flags = cachedRead.state === 'missing'
        ? fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL
        : fs.constants.O_WRONLY | fs.constants.O_APPEND;
    let fileDescriptor: number | null = null;
    try {
        fileDescriptor = fs.openSync(snapshot.timelinePath, flags, TASK_TIMELINE_FILE_CREATE_MODE);
        assertAppendDescriptorIdentity(snapshot, cachedRead, fileDescriptor);
        writeTaskTimelineAppendBytes(fileDescriptor, appendBytes, snapshot.timelinePath);
        const postWriteIdentity = assertAppendDescriptorPostWriteIdentity(
            snapshot,
            cachedRead,
            fileDescriptor,
            existingSize + appendBytes.length
        );
        recordTaskTimelineAppendInSnapshot(filePath, appendBytes, postWriteIdentity);
        assertAppendDescriptorPostWriteIdentity(
            snapshot,
            cachedRead,
            fileDescriptor,
            existingSize + appendBytes.length
        );
    } finally {
        closeTaskTimelineDescriptor(fileDescriptor);
    }
}

function recordTaskTimelineAppendInSnapshot(
    filePath: string,
    appendedContent: Buffer,
    expectedIdentity: fs.Stats
): void {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot || !snapshot.cachedRead) {
        return;
    }
    const cachedRead = snapshot.cachedRead;
    if (cachedRead.state === 'invalid') {
        throw new Error(`Task timeline snapshot changed while reading: ${snapshot.timelinePath}`);
    }

    let expectedByteLength: number;
    let expectedSha256: string;
    if (cachedRead.state === 'missing') {
        expectedByteLength = appendedContent.length;
        expectedSha256 = createHash('sha256')
            .update(appendedContent)
            .digest('hex')
            .toLowerCase();
    } else {
        if (!cachedRead.identity || !cachedRead.content || !cachedRead.sha256State) {
            return failChangedSnapshot(cachedRead, snapshot.timelinePath);
        }
        expectedByteLength = cachedRead.content.length + appendedContent.length;
        expectedSha256 = cachedRead.sha256State
            .copy()
            .update(appendedContent)
            .digest('hex')
            .toLowerCase();
    }

    const authenticatedAppendRead = captureTaskTimelineRead(snapshot);
    if (
        authenticatedAppendRead.state !== 'valid'
        || !authenticatedAppendRead.identity
        || !authenticatedAppendRead.content
        || !sameSnapshotFileIdentity(expectedIdentity, authenticatedAppendRead.identity)
        || authenticatedAppendRead.content.length !== expectedByteLength
        || authenticatedAppendRead.sha256 !== expectedSha256
    ) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }

    snapshot.cachedRead = authenticatedAppendRead;
}

export function memoizeTaskTimelineSnapshot<T>(
    filePath: string,
    key: TaskTimelineMemoizationKey<T>,
    memoKey: string,
    buildValue: (content: string) => T,
    maxByteLength?: number
): TaskTimelineMemoizedRead<T> {
    return memoizeTaskTimelineSnapshotValue(filePath, key, memoKey, cachedRead => {
        cachedRead.text ??= (cachedRead.content as Buffer).toString('utf8');
        return buildValue(cachedRead.text);
    }, maxByteLength);
}

function memoizeTaskTimelineSnapshotValue<T>(
    filePath: string,
    key: TaskTimelineMemoizationKey<T>,
    memoKey: string,
    buildValue: (cachedRead: CachedTaskTimelineRead) => T,
    maxByteLength?: number
): TaskTimelineMemoizedRead<T> {
    const normalizedMemoKey = String(memoKey || '').trim();
    if (!normalizedMemoKey) {
        throw new Error('Task timeline memoization entry key is required.');
    }
    if (maxByteLength != null && (!Number.isSafeInteger(maxByteLength) || maxByteLength <= 0)) {
        throw new Error('Task timeline memoization maxByteLength must be a positive safe integer.');
    }
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        return { active: false, exists: false, valid: false, byteLength: null, value: null };
    }
    const cachedRead = getCachedRead(snapshot);
    if (cachedRead.state !== 'valid' || !cachedRead.content) {
        return {
            active: true,
            exists: false,
            valid: cachedRead.state === 'missing',
            byteLength: cachedRead.state === 'missing' ? 0 : null,
            value: null
        };
    }
    if (maxByteLength != null && cachedRead.content.length > maxByteLength) {
        throw new Error(`Task timeline exceeds the ${maxByteLength} byte read limit: ${filePath}`);
    }
    const value = memoizeTaskTimelineValue(
        cachedRead.memoizedValues,
        key,
        normalizedMemoKey,
        () => buildValue(cachedRead)
    );
    if (!isInvocationReadObservationActive()) revalidateCachedRead(snapshot, cachedRead);
    if (
        snapshot.cachedRead !== cachedRead
        || cachedRead.state !== 'valid'
        || !cachedRead.content
    ) {
        return {
            active: true,
            exists: false,
            valid: false,
            byteLength: null,
            value: null
        };
    }
    return {
        active: true,
        exists: true,
        valid: true,
        byteLength: cachedRead.content.length,
        value: value as TaskTimelineDeepReadonly<T>
    };
}

export function readTaskTimelineTextFile(filePath: string): string {
    if (!getActiveSnapshot(filePath)) {
        return withTaskTimelineFileReadSnapshotInternal(filePath, () => readTaskTimelineTextFile(filePath), 'bounded-tree');
    }
    const memoized = memoizeTaskTimelineSnapshot(
        filePath,
        TASK_TIMELINE_TEXT_MEMOIZATION_KEY,
        'default',
        (content) => content,
        MAX_TASK_TIMELINE_SNAPSHOT_BYTES
    );
    if (!memoized.valid || !memoized.exists || memoized.value == null) {
        throw new Error(`Task timeline snapshot is unavailable: ${path.resolve(filePath)}`);
    }
    return memoized.value;
}

function cloneBoundedResult<T>(result: BoundedJsonlTailResult<T>): BoundedJsonlTailResult<T> {
    return {
        ...result,
        records: result.records.map((record) => { countNextStepWork('visit:timeline_cloned_event'); return structuredClone(record); }),
        limits: { ...result.limits }
    };
}

export function readTaskTimelineBoundedJsonlTail<T>(
    filePath: string,
    limits: BoundedJsonlTailLimits
): BoundedJsonlTailResult<T> {
    const normalizedLimits = normalizeBoundedJsonlTailLimits(limits);
    if (!getActiveSnapshot(filePath)) return readAuthenticatedTaskTimelineBoundedJsonlTail<T>(filePath, normalizedLimits);
    return cloneBoundedResult(readImmutableTaskTimelineBoundedJsonlTail<T>(filePath, normalizedLimits) as BoundedJsonlTailResult<T>);
}

/** Internal readonly delivery; mutable public callers retain the explicit copy above. */
export function readImmutableTaskTimelineBoundedJsonlTail<T>(
    filePath: string,
    limits: BoundedJsonlTailLimits
): TaskTimelineDeepReadonly<BoundedJsonlTailResult<T>> {
    const normalizedLimits = normalizeBoundedJsonlTailLimits(limits);
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) {
        return deepFreezeMemoizedValue(readAuthenticatedTaskTimelineBoundedJsonlTail<T>(filePath, normalizedLimits)) as TaskTimelineDeepReadonly<BoundedJsonlTailResult<T>>;
    }
    const cachedRead = getCachedRead(snapshot);
    if (cachedRead.state !== 'valid' || !cachedRead.content) {
        throw new Error(`Task timeline snapshot is unavailable: ${path.resolve(filePath)}`);
    }
    const memoKey = `bounded-tail-v1:${normalizedLimits.maxBytes}:${normalizedLimits.maxLines}:${normalizedLimits.maxEvents}:${normalizedLimits.maxParseAttempts}`;
    const result = memoizeTaskTimelineValue(
        cachedRead.memoizedValues,
        TASK_TIMELINE_BOUNDED_TAIL_MEMOIZATION_KEY,
        memoKey,
        () => readBoundedJsonlTailBuffer<unknown>(
            cachedRead.content as Buffer,
            cachedRead.content?.length || 0,
            normalizedLimits
        )
    );

    if (!isInvocationReadObservationActive()) revalidateCachedRead(snapshot, cachedRead);
    if (
        snapshot.cachedRead !== cachedRead
        || cachedRead.state !== 'valid'
        || !cachedRead.sha256
    ) {
        return failChangedSnapshot(cachedRead, snapshot.timelinePath);
    }
    return result as TaskTimelineDeepReadonly<BoundedJsonlTailResult<T>>;
}

export interface TaskTimelineByteLine {
    readonly rawLine: string;
    readonly lineNumber: number;
    readonly startByte: number;
}

export interface TaskTimelineByteLineVisitResult {
    readonly lineCount: number;
    readonly trailingWhitespaceCompatible: boolean;
}

/** Internal parser adapter; consumers receive immutable text/offsets, never the private mutable Buffer. */
export function memoizeTaskTimelineSnapshotByteLines<T>(
    filePath: string, key: TaskTimelineMemoizationKey<T>, memoKey: string,
    buildValue: (visitLines: (visit: (line: TaskTimelineByteLine) => void) => TaskTimelineByteLineVisitResult) => T,
    maxByteLength: number, maxLines: number
): TaskTimelineMemoizedRead<T> {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) return { active: false, exists: false, valid: false, byteLength: null, value: null };
    return memoizeTaskTimelineSnapshotValue(filePath, key, memoKey, captured => buildValue(visit => {
        const source = captured.content;
        if (!source) throw new Error(`Task timeline snapshot is unavailable: ${filePath}`);
        const ends: number[] = [];
        let start = 0;
        for (let newline = source.indexOf(0x0a); newline >= 0; newline = source.indexOf(0x0a, start)) {
            ends.push(newline);
            if (ends.length > maxLines) throw new Error(`Task timeline exceeds the ${maxLines} line limit.`);
            start = newline + 1;
        }
        // Match splitTaskTimelineJsonlLines: discard only the final whitespace-only fragment.
        const finalFragment = source.subarray(start).toString('utf8');
        const hasFinalRecord = !!finalFragment.trim();
        if (hasFinalRecord) ends.push(source.length);
        if (ends.length > maxLines) throw new Error(`Task timeline exceeds the ${maxLines} line limit.`);
        start = 0;
        for (let index = 0; index < ends.length; index += 1) {
            visit({ rawLine: source.subarray(start, ends[index]).toString('utf8'), lineNumber: index + 1, startByte: start });
            start = ends[index] + 1;
        }
        return { lineCount: ends.length,
            trailingWhitespaceCompatible: hasFinalRecord || finalFragment.length === 0 };
    }), maxByteLength);
}

export function captureTaskTimelineReadSnapshotByteLength(filePath: string): number {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) throw new Error(`Task timeline read snapshot is not active: ${path.resolve(filePath)}`);
    const captured = getCachedRead(snapshot);
    if (captured.state === 'invalid') throw new Error(`Task timeline snapshot is unavailable: ${snapshot.timelinePath}`);
    return captured.content?.length || 0;
}

// No Buffer leaves the snapshot.
export function readTaskTimelineSnapshotByteLength(filePath: string): number | null {
    const snapshot = getActiveSnapshot(filePath);
    if (!snapshot) return null;
    try {
        const cached = getCachedRead(snapshot);
        return cached.state === 'valid' && cached.content ? cached.content.length : null;
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return null;
    }
}
