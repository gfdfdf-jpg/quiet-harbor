import * as path from 'node:path';
import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { readInvocationVerifiedEventIndex, readTaskTimelineNavigationQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { bindNavigationEventArray, navigationOrderedEvents } from '../../gate-runtime/timeline/task-navigation-query';
import {
    createTaskTimelineMemoizationKey,
    memoizeTaskTimelineSnapshot,
    type TaskTimelineDeepReadonly
} from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { formatTimestamp, parseTimestamp, type TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';

export type TaskAuditEvent = Record<string, unknown>;

export interface OrderedTaskEvents {
    events: TaskAuditEvent[];
    count: number;
    firstEventUtc: string | null;
    lastEventUtc: string | null;
}

const ORDERED_TASK_EVENTS_MEMOIZATION_KEY = createTaskTimelineMemoizationKey<OrderedTaskEvents>(
    'ordered-task-events'
);

function parseOrderedTaskEvents(taskEventFile: string): OrderedTaskEvents {
    const events: TaskAuditEvent[] = [];

    for (const entry of readTaskTimelineJsonlEntries(taskEventFile)) {
        countNextStepWork('visit:task-audit-summary-lifecycle:118');
        if (entry.record) {
            events.push(entry.record as TaskAuditEvent);
        }
    }

    events.sort((a, b) => {
        countNextStepWork('visit:audit_ordered_event_comparison');
        const ta = parseTimestamp(a.timestamp_utc);
        const tb = parseTimestamp(b.timestamp_utc);
        return ta.getTime() - tb.getTime();
    });

    return {
        events,
        count: events.length,
        firstEventUtc: events.length > 0 ? formatTimestamp(events[0].timestamp_utc) : null,
        lastEventUtc: events.length > 0 ? formatTimestamp(events[events.length - 1].timestamp_utc) : null
    };
}

function cloneOrderedTaskEvents(result: TaskTimelineDeepReadonly<OrderedTaskEvents>): OrderedTaskEvents {
    return {
        events: countNextStepArrayCopy('visit:audit_ordered_event_copy', [...result.events]) as TaskAuditEvent[],
        count: result.count,
        firstEventUtc: result.firstEventUtc,
        lastEventUtc: result.lastEventUtc
    };
}

export function readOrderedTaskEvents(taskEventFile: string): OrderedTaskEvents {
    const memoized = memoizeTaskTimelineSnapshot(
        taskEventFile,
        ORDERED_TASK_EVENTS_MEMOIZATION_KEY,
        'default',
        () => parseOrderedTaskEvents(taskEventFile)
    );
    if (memoized.active) {
        if (!memoized.valid) {
            throw new Error(`Task timeline snapshot changed while reading: ${taskEventFile}`);
        }
        return memoized.exists && memoized.value
            ? cloneOrderedTaskEvents(memoized.value)
            : {
                events: [],
                count: 0,
                firstEventUtc: null,
                lastEventUtc: null
            };
    }
    return parseOrderedTaskEvents(taskEventFile);
}

/** Internal full audit retains its original checks but need not copy the verified event array. */
export function readImmutableOrderedTaskEvents(taskEventFile: string, taskId = path.basename(taskEventFile, '.jsonl')): OrderedTaskEvents {
    const indexed = readInvocationVerifiedEventIndex(taskEventFile, taskId);
    if (!indexed) return readOrderedTaskEvents(taskEventFile);
    const events = indexed.ordered;
    return { events: events as TaskAuditEvent[], count: events.length,
        firstEventUtc: events.length ? formatTimestamp(events[0].timestamp_utc) : null,
        lastEventUtc: events.length ? formatTimestamp(events[events.length - 1].timestamp_utc) : null };
}

/** Internal navigation can share the verified monotonic view; public/full-audit arrays stay native. */
export function readNavigationOrderedTaskEvents(taskEventFile: string, taskId: string): OrderedTaskEvents {
    const query = readTaskTimelineNavigationQuery(taskEventFile, taskId);
    const events = query && navigationOrderedEvents(query);
    const indexed = readInvocationVerifiedEventIndex(taskEventFile, taskId);
    if (!query || !events) {
        if (!indexed) return readOrderedTaskEvents(taskEventFile);
        const ordered = indexed.ordered;
        return { events: ordered as TaskAuditEvent[], count: ordered.length,
            firstEventUtc: ordered.length ? formatTimestamp(ordered[0].timestamp_utc) : null,
            lastEventUtc: ordered.length ? formatTimestamp(ordered[ordered.length - 1].timestamp_utc) : null };
    }
    if (indexed) bindNavigationEventArray(query, indexed.ordered);
    return { events: (indexed?.ordered ?? events) as TaskAuditEvent[], count: query.count,
        firstEventUtc: query.firstEventUtc, lastEventUtc: query.lastEventUtc };
}

export function readTaskEventSequence(event: TaskAuditEvent): number | null {
    const integrity = event.integrity && typeof event.integrity === 'object' ? event.integrity as Record<string, unknown> : null;
    const sequence = typeof integrity?.task_sequence === 'number' ? integrity.task_sequence : Number(integrity?.task_sequence);
    return Number.isInteger(sequence) ? sequence : null;
}

export function taskEventOccursAfter(candidate: TaskAuditEvent, anchor: TaskAuditEvent, currentCycle: TaskCycleBindingSnapshot | null): boolean {
    const candidateSequence = readTaskEventSequence(candidate);
    const anchorSequence = readTaskEventSequence(anchor);
    if (candidateSequence != null && anchorSequence != null) {
        return candidateSequence > anchorSequence;
    }
    const candidateTime = parseTimestamp(candidate.timestamp_utc).getTime();
    const anchorTime = parseTimestamp(anchor.timestamp_utc).getTime();
    const compileTime = currentCycle?.compile_gate_timestamp ? parseTimestamp(currentCycle.compile_gate_timestamp).getTime() : 0;
    if (candidateTime > 0 && compileTime > 0 && candidateTime < compileTime) {
        return false;
    }
    return candidateTime > 0 && anchorTime > 0 && candidateTime > anchorTime;
}
