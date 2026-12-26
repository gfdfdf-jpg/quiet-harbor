import { isPlainRecord } from './records';
import type { CompiledReviewDependencyGraph } from './review-dependency-graph-contract';
import {
    findLatestReviewRecord,
    findLatestTimelineEventLike,
    isAcceptedReviewTimelineRecord,
    normalizeTimelineReviewId,
    startsNewTaskCycle,
    type ReviewDependencyTimelineEventLike
} from './review-dependency-timeline-events';

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;

/** A downstream review phase and the upstream lane whose latest result it must follow. */
export interface ReviewPhaseOrder {
    events: readonly ReviewDependencyTimelineEventLike[];
    downstreamReviewId: string;
    upstreamReviewId: string;
    downstreamPhaseSequence: number;
}

/** The lanes an authenticated evidence-only restart invalidated and kept, or null for any other restart. */
function readEvidenceOnlyRestartLanes(
    restart: ReviewDependencyTimelineEventLike, taskId: string, preflightHash: string
): { invalidated: readonly unknown[]; preserved: readonly unknown[] } | null {
    const details = restart.details;
    if (restart.task_id !== taskId || restart.actor !== 'orchestrator' || restart.outcome !== 'PASS'
        || !restart.integrity || !SHA256_PATTERN.test(String(restart.integrity.event_sha256 || ''))
        || details?.task_id !== taskId || details.event_type !== 'REVIEW_CYCLE_RESTARTED' || details.status !== 'PASSED'
        || details.detection_source !== 'review_evidence_only' || details.detected_changed_files_count !== 0
        || details.preflight_sha256 !== preflightHash || !Array.isArray(details.invalidated_review_types)) return null;
    return {
        invalidated: details.invalidated_review_types,
        preserved: Array.isArray(details.preserved_review_types) ? details.preserved_review_types : []
    };
}

/** Prove the order of a fresh, specifically invalidated lane whose old phase marker was retained. */
function isEvidenceOnlyRelaunchedReviewOrderValid(options: ReviewPhaseOrder): boolean {
    const { events, downstreamReviewId, upstreamReviewId, downstreamPhaseSequence } = options;
    const downstream = findLatestReviewRecord(events, downstreamReviewId);
    const upstream = findLatestReviewRecord(events, upstreamReviewId);
    const restart = findLatestTimelineEventLike(events, event => event.event_type === 'REVIEW_CYCLE_RESTARTED');
    if (!downstream || !upstream || !restart) return false;
    const taskId = String(downstream.task_id || '').trim();
    const tree = String(downstream.details?.review_tree_state_sha256 || '');
    const preflight = String(downstream.details?.preflight_sha256 || '');
    const restartLanes = readEvidenceOnlyRestartLanes(restart, taskId, preflight);
    const context = String(downstream.details?.review_context_sha256 || '');
    const receipt = String(downstream.details?.receipt_sha256 || '');
    const upstreamContext = String(upstream.details?.review_context_sha256 || '');
    const upstreamReceipt = String(upstream.details?.receipt_sha256 || '');
    const identity = String(downstream.details?.reviewer_identity || '');
    if (!taskId || !identity || ![tree, preflight, context, receipt, upstreamContext, upstreamReceipt]
        .every(value => SHA256_PATTERN.test(value))
        || downstream.sequence <= restart.sequence || upstream.sequence <= downstreamPhaseSequence
        || upstream.sequence >= restart.sequence || upstream.task_id !== taskId || downstream.task_id !== taskId
        || [upstream, downstream].some(event => event.actor !== 'gate' || event.outcome !== 'PASS'
            || !isAcceptedReviewTimelineRecord(event))
        || upstream.details?.review_tree_state_sha256 !== tree || upstream.details?.preflight_sha256 !== preflight
        || !restartLanes || !restartLanes.invalidated.includes(downstreamReviewId)
        || restartLanes.invalidated.includes(upstreamReviewId) || !restartLanes.preserved.includes(upstreamReviewId)) return false;
    if (events.some(event => event.sequence > upstream.sequence && event.sequence !== restart.sequence && (
        event.event_type === 'REVIEW_CYCLE_RESTARTED' || startsNewTaskCycle(event)
    ))) return false;
    return hasBoundReviewLaunchAfter(events, downstreamReviewId, downstream, restart.sequence);
}

