import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { readVerifiedOriginalEntryRefresh, type VerifiedTaskEventIndex } from '../../gate-runtime/timeline/task-verified-event-index';
import { COHERENT_RED_PENDING_EVENT } from '../../cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { readImmutableRouteOrderedWitnesses } from './next-step-route-query-readers';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

export const COHERENT_CYCLE_BOUNDARY_EVENTS = new Set([
    'IMPLEMENTATION_STARTED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED',
    'COMPLETION_GATE_PASSED'
]);

const recoveryIndices = new WeakMap<TimelineEventEntry[], VerifiedTaskEventIndex>();

/** The route witnesses of a task; an authenticated index is kept beside them for the refresh check below. */
export function readOrderedRouteEvents(timelinePath: string, errors: string[]): TimelineEventEntry[] {
    const events = readImmutableRouteOrderedWitnesses(timelinePath, errors, 'preflight');
    const index = readInvocationVerifiedEventIndex(timelinePath, path.basename(timelinePath, '.jsonl'));
    if (index) recoveryIndices.set(events, index);
    return events;
}

export function isOriginalEntryImplementationRefresh(events: TimelineEventEntry[], preflightSequence: number,
    allowPendingCoherentRefresh = false): boolean {
    const index = recoveryIndices.get(events);
    const captured = index ? readVerifiedOriginalEntryRefresh(index, preflightSequence, allowPendingCoherentRefresh) : null;
    if (captured !== null) return captured;
    const latestTaskMode = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'TASK_MODE_ENTERED' && entry.sequence < preflightSequence
    );
    if (!latestTaskMode) {
        return false;
    }
    const pending = allowPendingCoherentRefresh ? findLatestTimelineEvent(events, entry =>
        entry.event_type === COHERENT_RED_PENDING_EVENT && entry.sequence > latestTaskMode.sequence
        && entry.sequence < preflightSequence) : null;
    const completed = pending ? findLatestTimelineEvent(events, entry =>
        entry.event_type === 'COHERENT_CYCLE_RESTARTED' && entry.sequence > pending.sequence
        && entry.sequence < preflightSequence) : null;
    const pendingCurrentRun = !!pending && !completed;
    const earlierBoundaries = events.filter(
        (entry) => (countNextStepWork('visit:next-step-preflight-recovery:event:826'), entry.sequence < preflightSequence && COHERENT_CYCLE_BOUNDARY_EVENTS.has(entry.event_type)
            && (!pendingCurrentRun || entry.sequence > latestTaskMode.sequence))
    );
    // This exception only selects workspace refresh. Readiness/finalization still authenticate
    // the pending checkpoint, current source and all gates; current review/completion barriers remain.
    return (earlierBoundaries.length > 0 || pendingCurrentRun) && earlierBoundaries.every(
        (entry) => entry.event_type === 'IMPLEMENTATION_STARTED' && entry.sequence > latestTaskMode.sequence
    );
}
