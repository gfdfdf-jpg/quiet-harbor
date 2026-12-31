import { countNextStepWork } from '../../core/next-step-measurement';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import {
    getReviewExecutionDependencies,
    getReviewExecutionPreparationOrder
} from '../../core/review-execution-policy';
import { reviewDependenciesInvalidateDownstream, resolveReviewDependencyDownstreamReachability,
    type CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import {
    classifyDeltaRemediation,
    classifyRuntimeFixRemediation,
    type ClassifiedReviewRemediation,
    type RequiredReviewLanes
} from './review-remediation-decision-classification';
import {
    normalizeReviewType,
    type AuthoritativeReviewRemediationDecision,
    type ResolveAuthoritativeReviewRemediationDecisionOptions,
    type ReviewRemediationLaneDecision,
    type ReviewRemediationReusableReceipt
} from './review-remediation-decision-contract';
import { decideInvalidatedLane, decideKeptLane, type LaneDecisionBasis } from './review-remediation-lane-decision';

export { resolveProfilePolicySnapshotSha256 } from './review-remediation-decision-classification';
export {
    EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE,
    getAuthoritativeReviewRemediationDecisionViolations,
    resolvePersistedReviewRemediationLaneDecision
} from './review-remediation-decision-contract';
export type {
    AuthoritativeReviewRemediationDecision,
    ResolveAuthoritativeReviewRemediationDecisionOptions,
    ReviewRemediationDecisionClassification,
    ReviewRemediationDecisionMode,
    ReviewRemediationLaneDecision,
    ReviewRemediationModePolicyValidationInputs,
    ReviewRemediationReusableReceipt,
    ReviewRemediationRuntimeFixClassification
} from './review-remediation-decision-contract';

function canonicalRequiredReviewTypes(
    requiredReviews: Record<string, boolean>,
    dependencyGraph?: CompiledReviewDependencyGraph | null
): string[] {
    const required = Object.entries(requiredReviews)
        .filter(([, enabled]) => (countNextStepWork('visit:review-remediation-recovery-routing:event:328'), enabled === true))
        .map(([reviewType]) => (countNextStepWork('visit:review-remediation-recovery-routing:event:328'), normalizeReviewType(reviewType, 'required review type')));
    if (dependencyGraph) {
        const requiredSet = new Set(required);
        const missingFromGraph = required.filter((reviewType) => !dependencyGraph.nodes.includes(reviewType));
        if (missingFromGraph.length > 0) {
            throw new Error(
                `Required remediation recovery lanes are missing from the frozen dependency graph: ${missingFromGraph.join(', ')}.`
            );
        }
        return dependencyGraph.preparation_order.filter((reviewType) => requiredSet.has(reviewType));
    }
    const order = getReviewExecutionPreparationOrder();
    return [...new Set(required)].sort((left, right) => {
        const leftIndex = order.indexOf(left);
        const rightIndex = order.indexOf(right);
        return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex)
            - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex)
            || left.localeCompare(right);
    });
}

function sealLaneDecision(lane: Omit<ReviewRemediationLaneDecision, 'reason_sha256'>): ReviewRemediationLaneDecision {
    return { ...lane, reason_sha256: sha256RedactedJsonPayload(lane as unknown as Record<string, unknown>) };
}

