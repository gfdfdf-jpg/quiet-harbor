import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { redactPath } from '../../core/redaction';
import { resolveBundleName } from '../../core/constants';
import { removeLockPathWithRetry, renameLockPathWithRetry } from '../../gate-runtime/task-events-locking';
import { updateLockHeartbeatInPlace } from '../../gate-runtime/timeline/task-events-locking-metadata';
import { createLockId, getErrorCode, sanitizeLockIdForPath } from '../../gate-runtime/timeline/task-events-locking-support';
import { preserveDisputedLockDirectory } from '../../gate-runtime/timeline/lock-recovery-preservation';
import {
    enqueueLifecycleAsyncQueueEntry,
    getCurrentLifecycleAsyncTargetDepth,
    removeLifecycleAsyncQueueEntry,
    runWithinLifecycleAsyncContext,
    waitForLifecycleAsyncQueueTurn
} from './lifecycle-lock-async-queue';
import {
    formatLifecycleLockBusyMessage,
    inspectLifecycleOperationLock,
    isLifecycleLockReclaimable,
    LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME,
    lifecycleLockMetadataMatchesCandidate,
    lifecycleLockMetadataMatchesLockId,
    parseLifecycleOperationLockMetadata,
    readLifecycleOperationLockMetadata
} from './lifecycle-lock-inspection';
import type { LifecycleOperationLockInspection, LifecycleOperationLockMetadata } from './lifecycle-lock-inspection';

export { LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME };
export const LIFECYCLE_OPERATION_LOCK_DIR_NAME = '.lifecycle-operation.lock';

export interface LifecycleLockTelemetry {
    elapsedMs: number;
    staleLockRecovered: boolean;
    queueWaitMs: number;
}

export interface LifecycleLockOptions {
    allowForeignHostStaleRecovery?: unknown;
    queueTimeoutMs?: unknown;
    heartbeatIntervalMs?: unknown;
    /** A preview refuses to overlap a live operation, but creates and reclaims no lock itself. */
    readOnly?: boolean;
}

const DEFAULT_LIFECYCLE_LOCK_HEARTBEAT_INTERVAL_MS = 10_000;
const LIFECYCLE_LOCK_COMMAND_MAX_LENGTH = 160;
const ACTIVE_LIFECYCLE_OPERATION_LOCKS = new Map<string, number>();

let lastLifecycleLockTelemetry: LifecycleLockTelemetry | null = null;

export function getLastLifecycleLockTelemetry(): LifecycleLockTelemetry | null {
    return lastLifecycleLockTelemetry;
}

function createLifecycleTransientLockPath(lockPath: string, kind: 'releasing' | 'stale', lockId?: string): string {
    return [
        lockPath,
        kind,
        String(process.pid),
        String(Date.now()),
        sanitizeLockIdForPath(lockId || createLockId())
    ].join('.');
}

function getLifecycleLockCommandLabel(operation: string): string | null {
    const cliName = path.basename(process.argv[1] || process.argv[0] || '');
    const label = [cliName, operation].filter(Boolean).join(':');
    return label ? label.slice(0, LIFECYCLE_LOCK_COMMAND_MAX_LENGTH) : null;
}

function toOptionalPositiveInteger(value: unknown): number | null {
    if (value === undefined || value === null) {
        return null;
    }
    const normalized = Number(value);
    return Number.isInteger(normalized) && normalized > 0 ? normalized : null;
}