/** Bind the result to one complete, authenticated launch after the required ordering boundary. */
function hasBoundReviewLaunchAfter(
    events: readonly ReviewDependencyTimelineEventLike[], downstreamReviewId: string,
    downstream: ReviewDependencyTimelineEventLike, afterSequence: number
): boolean {
    const latest = (predicate: (event: ReviewDependencyTimelineEventLike) => boolean) =>
        findLatestTimelineEventLike(events, predicate);
    const taskId = downstream.task_id;
    const identity = downstream.details?.reviewer_identity;
    const context = downstream.details?.review_context_sha256;
    const tree = downstream.details?.review_tree_state_sha256;
    const started = latest(event => event.event_type === 'REVIEWER_DELEGATION_STARTED'
        && normalizeTimelineReviewId(event) === downstreamReviewId && event.sequence < downstream.sequence);
    if (!started || started.sequence <= afterSequence) return false;
    if (!started || started.task_id !== taskId || started.actor !== 'orchestrator' || started.outcome !== 'INFO'
        || !started.integrity || !SHA256_PATTERN.test(String(started.integrity.event_sha256 || ''))
        || started.details?.reviewer_identity !== identity || started.details?.review_context_sha256 !== context
        || started.details?.review_tree_state_sha256 !== tree) return false;
    const attempt = String(started.details?.reviewer_launch_attempt_id || '').trim();
    const provider = String(started.details?.provider_invocation_id || started.details?.controller_invocation_id || '').trim();
    if (!attempt || !provider) return false;
    if (events.some(event => event !== started && event.event_type === 'REVIEWER_DELEGATION_STARTED'
        && normalizeTimelineReviewId(event) === downstreamReviewId
        && event.details?.reviewer_launch_attempt_id === attempt)) return false;
    const sameAttempt = (event: ReviewDependencyTimelineEventLike) => event.task_id === taskId
        && event.actor === 'orchestrator' && event.outcome === 'INFO' && !!event.integrity
        && SHA256_PATTERN.test(String(event.integrity.event_sha256 || ''))
        && normalizeTimelineReviewId(event) === downstreamReviewId && event.details?.reviewer_identity === identity
        && event.details?.reviewer_launch_attempt_id === attempt && event.details?.review_context_sha256 === context
        && event.details?.review_tree_state_sha256 === tree
        && (event.details?.provider_invocation_id || event.details?.controller_invocation_id) === provider;
    const completed = latest(event => event.event_type === 'REVIEWER_LAUNCH_COMPLETED' && sameAttempt(event)
        && event.sequence > started.sequence && event.sequence < downstream.sequence);
    const invocation = latest(event => event.event_type === 'REVIEWER_INVOCATION_ATTESTED' && sameAttempt(event)
        && event.sequence > (completed?.sequence ?? downstream.sequence) && event.sequence < downstream.sequence);
    const provenance = isPlainRecord(downstream.details?.reviewer_provenance) ? downstream.details.reviewer_provenance : null;
    return !!completed && !!invocation && SHA256_PATTERN.test(String(completed.details?.reviewer_launch_artifact_sha256 || ''))
        && completed.details?.reviewer_launch_artifact_sha256 === invocation.details?.reviewer_launch_artifact_sha256
        && provenance?.event_sha256 === invocation.integrity?.event_sha256
        && provenance?.task_sequence === invocation.integrity?.task_sequence;
}

function keepsBothReviews(
    restart: ReviewDependencyTimelineEventLike, taskId: string, preflight: string, order: ReviewPhaseOrder
): boolean {
    const lanes = readEvidenceOnlyRestartLanes(restart, taskId, preflight);
    return !!lanes && [order.upstreamReviewId, order.downstreamReviewId].every(id =>
        lanes.preserved.includes(id) && !lanes.invalidated.includes(id));
}

