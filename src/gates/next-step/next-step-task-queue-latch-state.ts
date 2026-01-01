import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    isTaskQueueActiveStatus,
    isTaskQueueDecomposedStatus,
    isTaskQueueDoneStatus,
    isTaskQueueSplitRequiredStatus
} from '../../core/active-task-state';
import { hasRestoredParentAcceptanceEvidence } from '../parent-audit/parent-audit-restored-completion';
import type { TaskQueueTerminalRouteOptions } from './next-step-decision-route-groups';
import {
    hasCompletedDecomposedParentAfterSplitRequiredClear,
    hasFullSuiteRepairRestoreClearedEvidence,
    hasGateOwnedDecomposedParentCompletionEvidence,
    hasReviewCycleContinuationClearedEvidence,
    hasSplitRequiredClearedEvidence,
    readSplitRequiredLatchEvidence,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch';

/** What the permanent split-required latch and its clearance prove about the queue status of a task. */
export interface TaskQueueLatchState {
    /** Null while the queue itself shows SPLIT_REQUIRED. */
    latchEvidence: SplitRequiredLatchEvidence | null;
    /** A valid latch that the queue status hides and no evidence cleared. */
    latchToRestore: SplitRequiredLatchEvidence | null;
    /** DONE was synchronized from the completed children of a decomposed parent. */
    doneFromChildren: boolean;
    doneFromDiscard: boolean;
    /** Any evidence that allows DONE without this task's own completion gate. */
    doneAuthorized: boolean;
    /** The completion gate recorded DONE and stopped before its own pass. */
    completionInterrupted: boolean;
}

export function readTaskQueueLatchState(options: TaskQueueTerminalRouteOptions): TaskQueueLatchState {
    const { repoRoot, reviewsRoot, eventsRoot, taskId } = options;
    const queueStatus = options.taskEntry?.status || null;
    const splitRequired = isTaskQueueSplitRequiredStatus(queueStatus);
    const done = isTaskQueueDoneStatus(queueStatus);
    const latchEvidence = splitRequired ? null : readSplitRequiredLatchEvidence({ reviewsRoot, eventsRoot, taskId });
    const validLatch = latchEvidence?.valid === true ? latchEvidence : null;
    const decomposedCleared = isTaskQueueDecomposedStatus(queueStatus) && validLatch !== null
        && hasSplitRequiredClearedEvidence({ eventsRoot, taskId, latchEvidence: validLatch });
    const doneAfterClearedLatch = done && validLatch !== null
        && hasCompletedDecomposedParentAfterSplitRequiredClear({ eventsRoot, taskId, latchEvidence: validLatch });
    const doneByParentGate = done && hasGateOwnedDecomposedParentCompletionEvidence({ eventsRoot, taskId });
    const doneFromDiscard = done && hasTerminalDiscardResetEvidence({ reviewsRoot, taskId });
    const completionInterrupted = done
        && !options.completionGatePassed && options.completionFinalizationInterrupted === true;
    const reviewCycleLatchCleared = (currentStatus: string): boolean => validLatch !== null
        && hasReviewCycleContinuationClearedEvidence({ eventsRoot, taskId, currentStatus, latchEvidence: validLatch });
    // An interrupted completion already replaced the active status that the clearance names.
    const reviewCycleCleared = completionInterrupted
        ? reviewCycleLatchCleared('IN_REVIEW') || reviewCycleLatchCleared('IN_PROGRESS')
        : isTaskQueueActiveStatus(queueStatus) && reviewCycleLatchCleared(queueStatus || '');
    const repairResumed = (isTaskQueueActiveStatus(queueStatus) || done) && validLatch !== null
        && hasFullSuiteRepairRestoreClearedEvidence({ eventsRoot, taskId, latchEvidence: validLatch });
    const doneFromChildren = doneAfterClearedLatch || doneByParentGate;
    const doneAuthorized = doneFromChildren || doneFromDiscard
        || (done && repairResumed && hasRestoredParentAcceptanceEvidence(repoRoot, taskId));
    const cleared = decomposedCleared || doneAuthorized || reviewCycleCleared || repairResumed;
    return {
        latchEvidence, latchToRestore: cleared ? null : validLatch,
        doneFromChildren, doneFromDiscard, doneAuthorized, completionInterrupted
    };
}

function hasTerminalDiscardResetEvidence(options: {
    reviewsRoot: string;
    taskId: string;
}): boolean {
    const resetReportPath = path.join(options.reviewsRoot, `${options.taskId}-reset-report.json`);
    try {
        const report = JSON.parse(fs.readFileSync(resetReportPath, 'utf8')) as Record<string, unknown>;
        return report.event_source === 'task-reset'
            && report.task_id === options.taskId
            && report.target_status === 'DONE'
            && report.reset_by === 'operator'
            && typeof report.timestamp_utc === 'string'
            && Number.isFinite(Date.parse(report.timestamp_utc));
    } catch {
        return false;
    }
}
