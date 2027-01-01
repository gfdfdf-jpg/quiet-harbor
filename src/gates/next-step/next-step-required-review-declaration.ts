import { isPlainRecord } from '../../core/records';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../core/review-follow-up-task-closure-policy';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { getReviewCapabilities } from '../preflight/classify-change-config';
import {
    assertTaskRequiredReviewSelection,
    resolveTaskRequiredReviewDeclaration,
    TaskRequiredReviewSelectionError,
    TaskRequiredReviewUnavailableError
} from '../preflight/classify-change-task-required-reviews';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { attachClassifyChangeExecution } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedTask } from './next-step-navigated-task';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildPreflightRefreshInvocation, getCurrentRefreshCommandChangedFiles } from './next-step-workspace-scope';

/** Whether the reviews the task row requires can run and were selected by the current preflight. */
export interface RequiredReviewDeclarationState {
    error: string | null;
    laneUnavailable: boolean;
    selectionStale: boolean;
    /** A required lane is enabled now but was not when the task froze its review policy. */
    frozenConflict: string | null;
}

export function readRequiredReviewDeclaration(
    { repoRoot, taskId, taskMode, preflight }: NextStepResolutionContext,
    taskEntry: TaskQueueEntry | null
): RequiredReviewDeclarationState {
    const state: RequiredReviewDeclarationState = {
        error: null, laneUnavailable: false, selectionStale: false, frozenConflict: null
    };
    if (!taskEntry) {
        return state;
    }
    try {
        const declaration = resolveTaskRequiredReviewDeclaration({
            taskId,
            notes: taskEntry.notes,
            reviewCapabilities: getReviewCapabilities(repoRoot),
            confirmedReviewFollowUpTask: isConfirmedReviewFollowUpTaskSnapshot(taskMode?.profile_policy_snapshot)
        });
        const frozen = taskMode?.profile_policy_snapshot;
        const laneSelection = isPlainRecord(frozen) ? frozen.review_lane_selection : null;
        const capabilities = isPlainRecord(laneSelection) ? laneSelection.review_capabilities : null;
        const blocked = isPlainRecord(capabilities)
            ? declaration?.applied_reviews.filter(lane => capabilities[lane] !== true) ?? [] : [];
        if (blocked.length) state.frozenConflict = `Task-required review lanes ${blocked.join(', ')} are enabled `
            + 'in the live capabilities but unavailable in the review policy frozen at task-mode entry.';
        if (preflight) assertTaskRequiredReviewSelection(taskId, taskEntry.notes, preflight.required_reviews || {}, preflight);
    } catch (error: unknown) {
        state.error = error instanceof Error ? error.message : String(error);
        state.laneUnavailable = error instanceof TaskRequiredReviewUnavailableError;
        state.selectionStale = error instanceof TaskRequiredReviewSelectionError;
    }
    return state;
}

/** The operator's or navigator's repair of a required-review declaration this cycle cannot satisfy. */
export function buildTaskMetadataValidationRoute(
    context: NextStepResolutionContext,
    { requiredReviews: { error, laneUnavailable, selectionStale }, taskEntries, restartTaskIntent }: NavigatedTask,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): NextStepDecisionRoutePayload | null {
    if (!error) {
        return null;
    }
    const omittedLaneRefresh = selectionStale
        ? buildPreflightRefreshInvocation(context, { taskIntent: restartTaskIntent, taskQueueEntries: taskEntries },
            getCurrentRefreshCommandChangedFiles(context, workspaceSnapshotRequest, undefined)) : null;
    return {
        status: 'BLOCKED',
        // An omitted lane only needs a fresh classification; the declaration itself is the operator's.
        nextGate: omittedLaneRefresh ? 'classify-change' : 'task-metadata-validation',
        title: laneUnavailable
            ? 'Resolve the unavailable required review capability.'
            : selectionStale ? 'Recover the omitted required review lanes.'
            : 'Correct the TASK.md required-review declaration.',
        reason: laneUnavailable
            ? `${error} Ask the operator to either enable the named lane through the existing ` +
                '`review-capabilities enable` workflow (with its required live skill), or approve a change to the task\'s required reviews, then rerun next-step.'
            : selectionStale ? error :
            `${error} Correct the task notes to the exact form ` +
            '`Required reviews: lane, lane.` while preserving every required lane, then rerun the navigator before classify-change.',
        commands: omittedLaneRefresh
            ? [attachClassifyChangeExecution(buildCommand('Refresh preflight', omittedLaneRefresh.command), omittedLaneRefresh.arguments)] : []
    };
}
