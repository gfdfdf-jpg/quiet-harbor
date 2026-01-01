import * as path from 'node:path';
import { readValidationFile } from '../../core/project-validation-identity';
import { resolveCompiledReviewDependencyGraphFromPreflight, reviewDependenciesInvalidateDownstream } from '../../core/review-dependency-graph';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { pathsEqual } from '../review-reuse/review-reuse-telemetry-normalization';
import { readRestartReviewClassification } from './review-remediation-classification-evidence';
import { EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE, getAuthoritativeReviewRemediationDecisionViolations, resolvePersistedReviewRemediationLaneDecision,
    type ReviewRemediationLaneDecision, type ReviewRemediationDecisionClassification } from './review-remediation-decision-contract';
import type { ReviewRemediationReviewContract } from './review-remediation-review-contract';

export type RemediationTimelineEvent = Readonly<Record<string, unknown>>;
export type RemediationTimeline = readonly { readonly event: RemediationTimelineEvent }[];

/** One review lane of one preflight in the task history. */
export interface RestartLaneRequest {
    taskId: string;
    reviewType: string;
    preflightSha256: string;
    reviewsRoot: string;
}

export interface AuthenticatedRestartLane {
    index: number;
    decision: Record<string, unknown>;
    classification: ReviewRemediationDecisionClassification;
    lane: ReviewRemediationLaneDecision;
}

export type RestartDecision = Pick<AuthenticatedRestartLane, 'decision' | 'classification'>;

export const RESTART_CHAIN_BOUNDARY_EVENT_TYPES = new Set([
    'TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED'
]);

export function normalizeSha256(value: unknown): string {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : '';
}

export function taskEventSequence(event: RemediationTimelineEvent): number {
    const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
    const sequence = Number(integrity?.task_sequence);
    return Number.isInteger(sequence) && sequence > 0 ? sequence : 0;
}

/** The details of a passed review cycle restart of this task. */
export function readPassedRestartDetails(event: RemediationTimelineEvent, taskId: string): Record<string, unknown> | null {
    const details = isPlainRecord(event.details) ? event.details : null;
    return event.event_type === 'REVIEW_CYCLE_RESTARTED' && details?.task_id === taskId
        && details.event_type === 'REVIEW_CYCLE_RESTARTED' && details.status === 'PASSED' ? details : null;
}

export function readRecordedLane(
    decision: Record<string, unknown>,
    classification: ReviewRemediationDecisionClassification | undefined,
    reviewType: string
): ReviewRemediationLaneDecision | null {
    const recordedLane = Array.isArray(decision.lane_decisions)
        ? decision.lane_decisions.find((value) => isPlainRecord(value) && value.review_type === reviewType) : null;
    return isPlainRecord(recordedLane)
        ? resolvePersistedReviewRemediationLaneDecision(classification, recordedLane as unknown as ReviewRemediationLaneDecision) : null;
}

/** The review was made under exactly this restart decision. */
export function isDecisionOfExecution(
    decision: Record<string, unknown>,
    execution: Pick<ReviewRemediationReviewContract, 'authoritative_decision_sha256' | 'classification_sha256'>
): boolean {
    return normalizeSha256(decision.decision_sha256) === normalizeSha256(execution.authoritative_decision_sha256)
        && normalizeSha256(decision.classification_sha256) === normalizeSha256(execution.classification_sha256);
}

export function isEvidenceOnlyClassification(classification: ReviewRemediationDecisionClassification): boolean {
    return classification.source === 'runtime_fix' && isPlainRecord(classification.classification)
        && classification.classification.category === 'review_evidence_only';
}

export function isReusePendingLane(lane: ReviewRemediationLaneDecision): boolean {
    return lane.invalidated === false && lane.reason_code === 'authoritative_reuse_pending';
}

export function isEvidenceOnlyCarriedLane(entry: AuthenticatedRestartLane): boolean {
    return isEvidenceOnlyClassification(entry.classification) && entry.lane.invalidated && !entry.lane.satisfied
        && entry.lane.reason_code === EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE;
}

