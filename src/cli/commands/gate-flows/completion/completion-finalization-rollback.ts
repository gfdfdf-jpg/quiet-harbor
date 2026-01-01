import * as path from 'node:path';
import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleName
} from '../../../../core/constants';
import { resolveTaskHistoryLedgerPath } from '../../../../gate-runtime/task-history-ledger';
import { CloseoutLinkageFailure } from '../../../../gates/completion/completion-linkage-recovery';
import { quotePowerShellCliValue } from '../../../../gates/completion/completion-reporting';
import { GROUPED_COMPLETION_QUEUE_STATUS } from '../../../../gates/completion/grouped-completion-evidence';
import { readGroupedCompletionForCloseout } from '../../../../gates/review/review-follow-up-lineage';
import {
    isOrchestratorSourceCheckout,
    joinOrchestratorPath
} from '../../../../gates/shared/helpers';
import {
    getTaskQueueStatusSyncError,
    restoreTaskQueueStatusAfterFailedCloseout,
    type TaskQueueStatusSyncResult
} from '../task/task-queue-sync';
import { readCloseoutState, type CloseoutState, type CloseoutTarget } from './completion-closeout-state';
import {
    buildRollbackEventSignature,
    rollbackTaskEventArtifacts,
    type RollbackEventSignature
} from './completion-event-rollback';
import { captureFileSnapshot, restoreSnapshots, type FileSnapshot } from './completion-file-snapshots';

type CompletionFinalizationStep =
    | 'COMPACT_CLEANUP'
    | 'STATUS_CHANGED'
    | 'COMPLETION_GATE_PASSED'
    | 'FINAL_CLOSEOUT'
    | 'DECOMPOSED_PARENT_AUTO_CLOSE';

/** How far this run got: it decides which appended events a rollback may remove. */
export interface FinalizationProgress {
    step: CompletionFinalizationStep | null;
    statusEventRecorded: boolean;
    completionEventRecorded: boolean;
}

export interface FinalizationSnapshots {
    taskQueue: FileSnapshot;
    timeline: FileSnapshot;
    aggregate: FileSnapshot;
    closeoutArtifacts: FileSnapshot[];
}

/** The fields that identify the completion event this run appended. */
interface CompletionEventIdentity {
    status: unknown;
    outcome: unknown;
    preflight_path: unknown;
    timeline_path: unknown;
}

export function captureFinalizationSnapshots(target: CloseoutTarget): FinalizationSnapshots {
    const { taskId, reviewsRoot } = target;
    return {
        taskQueue: captureFileSnapshot(target.taskPath),
        timeline: captureFileSnapshot(target.timelinePath),
        aggregate: captureFileSnapshot(path.join(target.taskEventsRoot, 'all-tasks.jsonl')),
        closeoutArtifacts: [
            path.join(reviewsRoot, `${taskId}-final-closeout.json`),
            path.join(reviewsRoot, `${taskId}-final-closeout.md`),
            path.join(reviewsRoot, `${taskId}-final-user-report.md`),
            resolveTaskHistoryLedgerPath(target.orchestratorRoot, taskId)
        ].map((artifactPath) => captureFileSnapshot(artifactPath))
    };
}

export function resolveAllowedRollbackEventSequences(
    { step, statusEventRecorded, completionEventRecorded }: FinalizationProgress,
    { statusDoneRecorded, completionPassRecorded }: CloseoutState,
    previousStatusForDoneTransition: string,
    completionEventDetails: CompletionEventIdentity
): RollbackEventSignature[][] {
    const statusChangedSignature = buildRollbackEventSignature('STATUS_CHANGED', {
        previous_status: previousStatusForDoneTransition,
        new_status: 'DONE'
    });
    const completionPassedSignature = buildRollbackEventSignature('COMPLETION_GATE_PASSED', {
        status: completionEventDetails.status,
        outcome: completionEventDetails.outcome,
        preflight_path: completionEventDetails.preflight_path,
        timeline_path: completionEventDetails.timeline_path
    });
    if (step === 'STATUS_CHANGED') {
        return statusDoneRecorded ? [[]] : [[], [statusChangedSignature]];
    }
    if (step === 'COMPLETION_GATE_PASSED') {
        if (completionPassRecorded) {
            return [[]];
        }
        return statusDoneRecorded
            ? [[], [completionPassedSignature]]
            : [[statusChangedSignature], [statusChangedSignature, completionPassedSignature]];
    }
    if (
        step === 'FINAL_CLOSEOUT'
        || step === 'DECOMPOSED_PARENT_AUTO_CLOSE'
        || step === 'COMPACT_CLEANUP'
    ) {
        const sequence: RollbackEventSignature[] = [];
        if (statusEventRecorded) {
            sequence.push(statusChangedSignature);
        }
        if (completionEventRecorded) {
            sequence.push(completionPassedSignature);
        }
        return [sequence];
    }
    return [[]];
}

/**
 * Task events first, then the queue once the timeline is restored, then the closeout files.
 * A grouped closeout keeps its files unless both earlier steps succeeded.
 */
