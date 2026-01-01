import * as fs from 'node:fs';
import * as path from 'node:path';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../core/file-stat';
import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { assertCanonicalTaskId } from '../../core/task-ids';
import { isMissingPathError, isPathInside, normalizeSnapshotKey, sameSnapshotFileIdentity } from './snapshot-file-identity';
import { inspectTrustedWindowsDirectoryFilePair, inspectTrustedWindowsWriteAuthority } from './windows-acl-authority';
import { isWindowsAclEvidenceUnavailable, type WindowsAclBatchScope } from './windows-acl-batch';

// A task timeline is canonical lifecycle evidence, so snapshot consumers need
// the complete payload. Keep that payload bounded independently from callers
// that request a smaller tail view so a corrupted or attacker-inflated file
// cannot cause an unbounded allocation.
export const MAX_TASK_TIMELINE_SNAPSHOT_BYTES = 64 * 1024 * 1024;
const WINDOWS_ACL_CACHE_MAX_ENTRIES = 4096;

export interface EventsRootBoundary {
    eventsRoot: string;
    realEventsRoot: string;
    eventsRootIdentity: fs.Stats | null;
}

export interface TaskTimelineLocation extends EventsRootBoundary {
    timelinePath: string;
}

export function assertTaskTimelinePathMatchesTaskId(filePath: string, taskId: string): string {
    const safeTaskId = assertCanonicalTaskId(taskId);
    const timelinePath = path.resolve(filePath);
    const expectedTimelinePath = path.resolve(path.dirname(timelinePath), `${safeTaskId}.jsonl`);
    if (!sameResolvedPath(timelinePath, expectedTimelinePath)) {
        throw new Error(
            `Task timeline path does not match task ID '${safeTaskId}': ${timelinePath}`
        );
    }
    return safeTaskId;
}

export function sameResolvedPath(left: string, right: string): boolean {
    return normalizeSnapshotKey(left) === normalizeSnapshotKey(right);
}

export function sameNodeIdentity(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.mode === right.mode;
}

export function hasExclusiveTimelineLink(identity: fs.Stats): boolean {
    return Number.isSafeInteger(identity.nlink) && identity.nlink === 1;
}

interface WindowsAclAuthorityCacheEntry {
    dev: number;
    ino: number;
    mode: number;
    size: number;
    mtimeMs: number;
    ctimeMs: number;
    trusted: boolean;
}

const windowsAclAuthorityCache = new Map<string, WindowsAclAuthorityCacheEntry>();

function rememberWindowsAclAuthority(
    cacheKey: string,
    entry: WindowsAclAuthorityCacheEntry
): boolean {
    if (!windowsAclAuthorityCache.has(cacheKey) && windowsAclAuthorityCache.size >= WINDOWS_ACL_CACHE_MAX_ENTRIES) {
        const oldestKey = windowsAclAuthorityCache.keys().next().value as string | undefined;
        if (oldestKey) {
            windowsAclAuthorityCache.delete(oldestKey);
        }
    }
    windowsAclAuthorityCache.set(cacheKey, entry);
    return entry.trusted;
}

function hasTrustedWindowsWriteAuthority(filePath: string, identity: fs.Stats): boolean {
    identity = completePathFileIdentitySync(filePath, identity);
    if (isInvocationReadObservationActive()) return inspectTrustedWindowsWriteAuthority(path.resolve(filePath));
    const cacheKey = normalizeSnapshotKey(filePath);
    const cached = windowsAclAuthorityCache.get(cacheKey);
    if (
        cached
        && cached.dev === identity.dev
        && cached.ino === identity.ino
        && cached.mode === identity.mode
        && cached.size === identity.size
        && cached.mtimeMs === identity.mtimeMs
        && cached.ctimeMs === identity.ctimeMs
    ) {
        return cached.trusted;
    }

    const trusted = inspectTrustedWindowsWriteAuthority(path.resolve(filePath));
    return rememberWindowsAclAuthority(cacheKey, {
        dev: identity.dev,
        ino: identity.ino,
        mode: identity.mode,
        size: identity.size,
        mtimeMs: identity.mtimeMs,
        ctimeMs: identity.ctimeMs,
        trusted
    });
}

export function hasTrustedWriteAuthority(filePath: string, identity: fs.Stats): boolean {
    if (typeof process.getuid !== 'function') {
        // The configured workspace DACL is the Windows trust root because a
        // principal that can rewrite the repository can also rewrite this code.
        // Explicit grants to SYSTEM, Administrators and the current token do
        // not widen it. Other explicit writers still invalidate the boundary.
        return hasTrustedWindowsWriteAuthority(filePath, identity);
    }
    return identity.uid === process.getuid() && (identity.mode & 0o022) === 0;
}