// Decision edges alone do not distinguish profile dependencies from the built-in execution order.
function hasOrderingOnlyGraph(options: RestartLaneRequest & { preflightPath?: string }, details: Record<string, unknown>): boolean {
    if (!options.preflightPath || details.detection_source !== 'review_evidence_only' || details.detected_changed_files_count !== 0
        || !Array.isArray(details.preserved_review_types) || !details.preserved_review_types.includes(options.reviewType)) return false;
    try {
        const { identity, bytes } = readValidationFile(options.reviewsRoot, path.relative(options.reviewsRoot, options.preflightPath));
        if (identity.sha256 !== options.preflightSha256) return false;
        const graph = resolveCompiledReviewDependencyGraphFromPreflight(JSON.parse(bytes.toString('utf8')));
        return graph !== null && !reviewDependenciesInvalidateDownstream(graph);
    } catch { return false; }
}

function withDownstreamReviews(
    reviewTypes: readonly string[],
    edges: ReadonlyArray<{ review_type: string; depends_on: string[] }>
): Set<string> {
    const reached = new Set(reviewTypes);
    for (let pass = 0; pass < edges.length; pass += 1) {
        for (const edge of edges) {
            if (edge.depends_on.some(upstream => reached.has(upstream))) reached.add(edge.review_type);
        }
    }
    return reached;
}

/** An ordering edge is not a dependency unless the authenticated profile declares it. */
export function canPreservePendingReview(
    options: RestartLaneRequest & { preflightPath?: string },
    restart: AuthenticatedRestartLane,
    details: Record<string, unknown>
): boolean {
    const { classification, decision, lane } = restart;
    if (!isEvidenceOnlyClassification(classification) || classification.source !== 'runtime_fix'
        || classification.classification.blocked_before_reuse === true
        || !Array.isArray(classification.classification.invalidated_review_types)
        || lane.mode !== 'FULL' || lane.reuse_eligible !== true || lane.satisfied !== false || !isReusePendingLane(lane)) return false;
    const invalidated = classification.classification.invalidated_review_types;
    if (invalidated.includes(options.reviewType)) return false;
    const downstream = withDownstreamReviews(invalidated, decision.dependency_edges as Array<{ review_type: string; depends_on: string[] }>);
    return !downstream.has(options.reviewType) || hasOrderingOnlyGraph(options, details);
}

/** A restart of the current preflight with a valid READY decision, its readable classification and one lane. */
export function readAuthenticatedRestartLane(options: RestartLaneRequest & {
    event: RemediationTimelineEvent;
    index: number;
}): AuthenticatedRestartLane | null {
    const details = readPassedRestartDetails(options.event, options.taskId);
    const preflightSha256 = normalizeSha256(options.preflightSha256);
    if (!details || options.event.outcome !== 'PASS'
        || !preflightSha256 || normalizeSha256(details.preflight_sha256) !== preflightSha256) return null;
    const decision = isPlainRecord(details.authoritative_review_decision) ? details.authoritative_review_decision : null;
    if (!decision || decision.status !== 'READY' || normalizeSha256(decision.preflight_sha256) !== preflightSha256
        || getAuthoritativeReviewRemediationDecisionViolations(decision, { expectedTaskId: options.taskId }).length > 0) return null;
    let classification: unknown;
    try {
        classification = readRestartReviewClassification({ reviewsRoot: options.reviewsRoot, taskId: options.taskId, details });
    } catch { return null; }
    if (!isPlainRecord(classification)) return null;
    const classificationSha256 = classification.source === 'runtime_fix' && isPlainRecord(classification.classification)
        ? sha256RedactedJsonPayload(classification.classification)
        : classification.source === 'delta' && isPlainRecord(classification.delta)
            ? normalizeSha256(classification.delta.classification_sha256) : '';
    if (!classificationSha256 || normalizeSha256(decision.classification_sha256) !== classificationSha256) return null;
    const typedClassification = classification as unknown as ReviewRemediationDecisionClassification;
    const lane = readRecordedLane(decision, typedClassification, options.reviewType);
    return lane && { index: options.index, decision, classification: typedClassification, lane };
}

