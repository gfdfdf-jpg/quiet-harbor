import {
    getCompiledReviewDependencyGraphViolations,
    type CompiledReviewDependencyGraph
} from './review-dependency-graph-contract';
import {
    findLatestReviewRecord,
    findLatestTimelineEventLike,
    isAcceptedReviewTimelineRecord,
    normalizeTimelineReviewId,
    type ReviewDependencyTimelineEventLike
} from './review-dependency-timeline-events';
import {
    isEvidenceOnlyPreservedReviewOrderValid,
    isEvidenceOnlyRestartedUpstreamOrderValid,
    type ReviewPhaseOrder
} from './review-evidence-only-order-proofs';

export type ReviewDependencyTimelineOrderViolationCode =
    | 'missing_upstream_record'
    | 'unaccepted_upstream_record'
    | 'stale_upstream_record'
    | 'downstream_started_early';

export interface ReviewDependencyTimelineOrderViolation {
    code: ReviewDependencyTimelineOrderViolationCode;
    downstream_review_id: string;
    upstream_review_id: string;
    downstream_phase_sequence: number;
    upstream_record_sequence: number | null;
}

interface DownstreamReviewPhaseOrder extends ReviewPhaseOrder {
    isVerifiedTimeline: () => boolean;
    dependencyGraph?: CompiledReviewDependencyGraph | null;
    /** Start of the current compile cycle when an authenticated repeat of the same compile did not begin a new one. */
    compileFloorSequence?: number | null;
}

/**
 * The one order rule required-reviews-check and completion-gate apply to a downstream review phase: it must not have
 * started before the latest upstream result, except when that result rebinds an earlier one by reuse, or an
 * authenticated evidence-only restart provably preserved or relaunched the order. `isVerifiedTimeline` is evaluated
 * only when an evidence-only proof is needed.
 */
export function isDownstreamReviewPhaseOrderValid(options: DownstreamReviewPhaseOrder): boolean {
    const { events, downstreamReviewId, upstreamReviewId, downstreamPhaseSequence } = options;
    const upstream = findLatestReviewRecord(events, upstreamReviewId);
    if (!upstream || upstream.sequence <= downstreamPhaseSequence) return true;
    const { compileFloorSequence } = options;
    const floor = events.reduce((sequence, event) => compileFloorSequence == null && event.event_type === 'COMPILE_GATE_PASSED'
        || event.event_type === 'REVIEW_CYCLE_RESTARTED' ? Math.max(sequence, event.sequence) : sequence,
    compileFloorSequence ?? Number.NEGATIVE_INFINITY);
    if (upstream.details?.reused_existing_review === true && events.some(event => event.sequence < downstreamPhaseSequence
        && event.sequence >= floor && event.event_type === 'REVIEW_RECORDED'
        && normalizeTimelineReviewId(event) === upstreamReviewId && isAcceptedReviewTimelineRecord(event))) return true;
    if (!options.isVerifiedTimeline()) return false;
    const proof = { events, downstreamReviewId, upstreamReviewId, downstreamPhaseSequence };
    return isEvidenceOnlyPreservedReviewOrderValid({ ...proof, verifiedTimeline: true, dependencyGraph: options.dependencyGraph,
        replayFloorSequence: compileFloorSequence })
        || isEvidenceOnlyRestartedUpstreamOrderValid(proof);
}

function buildOrderViolation(
    code: ReviewDependencyTimelineOrderViolationCode,
    order: DownstreamReviewPhaseOrder,
    upstreamRecord: ReviewDependencyTimelineEventLike | null
): ReviewDependencyTimelineOrderViolation {
    return {
        code,
        downstream_review_id: order.downstreamReviewId,
        upstream_review_id: order.upstreamReviewId,
        downstream_phase_sequence: order.downstreamPhaseSequence,
        upstream_record_sequence: upstreamRecord ? upstreamRecord.sequence : null
    };
}

function getUpstreamRecordViolationCode(
    order: DownstreamReviewPhaseOrder,
    upstreamRecord: ReviewDependencyTimelineEventLike | null,
    latestCompileSequence: number | null
): ReviewDependencyTimelineOrderViolationCode | null {
    if (!upstreamRecord) return 'missing_upstream_record';
    if (!isAcceptedReviewTimelineRecord(upstreamRecord)) return 'unaccepted_upstream_record';
    if (latestCompileSequence != null && upstreamRecord.sequence < latestCompileSequence) return 'stale_upstream_record';
    return isDownstreamReviewPhaseOrderValid(order) ? null : 'downstream_started_early';
}

/**
 * An evidence-only restart may keep a completed downstream lane, or let a prepared one finish after the
 * repeated upstream result. Check its original phase with the same rule completion uses, instead of
 * silently dropping the phase that predates the restart.
 */
