import {
    GROUPED_COMPLETION_QUEUE_STATUS, GROUPED_PUBLICATION_AUTHORIZED_EVENT,
    readFreshGroupedCompletion, type GroupedCompletionEvidence
} from '../../../../gates/completion/grouped-completion-evidence';
import { appendMandatoryTaskEventAsync } from '../../../../gate-runtime/task-events';
import * as path from 'node:path';
import { cleanupCompactAtTaskBoundary } from '../../../../core/compact/lifecycle';
import { cleanupTaskValidationOutput } from '../../../../core/validation-output-retention';
import { removeTaskReviewerInputCopies } from '../../../../gates/review/review-prompt-artifact';
import { removeTaskReviewCopies } from '../../../../gates/review/review-copy-cleanup';
import {
    emitMandatoryCompletionGateEventAsync,
    emitMandatoryStatusChangedEventAsync
} from '../../../../gate-runtime/lifecycle-events';
import { joinOrchestratorPath } from '../../../../gates/shared/helpers';
import { buildTaskAuditSummary } from '../../../../gates/task-audit/task-audit-summary';
import { runFinalCloseoutMaintenance } from '../../../../gates/task-audit/task-audit-summary-closeout-sync';
import {
    readTaskQueueStatus,
    syncTaskQueueStatusDetailed,
    type TaskQueueStatusSyncResult
} from '../task/task-queue-sync';
import { buildCloseoutFailure, type CloseoutRecoveryEventSignature } from '../../../../gates/completion/completion-linkage-recovery';
import { readCloseoutState, resolveCloseoutTarget, type CloseoutState, type CloseoutTarget } from './completion-closeout-state';
import { materializeFinalCloseoutArtifactsForCompletionGate } from './completion-closeout-artifacts';
import { prepareTaskEventAppendRollback } from './completion-event-rollback';
import {
    buildFinalizationFailure,
    captureFinalizationSnapshots,
    resolveAllowedRollbackEventSequences,
    rollbackFailedFinalization,
    rollbackRefusedQueueSync,
    type FinalizationProgress
} from './completion-finalization-rollback';
import {
    advanceGroupedQueueToDone,
    isGroupedReportCommitted,
    publishGroupedFinalCloseout,
    recordGroupedDoneStatus,
    type GroupedCloseout
} from './completion-grouped-closeout';
import {
    buildEmptyDecomposedParentAutoCloseResult,
    closeEligibleDecomposedParentsLinkedToCompletedTask,
    type DecomposedParentAutoCloseResult
} from './completion-parent-auto-close';

export { prepareTaskEventAppendRollback };

interface CompletionEventDetails {
    status: unknown;
    outcome: unknown;
    preflight_path: unknown;
    timeline_path: unknown;
    violations: unknown;
    /** The state this task leaves its files in; a task still running then knows whose change it sees. */
    finished_files?: Record<string, string | null>;
    grouped_completion_evidence?: GroupedCompletionEvidence;
}

export interface CompletionFinalizationResult {
    completion_event_recorded: boolean;
    status_event_recorded: boolean;
    queue_status_before: string | null;
    queue_status_after: string | null;
    latest_timeline_status: string | null;
    task_queue_sync: TaskQueueStatusSyncResult;
    decomposed_parent_status_sync: DecomposedParentAutoCloseResult;
}

export interface ReconcileSuccessfulCompletionFinalizationOptions {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    completionEventDetails: CompletionEventDetails;
    previousStatusHint?: string;
    groupedCompletionEventSha256?: string;
    assertRecoveryBindings?: (expectedEvents: readonly CloseoutRecoveryEventSignature[]) => void;
}

function isSuccessfulTaskQueueSync(syncResult: TaskQueueStatusSyncResult): boolean {
    return syncResult.outcome === 'updated' || syncResult.outcome === 'already_synced';
}

function resolveDoneTransitionPreviousStatus(
    queueStatusBefore: string | null,
    latestStatus: string | null,
    previousStatusHint?: string
): string {
    if (queueStatusBefore && queueStatusBefore !== 'DONE') {
        return queueStatusBefore;
    }
    if (latestStatus && latestStatus !== 'DONE') {
        return latestStatus;
    }
    const normalizedHint = String(previousStatusHint || 'IN_REVIEW').trim().toUpperCase();
    return normalizedHint || 'IN_REVIEW';
}

/**
 * Review launch evidence and validation scratch survive any mandatory rollback. Only after
 * the child and parent transactions succeed may earlier failed attempts be removed.
 */
