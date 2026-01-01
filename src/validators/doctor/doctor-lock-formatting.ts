import type {
    CompletionGateFinalizationLockScanResult,
    ReviewArtifactLockCleanupResult,
    ReviewArtifactLockScanResult,
    TaskEventLockCleanupResult,
    TaskEventLockScanResult
} from './doctor-lock-health';

interface LockOwnerEvidence {
    age_ms: number | null;
    owner_pid: number | null;
    owner_alive: boolean | null;
    owner_hostname: string | null;
    owner_metadata_status: string;
    stale_reason: string | null;
}

function formatLockOwner(lock: LockOwnerEvidence): string {
    const ageText = lock.age_ms === null ? 'unknown' : `${lock.age_ms}ms`;
    const ownerPidText = lock.owner_pid === null ? 'unknown' : String(lock.owner_pid);
    const ownerAliveText = lock.owner_alive === null ? 'unknown' : (lock.owner_alive ? 'yes' : 'no');
    const ownerHostText = lock.owner_hostname || 'unknown';
    return ' age=' + ageText +
        ' owner_pid=' + ownerPidText +
        ' owner_alive=' + ownerAliveText +
        ' owner_host=' + ownerHostText +
        ' metadata=' + lock.owner_metadata_status +
        ' stale_reason=' + (lock.stale_reason || 'none');
}

export function pushLockCleanup(
    lines: string[],
    title: string,
    cleanup: TaskEventLockCleanupResult | ReviewArtifactLockCleanupResult
): void {
    lines.push(title);
    lines.push('  Mode: ' + (cleanup.dry_run ? 'DRY_RUN' : 'APPLY'));
    lines.push('  LockRoot: ' + cleanup.lock_root);
    lines.push('  StaleCandidates: ' + cleanup.removable_stale_locks.length);
    lines.push('  Removed: ' + cleanup.removed_locks.length);
    if (cleanup.retained_live_locks.length > 0) {
        lines.push('  LiveLocksRetained: ' + cleanup.retained_live_locks.join(', '));
    }
    if (cleanup.failed_locks.length > 0) {
        lines.push('  CleanupFailures: ' + cleanup.failed_locks.join(', '));
    }
    for (const warning of cleanup.warnings) {
        lines.push('  Warning: ' + warning);
    }
    lines.push('');
}

export function pushTaskEventLocks(lines: string[], lockHealth: TaskEventLockScanResult): void {
    lines.push('Task-Event Locks');
    lines.push('  Scope: ' + lockHealth.subsystem_scope_note);
    lines.push('  Role: protects writes to canonical task timelines and derived task-event indexes.');
    lines.push('  Summary: active=' + lockHealth.active_count + ', stale=' + lockHealth.stale_count);
    for (const lock of lockHealth.locks) {
        lines.push(
            '  ' + lock.lock_name + ': ' + lock.status +
            ' scope=' + lock.scope +
            (lock.task_id ? ' task=' + lock.task_id : '') +
            formatLockOwner(lock)
        );
        lines.push('    Fix: ' + lock.remediation);
    }
    lines.push('');
}

export function pushReviewArtifactLocks(lines: string[], scanResult: ReviewArtifactLockScanResult | undefined): void {
    const lockHealth: Omit<ReviewArtifactLockScanResult, 'lock_root'> = scanResult || {
        subsystem_scope_note: '',
        locks: [],
        active_count: 0,
        stale_count: 0
    };
    lines.push('Review Artifact Locks');
    lines.push('  Scope: ' + lockHealth.subsystem_scope_note);
    lines.push('  Summary: active=' + lockHealth.active_count + ', stale=' + lockHealth.stale_count);
    for (const lock of lockHealth.locks) {
        lines.push(
            '  ' + lock.lock_name + ': ' + lock.status +
            (lock.task_id ? ' task=' + lock.task_id : '') +
            (lock.artifact_type ? ' artifact=' + lock.artifact_type : '') +
            formatLockOwner(lock)
        );
        lines.push('    Fix: ' + lock.remediation);
    }
    lines.push('');
}

export function pushCompletionFinalizationLocks(lines: string[], lockHealth: CompletionGateFinalizationLockScanResult): void {
    lines.push('Completion Finalization Locks');
    lines.push('  Scope: ' + lockHealth.subsystem_scope_note);
    lines.push(
        '  AcquisitionPolicy: timeout=' + lockHealth.acquisition_policy.timeout_ms +
        'ms, retry=' + lockHealth.acquisition_policy.retry_ms +
        'ms, stale_after=' + lockHealth.acquisition_policy.stale_after_ms + 'ms'
    );
    lines.push('  Summary: active=' + lockHealth.active_count + ', stale=' + lockHealth.stale_count);
    lines.push('  Cleanup: doctor --cleanup-stale-locks does not remove completion finalization locks automatically.');
    for (const lock of lockHealth.locks) {
        lines.push(
            '  ' + lock.lock_name + ': ' + (lock.stale ? 'STALE' : 'ACTIVE') +
            ' task=' + lock.task_id +
            formatLockOwner(lock)
        );
        lines.push('    Fix: ' + lock.remediation);
    }
    lines.push('');
}
