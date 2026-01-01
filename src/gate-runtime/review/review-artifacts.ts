import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../core/filesystem';
import { redactSecretText, serializeRedactedJson } from '../../core/redaction';
import { isLowNoiseRuntimeWritesEnabled } from '../derived-runtime-writes';
import { fileSha256 } from '../hash';
import {
    abortRuntimeMutationGeneration,
    beginRuntimeMutationGeneration,
    commitRuntimeMutationGeneration,
    resolveOrchestratorRootFromRuntimePath,
    type RuntimeMutationGenerationTicket
} from '../runtime-mutation-generation';
import { normalizeSnapshotKey } from '../timeline/snapshot-file-identity';
import { acquireFilesystemLock, acquireFilesystemLockAsync, releaseFilesystemLock } from '../timeline/task-events-locking';
import { parseBooleanLike } from '../timeline/task-events-locking-support';
import {
    captureReviewArtifactGeneration,
    prepareActiveReviewArtifactReadBarrierMutation,
    type ReviewArtifactReadBarrierState
} from './review-artifact-generation';
import { buildReviewArtifactLockAcquisition, type ReviewArtifactLockOptions } from './review-artifact-lock-options';
import { type InProcessReviewArtifactTransactionContext, reviewArtifactTransactionContext } from './review-artifact-read-barrier';
import {
    beginInProcessReviewTransactionSnapshot,
    rebuildAndPersistIndex,
    resolveIndexPath,
    resolveReviewTransactionLockPath,
    type ReviewsIndexMutationResult,
    type ReviewsIndexMutationStatus,
    upsertEntry
} from './reviews-index';

export {
    cleanupStaleReviewArtifactLocks,
    type ReviewArtifactLockCleanupResult,
    type ReviewArtifactLockHealth,
    type ReviewArtifactLockScanResult,
    type ReviewArtifactLockStatus,
    scanReviewArtifactLocks
} from './review-artifact-lock-health';
export type { ReviewArtifactLockOptions } from './review-artifact-lock-options';
export { isFrozenReviewArtifactProjection } from './review-artifact-json-projection';
export { isReviewArtifactReadBarrierParticipant, withReviewArtifactReadBarrier } from './review-artifact-read-barrier';
export { ReviewArtifactReadBudgetError, withReviewArtifactReadSnapshot } from './review-artifact-read-snapshot';
export {
    readObservedReviewArtifactJsonSnapshot,
    readReviewArtifactFileSha256,
    readReviewArtifactFileSnapshot,
    readReviewArtifactJsonFile,
    readReviewArtifactJsonSnapshot,
    readReviewArtifactTextFile,
    readReviewArtifactTextSnapshot,
    type ReviewArtifactFileReadSnapshot,
    type ReviewArtifactJsonReadSnapshot,
    type ReviewArtifactTextReadSnapshot
} from './review-artifact-snapshot-reads';

const inProcessReviewLockQueues = new Map<string, Promise<void>>();

export interface ReviewArtifactLockTelemetry {
    retries: number;
    elapsedMs: number;
}

export interface ReviewArtifactWriteResult {
    artifact_path: string;
    lock_path: string;
    telemetry: ReviewArtifactLockTelemetry;
    index_update_status: ReviewsIndexMutationStatus;
    index_path: string;
    index_update_error?: string;
}

export interface ReviewArtifactRollbackState {
    existed: boolean;
    content: string | null;
}

export function getReviewArtifactLockPath(artifactPath: string): string {
    return `${artifactPath}.lock`;
}

export function getReviewArtifactTransactionLockPath(reviewsDir: string): string {
    return resolveReviewTransactionLockPath(reviewsDir);
}

function shouldRequireIndexUpdate(options: ReviewArtifactLockOptions): boolean {
    return parseBooleanLike(options.requireIndexUpdate);
}

export function writeArtifactFileAtomically(filePath: string, content: string): string {
    return writeFileAtomically(filePath, content, { encoding: 'utf8' });
}

export function assertReviewArtifactFileSha256(
    artifactPath: string,
    expectedSha256: string | null | undefined,
    subject: string
): void {
    const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase();
    if (!normalizedExpected) {
        return;
    }
    if (!/^[0-9a-f]{64}$/u.test(normalizedExpected)) {
        throw new Error(`${subject} expected sha256 is invalid: '${normalizedExpected}'.`);
    }
    const actualSha256 = fileSha256(artifactPath);
    if (actualSha256 !== normalizedExpected) {
        throw new Error(
            `${subject} sha256 mismatch after persistence: expected ${normalizedExpected}, ` +
            `found ${actualSha256 || 'missing'} at '${artifactPath.replace(/\\/g, '/')}'.`
        );
    }
}

