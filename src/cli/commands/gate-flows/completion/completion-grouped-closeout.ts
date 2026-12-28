import { createContainedFile } from '../../../../core/contained-filesystem';
import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import { GROUPED_COMPLETION_QUEUE_STATUS, readFreshGroupedCompletion } from '../../../../gates/completion/grouped-completion-evidence';
import { buildCloseoutFailure } from '../../../../gates/completion/completion-linkage-recovery';
import { planGroupedMarkdownRecovery, readCommittedGroupedCloseoutReport, readGroupedCloseoutReport } from '../../../../gates/task-audit/grouped-closeout-report';
import { buildTaskAuditSummary } from '../../../../gates/task-audit/task-audit-summary';
import { synchronizeFinalCloseoutLedger } from '../../../../gates/task-audit/task-audit-summary-closeout-sync';
import {
    readTaskQueueStatus,
    restoreTaskQueueStatusAfterFailedCloseout,
    syncTaskQueueStatusDetailed,
    withTaskQueueStatusSyncLock,
    type TaskQueueStatusSyncResult
} from '../task/task-queue-sync';
import { materializeFinalCloseoutArtifactsForCompletionGate } from './completion-closeout-artifacts';
import type { CloseoutState, CloseoutTarget } from './completion-closeout-state';
import { restoreSnapshots, type FileSnapshot } from './completion-file-snapshots';

export interface GroupedCloseout {
    eventSha256: string;
    report: ReturnType<typeof readGroupedCloseoutReport>;
}

function assertGroupedCompletionCurrent(repoRoot: string, taskId: string, eventSha256: string): void {
    if (readFreshGroupedCompletion(repoRoot, taskId)?.eventSha256 !== eventSha256) {
        throw new Error('Grouped completion evidence changed before finalizing DONE.');
    }
}

/** Prepare the grouped report and set DONE under one queue lock, so neither is published without the other. */
export function advanceGroupedQueueToDone(
    target: CloseoutTarget,
    eventSha256: string,
    before: CloseoutState,
    closeoutSnapshots: readonly FileSnapshot[]
): { syncResult: TaskQueueStatusSyncResult; groupedCloseout: GroupedCloseout } {
    const { repoRoot, taskId, reviewsRoot, timelinePath } = target;
    return withTaskQueueStatusSyncLock(target.taskPath, message => { throw new Error(message); }, () => {
        assertGroupedCompletionCurrent(repoRoot, taskId, eventSha256);
        const lockedQueueStatus = readTaskQueueStatus(repoRoot, taskId);
        if (lockedQueueStatus !== GROUPED_COMPLETION_QUEUE_STATUS
            && !(lockedQueueStatus === 'DONE' && before.queueStatus === 'DONE')) {
            throw new Error('Grouped closeout could not advance the current queue status: ' + (lockedQueueStatus || 'missing'));
        }
        try {
            if (before.statusDoneRecorded) {
                for (const [file, bytes] of planGroupedMarkdownRecovery(reviewsRoot, timelinePath, taskId, eventSha256)) {
                    createContainedFile(repoRoot, file, bytes);
                }
            }
            const report = before.statusDoneRecorded
                ? readCommittedGroupedCloseoutReport(reviewsRoot, timelinePath, taskId, eventSha256)
                : readGroupedCloseoutReport(reviewsRoot, taskId, eventSha256, materializeFinalCloseoutArtifactsForCompletionGate(target, {
                    assertRecoveryBindings: () => assertGroupedCompletionCurrent(repoRoot, taskId, eventSha256), deferHistoryLedger: true
                }));
            return {
                syncResult: syncTaskQueueStatusDetailed(repoRoot, taskId, 'DONE'),
                groupedCloseout: { eventSha256, report }
            };
        } catch (error) {
            // A recorded DONE is immutable. Recovery only creates missing, hash-bound files.
            if (before.statusDoneRecorded) throw error;
            const rollbackErrors = restoreSnapshots(closeoutSnapshots);
            if (before.queueStatus === 'DONE') {
                rollbackErrors.push(...restoreTaskQueueStatusAfterFailedCloseout(repoRoot, taskId, GROUPED_COMPLETION_QUEUE_STATUS));
            }
            if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], 'Grouped report preparation and rollback failed.');
            throw error;
        }
    });
}

export function recordGroupedDoneStatus(target: CloseoutTarget, { eventSha256, report }: GroupedCloseout): void {
    const { repoRoot, taskId, taskPath, reviewsRoot } = target;
    const binding = report.binding;
    appendMandatoryTaskEvent(target.orchestratorRoot, taskId, 'STATUS_CHANGED', 'INFO',
        'Task status changed: IN_REVIEW → DONE.', {
            previous_status: GROUPED_COMPLETION_QUEUE_STATUS, new_status: 'DONE', grouped_closeout: binding
        }, {
            actor: 'orchestrator',
            withCanonicalAppend: append => withTaskQueueStatusSyncLock(taskPath, message => { throw new Error(message); }, append),
            validateBeforeCanonicalAppend() {
                assertGroupedCompletionCurrent(repoRoot, taskId, eventSha256);
                if (readTaskQueueStatus(repoRoot, taskId) !== 'DONE') {
                    throw new Error('Grouped task queue status changed before recording DONE.');
                }
                const current = readGroupedCloseoutReport(reviewsRoot, taskId, eventSha256);
                if (JSON.stringify(current.binding) !== JSON.stringify(binding)) {
                    throw new Error('Grouped closeout report changed before recording DONE.');
                }
            }
        });
}

export function publishGroupedFinalCloseout(target: CloseoutTarget, eventSha256: string): void {
    const { repoRoot, taskId, taskEventsRoot, reviewsRoot } = target;
    assertGroupedCompletionCurrent(repoRoot, taskId, eventSha256);
    const summary = buildTaskAuditSummary({ repoRoot, taskId, eventsRoot: taskEventsRoot, reviewsRoot,
        ignoreActiveCompletionFinalizationLock: true });
    if (summary.status !== 'PASS') throw buildCloseoutFailure('Grouped terminal audit failed after report preparation.', summary);
    const committed = readCommittedGroupedCloseoutReport(reviewsRoot, target.timelinePath, taskId, eventSha256);
    synchronizeFinalCloseoutLedger({ ...summary, final_closeout: committed.artifact });
}

export function isGroupedReportCommitted(target: CloseoutTarget, eventSha256: string): boolean {
    try {
        readCommittedGroupedCloseoutReport(target.reviewsRoot, target.timelinePath, target.taskId, eventSha256);
        return true;
    } catch {
        // An uncommitted report still follows ordinary rollback.
        return false;
    }
}
