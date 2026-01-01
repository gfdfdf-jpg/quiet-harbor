import * as path from 'node:path';
import { isTaskQueueDoneStatus } from '../../../../core/active-task-state';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../../../core/task-queue-read';
import { withFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import { reconcileTimelineSummaryForTask } from '../../../../gate-runtime/timeline-summary';
import {
    extractExplicitLinkedChildTaskIds,
    isDecomposedParentTask,
    resolveDecomposedParentCompletionState
} from '../../../../gates/next-step/next-step-task-queue';
import {
    getDecomposedParentTransitionError,
    transitionDecomposedParentsToDone,
    type DecomposedParentBatchStatusSyncResult
} from '../../../../gates/next-step/next-step-task-queue-transitions';
import { isCompletedReviewFollowUpBridge } from '../../../../gates/parent-audit/parent-audit-contract';
import { isParentAuditFollowUp } from '../../../../gates/parent-audit/parent-audit-follow-up';
import { inspectParentAutoClose } from '../../../../gates/parent-audit/parent-audit-state';
import { restoreTaskQueueStatusAfterFailedCloseout } from '../task/task-queue-sync';
import { rollbackAggregateTaskEntriesForTaskIdsUnsafe } from './completion-event-rollback';
import { captureFileSnapshot, restoreFileSnapshot, type FileSnapshot } from './completion-file-snapshots';

interface DecomposedParentAutoCloseOutcome {
    root_task_id: string;
    outcome: DecomposedParentBatchStatusSyncResult['outcome'];
    updated_task_ids: string[];
    error_message: string | null;
}

export interface DecomposedParentAutoCloseResult {
    attempted_parent_task_ids: string[];
    updated_task_ids: string[];
    outcomes: DecomposedParentAutoCloseOutcome[];
}

interface DecomposedParentAutoCloseRollbackState {
    aggregateSnapshot: FileSnapshot;
    timelineSnapshotsByTaskId: Map<string, FileSnapshot>;
    /** Rows of the parents this closeout has already set to DONE; a failing transition restores its own rows. */
    previousStatusesByClosedTaskId: Map<string, string>;
}

export function buildEmptyDecomposedParentAutoCloseResult(): DecomposedParentAutoCloseResult {
    return {
        attempted_parent_task_ids: [],
        updated_task_ids: [],
        outcomes: []
    };
}

function appendUniqueTaskIds(target: string[], taskIds: readonly string[]): void {
    for (const taskId of taskIds) {
        if (!target.includes(taskId)) {
            target.push(taskId);
        }
    }
}

function createDecomposedParentAutoCloseRollbackState(eventsRoot: string): DecomposedParentAutoCloseRollbackState {
    return {
        aggregateSnapshot: captureFileSnapshot(path.join(eventsRoot, 'all-tasks.jsonl')),
        timelineSnapshotsByTaskId: new Map<string, FileSnapshot>(),
        previousStatusesByClosedTaskId: new Map<string, string>()
    };
}

function captureDecomposedParentAutoCloseTimelineSnapshots(params: {
    eventsRoot: string;
    rollbackState: DecomposedParentAutoCloseRollbackState;
    taskIds: readonly string[];
}): void {
    for (const taskId of params.taskIds) {
        if (params.rollbackState.timelineSnapshotsByTaskId.has(taskId)) {
            continue;
        }
        params.rollbackState.timelineSnapshotsByTaskId.set(
            taskId,
            captureFileSnapshot(path.join(params.eventsRoot, `${taskId}.jsonl`))
        );
    }
}

function rollbackDecomposedParentAutoCloseArtifacts(params: {
    repoRoot: string;
    eventsRoot: string;
    rollbackState: DecomposedParentAutoCloseRollbackState;
}): string[] {
    const rollbackErrors: string[] = [];
    const taskIds = [...params.rollbackState.timelineSnapshotsByTaskId.keys()];
    for (const [taskId, snapshot] of params.rollbackState.timelineSnapshotsByTaskId.entries()) {
        const taskLockPath = path.join(params.eventsRoot, `.${taskId}.lock`);
        try {
            withFilesystemLock(taskLockPath, {}, () => {
                restoreFileSnapshot(snapshot);
                reconcileTimelineSummaryForTask(params.eventsRoot, taskId);
            });
        } catch (rollbackError: unknown) {
            rollbackErrors.push(
                `${taskId} task-event rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
            );
        }
    }
    const aggregateLockPath = path.join(params.eventsRoot, '.all-tasks.lock');
    try {
        withFilesystemLock(aggregateLockPath, {}, () => {
            rollbackAggregateTaskEntriesForTaskIdsUnsafe({
                taskIds,
                aggregateSnapshot: params.rollbackState.aggregateSnapshot
            });
        });
    } catch (rollbackError: unknown) {
        rollbackErrors.push(
            `parent aggregate rollback failed: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`
        );
    }
    for (const [taskId, previousStatus] of params.rollbackState.previousStatusesByClosedTaskId) {
        rollbackErrors.push(...restoreTaskQueueStatusAfterFailedCloseout(params.repoRoot, taskId, previousStatus));
    }
    return rollbackErrors;
}

function resolveParentTaskIdsLinkedToCompletedTasks(params: {
    repoRoot: string;
    taskEntries: Map<string, TaskQueueEntry>;
    completedTaskIds: Set<string>;
    settledParentTaskIds: Set<string>;
}): string[] {
    let expandedDoneBridge = true;
    while (expandedDoneBridge) {
        expandedDoneBridge = false;
        for (const entry of params.taskEntries.values()) {
            if (!isTaskQueueDoneStatus(entry.status) || params.completedTaskIds.has(entry.taskId)) {
                continue;
            }
            const childTaskIds = extractExplicitLinkedChildTaskIds(
                entry.notes,
                params.taskEntries.keys(),
                entry.taskId
            );
            if (childTaskIds.some((childTaskId) => params.completedTaskIds.has(childTaskId))) {
                params.completedTaskIds.add(entry.taskId);
                expandedDoneBridge = true;
            }
        }
    }

    const linkedParentTaskIds: string[] = [];
    for (const entry of params.taskEntries.values()) {
        if (!isDecomposedParentTask(entry) || params.settledParentTaskIds.has(entry.taskId)) {
            continue;
        }
        const childTaskIds = extractExplicitLinkedChildTaskIds(entry.notes, params.taskEntries.keys(), entry.taskId);
        if (childTaskIds.some((childTaskId) => params.completedTaskIds.has(childTaskId))
            || [...params.completedTaskIds].some(childId => childId !== entry.taskId
                && childId.replace(/-F[1-9][0-9]*$/u, '') === entry.taskId
                && isParentAuditFollowUp(params.repoRoot, childId))) {
            linkedParentTaskIds.push(entry.taskId);
        }
    }
    return linkedParentTaskIds;
}

function assertSuccessfulDecomposedParentAutoCloseOutcome(syncResult: DecomposedParentBatchStatusSyncResult): void {
    if (syncResult.outcome === 'updated' || syncResult.outcome === 'already_synced') {
        return;
    }
    throw new Error(
        `decomposed parent auto-close failed for ${syncResult.root_task_id}: `
        + `${syncResult.error_message || syncResult.outcome}`,
        { cause: getDecomposedParentTransitionError(syncResult) }
    );
}

/** Null while a linked child is still open or the parent audit has not accepted the children. */
function closeParentWhenReady(params: {
    repoRoot: string;
    eventsRoot: string;
    parentTaskId: string;
    taskEntries: Map<string, TaskQueueEntry>;
    nativeAutoClose: { finalizingChildId: string };
    rollbackState: DecomposedParentAutoCloseRollbackState;
}): DecomposedParentBatchStatusSyncResult | null {
    const { repoRoot, eventsRoot, parentTaskId, taskEntries, nativeAutoClose, rollbackState } = params;
    const completionState = resolveDecomposedParentCompletionState(
        taskEntries,
        parentTaskId,
        new Set<string>(),
        extractExplicitLinkedChildTaskIds
    );
    if (
        !completionState.hasLinkedChildren
        || completionState.missingChildTaskIds.length > 0
        || !completionState.complete
    ) {
        return null;
    }
    const taskIds = [...new Set([...completionState.completedDecomposedTaskIds, parentTaskId])];
    const parentAcceptancePending = !isCompletedReviewFollowUpBridge(repoRoot, taskEntries.get(parentTaskId), taskEntries)
        && !inspectParentAutoClose(repoRoot, parentTaskId, nativeAutoClose).ready;
    if (parentAcceptancePending) return null;
    captureDecomposedParentAutoCloseTimelineSnapshots({ eventsRoot, rollbackState, taskIds });
    const syncResult = transitionDecomposedParentsToDone({ repoRoot, eventsRoot, rootTaskId: parentTaskId, taskIds, nativeAutoClose });
    if (syncResult.outcome === 'updated') {
        for (const taskId of syncResult.updated_task_ids) {
            rollbackState.previousStatusesByClosedTaskId.set(taskId, syncResult.previous_statuses[taskId] || 'DECOMPOSED');
        }
    }
    return syncResult;
}

export function closeEligibleDecomposedParentsLinkedToCompletedTask(params: {
    repoRoot: string;
    eventsRoot: string;
    completedTaskId: string;
}): DecomposedParentAutoCloseResult {
    const result = buildEmptyDecomposedParentAutoCloseResult();
    const rollbackState = createDecomposedParentAutoCloseRollbackState(params.eventsRoot);
    const completedTaskIds = new Set<string>([params.completedTaskId]);
    // Prefer native child closeouts, while letting the registered parent's existing SOURCE path qualify independently.
    const nativeAutoClose = { finalizingChildId: params.completedTaskId };
    const settledParentTaskIds = new Set<string>();
    let remainingPasses = Number.POSITIVE_INFINITY;

    try {
        while (remainingPasses > 0) {
            const taskEntries = readTaskQueueEntries(params.repoRoot, { missingFile: 'throw' });
            if (remainingPasses === Number.POSITIVE_INFINITY) {
                remainingPasses = Math.max(taskEntries.size + 1, 1);
            }
            remainingPasses -= 1;
            const linkedParentTaskIds = resolveParentTaskIdsLinkedToCompletedTasks({
                repoRoot: params.repoRoot,
                taskEntries,
                completedTaskIds,
                settledParentTaskIds
            });
            if (linkedParentTaskIds.length === 0) {
                break;
            }

            let updatedInPass = false;
            for (const parentTaskId of linkedParentTaskIds) {
                appendUniqueTaskIds(result.attempted_parent_task_ids, [parentTaskId]);
                const syncResult = closeParentWhenReady({
                    repoRoot: params.repoRoot,
                    eventsRoot: params.eventsRoot,
                    parentTaskId,
                    taskEntries,
                    nativeAutoClose,
                    rollbackState
                });
                if (!syncResult) continue;
                result.outcomes.push({
                    root_task_id: parentTaskId,
                    outcome: syncResult.outcome,
                    updated_task_ids: syncResult.updated_task_ids,
                    error_message: syncResult.error_message
                });
                assertSuccessfulDecomposedParentAutoCloseOutcome(syncResult);
                settledParentTaskIds.add(parentTaskId);
                if (syncResult.updated_task_ids.length > 0) {
                    appendUniqueTaskIds(result.updated_task_ids, syncResult.updated_task_ids);
                    syncResult.updated_task_ids.forEach((updatedTaskId) => completedTaskIds.add(updatedTaskId));
                    updatedInPass = true;
                }
            }
            if (!updatedInPass) {
                break;
            }
        }

        if (remainingPasses <= 0) {
            throw new Error('decomposed parent auto-close exceeded the task queue graph traversal limit');
        }

        return result;
    } catch (error: unknown) {
        const rollbackErrors = rollbackDecomposedParentAutoCloseArtifacts({ ...params, rollbackState });
        if (rollbackErrors.length > 0) {
            throw new Error(
                `${error instanceof Error ? error.message : String(error)} `
                + `Parent auto-close rollback failed: ${rollbackErrors.join(' | ')}`,
                { cause: error }
            );
        }
        throw error;
    }
}