function buildDecision(options: {
    taskId: string;
    currentReviewType: string;
    classificationSource: AuthoritativeReviewRemediationDecision['classification_source'];
    classified: ClassifiedReviewRemediation;
    dependencyEdges: AuthoritativeReviewRemediationDecision['dependency_edges'];
    laneDecisions: ReviewRemediationLaneDecision[];
    rejectedReuseReviewTypes: string[];
    blockedReasons: string[];
}): AuthoritativeReviewRemediationDecision {
    const { classified } = options;
    const reviewTypes = (selected: (lane: ReviewRemediationLaneDecision) => boolean): string[] => (
        options.laneDecisions.filter(selected).map((lane) => lane.review_type)
    );
    const decisionWithoutHash: Omit<AuthoritativeReviewRemediationDecision, 'decision_sha256'> = {
        schema_version: 1,
        status: options.blockedReasons.length > 0 ? 'BLOCKED' : 'READY',
        task_id: options.taskId,
        current_review_type: options.currentReviewType,
        classification_source: options.classificationSource,
        classification_sha256: classified.classificationSha256,
        category: classified.category,
        profile_policy_snapshot_sha256: classified.profilePolicySnapshotSha256,
        policy_id: classified.policyId,
        policy_legacy_fallback: classified.policyLegacyFallback,
        invalidated_review_types: reviewTypes((lane) => lane.invalidated),
        preserved_review_types: reviewTypes((lane) => !lane.invalidated),
        reused_review_types: reviewTypes((lane) => lane.satisfaction_source === 'REUSED'),
        satisfied_review_types: reviewTypes((lane) => lane.satisfied),
        rejected_reuse_review_types: options.rejectedReuseReviewTypes,
        dependency_edges: options.dependencyEdges,
        lane_decisions: options.laneDecisions,
        blocked_reasons: options.blockedReasons
    };
    return {
        ...decisionWithoutHash,
        decision_sha256: sha256RedactedJsonPayload(decisionWithoutHash as unknown as Record<string, unknown>)
    };
}

function indexReusableReceipts(
    receipts: readonly ReviewRemediationReusableReceipt[],
    requiredReviewTypes: readonly string[],
    blockedReasons: string[]
): Map<string, ReviewRemediationReusableReceipt> {
    const receiptByReviewType = new Map<string, ReviewRemediationReusableReceipt>();
    for (const receipt of receipts) {
        try {
            const reviewType = normalizeReviewType(receipt.review_type, 'reusable receipt review_type');
            if (!requiredReviewTypes.includes(reviewType)) {
                blockedReasons.push(`reusable receipt '${reviewType}' is not a currently required review lane.`);
            } else if (receiptByReviewType.has(reviewType)) {
                blockedReasons.push(`reusable receipt '${reviewType}' is duplicated.`);
            } else if (!['ACCEPTED', 'REJECTED'].includes(receipt.reuse_status)) {
                blockedReasons.push(`reusable receipt '${reviewType}' has unsupported reuse_status.`);
            } else if (receipt.evidence_kind && !['REUSED', 'FRESH'].includes(receipt.evidence_kind)) {
                blockedReasons.push(`reusable receipt '${reviewType}' has unsupported evidence_kind.`);
            } else {
                receiptByReviewType.set(reviewType, receipt);
            }
        } catch (error: unknown) {
            blockedReasons.push(error instanceof Error ? error.message : String(error));
        }
    }
    return receiptByReviewType;
}

/**
 * An evidence-only restart owns the lane whose evidence was lost and the lanes depending on it; the other carried
 * lanes repeat because of an earlier restart and keep that restart's mode.
 */
function resolveCarriedByEvidenceOnlyRestart(
    lanes: RequiredReviewLanes,
    dependencyGraph: CompiledReviewDependencyGraph | null | undefined
): string[] {
    const ownReviewTypes = dependencyGraph && reviewDependenciesInvalidateDownstream(dependencyGraph)
        ? resolveReviewDependencyDownstreamReachability(dependencyGraph, [lanes.current]).affected_review_ids
        : [lanes.current];
    return lanes.carried.filter((reviewType) => !ownReviewTypes.includes(reviewType));
}

function decideLanes(
    basis: LaneDecisionBasis,
    receiptByReviewType: ReadonlyMap<string, ReviewRemediationReusableReceipt>,
    dependencyEdges: AuthoritativeReviewRemediationDecision['dependency_edges']
): ReviewRemediationLaneDecision[] {
    const invalidatedSet = new Set(basis.classified.impact.invalidatedReviewTypes);
    return dependencyEdges.map(({ review_type: reviewType, depends_on: dependsOn }) => {
        const invalidated = invalidatedSet.has(reviewType);
        const receipt = receiptByReviewType.get(reviewType);
        const outcome = invalidated ? decideInvalidatedLane(reviewType, receipt, basis) : decideKeptLane(reviewType, receipt, basis);
        return sealLaneDecision({
            review_type: reviewType,
            mode: outcome.mode,
            reuse_eligible: outcome.reuse_eligible,
            satisfied: outcome.satisfied,
            satisfaction_source: outcome.satisfaction_source,
            invalidated,
            depends_on: dependsOn,
            invalidated_downstream_review_types: invalidated
                ? dependencyEdges.filter((edge) => edge.review_type !== reviewType
                    && invalidatedSet.has(edge.review_type)
                    && edge.depends_on.includes(reviewType)).map((edge) => edge.review_type)
                : [],
            reason_code: outcome.reason_code,
            reason: outcome.reason
        });
    });
}

