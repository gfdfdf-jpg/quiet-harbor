import type { FinalizationLockInspection } from '../locks/finalization-lock';
import { toPosix } from '../shared/helpers';
import type { PointInTimeSnapshot } from './task-audit-summary-types';

export function describeFinalizationInFlight(
    lock: FinalizationLockInspection,
    message: string,
    recommendedAction: string
): PointInTimeSnapshot {
    return {
        status: 'FINALIZATION_IN_FLIGHT',
        gate: 'completion-gate',
        message,
        recommended_action: recommendedAction,
        lock_path: toPosix(lock.lock_path),
        owner_pid: lock.owner_pid,
        owner_hostname: lock.owner_hostname,
        owner_created_at_utc: lock.owner_created_at_utc,
        owner_alive: lock.owner_alive,
        owner_metadata_status: lock.owner_metadata_status,
        stale_reason: lock.stale_reason,
        subsystem_scope_note: lock.subsystem_scope_note,
        acquisition_policy: lock.acquisition_policy
    };
}

export function buildPointInTimeSnapshot(lock: FinalizationLockInspection | null): PointInTimeSnapshot {
    if (!lock || !(lock.active || lock.stale)) {
        return {
            status: 'STABLE',
            gate: null,
            message: null,
            recommended_action: null,
            lock_path: null,
            owner_pid: null,
            owner_hostname: null,
            owner_created_at_utc: null,
            owner_alive: null,
            owner_metadata_status: null,
            stale_reason: null,
            subsystem_scope_note: null,
            acquisition_policy: null
        };
    }
    const ownerPidText = lock.owner_pid === null ? 'unknown' : String(lock.owner_pid);
    const ownerHostText = lock.owner_hostname || 'unknown';
    return describeFinalizationInFlight(
        lock,
        lock.active
            ? `Completion gate finalization is currently in flight under PID ${ownerPidText} on ${ownerHostText}, so this audit summary is a point-in-time snapshot and may still reflect an older completion result.`
            : `Completion finalization lock is stale (${lock.stale_reason || 'unknown reason'}, metadata=${lock.owner_metadata_status}) for PID ${ownerPidText} on ${ownerHostText}, so this audit summary is treated as a point-in-time snapshot and may still reflect an older completion result.`,
        lock.active
            ? `Re-run task-audit-summary sequentially after completion-gate finishes. ${lock.remediation}`
            : lock.remediation
    );
}