/** The caller must verify the entire native timeline before using this proof. */
export function isEvidenceOnlyPreservedReviewOrderValid(options: ReviewPhaseOrder & {
    verifiedTimeline: boolean;
    replayFloorSequence?: number | null;
    dependencyGraph?: CompiledReviewDependencyGraph | null;
}): boolean {
    if (!options.verifiedTimeline) return false;
    if (isEvidenceOnlyRelaunchedReviewOrderValid(options)) return true;
    const { events, downstreamReviewId, upstreamReviewId, downstreamPhaseSequence } = options;
    const latest = (predicate: (event: ReviewDependencyTimelineEventLike) => boolean) =>
        findLatestTimelineEventLike(events, predicate);
    const downstream = findLatestReviewRecord(events, downstreamReviewId);
    const upstream = findLatestReviewRecord(events, upstreamReviewId);
    const previousUpstream = latest(event => event.event_type === 'REVIEW_RECORDED'
        && normalizeTimelineReviewId(event) === upstreamReviewId && event.sequence < downstreamPhaseSequence);
    const compile = latest(event => event.event_type === 'COMPILE_GATE_PASSED' && event.sequence < downstreamPhaseSequence);
    if (!downstream || !upstream || !previousUpstream || !compile) return false;
    const taskId = String(downstream.task_id || '').trim();
    if (!taskId || downstream.sequence <= downstreamPhaseSequence
        || previousUpstream.sequence <= compile.sequence
        || [downstream, upstream, previousUpstream].some(event =>
            event.task_id !== taskId || event.actor !== 'gate' || event.outcome !== 'PASS')
        || !isAcceptedReviewTimelineRecord(previousUpstream) || !isAcceptedReviewTimelineRecord(downstream)
        || !isAcceptedReviewTimelineRecord(upstream) || !downstream.integrity) return false;
    if (events.some(event => event.sequence > downstream.sequence && startsNewTaskCycle(event))) return false;
    const recordHash = String(downstream.integrity.event_sha256 || '');
    const receiptHash = String(downstream.details?.receipt_sha256 || '');
    const contextHash = String(downstream.details?.review_context_sha256 || '');
    const treeHash = String(downstream.details?.review_tree_state_sha256 || '');
    const preflightHash = String(downstream.details?.preflight_sha256 || '');
    if (![recordHash, receiptHash, contextHash, treeHash, preflightHash].every(hash => SHA256_PATTERN.test(hash))
        || upstream.details?.review_tree_state_sha256 !== treeHash
        || previousUpstream.details?.review_tree_state_sha256 !== treeHash
        || upstream.details?.preflight_sha256 !== preflightHash
        || previousUpstream.details?.preflight_sha256 !== preflightHash) return false;
    if (events.some(event => event.event_type === 'REVIEW_RECORDED' && event.sequence > downstream.sequence
        && normalizeTimelineReviewId(event) === upstreamReviewId
        && (event.task_id !== taskId || event.actor !== 'gate' || event.outcome !== 'PASS'
            || !isAcceptedReviewTimelineRecord(event) || event.details?.review_tree_state_sha256 !== treeHash
            || event.details?.preflight_sha256 !== preflightHash))) return false;
    // A verified rebuild rebound the upstream PASS during review, before the unrelated restart.
    const restarts = events.filter(event => event.event_type === 'REVIEW_CYCLE_RESTARTED'
        && event.sequence > compile.sequence).sort((a, b) => a.sequence - b.sequence);
    if (upstream.details?.reused_existing_review === true && upstream.sequence < downstream.sequence) {
        return options.replayFloorSequence != null && options.replayFloorSequence <= compile.sequence
            && restarts.length > 0 && restarts[0].sequence > upstream.sequence
            && events.some(event => event.event_type === 'COMPILE_GATE_PASSED'
                && event.sequence > downstreamPhaseSequence && event.sequence < upstream.sequence)
            && restarts.every(restart => keepsBothReviews(restart, taskId, preflightHash, options));
    }
    // A profile-declared edge also invalidates its downstream lane when the upstream is invalidated.
    if (options.dependencyGraph?.source === 'profile') return false;
    const subsequent = restarts.filter(event => event.sequence > downstream.sequence);
    if (!subsequent.length || upstream.sequence <= subsequent[0].sequence) return false;
    let invalidatedUpstream = false;
    for (let index = 0; index < subsequent.length; index += 1) {
        const restart = subsequent[index];
        const restartLanes = readEvidenceOnlyRestartLanes(restart, taskId, preflightHash);
        if (!restartLanes || restartLanes.invalidated.includes(downstreamReviewId)
            || !restartLanes.preserved.includes(downstreamReviewId)) return false;
        if (restartLanes.invalidated.includes(upstreamReviewId)) {
            invalidatedUpstream = true;
            if (upstream.sequence <= restart.sequence) return false;
        }
        const nextRestartSequence = subsequent[index + 1]?.sequence ?? Number.POSITIVE_INFINITY;
        const accepted = latest(event => event.event_type === 'REVIEW_CONTEXT_REUSE_ACCEPTED'
            && normalizeTimelineReviewId(event) === downstreamReviewId
            && event.sequence > restart.sequence && event.sequence < nextRestartSequence);
        if (!accepted || (index === subsequent.length - 1 && accepted.sequence <= upstream.sequence)
            || accepted.task_id !== taskId || accepted.actor !== 'gate' || accepted.outcome !== 'PASS' || !accepted.integrity
            || !SHA256_PATTERN.test(String(accepted.integrity.event_sha256 || ''))
            || accepted.details?.current_pass_review_evidence !== true
            || accepted.details?.review_recorded_event_sha256 !== recordHash
            || accepted.details?.receipt_sha256 !== receiptHash
            || accepted.details?.review_context_sha256 !== contextHash
            || accepted.details?.preflight_sha256 !== preflightHash) return false;
    }
    return invalidatedUpstream;
}

