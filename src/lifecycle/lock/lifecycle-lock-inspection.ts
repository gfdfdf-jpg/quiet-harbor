import * as fs from 'node:fs';
import * as path from 'node:path';
import { redactHostname as redactHostnameValue, redactPath } from '../../core/redaction';
import { getPathAgeMs, isCurrentHostOwner, isProcessLikelyAlive, normalizeHostname, parseUtcAgeMs } from '../../gate-runtime/timeline/task-events-locking-metadata';
import { parseBooleanLike } from '../../gate-runtime/timeline/task-events-locking-support';
import { FOREIGN_HOST_FILE_LOCK_STALE_RECOVERY_ENV } from '../../gate-runtime/timeline/task-events-locking-types';
import type { LockFreshness } from '../../gate-runtime/timeline/task-events-locking-types';

export const LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME = 'owner.json';
const FOREIGN_HOST_LIFECYCLE_STALE_RECOVERY_ENV = 'GARDA_RECOVER_FOREIGN_HOST_LIFECYCLE_LOCKS';
const LIFECYCLE_LOCK_METADATA_GRACE_MS = 2000;
const LIFECYCLE_LOCK_STALE_MS = 30 * 60 * 1000;

export interface LifecycleOperationLockMetadata extends Record<string, unknown> {
    lock_id: string | null;
    pid: number | null;
    hostname: string | null;
    operation: string | null;
    acquired_at_utc: string | null;
    heartbeat_at_utc: string | null;
    command: string | null;
    target_root: string | null;
}

export interface LifecycleOperationLockInspection {
    exists: boolean;
    ageMs: number | null;
    freshness: LockFreshness;
    ownerHostMatchesCurrent: boolean | null;
    ownerAlive: boolean | null;
    staleReason: 'owner_dead' | 'age_exceeded' | null;
    metadata: LifecycleOperationLockMetadata;
}

export function readLifecycleOperationLockMetadata(lockPath: string): LifecycleOperationLockMetadata {
    const ownerPath = path.join(lockPath, LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME);
    try {
        return parseLifecycleOperationLockMetadata(fs.readFileSync(ownerPath, 'utf8'));
    } catch {
        return parseLifecycleOperationLockMetadata('');
    }
}

export function parseLifecycleOperationLockMetadata(raw: string): LifecycleOperationLockMetadata {
    try {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        return {
            lock_id: typeof parsed.lock_id === 'string' && parsed.lock_id.trim() ? parsed.lock_id.trim() : null,
            pid: typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null,
            hostname: typeof parsed.hostname === 'string' && parsed.hostname.trim() ? parsed.hostname.trim() : null,
            operation: typeof parsed.operation === 'string' && parsed.operation.trim() ? parsed.operation.trim() : null,
            acquired_at_utc: typeof parsed.acquired_at_utc === 'string' && parsed.acquired_at_utc.trim()
                ? parsed.acquired_at_utc.trim()
                : null,
            heartbeat_at_utc: typeof parsed.heartbeat_at_utc === 'string' && parsed.heartbeat_at_utc.trim()
                ? parsed.heartbeat_at_utc.trim()
                : null,
            command: typeof parsed.command === 'string' && parsed.command.trim() ? parsed.command.trim() : null,
            target_root: typeof parsed.target_root === 'string' && parsed.target_root.trim() ? parsed.target_root.trim() : null
        };
    } catch {
        return {
            lock_id: null,
            pid: null,
            hostname: null,
            operation: null,
            acquired_at_utc: null,
            heartbeat_at_utc: null,
            command: null,
            target_root: null
        };
    }
}

function readLifecycleLockFreshness(lockPath: string, metadata: LifecycleOperationLockMetadata): LockFreshness {
    const heartbeatAgeMs = parseUtcAgeMs(metadata.heartbeat_at_utc);
    const ownerFileAgeMs = getPathAgeMs(path.join(lockPath, LIFECYCLE_OPERATION_LOCK_OWNER_FILE_NAME));
    const lockDirAgeMs = getPathAgeMs(lockPath);

    if (heartbeatAgeMs !== null) {
        return { freshnessSource: 'heartbeat', heartbeatAgeMs, ownerFileAgeMs, lockDirAgeMs };
    }
    if (ownerFileAgeMs !== null) {
        return { freshnessSource: 'owner_file', heartbeatAgeMs, ownerFileAgeMs, lockDirAgeMs };
    }
    if (lockDirAgeMs !== null) {
        return { freshnessSource: 'lock_dir', heartbeatAgeMs, ownerFileAgeMs, lockDirAgeMs };
    }
    return { freshnessSource: 'unknown', heartbeatAgeMs, ownerFileAgeMs, lockDirAgeMs };
}

