import * as fs from 'node:fs';
import * as path from 'node:path';

import { redactHostname as redactHostnameValue } from '../../core/redaction';
import { assertLockFolderWritable, createLockFolder, isPermissionError } from './lock-folder-permission';
import { DEFAULT_LOCK_RETRY_MS, DEFAULT_LOCK_STALE_MS, DEFAULT_LOCK_TIMEOUT_MS, LOCK_CONTENTION_WARN_THRESHOLD } from './task-events-locking-types';
import type { AcquireLockTelemetry, LockHandle, LockInspectionResult, LockOptions } from './task-events-locking-types';
import { classifyLockContention, createLockId, getErrorCode, redactLockPath, resolveMaxLockRetries, sleepMsAsync, sleepMsSync, toPositiveInteger } from './task-events-locking-support';
import { allowForeignHostStaleRecovery, isCurrentHostOwner, requiresExplicitAgeRecovery, startLockHeartbeat, writeLockMetadata } from './task-events-locking-metadata';
import { claimOwnedLockForRelease, isRetryableLockAcquireError, removeLockPath, removeLockPathWithRetry, resolveActiveLockReleaseIntentLockId } from './task-events-locking-release';
import { formatLockDiagnostic, inspectLock, tryRemoveStaleLock } from './task-events-locking-inspection';

/** One wait for a lock: its limits, what was last seen of the holder and what the wait has cost so far. */
interface LockWait {
    readonly projectRoot: string | undefined;
    readonly timeoutMs: number;
    readonly retryMs: number;
    readonly staleMs: number;
    readonly maxRetries: number;
    readonly startedAt: number;
    lastInspection: LockInspectionResult;
    releaseIntentLockId: string | null | undefined;
    folderPermissionChecked: boolean;
    retries: number;
    staleLockRecovered: boolean;
    staleLockReason: AcquireLockTelemetry['staleLockReason'];
}

function beginLockWait(lockPath: string, options: LockOptions): LockWait {
    const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : undefined;
    const timeoutMs = toPositiveInteger(options.timeoutMs, DEFAULT_LOCK_TIMEOUT_MS);
    const retryMs = toPositiveInteger(options.retryMs, DEFAULT_LOCK_RETRY_MS);
    const staleMs = toPositiveInteger(options.staleMs, DEFAULT_LOCK_STALE_MS);
    const maxRetries = resolveMaxLockRetries(timeoutMs, retryMs);
    const startedAt = Date.now();
    if (options.createParent !== false) createLockFolder(lockPath);
    const lastInspection = inspectLock(lockPath, staleMs);
    return {
        projectRoot, timeoutMs, retryMs, staleMs, maxRetries, startedAt,
        lastInspection,
        releaseIntentLockId: lastInspection.metadata.lock_id,
        folderPermissionChecked: false,
        retries: 0,
        staleLockRecovered: false,
        staleLockReason: null
    };
}

function createOwnedLock(lockPath: string, options: LockOptions): string {
    if (options.createParent !== false) fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const lockId = createLockId();
    fs.mkdirSync(lockPath);
    try {
        writeLockMetadata(lockPath, lockId, options);
    } catch (metadataError: unknown) {
        removeLockPath(lockPath);
        throw metadataError;
    }
    return lockId;
}

function buildAcquireTelemetry(wait: LockWait): AcquireLockTelemetry {
    const elapsedMs = Date.now() - wait.startedAt;
    return {
        retries: wait.retries,
        elapsedMs,
        contentionLevel: classifyLockContention(wait.retries, elapsedMs),
        staleLockRecovered: wait.staleLockRecovered,
        staleLockReason: wait.staleLockReason
    };
}

/** Looks at the holder again after a failed attempt. Returns true when its stale lock was removed. */
function refreshLockHolder(lockPath: string, options: LockOptions, wait: LockWait, errCode: string): boolean {
    let removed = false;
    if (errCode === 'EEXIST') {
        const activeReleaseIntentLockId = resolveActiveLockReleaseIntentLockId(
            lockPath,
            wait.releaseIntentLockId || wait.lastInspection.metadata.lock_id
        );
        if (activeReleaseIntentLockId) {
            wait.releaseIntentLockId = activeReleaseIntentLockId;
            return false;
        }
        const staleAttempt = tryRemoveStaleLock(lockPath, wait.staleMs, { ...options, projectRoot: wait.projectRoot });
        wait.lastInspection = staleAttempt.inspection;
        removed = staleAttempt.removed;
    } else {
        wait.lastInspection = inspectLock(lockPath, wait.staleMs);
    }
    wait.releaseIntentLockId = wait.lastInspection.metadata.lock_id;
    if (removed) {
        wait.staleLockRecovered = true;
        wait.staleLockReason = wait.lastInspection.staleReason;
    }
    return removed;
}

/** Waiting cannot help against a lock of this very process or of another host. */
function isWaitingForHolderUseless(inspection: LockInspectionResult, options: LockOptions): boolean {
    const ownerHostMatchesCurrent = isCurrentHostOwner(inspection.metadata.hostname);
    const currentProcessOwnsLock = inspection.metadata.pid === process.pid
        && ownerHostMatchesCurrent !== false
        && inspection.ownerAlive !== false;
    return inspection.exists
        && (
            currentProcessOwnsLock
            || ownerHostMatchesCurrent === false
            || (requiresExplicitAgeRecovery(inspection) && !allowForeignHostStaleRecovery(options))
        );
}