export function withReviewArtifactLock<T>(
    artifactPath: string,
    callback: () => T,
    options: ReviewArtifactLockOptions = {}
): { result: T; lock_path: string; telemetry: ReviewArtifactLockTelemetry } {
    const lockPath = getReviewArtifactLockPath(artifactPath);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const { handle, telemetry } = acquireFilesystemLock(lockPath, buildReviewArtifactLockAcquisition(options));
    try {
        return {
            result: callback(),
            lock_path: lockPath,
            telemetry
        };
    } finally {
        releaseFilesystemLock(handle);
    }
}

export async function withReviewArtifactLockAsync<T>(
    artifactPath: string,
    callback: () => Promise<T>,
    options: ReviewArtifactLockOptions = {}
): Promise<{ result: T; lock_path: string; telemetry: ReviewArtifactLockTelemetry }> {
    const lockPath = getReviewArtifactLockPath(artifactPath);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    return await withInProcessReviewLockQueue(lockPath, async () => {
        const { handle, telemetry } = await acquireFilesystemLockAsync(
            lockPath,
            buildReviewArtifactLockAcquisition(options, 'review-artifact')
        );
        try {
            return {
                result: await callback(),
                lock_path: lockPath,
                telemetry
            };
        } finally {
            releaseFilesystemLock(handle);
        }
    });
}

export function withReviewArtifactTransactionLock<T>(
    reviewsDir: string,
    callback: () => T,
    options: ReviewArtifactLockOptions = {}
): { result: T; lock_path: string; telemetry: ReviewArtifactLockTelemetry } {
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    if (inProcessReviewLockQueues.has(lockPath)) {
        throw new Error(
            'Synchronous review artifact transaction cannot start while an asynchronous transaction is active or queued. '
            + 'Await the asynchronous transaction before starting the synchronous write.'
        );
    }
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const { handle, telemetry } = acquireFilesystemLock(
        lockPath,
        buildReviewArtifactLockAcquisition(options, 'review-artifact-transaction')
    );
    let activeReadBarrier: ReviewArtifactReadBarrierState | null = null;
    let mutationStarted = false;
    try {
        activeReadBarrier = prepareActiveReviewArtifactReadBarrierMutation(reviewsDir);
        mutationStarted = true;
        return {
            result: callback(),
            lock_path: lockPath,
            telemetry
        };
    } finally {
        try {
            if (mutationStarted && activeReadBarrier) {
                activeReadBarrier.expectedGeneration = captureReviewArtifactGeneration(reviewsDir);
            }
        } finally {
            releaseFilesystemLock(handle);
        }
    }
}

async function withInProcessReviewLockQueue<T>(lockPath: string, callback: () => Promise<T>): Promise<T> {
    const previous = inProcessReviewLockQueues.get(lockPath) || Promise.resolve();
    const next = previous.catch(() => undefined).then(callback);
    const queueTail = next.then(() => undefined, () => undefined);
    inProcessReviewLockQueues.set(lockPath, queueTail);
    try {
        return await next;
    } finally {
        if (inProcessReviewLockQueues.get(lockPath) === queueTail) {
            inProcessReviewLockQueues.delete(lockPath);
        }
    }
}

async function withReviewArtifactTransactionLockAsync<T>(
    reviewsDir: string,
    callback: () => Promise<T>,
    options: ReviewArtifactLockOptions = {}
): Promise<{ result: T; lock_path: string; telemetry: ReviewArtifactLockTelemetry }> {
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    return await withInProcessReviewLockQueue(lockPath, async () => {
        const { handle, telemetry } = await acquireFilesystemLockAsync(
            lockPath,
            buildReviewArtifactLockAcquisition(options, 'review-artifact-transaction')
        );
        let activeReadBarrier: ReviewArtifactReadBarrierState | null = null;
        let mutationStarted = false;
        let releaseTransactionSnapshot: (() => void) | null = null;
        let transactionSucceeded = false;
        const transactionKey = normalizeSnapshotKey(lockPath);
        const transactionContext: InProcessReviewArtifactTransactionContext = {
            lockKey: transactionKey,
            settled: false,
            succeeded: false
        };
        try {
            activeReadBarrier = prepareActiveReviewArtifactReadBarrierMutation(reviewsDir);
            mutationStarted = true;
            releaseTransactionSnapshot = beginInProcessReviewTransactionSnapshot(reviewsDir);
            const result = {
                result: await reviewArtifactTransactionContext.run(transactionContext, callback),
                lock_path: lockPath,
                telemetry
            };
            transactionSucceeded = true;
            return result;
        } finally {
            try {
                if (mutationStarted && activeReadBarrier) {
                    activeReadBarrier.expectedGeneration = captureReviewArtifactGeneration(reviewsDir);
                }
            } finally {
                try {
                    transactionContext.succeeded = transactionSucceeded;
                    transactionContext.settled = true;
                    releaseTransactionSnapshot?.();
                } finally {
                    releaseFilesystemLock(handle);
                }
            }
        }
    });
}

