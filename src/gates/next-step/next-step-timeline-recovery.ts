import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    readTaskQueueStatus,
    syncTaskQueueStatusDetailed,
    withTaskQueueStatusSyncLock
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import { withInvocationReadObservation } from '../../core/invocation-read-observation';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { emitStatusChangedEvent } from '../../gate-runtime/lifecycle-events';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import {
    findUnfinishedTimelineAppend,
    readLostTimelineCopy,
    restoreLostTimeline,
    setAsideUnfinishedTimelineAppend
} from '../../gate-runtime/timeline/task-timeline-recovery';
import { verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { reconcileTimelineSummaryForTask } from '../../gate-runtime/timeline-summary';
import { normalizePath } from '../shared/helpers';
import { buildCommand, buildNavigatorCommand, quoteCommandValue, taskResetRootArguments } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { NextStepEffectPlanStaleError, type NextStepEffectController } from './next-step-effects';
import { buildPendingNextStepEffectRoute } from './next-step-pending-effect-route';
import type { NextStepResolutionContext } from './next-step-resolution-context';

/** Also available while a plan is executed, when navigation runs outside the shared read observation. */
function readRecordedEvents({ taskEventsPath, taskId }: NextStepResolutionContext) {
    return withInvocationReadObservation(() => readInvocationVerifiedEventIndex(taskEventsPath, taskId));
}

function planTimelineRepair(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    repair: { kind: string; summary: string; input: Record<string, unknown>; run: () => boolean }
): NextStepDecisionRoutePayload {
    const { eventsRoot, taskId, cliPrefix } = context;
    effects.run({
        kind: repair.kind, summary: repair.summary, input: { task_id: taskId, ...repair.input },
        preview: () => true,
        executeAfterReadBarrier: true,
        execute: () => {
            if (!repair.run()) throw new NextStepEffectPlanStaleError('Task history changed. Rerun next-step inspection.');
            reconcileTimelineSummaryForTask(eventsRoot, taskId, undefined, { recoverMalformedIndex: true });
            return true;
        }
    });
    // While the plan is executed, the repair waits for the read snapshot to close; then navigation starts again.
    return buildPendingNextStepEffectRoute(context, effects) ?? {
        status: 'BLOCKED', nextGate: 'next-step', title: 'Read the repaired task history.',
        reason: 'The task history repair is ready to publish.',
        commands: [buildCommand('Rerun next-step', buildNavigatorCommand(cliPrefix, taskId))]
    };
}

/**
 * A power loss can cut the last append. An event the signed head covers returns from the shared copy; any other one
 * was never recorded, so its step repeats. Every event before it is authentic and keeps its reviews.
 */
export function resolveUnfinishedAppendRoute(
    context: NextStepResolutionContext, effects: NextStepEffectController
): NextStepDecisionRoutePayload | null {
    const { taskEventsPath, taskId } = context;
    const unfinished = findUnfinishedTimelineAppend(taskEventsPath, taskId);
    if (!unfinished) return null;
    return planTimelineRepair(context, effects, {
        ...(unfinished.signedCopy ? {
            kind: 'restore-torn-timeline-event',
            summary: `Restore the damaged last line of the ${taskId} history from its signed copy in all-tasks.jsonl. Every recorded step and review stays valid`
        } : {
            kind: 'set-aside-unfinished-timeline-append',
            summary: `Set aside the unfinished last line of the ${taskId} history. Its bytes stay beside the history file; `
                + 'the interrupted step runs again and earlier reviews stay valid'
        }),
        input: { timeline_sha256: unfinished.timelineSha256 },
        run: () => setAsideUnfinishedTimelineAppend(taskEventsPath, taskId, unfinished)
    });
}

/**
 * The history file of a task that already has evidence is gone. A signed copy is restored; without one nothing can
 * prove the earlier steps and the old review files count for nothing.
 */
export function resolveLostTimelineRoute(
    context: NextStepResolutionContext, effects: NextStepEffectController, queueStatus: string | null
): NextStepDecisionRoutePayload | null {
    const { taskEventsPath, taskId, preflight } = context;
    const interruptedTarget = readInterruptedResetTarget(context, queueStatus);
    if (fs.existsSync(taskEventsPath)) {
        // Steps that ran after the loss began a new history. It names neither the entry nor the preflight that exists.
        const recorded = preflight?.effective_review_snapshot
            ? readRecordedEvents(context)?.byTrimmedType : null;
        return recorded && !recorded.TASK_MODE_ENTERED && !recorded.PREFLIGHT_CLASSIFIED ? buildLostHistoryRoute(context, interruptedTarget) : null;
    }
    const copy = readLostTimelineCopy(taskEventsPath, taskId);
    if (copy) {
        const sha256 = createHash('sha256').update(copy).digest('hex');
        return planTimelineRepair(context, effects, {
            kind: 'restore-lost-timeline',
            summary: `Restore the missing ${taskId} history from its signed copy in all-tasks.jsonl. Every recorded step and review stays valid`,
            input: { timeline_sha256: sha256 },
            run: () => restoreLostTimeline(taskEventsPath, taskId, sha256)
        });
    }
    // A reopened task whose evidence is all removed needs no second reset; a discard still has to close its row.
    return preflight?.effective_review_snapshot || interruptedTarget === 'DONE' ? buildLostHistoryRoute(context, interruptedTarget) : null;
}

/** Task entry recorded that it could not write its status to TASK.md. Later gates require an active row, so it is written now. */
export function resolveUnwrittenQueueStatusRoute(
    context: NextStepResolutionContext, effects: NextStepEffectController, queueStatus: string | null
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, taskId } = context;
    const recorded = readRecordedEvents(context)?.byTrimmedType;
    const failure = recorded?.STATUS_CHANGE_NOT_WRITTEN?.at(-1);
    const changed = recorded?.STATUS_CHANGED?.at(-1);
    // A later status change settles the failure, also the one this repair records.
    if (!failure || !isPlainRecord(failure.details)
        || (changed && (verifiedEventPosition(changed) ?? 0) > (verifiedEventPosition(failure) ?? 0))) return null;
    const { previous_status: previous, new_status: status } = failure.details;
    if (typeof previous !== 'string' || typeof status !== 'string' || readTaskQueueStatusToken(queueStatus) !== previous) return null;
    return planTimelineRepair(context, effects, {
        kind: 'write-recorded-task-status',
        summary: `Set ${taskId} to ${status} in TASK.md: task entry could not write the file`,
        input: { previous, status },
        run: () => withTaskQueueStatusSyncLock(path.join(repoRoot, TASK_QUEUE_FILENAME), refuseUnwritableQueue, () => {
            if (readTaskQueueStatus(repoRoot, taskId) !== previous) return false;
            const { outcome, error_message: error } = syncTaskQueueStatusDetailed(repoRoot, taskId, status);
            if (outcome !== 'updated') return refuseUnwritableQueue(error ?? outcome);
            emitStatusChangedEvent(path.dirname(path.dirname(eventsRoot)), taskId, previous, status, { eventsRoot });
            return true;
        })
    });
}

