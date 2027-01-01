import type { ClassifiedReviewRemediation, RequiredReviewLanes } from './review-remediation-decision-classification';
import {
    EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE,
    type ReviewRemediationDecisionClassification,
    type ReviewRemediationLaneDecision,
    type ReviewRemediationModePolicyValidationInputs,
    type ReviewRemediationReusableReceipt
} from './review-remediation-decision-contract';

type LaneOutcome = Pick<ReviewRemediationLaneDecision,
    'mode' | 'reuse_eligible' | 'satisfied' | 'satisfaction_source' | 'reason_code' | 'reason'>;
type LaneReason = Pick<ReviewRemediationLaneDecision, 'reason_code' | 'reason'>;

export interface LaneDecisionBasis {
    classification: ReviewRemediationDecisionClassification;
    classified: ClassifiedReviewRemediation;
    lanes: RequiredReviewLanes;
    /** Carried lanes that an evidence-only restart repeats in the mode of the restart that invalidated them. */
    carriedByEvidenceOnlyRestart: readonly string[];
    validationInputs?: ReviewRemediationModePolicyValidationInputs | null;
}

function explainMissingDeltaBase(
    reviewType: string,
    validationInputs: ReviewRemediationModePolicyValidationInputs | null | undefined
): LaneReason {
    if (validationInputs?.reviewedReviewTypes !== undefined && !validationInputs.reviewedReviewTypes.includes(reviewType)) {
        return {
            reason_code: 'first_review_requires_full',
            reason: `Lane '${reviewType}' has no earlier review; its first review must be FULL even though the frozen policy permits DELTA.`
        };
    }
    const laneFullReason = validationInputs?.laneFullReviewReasons?.[reviewType];
    return {
        reason_code: 'lane_requires_authenticated_previous_review',
        reason: laneFullReason ? `Lane '${reviewType}' needs FULL review: ${laneFullReason}.`
            : `Lane '${reviewType}' has no eligible earlier authenticated complete-scope coverage; FULL review is required before DELTA can be used.`
    };
}

/** Why the fix makes an invalidated lane repeat in FULL. */
function explainFullLane(reviewType: string, basis: LaneDecisionBasis): LaneReason {
    const { category, impact } = basis.classified;
    if (impact.fullFallbackFromDelta) {
        return {
            reason_code: 'authenticated_snapshot_requires_full_fallback',
            reason: `Authenticated remediation snapshot requires FULL review for '${reviewType}': ${impact.fullFallbackReason}.`
        };
    }
    if (impact.originOwnFullReason && reviewType === basis.lanes.current) {
        return {
            reason_code: 'authenticated_snapshot_requires_full_fallback',
            reason: `Lane '${reviewType}' started the restart and needs FULL review itself: ${impact.originOwnFullReason}.`
        };
    }
    if (basis.classification.source !== 'delta') {
        return {
            reason_code: 'runtime_fix_requires_full_fallback',
            reason: `Runtime remediation classification '${category}' invalidated '${reviewType}': `
                + `${impact.fullFallbackReason || 'authenticated DELTA authority is unavailable'}; `
                + 'FULL review is required.'
        };
    }
    const assessment = basis.classification.delta.mode_policy_assessment;
    const ownsCrossedBoundary = assessment?.full_review_types?.includes(reviewType) === true;
    if (reviewType !== basis.lanes.current
        && (assessment?.delta_eligible_review_types.includes(reviewType)
            || Boolean(impact.originOwnFullReason) && !ownsCrossedBoundary)
        && !basis.validationInputs?.deltaReadyReviewTypes?.includes(reviewType)) {
        return explainMissingDeltaBase(reviewType, basis.validationInputs);
    }
    return {
        reason_code: 'delta_policy_requires_full_lane',
        reason: assessment && ownsCrossedBoundary
            ? `The fix crosses a protected boundary that '${reviewType}' owns `
                + `(${assessment.protected_boundary_signals.join(', ')}); FULL review is required.`
            : `Frozen remediation mode policy does not permit DELTA for invalidated lane '${reviewType}'; FULL review is required.`
    };
}

