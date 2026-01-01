import * as path from 'node:path';
import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';
import { collectOrderedTimelineEvents, type TimelineEventEntry } from '../../../../gates/completion/completion-evidence';
import { joinOrchestratorPath } from '../../../../gates/shared/helpers';
import { readTaskQueueStatus } from '../task/task-queue-sync';

/** The task being closed and the files its closeout writes. */
export interface CloseoutTarget {
    repoRoot: string;
    taskId: string;
    orchestratorRoot: string;
    taskPath: string;
    taskEventsRoot: string;
    reviewsRoot: string;
    timelinePath: string;
}

/** What TASK.md and the current cycle of the task timeline record about the closeout. */
export interface CloseoutState {
    queueStatus: string | null;
    latestTimelineStatus: string | null;
    completionPassRecorded: boolean;
    statusDoneRecorded: boolean;
}

export function resolveCloseoutTarget(rawRepoRoot: string, rawTaskId: string): CloseoutTarget {
    const repoRoot = path.resolve(rawRepoRoot);
    const taskId = String(rawTaskId || '').trim();
    return {
        repoRoot,
        taskId,
        orchestratorRoot: joinOrchestratorPath(repoRoot, ''),
        taskPath: path.join(repoRoot, TASK_QUEUE_FILENAME),
        taskEventsRoot: joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events')),
        reviewsRoot: joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews')),
        timelinePath: joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`))
    };
}

function getEffectiveSequence(event: TimelineEventEntry, index: number): number {
    const sequence = Number(event.sequence);
    return Number.isFinite(sequence) ? sequence : index;
}

function getLatestSequence(events: TimelineEventEntry[], eventTypes: readonly string[]): number | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        if (eventTypes.includes(String(events[index].event_type || '').trim())) {
            return getEffectiveSequence(events[index], index);
        }
    }
    return null;
}

function getLatestStatus(events: TimelineEventEntry[], afterSequence: number | null): string | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index];
        if (
            String(event.event_type || '').trim() !== 'STATUS_CHANGED'
            || (afterSequence != null && getEffectiveSequence(event, index) <= afterSequence)
        ) {
            continue;
        }
        const newStatus = event.details?.new_status;
        return typeof newStatus === 'string' ? newStatus.trim().toUpperCase() : null;
    }
    return null;
}

export function readCloseoutState(target: CloseoutTarget): CloseoutState {
    const events = collectOrderedTimelineEvents(target.timelinePath, []);
    const queueStatus = readTaskQueueStatus(target.repoRoot, target.taskId);
    const cycleBoundarySequence = getLatestSequence(events, [
        'DOC_IMPACT_ASSESSED', 'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'
    ]);
    const completionPassSequence = getLatestSequence(events, ['COMPLETION_GATE_PASSED']);
    const currentCycleStatus = getLatestStatus(events, cycleBoundarySequence);
    return {
        queueStatus,
        latestTimelineStatus: currentCycleStatus || getLatestStatus(events, null) || null,
        completionPassRecorded: completionPassSequence != null
            && (cycleBoundarySequence == null || completionPassSequence > cycleBoundarySequence),
        statusDoneRecorded: currentCycleStatus === 'DONE'
    };
}