function refuseUnwritableQueue(error: string): never {
    throw new Error(`TASK.md could not be written (${error}). Make it writable or close the program that holds it, then rerun next-step.`);
}

/** The target of a reset that removed the history and stopped before it wrote its status to TASK.md. */
function readInterruptedResetTarget({ reviewsRoot, taskId }: NextStepResolutionContext, queueStatus: string | null): 'TODO' | 'DONE' | null {
    try {
        const report = JSON.parse(fs.readFileSync(path.join(reviewsRoot, `${taskId}-reset-report.json`), 'utf8')) as unknown;
        if (!isPlainRecord(report) || report.completed_at_utc || report.previous_status !== readTaskQueueStatusToken(queueStatus)) return null;
        return report.target_status === 'DONE' ? 'DONE' : 'TODO';
    } catch {
        return null;
    }
}

function buildLostHistoryRoute(
    context: NextStepResolutionContext, interruptedTarget: 'TODO' | 'DONE' | null
): NextStepDecisionRoutePayload {
    const { taskEventsPath, taskId, cliPrefix, preflight } = context;
    const reset = `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} `
        + (interruptedTarget === 'DONE' ? '--discard' : '--reopen');
    const roots = taskResetRootArguments(context);
    const command = `${reset} --one-action --confirm --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" ${roots}`;
    const keptFiles = Array.isArray(preflight?.changed_files) ? preflight.changed_files.map(String) : [];
    const reentry = interruptedTarget === 'DONE' || !keptFiles.length ? ''
        : ' Then enter the task again and add the files it already changed to the entry command: '
            + keptFiles.map(file => `--planned-changed-file ${quoteCommandValue(file)}`).join(' ');
    return {
        status: 'BLOCKED',
        nextGate: 'task-reset',
        title: interruptedTarget ? 'Finish the interrupted task reset.' : 'Ask the operator to restore the missing task history.',
        reason: interruptedTarget
            ? `A reset of this task was interrupted after it removed the task history. Ask the operator to confirm it again, then run: ${command}${reentry}`
            : `The history of this task is missing: ${normalizePath(taskEventsPath)}, and all-tasks.jsonl holds no signed complete copy. `
                + 'Lost is the record of every finished step, reviewer launch and review; the old review files no longer count. '
                + 'The source changes are not affected. If the operator has a copy, put it back, run '
                + `${cliPrefix} repair rebuild-indexes --confirm --target-root ".", then run next-step. Without a copy, ask the operator to `
                + `approve starting the task again with the source changes kept, then run: ${command}${reentry}`,
        commands: [buildCommand('Preview task reset after preserving evidence', `${reset} --dry-run ${roots}`)]
    };
}