function writeLifecycleOperationLockMetadata(lockPath: string, targetRoot: string, operation: string, lockId: string): void {
    const ownerPath = path.join(lockPath, LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME);
    const now = new Date().toISOString();
    const payload: LifecycleOperationLockMetadata = {
        lock_id: lockId,
        pid: process.pid,
        hostname: os.hostname(),
        operation,
        acquired_at_utc: now,
        heartbeat_at_utc: now,
        command: getLifecycleLockCommandLabel(operation),
        target_root: targetRoot
    };
    fs.writeFileSync(ownerPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

function writeLifecycleOperationLockHeartbeat(lockPath: string, lockId: string): void {
    const ownerPath = path.join(lockPath, LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME);
    updateLockHeartbeatInPlace(ownerPath, (rawContent) => {
        const metadata = parseLifecycleOperationLockMetadata(rawContent);
        if (!lifecycleLockMetadataMatchesLockId(metadata, lockId)) return null;
        const payload: LifecycleOperationLockMetadata = {
            ...metadata,
            heartbeat_at_utc: new Date().toISOString()
        };
        return JSON.stringify(payload, null, 2) + '\n';
    });
}

function startLifecycleLockHeartbeat(
    lockPath: string,
    lockId: string,
    options: LifecycleLockOptions
): ReturnType<typeof setInterval> | null {
    const heartbeatIntervalMs = toOptionalPositiveInteger(options.heartbeatIntervalMs)
        ?? DEFAULT_LIFECYCLE_LOCK_HEARTBEAT_INTERVAL_MS;
    const timer = setInterval(() => {
        try {
            writeLifecycleOperationLockHeartbeat(lockPath, lockId);
        } catch (error: unknown) {
            process.stderr.write(
                `WARNING: LIFECYCLE_LOCK_HEARTBEAT_FAILED: lock=${redactPath(lockPath, path.dirname(lockPath))}; message=${error instanceof Error ? error.message : String(error)}\n`
            );
        }
    }, heartbeatIntervalMs);
    timer.unref?.();
    return timer;
}

export function getLifecycleOperationLockPath(targetRoot: string): string {
    const normalizedTarget = path.resolve(targetRoot);
    return path.join(normalizedTarget, resolveBundleName(), 'runtime', LIFECYCLE_OPERATION_LOCK_DIR_NAME);
}

function restoreMismatchedLifecycleLockClaim(claimedPath: string, originalPath: string, normalizedTarget: string): never {
    try {
        const preserved = preserveDisputedLockDirectory(normalizedTarget, claimedPath);
        throw new Error(`Verified disputed copy retained at ${redactPath(preserved.capturePath, normalizedTarget)}; canonical publication refused`);
    } catch (error: unknown) {
        process.stderr.write(
            `WARNING: LIFECYCLE_LOCK_CONFLICT: lock=${redactPath(originalPath, normalizedTarget)}; claimed=${redactPath(claimedPath, normalizedTarget)}; message=${error instanceof Error ? error.message : String(error)}\n`
        );
        throw new Error(`Disputed lifecycle lock ownership conflict; canonical publication refused: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function reclaimStaleLifecycleOperationLock(
    lockPath: string,
    inspection: LifecycleOperationLockInspection,
    normalizedTarget: string
): boolean {
    const tempPath = createLifecycleTransientLockPath(lockPath, 'stale', inspection.metadata.lock_id || undefined);
    try {
        fs.renameSync(lockPath, tempPath);
    } catch {
        return false;
    }

    const claimedInspection = inspectLifecycleOperationLock(tempPath);
    if (!claimedInspection.exists
        || !claimedInspection.staleReason
        || !lifecycleLockMetadataMatchesCandidate(inspection.metadata, claimedInspection.metadata)) {
        restoreMismatchedLifecycleLockClaim(tempPath, lockPath, normalizedTarget);
    }

    removeLockPathWithRetry(tempPath, 'lifecycle_lock_stale_cleanup');
    return true;
}

function claimLifecycleLockForRelease(lockPath: string, lockId: string, normalizedTarget: string): string | null {
    const releasingPath = renameLockPathWithRetry(
        lockPath,
        () => createLifecycleTransientLockPath(lockPath, 'releasing', lockId),
        'lifecycle_lock_release_claim',
        () => lifecycleLockMetadataMatchesLockId(readLifecycleOperationLockMetadata(lockPath), lockId)
    );
    if (!releasingPath) {
        return null;
    }

    const claimedMetadata = readLifecycleOperationLockMetadata(releasingPath);
    if (lifecycleLockMetadataMatchesLockId(claimedMetadata, lockId)) {
        return releasingPath;
    }

    restoreMismatchedLifecycleLockClaim(releasingPath, lockPath, normalizedTarget);
}

function releaseLifecycleOperationLockPath(lockPath: string, lockId: string, normalizedTarget: string): void {
    const claimedPath = claimLifecycleLockForRelease(lockPath, lockId, normalizedTarget);
    if (!claimedPath) {
        return;
    }
    removeLockPathWithRetry(claimedPath, 'lifecycle_lock_release');
}

/** Returns true when the last holder in this process has left. */
function leaveHeldLifecycleLock(normalizedTarget: string): boolean {
    const currentCount = ACTIVE_LIFECYCLE_OPERATION_LOCKS.get(normalizedTarget) || 0;
    if (currentCount <= 1) {
        ACTIVE_LIFECYCLE_OPERATION_LOCKS.delete(normalizedTarget);
        return true;
    }
    ACTIVE_LIFECYCLE_OPERATION_LOCKS.set(normalizedTarget, currentCount - 1);
    return false;
}

/** Returns true when a stale lock had to be removed first. */
function createLifecycleLockDirectory(lockPath: string, normalizedTarget: string, options: LifecycleLockOptions): boolean {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    try {
        fs.mkdirSync(lockPath);
        return false;
    } catch (error: unknown) {
        if (getErrorCode(error) !== 'EEXIST') {
            throw error;
        }

        const inspection = inspectLifecycleOperationLock(lockPath);
        if (!inspection.exists || !isLifecycleLockReclaimable(inspection, options)) {
            throw new Error(formatLifecycleLockBusyMessage(lockPath, normalizedTarget, inspection));
        }
        if (!reclaimStaleLifecycleOperationLock(lockPath, inspection, normalizedTarget)) {
            throw error;
        }
        fs.mkdirSync(lockPath);
        return true;
    }
}

function acquireLifecycleOperationLock(targetRoot: string, operation: string, options: LifecycleLockOptions = {}): { release: () => void; telemetry: LifecycleLockTelemetry } {
    const startedAt = Date.now();
    const normalizedTarget = path.resolve(targetRoot);
    const heldCount = ACTIVE_LIFECYCLE_OPERATION_LOCKS.get(normalizedTarget) || 0;
    if (heldCount > 0) {
        ACTIVE_LIFECYCLE_OPERATION_LOCKS.set(normalizedTarget, heldCount + 1);
        return {
            release: function releaseNestedLock() { leaveHeldLifecycleLock(normalizedTarget); },
            telemetry: { elapsedMs: Date.now() - startedAt, staleLockRecovered: false, queueWaitMs: 0 }
        };
    }

    const lockPath = getLifecycleOperationLockPath(normalizedTarget);
    if (options.readOnly) {
        const inspection = inspectLifecycleOperationLock(lockPath);
        if (!inspection.exists || isLifecycleLockReclaimable(inspection, options)) {
            return { release: () => undefined, telemetry: { elapsedMs: Date.now() - startedAt, staleLockRecovered: false, queueWaitMs: 0 } };
        }
    }
    const lockId = createLockId();
    const staleLockRecovered = createLifecycleLockDirectory(lockPath, normalizedTarget, options);

    try {
        writeLifecycleOperationLockMetadata(lockPath, normalizedTarget, operation, lockId);
    } catch (error: unknown) {
        removeLockPathWithRetry(lockPath, 'lifecycle_lock_metadata_cleanup');
        throw error;
    }

    const heartbeatTimer = startLifecycleLockHeartbeat(lockPath, lockId, options);
    ACTIVE_LIFECYCLE_OPERATION_LOCKS.set(normalizedTarget, 1);
    const elapsedMs = Date.now() - startedAt;
    if (staleLockRecovered) {
        process.stderr.write(
            `LIFECYCLE_LOCK_STALE_RECOVERED: target=${redactPath(normalizedTarget, normalizedTarget)}; operation=${operation}; elapsed_ms=${elapsedMs}\n`
        );
    }
    return {
        release: function releaseLock() {
            if (!leaveHeldLifecycleLock(normalizedTarget)) return;
            if (heartbeatTimer) {
                clearInterval(heartbeatTimer);
            }
            releaseLifecycleOperationLockPath(lockPath, lockId, normalizedTarget);
        },
        telemetry: { elapsedMs, staleLockRecovered, queueWaitMs: 0 }
    };
}

export function withLifecycleOperationLock<T>(targetRoot: string, operation: string, callback: () => T, options: LifecycleLockOptions = {}): T {
    const { release, telemetry } = acquireLifecycleOperationLock(targetRoot, operation, options);
    lastLifecycleLockTelemetry = telemetry;
    try {
        return callback();
    } finally {
        release();
    }
}

export async function withLifecycleOperationLockAsync<T>(
    targetRoot: string,
    operation: string,
    callback: () => Promise<T>,
    options: LifecycleLockOptions = {}
): Promise<T> {
    const normalizedTarget = path.resolve(targetRoot);
    if (getCurrentLifecycleAsyncTargetDepth(normalizedTarget) > 0) {
        const lockResult = acquireLifecycleOperationLock(targetRoot, operation, options);
        lastLifecycleLockTelemetry = { ...lockResult.telemetry, queueWaitMs: 0 };
        try {
            return await runWithinLifecycleAsyncContext(normalizedTarget, callback);
        } finally {
            lockResult.release();
        }
    }

    const { queueState, queueEntry } = enqueueLifecycleAsyncQueueEntry(normalizedTarget, operation);

    let release: (() => void) | null = null;
    try {
        const queueWaitMs = await waitForLifecycleAsyncQueueTurn(normalizedTarget, operation, queueState, queueEntry, options);
        const lockResult = acquireLifecycleOperationLock(targetRoot, operation, options);
        release = lockResult.release;
        lastLifecycleLockTelemetry = { ...lockResult.telemetry, queueWaitMs };
        return await runWithinLifecycleAsyncContext(normalizedTarget, callback);
    } finally {
        try {
            if (release) release();
        } finally {
            removeLifecycleAsyncQueueEntry(normalizedTarget, queueState, queueEntry);
        }
    }
}