export function inspectLifecycleOperationLock(lockPath: string): LifecycleOperationLockInspection {
    const missingFreshness: LockFreshness = {
        freshnessSource: 'unknown',
        heartbeatAgeMs: null,
        ownerFileAgeMs: null,
        lockDirAgeMs: null
    };
    if (!fs.existsSync(lockPath)) {
        return {
            exists: false,
            ageMs: null,
            freshness: missingFreshness,
            ownerHostMatchesCurrent: null,
            ownerAlive: null,
            staleReason: null,
            metadata: {
                lock_id: null,
                pid: null,
                hostname: null,
                operation: null,
                acquired_at_utc: null,
                heartbeat_at_utc: null,
                command: null,
                target_root: null
            }
        };
    }
    const metadata = readLifecycleOperationLockMetadata(lockPath);
    const freshness = readLifecycleLockFreshness(lockPath, metadata);
    const ageMs = freshness.freshnessSource === 'unknown'
        ? null
        : (freshness.heartbeatAgeMs ?? freshness.ownerFileAgeMs ?? freshness.lockDirAgeMs);
    if (freshness.lockDirAgeMs === null) {
        return {
            exists: false,
            ageMs: null,
            freshness,
            ownerHostMatchesCurrent: null,
            ownerAlive: null,
            staleReason: null,
            metadata
        };
    }

    const ownerHostMatchesCurrent = isCurrentHostOwner(metadata.hostname);

    if (metadata.pid === null) {
        if (ownerHostMatchesCurrent === false && ageMs !== null && ageMs >= LIFECYCLE_LOCK_STALE_MS) {
            return { exists: true, ageMs, freshness, ownerHostMatchesCurrent, ownerAlive: null, staleReason: 'age_exceeded', metadata };
        }
        if (ownerHostMatchesCurrent !== false && ageMs !== null && ageMs >= LIFECYCLE_LOCK_METADATA_GRACE_MS) {
            return { exists: true, ageMs, freshness, ownerHostMatchesCurrent, ownerAlive: false, staleReason: 'owner_dead', metadata };
        }
        return { exists: true, ageMs, freshness, ownerHostMatchesCurrent, ownerAlive: null, staleReason: null, metadata };
    }

    const ownerAlive = ownerHostMatchesCurrent === false ? null : isProcessLikelyAlive(metadata.pid);
    const staleReason = ownerAlive === false
        ? 'owner_dead'
        : (ownerHostMatchesCurrent === false && ageMs !== null && ageMs >= LIFECYCLE_LOCK_STALE_MS ? 'age_exceeded' : null);
    return {
        exists: true,
        ageMs,
        freshness,
        ownerHostMatchesCurrent,
        ownerAlive,
        staleReason,
        metadata
    };
}

export function lifecycleLockMetadataMatchesLockId(metadata: LifecycleOperationLockMetadata, lockId: string): boolean {
    return metadata.lock_id === lockId && metadata.pid !== null && metadata.hostname !== null && metadata.acquired_at_utc !== null;
}

export function lifecycleLockMetadataMatchesCandidate(
    before: LifecycleOperationLockMetadata,
    after: LifecycleOperationLockMetadata
): boolean {
    if (before.lock_id || after.lock_id) {
        return Boolean(before.lock_id && before.lock_id === after.lock_id);
    }
    return before.pid === after.pid
        && normalizeHostname(before.hostname) === normalizeHostname(after.hostname)
        && before.operation === after.operation
        && before.acquired_at_utc === after.acquired_at_utc
        && before.target_root === after.target_root;
}

function isForeignHostLifecycleStaleRecoveryEnabled(options: { allowForeignHostStaleRecovery?: unknown }): boolean {
    if (options.allowForeignHostStaleRecovery !== undefined) {
        return parseBooleanLike(options.allowForeignHostStaleRecovery);
    }
    return parseBooleanLike(process.env[FOREIGN_HOST_LIFECYCLE_STALE_RECOVERY_ENV] || '')
        || parseBooleanLike(process.env[FOREIGN_HOST_FILE_LOCK_STALE_RECOVERY_ENV] || '');
}

function isAgedForeignHostLock(inspection: LifecycleOperationLockInspection): boolean {
    return inspection.ownerHostMatchesCurrent === false && inspection.staleReason === 'age_exceeded';
}

/** An aged lock of another host is stale as well, but only an explicit opt-in allows its removal. */
export function isLifecycleLockReclaimable(
    inspection: LifecycleOperationLockInspection,
    options: { allowForeignHostStaleRecovery?: unknown }
): boolean {
    return inspection.staleReason !== null
        && (!isAgedForeignHostLock(inspection) || isForeignHostLifecycleStaleRecoveryEnabled(options));
}

export function formatLifecycleLockBusyMessage(
    lockPath: string,
    normalizedTarget: string,
    inspection: LifecycleOperationLockInspection
): string {
    const ownerPid = inspection.metadata.pid != null ? String(inspection.metadata.pid) : 'unknown';
    const ownerHost = redactHostnameValue(inspection.metadata.hostname) || 'unknown';
    const ownerOperation = inspection.metadata.operation || 'unknown';
    const redactedTarget = redactPath(normalizedTarget, normalizedTarget);
    const redactedLockPath = redactPath(lockPath, normalizedTarget);
    const heartbeatAge = inspection.freshness.heartbeatAgeMs !== null ? `${inspection.freshness.heartbeatAgeMs}ms` : 'unknown';
    const ownerFileAge = inspection.freshness.ownerFileAgeMs !== null ? `${inspection.freshness.ownerFileAgeMs}ms` : 'unknown';
    const lockDirAge = inspection.freshness.lockDirAgeMs !== null ? `${inspection.freshness.lockDirAgeMs}ms` : 'unknown';
    const foreignHostHint = isAgedForeignHostLock(inspection)
        ? ` Cross-host stale recovery is disabled by default; verify the remote owner is gone, then rerun with ${FOREIGN_HOST_LIFECYCLE_STALE_RECOVERY_ENV}=1 or ${FOREIGN_HOST_FILE_LOCK_STALE_RECOVERY_ENV}=1 to reclaim this aged lock.`
        : '';
    return (
        `Another lifecycle operation is already running for '${redactedTarget}' ` +
        `(operation='${ownerOperation}', pid=${ownerPid}, host=${ownerHost}, lock='${redactedLockPath}', freshness_source=${inspection.freshness.freshnessSource}, heartbeat_age_ms=${heartbeatAge}, owner_file_age_ms=${ownerFileAge}, lock_dir_age_ms=${lockDirAge}).` +
        foreignHostHint
    );
}