function cleanUpAfterCloseout(target: CloseoutTarget, updatedParentTaskIds: readonly string[]): void {
    const { repoRoot, taskId } = target;
    try {
        runFinalCloseoutMaintenance({ repoRoot, bundleRoot: target.orchestratorRoot, taskId });
    } catch (error: unknown) {
        console.warn(`Final closeout cleanup pending: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
        // The task is closed: its disposable reviewer-input copies are no longer needed. Other tasks keep theirs.
        removeTaskReviewerInputCopies({ repoRoot, taskId });
        removeTaskReviewCopies({ repoRoot, taskId });
    } catch (error: unknown) {
        console.warn(`Reviewer input copy cleanup pending: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const note of cleanupTaskValidationOutput(repoRoot, new Set([
        taskId, ...updatedParentTaskIds
    ]))) console.warn(note);
}

/** Called under the completion-finalization lock for the first check and for resumed validation. */
export async function authorizeGroupedFollowUpPublication(
    repoRoot: string, taskId: string, verifyRecovery?: () => void
): Promise<void> {
    const candidate = readFreshGroupedCompletion(repoRoot, taskId, { allowPendingAuthorization: true });
    if (!candidate) throw new Error('Grouped completion evidence changed before the PASS could be authenticated.');
    if (candidate.authorized) return;
    if (candidate.recoveryVerificationRequired && !verifyRecovery) {
        throw new Error('Interrupted grouped completion requires its original closeout recovery verification. Restart the coherent task cycle.');
    }
    const checkCurrent = () => {
        if (readFreshGroupedCompletion(repoRoot, taskId, { allowPendingAuthorization: true })?.eventSha256 !== candidate.eventSha256
            || readTaskQueueStatus(repoRoot, taskId) !== GROUPED_COMPLETION_QUEUE_STATUS) {
            throw new Error('Grouped completion evidence or its IN_REVIEW queue state changed before publication authorization.');
        }
    };
    checkCurrent();
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const summary = buildTaskAuditSummary({ repoRoot, taskId, eventsRoot,
        reviewsRoot: joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews')), ignoreActiveCompletionFinalizationLock: true });
    verifyRecovery?.();
    if (summary.status !== 'PASS' && !(summary.blockers.length === 1
        && summary.blockers[0].gate === 'materialize-review-follow-up-tasks')) {
        throw buildCloseoutFailure('Completion audit failed before grouped publication: ' + summary.final_report_contract.blocker, summary);
    }
    await appendMandatoryTaskEventAsync(joinOrchestratorPath(repoRoot, ''), taskId, GROUPED_PUBLICATION_AUTHORIZED_EVENT, 'PASS',
        'Canonical prepublication audit passed for grouped review follow-up.', {
            task_id: taskId, completion_event_sha256: candidate.eventSha256,
            queue_status_before: GROUPED_COMPLETION_QUEUE_STATUS
        }, { actor: 'gate', validateBeforeCanonicalAppend: checkCurrent });
}

/** Record a provisional PASS for the audit, then authorize publication after all checks pass. */
export async function recordCompletionBeforeGroupedPublication(options: ReconcileSuccessfulCompletionFinalizationOptions): Promise<void> {
    const { repoRoot, taskId, completionEventDetails } = options;
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    const details = { ...completionEventDetails, grouped_follow_up_closeout: true,
        grouped_recovery_verification_required: Boolean(options.assertRecoveryBindings) };
    const append = prepareTaskEventAppendRollback(eventsRoot, taskId, 'COMPLETION_GATE_PASSED', details);
    try {
        await emitMandatoryCompletionGateEventAsync(joinOrchestratorPath(repoRoot, ''), taskId, true, details);
        await authorizeGroupedFollowUpPublication(repoRoot, taskId,
            options.assertRecoveryBindings ? () => options.assertRecoveryBindings?.([append.signature]) : undefined);
    } catch (error) {
        if (readFreshGroupedCompletion(repoRoot, taskId)) return;
        append.restore();
        throw error;
    }
}

/** Appends what the timeline of this cycle still lacks and notes each append for a possible rollback. */
async function recordMissingCloseoutEvents(
    target: CloseoutTarget,
    before: CloseoutState,
    progress: FinalizationProgress,
    previousStatus: string,
    groupedCloseout: GroupedCloseout | null,
    completionEventDetails: CompletionEventDetails
): Promise<void> {
    if (!before.statusDoneRecorded) {
        progress.step = 'STATUS_CHANGED';
        if (groupedCloseout) {
            recordGroupedDoneStatus(target, groupedCloseout);
        } else {
            await emitMandatoryStatusChangedEventAsync(target.orchestratorRoot, target.taskId, previousStatus, 'DONE');
        }
        progress.statusEventRecorded = true;
    }
    if (!before.completionPassRecorded) {
        progress.step = 'COMPLETION_GATE_PASSED';
        await emitMandatoryCompletionGateEventAsync(target.orchestratorRoot, target.taskId, true, completionEventDetails);
        progress.completionEventRecorded = true;
    }
}

export async function reconcileSuccessfulCompletionFinalizationAsync(
    options: ReconcileSuccessfulCompletionFinalizationOptions
): Promise<CompletionFinalizationResult> {
    const target = resolveCloseoutTarget(options.repoRoot, options.taskId);
    const { repoRoot, taskId } = target;
    const snapshots = captureFinalizationSnapshots(target);
    const before = readCloseoutState(target);
    const groupedCompletion = options.groupedCompletionEventSha256;
    const previousStatusForDoneTransition = groupedCompletion
        ? GROUPED_COMPLETION_QUEUE_STATUS
        : resolveDoneTransitionPreviousStatus(before.queueStatus, before.latestTimelineStatus, options.previousStatusHint);

    const { syncResult, groupedCloseout } = groupedCompletion
        ? advanceGroupedQueueToDone(target, groupedCompletion, before, snapshots.closeoutArtifacts)
        : { syncResult: syncTaskQueueStatusDetailed(repoRoot, taskId, 'DONE'), groupedCloseout: null };
    if (!isSuccessfulTaskQueueSync(syncResult)) {
        throw rollbackRefusedQueueSync(target, options.preflightPath, snapshots, Boolean(groupedCompletion), syncResult);
    }

    const progress: FinalizationProgress = { step: null, statusEventRecorded: false, completionEventRecorded: false };
    const allowedRollbackEventSequences = () => resolveAllowedRollbackEventSequences(
        progress, before, previousStatusForDoneTransition, options.completionEventDetails);
    let decomposedParentStatusSync = buildEmptyDecomposedParentAutoCloseResult();

    try {
        await recordMissingCloseoutEvents(target, before, progress,
            previousStatusForDoneTransition, groupedCloseout, options.completionEventDetails);
        // Recovery must check after the last await, before closeout removes review scratch.
        if (options.assertRecoveryBindings) {
            progress.step = 'COMPACT_CLEANUP';
            await cleanupCompactAtTaskBoundary(repoRoot, taskId, { validationOutput: false });
        }
        progress.step = 'FINAL_CLOSEOUT';
        if (groupedCloseout) {
            publishGroupedFinalCloseout(target, groupedCloseout.eventSha256);
        } else {
            materializeFinalCloseoutArtifactsForCompletionGate(target, {
                assertRecoveryBindings: () => options.assertRecoveryBindings?.(allowedRollbackEventSequences()[0])
            });
        }
        // Ephemeral output is not gate evidence. Delete before parent auto-close,
        // whose transaction owns its own rollback and must remain the last step.
        if (!options.assertRecoveryBindings) {
            progress.step = 'COMPACT_CLEANUP';
            await cleanupCompactAtTaskBoundary(repoRoot, taskId, { validationOutput: false });
        }
        progress.step = 'DECOMPOSED_PARENT_AUTO_CLOSE';
        decomposedParentStatusSync = closeEligibleDecomposedParentsLinkedToCompletedTask({
            repoRoot,
            eventsRoot: target.taskEventsRoot,
            completedTaskId: taskId
        });
    } catch (error: unknown) {
        if (groupedCompletion && isGroupedReportCommitted(target, groupedCompletion)) {
            const reason = error instanceof Error ? error.message : String(error);
            throw new Error('Grouped report and DONE are committed. Retry task-audit-summary to reconcile the ledger and maintenance. ' + reason,
                { cause: error });
        }
        const rollbackErrors = rollbackFailedFinalization(target, snapshots, allowedRollbackEventSequences(),
            Boolean(groupedCompletion), before.statusDoneRecorded, syncResult);
        throw buildFinalizationFailure(target, options.preflightPath, progress.step, error, rollbackErrors, syncResult);
    }

    cleanUpAfterCloseout(target, decomposedParentStatusSync.updated_task_ids);

    return {
        completion_event_recorded: progress.completionEventRecorded,
        status_event_recorded: progress.statusEventRecorded,
        queue_status_before: before.queueStatus,
        queue_status_after: readTaskQueueStatus(repoRoot, taskId),
        latest_timeline_status: before.statusDoneRecorded || progress.statusEventRecorded ? 'DONE' : before.latestTimelineStatus,
        task_queue_sync: syncResult,
        decomposed_parent_status_sync: decomposedParentStatusSync
    };
}
