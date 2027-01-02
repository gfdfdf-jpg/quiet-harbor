import { taskIdsEqualCaseInsensitive } from '../../core/task-ids';
import { isTaskHistoryLedgerVerifiedPass } from '../../gate-runtime/task-history-ledger';
import { loadRuntimeRetentionPolicy, readBatchTaskHealth } from '../runtime-policy/runtime-retention-policy';
import { findActiveTaskIdMatch } from './cleanup-active-tasks';
import type { RuntimeRetentionCandidateSelection, RuntimeRetentionSelectionOptions } from './cleanup-runtime-retention';

export function buildRuntimeRetentionSelectionOptions(
    bundleRoot: string,
    now: Date,
    taskLimit: number | undefined,
    overrides: Omit<RuntimeRetentionSelectionOptions, 'maxEligibleTasks' | 'now'> | undefined
): RuntimeRetentionSelectionOptions {
    const policy = loadRuntimeRetentionPolicy(bundleRoot);
    if (overrides) {
        return {
            maxEligibleTasks: taskLimit,
            eligibleOlderThanDays: overrides.eligibleOlderThanDays,
            keepLatestTasks: overrides.keepLatestTasks,
            now
        };
    }

    return {
        maxEligibleTasks: taskLimit,
        eligibleOlderThanDays: policy.dailyMaintenance.eligibleOlderThanDays,
        keepLatestTasks: policy.dailyMaintenance.keepLatestTasks,
        now
    };
}

/**
 * A stale runtime-active task that the fully read queue no longer names was removed from TASK.md without closing,
 * so regular batch cleanup releases it like a problematic task; explicitly protected IDs stay active.
 */
export function selectReleasedUnqueuedTasks(
    unqueuedStaleRuntimeTaskIds: readonly string[],
    explicitTaskIds: readonly string[]
): string[] {
    return unqueuedStaleRuntimeTaskIds.filter(taskId =>
        !explicitTaskIds.some(explicitTaskId => taskIdsEqualCaseInsensitive(explicitTaskId, taskId)));
}

export function selectPurgeableBatchTasks(
    targetRoot: string,
    bundleRoot: string,
    matchedTaskIds: readonly string[],
    activeTaskIds: ReadonlySet<string>,
    releasedUnqueuedTaskIds: readonly string[],
    wipOnlyTaskIds: ReadonlySet<string>,
    includeProblematicTasks: boolean
): { selectedTaskIds: string[]; activeTaskSkips: string[] } {
    const health = readBatchTaskHealth(targetRoot, bundleRoot, matchedTaskIds);
    const activeTaskSkips: string[] = [];
    const selectedTaskIds: string[] = [];
    for (const taskId of matchedTaskIds) {
        const activeTaskIdMatch = findActiveTaskIdMatch(activeTaskIds, taskId);
        if (activeTaskIdMatch) {
            activeTaskSkips.push(activeTaskIdMatch);
            continue;
        }
        const task = health.get(taskId);
        if (task?.has_open_follow_up) {
            activeTaskSkips.push(taskId);
            continue;
        }
        if (!includeProblematicTasks && !releasedUnqueuedTaskIds.includes(taskId) && !wipOnlyTaskIds.has(taskId)
            && (task?.health_state !== 'healthy_done' || !isTaskHistoryLedgerVerifiedPass(bundleRoot, taskId))) continue;
        selectedTaskIds.push(taskId);
    }
    return { selectedTaskIds, activeTaskSkips };
}

export function selectGcReviewTaskScopes(
    retention: Pick<RuntimeRetentionCandidateSelection, 'preview' | 'selectedTaskIds'>,
    activeTaskIds: ReadonlySet<string>,
    preserveDetailedEvidence: boolean
): { protectedTaskIds: Set<string>; forensicCompressionTaskIds: Set<string> } {
    const protectedTaskIds = new Set(activeTaskIds);
    const forensicCompressionTaskIds = new Set<string>();
    for (const task of retention.preview.tasks) {
        const selectedByBoundedMaintenance = retention.selectedTaskIds.has(task.task_id);
        const compactableHealthyDone = task.health_state === 'healthy_done'
            && task.retention_tier === 'compact_ledger_candidate'
            && task.ledger_status === 'VERIFIED'
            && task.eligible_now;
        const compressableForensic = task.retention_tier === 'compressed_forensic_candidate'
            && task.eligible_now;
        if (compressableForensic && selectedByBoundedMaintenance && !preserveDetailedEvidence) {
            forensicCompressionTaskIds.add(task.task_id);
        }
        if (!(compactableHealthyDone && selectedByBoundedMaintenance)) {
            protectedTaskIds.add(task.task_id);
        }
    }
    return { protectedTaskIds, forensicCompressionTaskIds };
}