/**
 * The restart that invalidated a lane an evidence-only restart carried forward. An evidence-only restart changes
 * neither the tree nor the preflight, so the carried lane repeats in the mode and under the authority of that
 * restart. A compile, a classification, a task entry or an unreadable restart in between ends the chain (FULL).
 */
export function resolveEvidenceOnlyCarriedLaneOrigin(options: RestartLaneRequest & {
    events: readonly RemediationTimelineEvent[];
    restartIndex: number;
}): AuthenticatedRestartLane | null {
    const carrying = readAuthenticatedRestartLane({ ...options, event: options.events[options.restartIndex], index: options.restartIndex });
    if (!carrying || !isEvidenceOnlyCarriedLane(carrying)) return null;
    for (let index = options.restartIndex - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:remediation_query_event');
        const event = options.events[index];
        if (RESTART_CHAIN_BOUNDARY_EVENT_TYPES.has(String(event.event_type))) return null;
        if (event.event_type !== 'REVIEW_CYCLE_RESTARTED') continue;
        const prior = readAuthenticatedRestartLane({ ...options, event, index });
        if (!prior) return null;
        if (isEvidenceOnlyCarriedLane(prior)) continue;
        return prior.lane.invalidated && !prior.lane.satisfied && (prior.lane.mode === 'FULL' || prior.lane.mode === 'DELTA')
            ? prior : null;
    }
    return null;
}

/** The newest restart of this preflight that recorded a decision; the lane is null when the decision does not name it. */
export function findLatestRestartDecision(
    request: RestartLaneRequest,
    events: RemediationTimeline
): (RestartDecision & { index: number; lane: ReviewRemediationLaneDecision | null }) | null {
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:remediation_query_event');
        const details = readPassedRestartDetails(events[index].event, request.taskId);
        if (!details || String(details.preflight_sha256 || '').trim().toLowerCase() !== request.preflightSha256
            || !isPlainRecord(details.authoritative_review_decision)) continue;
        const decision = details.authoritative_review_decision;
        let recorded: unknown;
        try {
            recorded = readRestartReviewClassification({ reviewsRoot: request.reviewsRoot, taskId: request.taskId, details });
        } catch { return null; }
        if (!isPlainRecord(recorded)) continue;
        const classification = recorded as unknown as ReviewRemediationDecisionClassification;
        return { index, decision, classification, lane: readRecordedLane(decision, classification, request.reviewType) };
    }
    return null;
}

/** The restart whose fix keeps a DELTA review of an earlier preflight. */
export function findDeltaPreservingRestart(request: RestartLaneRequest, events: RemediationTimeline): AuthenticatedRestartLane | null {
    let skipped: Record<string, unknown> | null = null;
    for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index].event;
        const details = isPlainRecord(event.details) ? event.details : null;
        // Behind a skipped evidence-only restart, a compile or task boundary ends the chain, as on the FULL path.
        if (skipped && RESTART_CHAIN_BOUNDARY_EVENT_TYPES.has(String(event.event_type))) return null;
        if (event.event_type !== 'REVIEW_CYCLE_RESTARTED' || details?.task_id !== request.taskId
            || normalizeSha256(details.preflight_sha256) !== request.preflightSha256) continue;
        const restart = readAuthenticatedRestartLane({ ...request, event, index });
        if (!restart) return null;
        if (skipped && (!normalizeSha256(details.compile_evidence_sha256)
            || !pathsEqual(String(details.compile_evidence_path || ''), String(skipped.compile_evidence_path || ''))
            || normalizeSha256(details.compile_evidence_sha256) !== normalizeSha256(skipped.compile_evidence_sha256))) return null;
        // An evidence-only restart that left this lane pending changed nothing it reviewed, as on the FULL path.
        if (isEvidenceOnlyClassification(restart.classification) && isReusePendingLane(restart.lane)) { skipped = details; continue; }
        return restart;
    }
    return null;
}