export function captureEventsRootBoundary(eventsRoot: string, allowMissing: boolean, immediateFile?: string, batchScope?: WindowsAclBatchScope): EventsRootBoundary {
    const resolvedEventsRoot = path.resolve(eventsRoot);
    let identity: fs.Stats;
    try {
        identity = lstatFileIdentitySync(resolvedEventsRoot);
    } catch (error: unknown) {
        if (allowMissing && isMissingPathError(error)) {
            return {
                eventsRoot: resolvedEventsRoot,
                realEventsRoot: resolvedEventsRoot,
                eventsRootIdentity: null
            };
        }
        throw new Error(`Task timeline events root is unavailable: ${resolvedEventsRoot}`);
    }
    if (!identity.isDirectory() || identity.isSymbolicLink()) {
        throw new Error(`Task timeline events root must be a non-redirected directory: ${resolvedEventsRoot}`);
    }
    if (immediateFile) inspectTrustedWindowsDirectoryFilePair(resolvedEventsRoot, immediateFile, batchScope);
    if (!hasTrustedWriteAuthority(resolvedEventsRoot, identity)) {
        throw new Error(
            'Task timeline events root must retain trusted owner/DACL write authority and not be '
            + `writable by untrusted principals: ${resolvedEventsRoot}`
        );
    }

    let realEventsRoot: string;
    try {
        realEventsRoot = fs.realpathSync.native(resolvedEventsRoot);
    } catch {
        throw new Error(`Task timeline events root is unavailable: ${resolvedEventsRoot}`);
    }
    if (!sameResolvedPath(realEventsRoot, resolvedEventsRoot)) {
        throw new Error(`Task timeline events root must be a non-redirected directory: ${resolvedEventsRoot}`);
    }
    return {
        eventsRoot: resolvedEventsRoot,
        realEventsRoot,
        eventsRootIdentity: identity
    };
}

export function isEventsRootBoundaryCurrent(boundary: EventsRootBoundary): boolean {
    if (!boundary.eventsRootIdentity) {
        try {
            lstatFileIdentitySync(boundary.eventsRoot);
            return false;
        } catch (error: unknown) {
            return isMissingPathError(error);
        }
    }

    try {
        const currentIdentity = lstatFileIdentitySync(boundary.eventsRoot);
        const currentRealPath = fs.realpathSync.native(boundary.eventsRoot);
        return currentIdentity.isDirectory()
            && !currentIdentity.isSymbolicLink()
            && hasTrustedWriteAuthority(boundary.eventsRoot, currentIdentity)
            && sameNodeIdentity(boundary.eventsRootIdentity, currentIdentity)
            && sameResolvedPath(currentRealPath, boundary.realEventsRoot)
            && sameResolvedPath(currentRealPath, boundary.eventsRoot);
    } catch (error: unknown) {
        if (isWindowsAclEvidenceUnavailable(error)) throw error;
        return false;
    }
}

export function readTaskTimelineDescriptorRange(
    fileDescriptor: number,
    start: number,
    expectedSize: number
): Buffer | null {
    const content = Buffer.allocUnsafe(expectedSize);
    let offset = 0;
    while (offset < expectedSize) {
        const bytesRead = fs.readSync(
            fileDescriptor,
            content,
            offset,
            expectedSize - offset,
            start + offset
        );
        if (bytesRead <= 0) {
            return null;
        }
        offset += bytesRead;
    }
    return content;
}

export function closeTaskTimelineDescriptor(fileDescriptor: number | null): void {
    if (fileDescriptor == null) {
        return;
    }
    try {
        fs.closeSync(fileDescriptor);
    } catch {
        // Best-effort descriptor cleanup.
    }
}

/** The descriptor and the path must name one trusted, exclusively linked file inside the current events root. */
export function readAuthenticatedDescriptorIdentity(
    location: TaskTimelineLocation,
    fileDescriptor: number
): fs.Stats | null {
    const descriptorIdentity = fs.fstatSync(fileDescriptor);
    const pathIdentity = lstatFileIdentitySync(location.timelinePath);
    const realPath = fs.realpathSync.native(location.timelinePath);
    if (
        !descriptorIdentity.isFile()
        || descriptorIdentity.isSymbolicLink()
        || !hasExclusiveTimelineLink(descriptorIdentity)
        || !hasTrustedWriteAuthority(location.timelinePath, descriptorIdentity)
        || !pathIdentity.isFile()
        || pathIdentity.isSymbolicLink()
        || !hasExclusiveTimelineLink(pathIdentity)
        || !hasTrustedWriteAuthority(location.timelinePath, pathIdentity)
        || !isEventsRootBoundaryCurrent(location)
        || !sameSnapshotFileIdentity(descriptorIdentity, pathIdentity)
        || !isPathInside(realPath, location.realEventsRoot)
    ) {
        return null;
    }
    return descriptorIdentity;
}