export function rollbackFailedFinalization(
    target: CloseoutTarget,
    snapshots: FinalizationSnapshots,
    expectedRollbackEventSequences: RollbackEventSignature[][],
    grouped: boolean,
    statusDoneRecorded: boolean,
    syncResult: TaskQueueStatusSyncResult
): string[] {
    const { repoRoot, taskId } = target;
    const eventRollback = rollbackTaskEventArtifacts({
        taskEventsRoot: target.taskEventsRoot,
        taskId,
        timelineSnapshot: snapshots.timeline,
        aggregateSnapshot: snapshots.aggregate,
        expectedRollbackEventSequences
    });
    let queueRollbackErrors: string[] = [];
    if (eventRollback.timeline_restored) {
        const previousStatus = syncResult.outcome === 'updated' ? syncResult.previous_status
            : grouped && !statusDoneRecorded && syncResult.previous_status === 'DONE' ? GROUPED_COMPLETION_QUEUE_STATUS : null;
        queueRollbackErrors = previousStatus
            ? restoreTaskQueueStatusAfterFailedCloseout(repoRoot, taskId, previousStatus, grouped ? null : snapshots.taskQueue.content) : [];
    }
    const closeoutRollbackErrors = !grouped || (eventRollback.timeline_restored && queueRollbackErrors.length === 0)
        ? restoreSnapshots(snapshots.closeoutArtifacts) : [];
    return [...eventRollback.errors, ...queueRollbackErrors, ...closeoutRollbackErrors];
}

function buildCompletionGateRerunCommand(repoRoot: string, taskId: string, preflightPath: string): string {
    const cliPrefix = isOrchestratorSourceCheckout(repoRoot)
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleName());
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    if (readGroupedCompletionForCloseout(eventsRoot, taskId)) {
        return `${cliPrefix} gate task-audit-summary --task-id ${quotePowerShellCliValue(taskId)} --repo-root ${quotePowerShellCliValue(path.resolve(repoRoot))}`;
    }
    return [
        `${cliPrefix} gate completion-gate`,
        `--repo-root ${quotePowerShellCliValue(path.resolve(repoRoot))}`,
        `--task-id ${quotePowerShellCliValue(taskId)}`,
        `--preflight-path ${quotePowerShellCliValue(preflightPath)}`
    ].join(' ');
}

/** Reads the state again, so the message names what is recorded after any rollback. */
function buildFinalizationRepairMessage(
    target: CloseoutTarget,
    preflightPath: string,
    reason: string,
    rollbackErrors: readonly string[],
    syncResult: TaskQueueStatusSyncResult
): string {
    const { repoRoot, taskId } = target;
    const state = readCloseoutState(target);
    const stateParts = [
        `task_queue_status=${state.queueStatus || 'missing'}`,
        `latest_timeline_status=${state.latestTimelineStatus || 'missing'}`,
        `completion_pass_recorded=${state.completionPassRecorded ? 'yes' : 'no'}`,
        `status_done_recorded=${state.statusDoneRecorded ? 'yes' : 'no'}`,
        `task_queue_sync=${syncResult.outcome}`
    ];
    const syncError = rollbackErrors.length > 0 ? rollbackErrors.join(' | ') : syncResult.error_message;
    if (syncError) {
        stateParts.push(`task_queue_sync_error=${syncError}`);
    }
    const rollbackNote = rollbackErrors.length > 0 ? ` Rollback failed: ${rollbackErrors.join(' ')}` : '';
    return [
        `completion-gate finalization for '${taskId}' is incomplete: ${reason}${rollbackNote}`,
        `Observed state: ${stateParts.join(', ')}.`,
        `Fix the underlying issue, then rerun: ${buildCompletionGateRerunCommand(repoRoot, taskId, preflightPath)}`
    ].join(' ');
}

/** Takes back what a refused queue change left behind and returns the error to report. */
export function rollbackRefusedQueueSync(
    target: CloseoutTarget,
    preflightPath: string,
    snapshots: Pick<FinalizationSnapshots, 'taskQueue' | 'closeoutArtifacts'>,
    grouped: boolean,
    syncResult: TaskQueueStatusSyncResult
): Error {
    const rollbackErrors = grouped ? restoreSnapshots(snapshots.closeoutArtifacts)
        : syncResult.outcome === 'write_failed' && syncResult.previous_status
            ? restoreTaskQueueStatusAfterFailedCloseout(target.repoRoot, target.taskId, syncResult.previous_status, snapshots.taskQueue.content)
            : [];
    return Object.assign(new Error(
        buildFinalizationRepairMessage(
            target,
            preflightPath,
            'TASK.md queue state could not be reconciled to DONE.',
            rollbackErrors,
            syncResult
        ),
        { cause: getTaskQueueStatusSyncError(syncResult) }
    ), { code: syncResult.error_code });
}

function describeFailedStep(step: CompletionFinalizationStep | null, error: unknown): string {
    const operation = step === 'COMPACT_CLEANUP' ? 'compact cache deletion'
        : step === 'FINAL_CLOSEOUT' ? 'final closeout materialization'
        : step === 'DECOMPOSED_PARENT_AUTO_CLOSE' ? 'decomposed parent auto-close'
        : step === 'COMPLETION_GATE_PASSED' ? 'COMPLETION_GATE_PASSED append'
        : 'STATUS_CHANGED append';
    return `mandatory ${operation} failed. ${error instanceof Error ? error.message : String(error)}`;
}

/** A closeout linkage failure keeps its defects for recovery, but only after a complete rollback. */
export function buildFinalizationFailure(
    target: CloseoutTarget,
    preflightPath: string,
    step: CompletionFinalizationStep | null,
    error: unknown,
    rollbackErrors: readonly string[],
    syncResult: TaskQueueStatusSyncResult
): Error {
    const repairMessage = buildFinalizationRepairMessage(
        target, preflightPath, describeFailedStep(step, error), rollbackErrors, syncResult
    );
    return step === 'FINAL_CLOSEOUT' && rollbackErrors.length === 0 && error instanceof CloseoutLinkageFailure
        ? new CloseoutLinkageFailure(repairMessage, error.defects)
        : new Error(repairMessage, { cause: error });
}