function updateWrittenReviewArtifactIndex(
    artifactPath: string,
    options: ReviewArtifactLockOptions,
    updateIndex: boolean
): ReviewsIndexMutationResult {
    const reviewsDir = path.dirname(artifactPath);
    const skipIndexUpdate = updateIndex
        && !shouldRequireIndexUpdate(options)
        && isLowNoiseRuntimeWritesEnabled(options);
    if (updateIndex && !skipIndexUpdate) {
        return upsertEntry(reviewsDir, path.basename(artifactPath));
    }
    return {
        status: skipIndexUpdate ? 'skipped_low_noise' : 'updated',
        index_path: resolveIndexPath(reviewsDir),
        file_name: path.basename(artifactPath)
    };
}

function rollbackAfterFailedIndexUpdate(
    artifactPath: string,
    rollbackState: ReviewArtifactRollbackState,
    mutationTicket: RuntimeMutationGenerationTicket | null,
    options: ReviewArtifactLockOptions
): void {
    try {
        restoreReviewArtifactFromRollbackStateUnlocked(artifactPath, rollbackState, {
            ...options,
            requireIndexUpdate: false
        });
        if (mutationTicket) {
            abortRuntimeMutationGeneration(mutationTicket);
        }
    } catch {
        // Preserve the index failure and leave generation evidence fail-closed.
    }
}

function writeReviewArtifactTextUnlocked(
    artifactPath: string,
    content: string,
    options: ReviewArtifactLockOptions = {},
    updateIndex: boolean = true,
    trackRuntimeMutation: boolean = true,
    contentAlreadyRedacted: boolean = false
): ReviewArtifactWriteResult {
    const orchestratorRoot = trackRuntimeMutation
        ? resolveOrchestratorRootFromRuntimePath(artifactPath, 'reviews')
        : null;
    const rollbackState = shouldRequireIndexUpdate(options) || orchestratorRoot !== null
        ? captureReviewArtifactRollbackState(artifactPath)
        : null;
    const mutationTicket = orchestratorRoot === null
        ? null
        : beginRuntimeMutationGeneration(orchestratorRoot, 'review-artifact-write');
    let artifactPersisted = false;
    const redactedContent = contentAlreadyRedacted ? content : redactSecretText(content);
    try {
        const { lock_path, telemetry } = withReviewArtifactLock(artifactPath, () => {
            writeArtifactFileAtomically(artifactPath, redactedContent);
            artifactPersisted = true;
        }, options);
        const indexUpdate = updateWrittenReviewArtifactIndex(artifactPath, options, updateIndex);
        if (indexUpdate.status === 'failed' && shouldRequireIndexUpdate(options)) {
            if (rollbackState) {
                rollbackAfterFailedIndexUpdate(artifactPath, rollbackState, mutationTicket, options);
            }
            throw new Error(
                `Review artifact index update failed for '${path.basename(artifactPath)}': ${indexUpdate.error || 'unknown error'}`
            );
        }
        if (mutationTicket) {
            commitRuntimeMutationGeneration(mutationTicket);
        }
        return {
            artifact_path: artifactPath,
            lock_path,
            telemetry,
            index_update_status: indexUpdate.status,
            index_path: indexUpdate.index_path,
            ...(indexUpdate.error ? { index_update_error: indexUpdate.error } : {})
        };
    } catch (error: unknown) {
        if (mutationTicket && !artifactPersisted) {
            try {
                abortRuntimeMutationGeneration(mutationTicket);
            } catch {
                // Preserve the write failure and leave damaged generation evidence fail-closed.
            }
        }
        throw error;
    }
}

