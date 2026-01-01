import { countNextStepWork } from '../../core/next-step-measurement';
import { getReviewDependencyTimelineOrderViolations, type CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import {
    navigationDependencyWitnesses,
    navigationEventSequence,
    navigationLatestEvent,
    navigationLatestReview,
    navigationQueryForEvents
} from '../../gate-runtime/timeline/task-navigation-query';
import type { TaskCycleBindingSnapshot } from '../task-events-summary/task-events-summary';
import type { BlockerEntry } from './task-audit-summary-collectors';
import { findLatestGateEvent } from './task-audit-summary-lifecycle-gates';
import { readTaskEventSequence, taskEventOccursAfter, type TaskAuditEvent } from './task-audit-summary-ordered-events';

type NavigationQuery = ReturnType<typeof navigationQueryForEvents>;

const REVIEW_GATE_PASS_EVENTS = ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'];
const REVIEW_GATE_RESULT_EVENTS = [...REVIEW_GATE_PASS_EVENTS, 'REVIEW_GATE_FAILED'];

function findDependencyOrderBlocker(
    events: TaskAuditEvent[],
    query: NavigationQuery,
    reviewDependencyGraph: CompiledReviewDependencyGraph,
    timelineVerified: boolean,
    replayFloor?: (lane: string) => number | null
): BlockerEntry | null {
    // Validate the public graph before touching its fields in the compact selector.
    if (query?.ordered) getReviewDependencyTimelineOrderViolations(reviewDependencyGraph, []);
    const violation = getReviewDependencyTimelineOrderViolations(
        reviewDependencyGraph,
        query?.ordered ? navigationDependencyWitnesses(query, reviewDependencyGraph) : events.map((event, index) => (countNextStepWork('visit:task-audit-summary-lifecycle:320'), ({
            event_type: String(event.event_type || '').trim().toUpperCase(),
            sequence: readTaskEventSequence(event) ?? index + 1,
            task_id: String(event.task_id || '').trim() || undefined,
            actor: String(event.actor || '').trim() || undefined,
            outcome: String(event.outcome || '').trim() || undefined,
            integrity: event.integrity && typeof event.integrity === 'object'
                ? event.integrity as { task_sequence: number; event_sha256: string } : null,
            details: event.details && typeof event.details === 'object'
                ? event.details as Record<string, unknown>
                : null
        }))),
        { verifiedTimeline: timelineVerified, replayFloor }
    )[0];
    if (!violation) {
        return null;
    }
    return {
        gate: 'required-reviews-check',
        reason:
            `Review dependency order is invalid: '${violation.downstream_review_id}' ` +
            `started without a current dependency-safe '${violation.upstream_review_id}' PASS ` +
            `(${violation.code}).`
    };
}

/** The newest required review record of each lane, and with includeGateResults the review gate results, in timeline order. */
function latestRequiredReviewCandidates(query: NonNullable<NavigationQuery>,
    requiredReviews: Record<string, boolean>, includeGateResults: boolean): TaskAuditEvent[] {
    const candidates: TaskAuditEvent[] = [];
    for (const lane of Object.keys(requiredReviews)) {
        countNextStepWork('visit:audit_required_review_query_lane');
        const event = requiredReviews[lane] ? navigationLatestReview(query, lane) : null;
        if (event) candidates.push(event as TaskAuditEvent);
    }
    if (includeGateResults) for (const type of REVIEW_GATE_RESULT_EVENTS) {
        const event = navigationLatestEvent(query, type, true); if (event) candidates.push(event as TaskAuditEvent);
    }
    return candidates.sort((left, right) => { countNextStepWork('visit:audit_required_review_comparison');
        return navigationEventSequence(left) - navigationEventSequence(right); });
}

/** The type of the newest event after a gate pass that changed the review evidence behind it. */
function findReviewChangeAfter(
    gatePass: TaskAuditEvent,
    candidates: TaskAuditEvent[],
    requiredReviews: Record<string, boolean>,
    currentCycle: TaskCycleBindingSnapshot | null,
    includeGateResults: boolean
): string | null {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
        countNextStepWork(includeGateResults ? 'visit:task-audit-summary-lifecycle:380' : 'visit:task-audit-summary-lifecycle:350');
        const event = candidates[index];
        if (!taskEventOccursAfter(event, gatePass, currentCycle)) {
            continue;
        }
        const eventType = String(event.event_type || '').trim().toUpperCase();
        const details = event.details && typeof event.details === 'object' ? event.details as Record<string, unknown> : null;
        const reviewType = String(details?.review_type || details?.reviewType || '').trim().toLowerCase();
        if ((eventType === 'REVIEW_RECORDED' && requiredReviews[reviewType] === true)
            || (includeGateResults && REVIEW_GATE_RESULT_EVENTS.includes(eventType))) {
            return eventType;
        }
    }
    return null;
}

export function buildCompletionReviewOrderBlocker(
    requiredReviews: Record<string, boolean>,
    events: TaskAuditEvent[],
    currentCycle: TaskCycleBindingSnapshot | null,
    repoRoot: string,
    reviewDependencyGraph: CompiledReviewDependencyGraph | null = null,
    timelineVerified = false,
    replayFloor?: (lane: string) => number | null
): BlockerEntry | null {
    if (!Object.values(requiredReviews).some((required) => (countNextStepWork('visit:task-audit-summary-lifecycle:314'), required === true))) {
        return null;
    }
    const query = navigationQueryForEvents(events);
    const dependencyOrderBlocker = reviewDependencyGraph
        ? findDependencyOrderBlocker(events, query, reviewDependencyGraph, timelineVerified, replayFloor)
        : null;
    if (dependencyOrderBlocker) {
        return dependencyOrderBlocker;
    }
    const reviewGatePass = findLatestGateEvent('required-reviews-check', REVIEW_GATE_PASS_EVENTS, events, currentCycle, repoRoot);
    if (reviewGatePass) {
        const candidates = query?.ordered ? latestRequiredReviewCandidates(query, requiredReviews, false) : events;
        if (findReviewChangeAfter(reviewGatePass.event, candidates, requiredReviews, currentCycle, false)) {
            return {
                gate: 'required-reviews-check',
                reason: 'Required review evidence changed after REVIEW_GATE_PASSED; rerun required-reviews-check and completion-gate.'
            };
        }
    }
    const completionPass = findLatestGateEvent('completion-gate', ['COMPLETION_GATE_PASSED'], events, currentCycle, repoRoot);
    if (!completionPass) {
        return null;
    }
    const candidates = query?.ordered ? latestRequiredReviewCandidates(query, requiredReviews, true) : events;
    const changedBy = findReviewChangeAfter(completionPass.event, candidates, requiredReviews, currentCycle, true);
    return changedBy
        ? {
            gate: 'completion-gate',
            reason: `Completion gate pass is stale because ${changedBy} occurred afterward; rerun review gates and completion-gate.`
        }
        : null;
}