export function resolveAuthoritativeReviewRemediationDecision(
    options: ResolveAuthoritativeReviewRemediationDecisionOptions
): AuthoritativeReviewRemediationDecision {
    const { classification } = options;
    const taskId = String(options.taskId || '').trim();
    const currentReviewType = normalizeReviewType(options.currentReviewType, 'current review type');
    const requiredReviewTypes = canonicalRequiredReviewTypes(
        options.requiredReviews,
        options.reviewDependencyGraph
    );
    const dependencyEdges = requiredReviewTypes.map((reviewType) => ({
        review_type: reviewType,
        depends_on: getReviewExecutionDependencies(
            reviewType,
            options.requiredReviews,
            options.reviewExecutionPolicyMode,
            options.reviewDependencyGraph
        ).filter((dependency) => requiredReviewTypes.includes(dependency))
    }));
    const blockedReasons: string[] = [];
    if (!taskId || options.taskId !== taskId) {
        blockedReasons.push('task id is not canonical.');
    }
    if (!requiredReviewTypes.includes(currentReviewType)) {
        blockedReasons.push(`current review type '${currentReviewType}' is not currently required.`);
    }
    const lanes: RequiredReviewLanes = {
        current: currentReviewType,
        required: requiredReviewTypes,
        carried: requiredReviewTypes.filter((reviewType) => (
            options.carriedInvalidatedReviewTypes?.includes(reviewType) === true
        )),
        // A runtime fix already repeats every review in FULL; a delta decision must not keep or DELTA a review whose evidence is lost.
        lostEvidence: requiredReviewTypes.filter((reviewType) => (
            classification.source === 'delta'
            && options.modePolicyValidationInputs?.lostEvidenceReviewTypes?.includes(reviewType) === true
        ))
    };
    const classified = classification.source === 'delta'
        ? classifyDeltaRemediation(taskId, classification, lanes, options, blockedReasons)
        : classifyRuntimeFixRemediation(classification.classification, lanes, blockedReasons);
    const receiptByReviewType = indexReusableReceipts(options.reusableReceipts ?? [], requiredReviewTypes, blockedReasons);
    const decision = { taskId, currentReviewType, classificationSource: classification.source, classified, dependencyEdges };
    if (blockedReasons.length > 0) {
        const reason = `Authoritative remediation decision is blocked: ${blockedReasons.join(' ')}`;
        const laneDecisions = dependencyEdges.map((edge) => sealLaneDecision({
            review_type: edge.review_type,
            mode: 'FULL',
            reuse_eligible: false,
            satisfied: false,
            satisfaction_source: null,
            invalidated: true,
            depends_on: edge.depends_on,
            invalidated_downstream_review_types: [],
            reason_code: 'trust_boundary_blocked',
            reason
        }));
        return buildDecision({ ...decision, laneDecisions, rejectedReuseReviewTypes: [], blockedReasons });
    }
    const laneDecisions = decideLanes({
        classification,
        classified,
        lanes,
        carriedByEvidenceOnlyRestart: classification.source === 'runtime_fix' && classified.category === 'review_evidence_only'
            ? resolveCarriedByEvidenceOnlyRestart(lanes, options.reviewDependencyGraph) : [],
        validationInputs: options.modePolicyValidationInputs
    }, receiptByReviewType, dependencyEdges);
    const rejectedReuseReviewTypes = laneDecisions
        .filter((lane) => !lane.satisfied && receiptByReviewType.has(lane.review_type)).map((lane) => lane.review_type);
    return buildDecision({ ...decision, laneDecisions, rejectedReuseReviewTypes, blockedReasons: [] });
}