export function writeReviewArtifactText(
    artifactPath: string,
    content: string,
    options: ReviewArtifactLockOptions = {}
): ReviewArtifactWriteResult {
    const { result } = withReviewArtifactTransactionLock(path.dirname(artifactPath), () => (
        writeReviewArtifactTextUnlocked(artifactPath, content, options)
    ), options);
    return result;
}

export function writeReviewArtifactJson(
    artifactPath: string,
    payload: unknown,
    options: ReviewArtifactLockOptions & { compact?: boolean } = {}
): ReviewArtifactWriteResult {
    const { result } = withReviewArtifactTransactionLock(path.dirname(artifactPath),
        () => writeReviewArtifactJsonUnlocked(artifactPath, payload, options), options);
    return result;
}

function writeReviewArtifactJsonUnlocked(artifactPath: string, payload: unknown,
    options: ReviewArtifactLockOptions & { compact?: boolean }): ReviewArtifactWriteResult {
    return writeReviewArtifactTextUnlocked(artifactPath, serializeRedactedJson(payload, options.compact ? 0 : 2),
        options, true, true, true);
}

export function withReviewArtifactJsonWriter<T>(artifactPath: string,
    use: (write: (payload: unknown, compact?: boolean) => ReviewArtifactWriteResult) => T): T {
    return withReviewArtifactTransactionLock(path.dirname(artifactPath), () => {
        let active = true;
        try {
            return use((payload, compact) => {
                if (!active) throw new Error('Review artifact writer requires its active transaction lock.');
                return writeReviewArtifactJsonUnlocked(artifactPath, payload, { compact });
            });
        } finally { active = false; }
    }).result;
}

export type ReviewArtifactTransactionalWrite =
    | {
        artifactPath: string;
        contentType: 'json';
        payload: unknown;
        options?: ReviewArtifactLockOptions;
    }
    | {
        artifactPath: string;
        contentType: 'text';
        content: string;
        options?: ReviewArtifactLockOptions;
    };

export function captureReviewArtifactRollbackState(artifactPath: string): ReviewArtifactRollbackState {
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return {
            existed: false,
            content: null
        };
    }
    return {
        existed: true,
        content: fs.readFileSync(artifactPath, 'utf8')
    };
}

function restoreReviewArtifactFromRollbackStateUnlocked(
    artifactPath: string,
    rollbackState: ReviewArtifactRollbackState,
    options: ReviewArtifactLockOptions & { ensureTrailingNewline?: boolean } = {}
): void {
    withReviewArtifactLock(artifactPath, () => {
        if (!rollbackState.existed) {
            if (fs.existsSync(artifactPath)) {
                fs.rmSync(artifactPath, { force: true });
            }
            return;
        }
        const content = rollbackState.content || '';
        writeArtifactFileAtomically(
            artifactPath,
            options.ensureTrailingNewline && !content.endsWith('\n') ? `${content}\n` : content
        );
    }, options);
}

function getReviewArtifactTransactionEntryContent(entry: ReviewArtifactTransactionalWrite): string {
    if (entry.contentType === 'json') {
        return serializeRedactedJson(entry.payload);
    }
    return redactSecretText(entry.content);
}

function createReviewArtifactTransactionStagingDir(reviewsDir: string): string {
    fs.mkdirSync(reviewsDir, { recursive: true });
    return fs.mkdtempSync(path.join(reviewsDir, '.transaction-'));
}

function writeReviewArtifactTransactionEntryToStaging(
    entry: ReviewArtifactTransactionalWrite,
    stagingDir: string,
    index: number
): string {
    const stagedPath = path.join(stagingDir, `${String(index).padStart(4, '0')}-${path.basename(entry.artifactPath)}`);
    writeArtifactFileAtomically(stagedPath, getReviewArtifactTransactionEntryContent(entry));
    return stagedPath;
}

function commitStagedReviewArtifactTransactionEntry(
    entry: ReviewArtifactTransactionalWrite,
    stagedPath: string
): void {
    const content = fs.readFileSync(stagedPath, 'utf8');
    writeReviewArtifactTextUnlocked(entry.artifactPath, content, {
        ...entry.options,
        requireIndexUpdate: false
    }, false, false, true);
}