function explainInvalidatedLane(reviewType: string, deltaEligible: boolean, basis: LaneDecisionBasis): LaneReason {
    if (basis.carriedByEvidenceOnlyRestart.includes(reviewType)) {
        return {
            reason_code: EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE,
            reason: `An earlier restart invalidated '${reviewType}' and it has not passed since; it repeats in the mode `
                + 'that restart chose, or in FULL when that restart cannot be authenticated.'
        };
    }
    if (basis.lanes.lostEvidence.includes(reviewType)) {
        return {
            reason_code: 'lost_review_evidence_requires_full',
            reason: `The recorded receipt or report of '${reviewType}' is missing or damaged; lost review evidence repeats `
                + 'that review in FULL.'
        };
    }
    return deltaEligible ? {
        reason_code: 'authenticated_delta_invalidated_lane',
        reason: `Authenticated remediation delta '${basis.classified.category}' invalidated '${reviewType}'; bounded DELTA review is required.`
    } : explainFullLane(reviewType, basis);
}

export function decideInvalidatedLane(
    reviewType: string,
    receipt: ReviewRemediationReusableReceipt | undefined,
    basis: LaneDecisionBasis
): LaneOutcome {
    const deltaEligible = basis.classified.impact.deltaEligibleReviewTypes.has(reviewType);
    const mode = deltaEligible ? 'DELTA' : 'FULL';
    if (receipt?.reuse_status === 'ACCEPTED' && receipt.findings_satisfied === true && receipt.evidence_kind === 'FRESH') {
        return {
            mode, reuse_eligible: false, satisfied: true, satisfaction_source: 'FRESH',
            reason_code: deltaEligible
                ? 'authenticated_delta_fresh_review_satisfied'
                : 'runtime_full_fresh_review_satisfied',
            reason: deltaEligible
                ? `Fresh authenticated review evidence satisfied bounded DELTA remediation for '${reviewType}'.`
                : `Fresh authenticated review evidence satisfied the FULL fallback for '${reviewType}'.`
        };
    }
    return {
        mode, reuse_eligible: false, satisfied: false, satisfaction_source: null,
        ...explainInvalidatedLane(reviewType, deltaEligible, basis)
    };
}

export function decideKeptLane(
    reviewType: string,
    receipt: ReviewRemediationReusableReceipt | undefined,
    basis: LaneDecisionBasis
): LaneOutcome {
    if (receipt?.reuse_status === 'ACCEPTED' && receipt.findings_satisfied === true) {
        return (receipt.evidence_kind ?? 'REUSED') === 'REUSED' ? {
            mode: 'REUSE', reuse_eligible: true, satisfied: true, satisfaction_source: 'REUSED',
            reason_code: 'authoritative_reuse_accepted',
            reason: `Authoritative reuse validation accepted satisfied current-cycle evidence for '${reviewType}'.`
        } : {
            mode: 'FULL', reuse_eligible: true, satisfied: true, satisfaction_source: 'FRESH',
            reason_code: 'authoritative_fresh_review_satisfied',
            reason: `Fresh authenticated FULL review evidence satisfied '${reviewType}' without reuse.`
        };
    }
    if (!receipt) {
        return {
            mode: 'FULL', reuse_eligible: true, satisfied: false, satisfaction_source: null,
            reason_code: 'authoritative_reuse_pending',
            reason: `Authoritative reuse validation has not accepted '${reviewType}'; FULL is the fail-closed fallback until build-review-context proves reuse.`
        };
    }
    // A kept review whose reuse fails repeats as a DELTA of the fix since its own last review, when that is allowed.
    const { impact } = basis.classified;
    const deltaAfterRejectedReuse = impact.deltaEligibleReviewTypes.has(reviewType);
    const laneFullReason = basis.validationInputs?.laneFullReviewReasons?.[reviewType]
        || (impact.fullFallbackFromDelta ? impact.fullFallbackReason : '');
    return {
        mode: deltaAfterRejectedReuse ? 'DELTA' : 'FULL',
        reuse_eligible: true, satisfied: false, satisfaction_source: null,
        reason_code: 'authoritative_reuse_rejected',
        reason: `Authoritative reuse validation rejected '${reviewType}': ${String(receipt.reason || 'accepted satisfied reuse evidence is unavailable')}. `
            + (deltaAfterRejectedReuse ? 'A bounded DELTA review of the fix since its own last review is required.'
                : `FULL review is required${laneFullReason ? `: ${laneFullReason}` : ''}.`)
    };
}