function warnLockContention(lockPath: string, wait: LockWait, errCode: string): void {
    const { lastInspection, retries } = wait;
    const elapsedMs = Date.now() - wait.startedAt;
    const ownerPid = lastInspection.metadata.pid !== null ? String(lastInspection.metadata.pid) : 'unknown';
    const ownerHost = redactHostnameValue(lastInspection.metadata.hostname) || 'unknown';
    process.stderr.write(
        `WARNING: ${errCode === 'EEXIST' || lastInspection.exists ? 'lock contention' : 'lock creation failed (' + errCode + ')'} on ${redactLockPath(lockPath)} (retries=${retries}, elapsed_ms=${elapsedMs}, owner_pid=${ownerPid}, owner_host=${ownerHost})\n`
    );
}

/**
 * Decides what precedes the next attempt after a failed one. Throws when waiting cannot help or has reached its limit;
 * `waitStrategy` ends the diagnostic of a reached limit.
 */
function handleFailedAttempt(lockPath: string, options: LockOptions, wait: LockWait, error: unknown, waitStrategy: string): 'retry_at_once' | 'sleep' {
    if (!wait.folderPermissionChecked && isPermissionError(error) && !fs.existsSync(lockPath)) {
        wait.folderPermissionChecked = true;
        assertLockFolderWritable(lockPath);
    }
    if (!isRetryableLockAcquireError(error)) {
        throw error;
    }
    const errCode = getErrorCode(error);
    if (refreshLockHolder(lockPath, options, wait, errCode)) return 'retry_at_once';

    if (isWaitingForHolderUseless(wait.lastInspection, options)) {
        throw new Error(
            formatLockDiagnostic(lockPath, wait.lastInspection, wait.timeoutMs, Date.now() - wait.startedAt, errCode)
            + '; retries=0; wait_strategy=immediate_fail'
        );
    }

    wait.retries += 1;
    if (wait.retries === LOCK_CONTENTION_WARN_THRESHOLD) warnLockContention(lockPath, wait, errCode);

    const waitedMs = Date.now() - wait.startedAt;
    const retriesExhausted = wait.retries >= wait.maxRetries;
    if (retriesExhausted || waitedMs >= wait.timeoutMs) {
        throw new Error(
            formatLockDiagnostic(lockPath, wait.lastInspection, wait.timeoutMs, waitedMs, errCode)
            + `; retries=${wait.retries}${retriesExhausted ? `; max_retries=${wait.maxRetries}` : ''}${waitStrategy}`
        );
    }
    return 'sleep';
}

export function acquireFilesystemLock(lockPath: string, options: LockOptions = {}): { handle: LockHandle; telemetry: AcquireLockTelemetry } {
    const wait = beginLockWait(lockPath, options);
    while (true) {
        try {
            const lockId = createOwnedLock(lockPath, options);
            return {
                handle: { lockPath, lockId, ...(wait.projectRoot ? { projectRoot: wait.projectRoot } : {}) },
                telemetry: buildAcquireTelemetry(wait)
            };
        } catch (error: unknown) {
            if (handleFailedAttempt(lockPath, options, wait, error, '; wait_strategy=sync_retry') === 'sleep') sleepMsSync(wait.retryMs);
        }
    }
}

export async function acquireFilesystemLockAsync(lockPath: string, options: LockOptions = {}): Promise<{ handle: LockHandle; telemetry: AcquireLockTelemetry }> {
    const wait = beginLockWait(lockPath, options);
    while (true) {
        try {
            const lockId = createOwnedLock(lockPath, options);
            const telemetry = buildAcquireTelemetry(wait);
            const { retries, elapsedMs, contentionLevel, staleLockRecovered } = telemetry;
            if (contentionLevel !== 'none' && contentionLevel !== 'low') {
                process.stderr.write(
                    `CONTENTION_RESOLVED: lock=${redactLockPath(lockPath)}; retries=${retries}; elapsed_ms=${elapsedMs}; contention_level=${contentionLevel}; stale_recovered=${staleLockRecovered}\n`
                );
            }
            const heartbeatTimer = startLockHeartbeat(lockPath, lockId, options);
            return {
                handle: { lockPath, lockId, heartbeatTimer, ...(wait.projectRoot ? { projectRoot: wait.projectRoot } : {}) },
                telemetry
            };
        } catch (error: unknown) {
            if (handleFailedAttempt(lockPath, options, wait, error, '') === 'sleep') await sleepMsAsync(wait.retryMs);
        }
    }
}

export function releaseFilesystemLock(lockHandle: LockHandle | null): void {
    if (!lockHandle || !lockHandle.lockPath) {
        return;
    }
    if (!lockHandle.lockId) {
        return;
    }
    if (lockHandle.heartbeatTimer) {
        clearInterval(lockHandle.heartbeatTimer);
    }
    const claimedPath = claimOwnedLockForRelease(lockHandle.lockPath, lockHandle.lockId, lockHandle.projectRoot);
    if (!claimedPath) {
        return;
    }
    removeLockPathWithRetry(claimedPath, 'filesystem_lock_release');
}

export function withFilesystemLock<T>(lockPath: string, options: LockOptions, callback: () => T): { result: T; telemetry: AcquireLockTelemetry } {
    const { handle, telemetry } = acquireFilesystemLock(lockPath, options);
    try {
        return { result: callback(), telemetry };
    } finally {
        releaseFilesystemLock(handle);
    }
}

export async function withFilesystemLockAsync<T>(lockPath: string, options: LockOptions, callback: () => Promise<T> | T): Promise<{ result: T; telemetry: AcquireLockTelemetry }> {
    const { handle, telemetry } = await acquireFilesystemLockAsync(lockPath, options);
    try {
        return { result: await callback(), telemetry };
    } finally {
        releaseFilesystemLock(handle);
    }
}