function assertTransactionIndexPersisted(reviewsDir: string, phase: string): void {
    const result = rebuildAndPersistIndex(reviewsDir);
    if (result.status === 'failed') {
        throw new Error(`Review artifact transaction index ${phase} failed: ${result.error || 'unknown error'}`);
    }
}

function resolveSingleTransactionReviewsDir(writes: readonly ReviewArtifactTransactionalWrite[]): string {
    const reviewsDir = path.dirname(writes[0].artifactPath);
    for (const entry of writes) {
        if (path.dirname(entry.artifactPath) !== reviewsDir) {
            throw new Error('Review artifact transaction writes must target one reviews directory.');
        }
    }
    return reviewsDir;
}

/**
 * Writes all artifacts to one reviews directory, then runs `afterWrites` while the transaction lock is still held; with
 * no writes it only runs `afterWrites`, without the lock. If a transaction step fails, it tries to restore the previous
 * files and rethrows the error. When the restore or its index update fails too, an opened generation ticket stays open
 * on purpose: readers get BUSY instead of a partial state. Only runtime review paths open a ticket.
 * Callbacks that append irreversible events require the index to be durable first, under the same lock.
 */
export async function writeReviewArtifactsWithRollback<T>(
    writes: readonly ReviewArtifactTransactionalWrite[],
    afterWrites: () => Promise<T>,
    options: ReviewArtifactLockOptions & { indexBeforeEvent?: boolean } = {}
): Promise<T> {
    if (writes.length === 0) {
        return await afterWrites();
    }
    const reviewsDir = resolveSingleTransactionReviewsDir(writes);
    const { result } = await withReviewArtifactTransactionLockAsync(reviewsDir, async () => {
        const rollbackStates = writes.map((entry) => ({
            artifactPath: entry.artifactPath,
            rollbackState: captureReviewArtifactRollbackState(entry.artifactPath),
            options: entry.options
        }));
        const stagingDir = createReviewArtifactTransactionStagingDir(reviewsDir);
        let mutationTicket: RuntimeMutationGenerationTicket | null = null;
        let recordedEvent: { result: T } | undefined;
        try {
            const stagedWrites = writes.map((entry, index) => ({
                entry,
                stagedPath: writeReviewArtifactTransactionEntryToStaging(entry, stagingDir, index)
            }));
            const orchestratorRoot = resolveOrchestratorRootFromRuntimePath(writes[0].artifactPath, 'reviews');
            if (orchestratorRoot) {
                mutationTicket = beginRuntimeMutationGeneration(orchestratorRoot, 'review-artifact-transaction');
            }
            for (const stagedWrite of stagedWrites) {
                commitStagedReviewArtifactTransactionEntry(stagedWrite.entry, stagedWrite.stagedPath);
            }
            if (options.indexBeforeEvent) assertTransactionIndexPersisted(reviewsDir, 'commit');
            const afterWritesResult = await afterWrites();
            if (options.indexBeforeEvent) recordedEvent = { result: afterWritesResult };
            else assertTransactionIndexPersisted(reviewsDir, 'commit');
            if (mutationTicket) {
                commitRuntimeMutationGeneration(mutationTicket);
                mutationTicket = null;
            }
            return afterWritesResult;
        } catch (error: unknown) {
            if (recordedEvent && mutationTicket) {
                // The event cannot be rolled back. Retry only its journal settlement, keeping the indexed files.
                commitRuntimeMutationGeneration(mutationTicket);
                return recordedEvent.result;
            }
            let rollbackFailed = false;
            let rollbackIndexPersisted = false;
            try {
                for (let index = rollbackStates.length - 1; index >= 0; index -= 1) {
                    const entry = rollbackStates[index];
                    try {
                        restoreReviewArtifactFromRollbackStateUnlocked(entry.artifactPath, entry.rollbackState, entry.options);
                    } catch {
                        rollbackFailed = true;
                    }
                }
                if (!rollbackFailed) {
                    assertTransactionIndexPersisted(reviewsDir, 'rollback');
                    rollbackIndexPersisted = true;
                }
            } catch {
                // Preserve the original write or post-write failure.
            }
            if (mutationTicket && !rollbackFailed && rollbackIndexPersisted) {
                try {
                    abortRuntimeMutationGeneration(mutationTicket);
                    mutationTicket = null;
                } catch {
                    // Preserve the original failure and leave generation evidence fail-closed.
                }
            }
            throw error;
        } finally {
            fs.rmSync(stagingDir, { recursive: true, force: true });
        }
    }, options);
    return result;
}