function collectRetainedPhaseViolations(
    lane: Omit<DownstreamReviewPhaseOrder, 'upstreamReviewId' | 'downstreamPhaseSequence'>
        & { dependencyGraph: CompiledReviewDependencyGraph },
    restartSequence: number,
    violations: ReviewDependencyTimelineOrderViolation[],
    replayFloor?: (lane: string) => number | null
): void {
    const { events, downstreamReviewId, dependencyGraph } = lane;
    const phase = findLatestTimelineEventLike(events, event => event.event_type === 'REVIEW_PHASE_STARTED'
        && normalizeTimelineReviewId(event) === downstreamReviewId
        && event.sequence < restartSequence);
    const record = findLatestReviewRecord(events, downstreamReviewId);
    if (!(phase && record && record.sequence > phase.sequence)) {
        return;
    }
    for (const upstreamReviewId of dependencyGraph.dependencies[downstreamReviewId] || []) {
        const upstream = findLatestReviewRecord(events, upstreamReviewId);
        const compileFloorSequence = upstream && upstream.sequence > phase.sequence
            && upstream.details?.reused_existing_review === true && lane.isVerifiedTimeline()
            ? replayFloor?.(downstreamReviewId) : null;
        const order = { ...lane, upstreamReviewId, downstreamPhaseSequence: phase.sequence, compileFloorSequence };
        if (upstream && !isDownstreamReviewPhaseOrderValid(order)) {
            violations.push(buildOrderViolation('downstream_started_early', order, upstream));
        }
    }
}

/**
 * Validates launch-time ordering against the same frozen DAG used by launch
 * routing. It deliberately does not replace receipt, scope, or provenance
 * checks; consumers add those independent trust checks separately.
 */
export function getReviewDependencyTimelineOrderViolations(
    dependencyGraph: CompiledReviewDependencyGraph,
    events: readonly ReviewDependencyTimelineEventLike[],
    options: { verifiedTimeline?: boolean; replayFloor?: (lane: string) => number | null } = {}
): ReviewDependencyTimelineOrderViolation[] {
    const graphViolations = getCompiledReviewDependencyGraphViolations(dependencyGraph);
    if (graphViolations.length > 0) {
        throw new Error(`Cannot validate review dependency timeline order from an invalid graph: ${graphViolations.join('; ')}`);
    }
    const latestCompileSequence = findLatestTimelineEventLike(
        events,
        (event) => event.event_type === 'COMPILE_GATE_PASSED'
    )?.sequence ?? null;
    const latestReviewCycleRestart = findLatestTimelineEventLike(
        events,
        (event) => event.event_type === 'REVIEW_CYCLE_RESTARTED'
    );
    const latestReviewCycleRestartSequence = latestReviewCycleRestart?.sequence ?? null;
    const timelineOrderFloorSequence = Math.max(
        latestCompileSequence ?? Number.NEGATIVE_INFINITY,
        latestReviewCycleRestartSequence ?? Number.NEGATIVE_INFINITY
    );
    const typedReviewPhasesPresent = events.some((event) => (
        event.event_type === 'REVIEW_PHASE_STARTED' && normalizeTimelineReviewId(event) !== ''
    ));
    const latestUntypedReviewPhase = typedReviewPhasesPresent
        ? null
        : findLatestTimelineEventLike(events, (event) => event.event_type === 'REVIEW_PHASE_STARTED');
    const violations: ReviewDependencyTimelineOrderViolation[] = [];

    for (const downstreamReviewId of dependencyGraph.preparation_order) {
        const phaseOrder = {
            events, downstreamReviewId, isVerifiedTimeline: () => options.verifiedTimeline === true, dependencyGraph
        };
        const typedDownstreamPhases = events.filter((event) => (
            event.event_type === 'REVIEW_PHASE_STARTED'
            && normalizeTimelineReviewId(event) === downstreamReviewId
            && event.sequence >= timelineOrderFloorSequence
        ));
        const downstreamPhases = typedDownstreamPhases.length > 0
            ? typedDownstreamPhases
            : latestUntypedReviewPhase
                && latestUntypedReviewPhase.sequence >= timelineOrderFloorSequence
                ? [latestUntypedReviewPhase]
                : [];
        if (downstreamPhases.length === 0) {
            if (latestReviewCycleRestart?.details?.detection_source === 'review_evidence_only'
                && (latestCompileSequence == null || latestReviewCycleRestart.sequence >= latestCompileSequence)) {
                collectRetainedPhaseViolations(phaseOrder, latestReviewCycleRestart.sequence, violations, options.replayFloor);
            }
            continue;
        }
        for (const downstreamPhase of downstreamPhases) {
            for (const upstreamReviewId of dependencyGraph.dependencies[downstreamReviewId] || []) {
                const order = { ...phaseOrder, upstreamReviewId, downstreamPhaseSequence: downstreamPhase.sequence };
                const upstreamRecord = findLatestReviewRecord(events, upstreamReviewId);
                const code = getUpstreamRecordViolationCode(order, upstreamRecord, latestCompileSequence);
                if (code) {
                    violations.push(buildOrderViolation(code, order, upstreamRecord));
                }
            }
        }
    }
    return violations;
}