/**
 * An evidence-only restart repeated the upstream lane while the downstream lane, prepared earlier, had not finished.
 * Its phase predates the repeated upstream result, but the downstream reviewer itself was started only after that
 * result, on the same reviewed tree and preflight. The caller must verify the entire native timeline first.
 */
export function isEvidenceOnlyRestartedUpstreamOrderValid(options: ReviewPhaseOrder): boolean {
    const { events, downstreamReviewId, upstreamReviewId, downstreamPhaseSequence } = options;
    const latest = (predicate: (event: ReviewDependencyTimelineEventLike) => boolean) =>
        findLatestTimelineEventLike(events, predicate);
    const restart = latest(event => event.event_type === 'REVIEW_CYCLE_RESTARTED');
    const downstream = findLatestReviewRecord(events, downstreamReviewId);
    const upstream = findLatestReviewRecord(events, upstreamReviewId);
    const previousUpstream = latest(event => event.event_type === 'REVIEW_RECORDED'
        && normalizeTimelineReviewId(event) === upstreamReviewId && event.sequence < downstreamPhaseSequence);
    const compile = latest(event => event.event_type === 'COMPILE_GATE_PASSED' && event.sequence < downstreamPhaseSequence);
    if (!restart || !downstream || !upstream || !previousUpstream || !compile) return false;
    const taskId = String(downstream.task_id || '').trim();
    const tree = String(downstream.details?.review_tree_state_sha256 || '');
    const preflight = String(downstream.details?.preflight_sha256 || '');
    const restartLanes = readEvidenceOnlyRestartLanes(restart, taskId, preflight);
    const context = String(downstream.details?.review_context_sha256 || '');
    const identity = String(downstream.details?.reviewer_identity || '');
    if (!taskId || !identity || ![tree, preflight, context].every(value => SHA256_PATTERN.test(value))
        || restart.sequence <= downstreamPhaseSequence || upstream.sequence <= restart.sequence
        || downstream.sequence <= upstream.sequence
        || previousUpstream.sequence <= compile.sequence
        || [previousUpstream, upstream, downstream].some(event => event.task_id !== taskId || event.actor !== 'gate' || event.outcome !== 'PASS'
            || !isAcceptedReviewTimelineRecord(event))
        || upstream.details?.review_tree_state_sha256 !== tree || upstream.details?.preflight_sha256 !== preflight
        || previousUpstream.details?.review_tree_state_sha256 !== tree || previousUpstream.details?.preflight_sha256 !== preflight
        || !restartLanes || !restartLanes.invalidated.includes(upstreamReviewId)
        || restartLanes.invalidated.includes(downstreamReviewId)) return false;
    // The downstream lane had not finished before the restart, and nothing reopened the cycle after it.
    if (events.some(event => event.event_type === 'REVIEW_RECORDED' && normalizeTimelineReviewId(event) === downstreamReviewId
        && event.sequence > downstreamPhaseSequence && event.sequence < restart.sequence)) return false;
    if (events.some(event => event.sequence > downstreamPhaseSequence && event !== restart && (
        event.event_type === 'REVIEW_CYCLE_RESTARTED' || startsNewTaskCycle(event)
    ))) return false;
    // The recorded downstream attempt was routed and started after the repeated upstream result.
    const routed = latest(event => event.event_type === 'REVIEWER_DELEGATION_ROUTED'
        && normalizeTimelineReviewId(event) === downstreamReviewId && event.sequence < downstream.sequence);
    const started = latest(event => event.event_type === 'REVIEWER_DELEGATION_STARTED'
        && normalizeTimelineReviewId(event) === downstreamReviewId && event.sequence < downstream.sequence);
    if (!routed || !started || routed.sequence <= upstream.sequence || started.sequence <= routed.sequence
        || started.task_id !== taskId || started.actor !== 'orchestrator' || started.outcome !== 'INFO'
        || !started.integrity || !SHA256_PATTERN.test(String(started.integrity.event_sha256 || ''))
        || started.details?.reviewer_identity !== identity || started.details?.review_context_sha256 !== context
        || started.details?.review_tree_state_sha256 !== tree) return false;
    return hasBoundReviewLaunchAfter(events, downstreamReviewId, downstream, routed.sequence);
}
