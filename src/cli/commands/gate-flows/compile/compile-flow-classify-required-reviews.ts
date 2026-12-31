import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import type { resolveTaskProfileSelection } from '../../../../policy/task-profile-selection';

export type EffectiveTaskPolicy = ReturnType<typeof resolveTaskProfileSelection>['effective_policy'];

export function reconcileProfileGuardrailsWithRequiredReviews(
    guardrails: unknown,
    requiredReviews: Record<string, boolean>
): unknown {
    if (!guardrails || typeof guardrails !== 'object' || Array.isArray(guardrails)) {
        return guardrails;
    }
    const guardrailRecord = guardrails as Record<string, unknown>;
    if (!Array.isArray(guardrailRecord.decisions)) {
        return guardrails;
    }

    return {
        ...guardrailRecord,
        decisions: guardrailRecord.decisions.map((decision) => {
            if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
                return decision;
            }
            const decisionRecord = decision as Record<string, unknown>;
            const reviewType = typeof decisionRecord.review_type === 'string' ? decisionRecord.review_type : '';
            if (!reviewType) {
                return decision;
            }
            if (requiredReviews[reviewType] !== true && decisionRecord.effective_value === true) {
                return {
                    ...decisionRecord,
                    effective_value: false,
                    decision: 'not_required_by_preflight',
                    reason: `${reviewType} review not required because preflight required_reviews.${reviewType}=false; profile diagnostics must match lifecycle review requirements`
                };
            }
            if (requiredReviews[reviewType] !== true || decisionRecord.effective_value === true) {
                return decision;
            }

            return {
                ...decisionRecord,
                effective_value: true,
                decision: 'preflight_required',
                reason: `${reviewType} review kept because preflight required_reviews.${reviewType}=true; profile diagnostics must match lifecycle review requirements`
            };
        })
    };
}

export function requiresCodeReviewSafetyFloor(
    result: ClassifyChangeResult,
    policy: EffectiveTaskPolicy | null
): boolean {
    return result.mode === 'FULL_PATH'
        && (result.scope_category === 'code' || result.scope_category === 'mixed')
        && policy?.guardrail_diagnostics?.is_code_changing_task === true
        && policy.guardrail_diagnostics.decisions.some(decision =>
            decision.review_type === 'code' && decision.effective_value === true);
}

export function applyEffectiveTaskPolicyToPreflightResult(
    result: ClassifyChangeResult,
    effectiveTaskPolicy: EffectiveTaskPolicy
): void {
    const guardrailDecisions = new Map(
        (effectiveTaskPolicy.guardrail_diagnostics?.decisions || []).map((decision) => [decision.review_type, decision])
    );
    const codeReviewSafetyFloor = requiresCodeReviewSafetyFloor(result, effectiveTaskPolicy);
    for (const [reviewType, currentValue] of Object.entries(result.required_reviews)) {
        const guardrailDecision = guardrailDecisions.get(reviewType);
        if (guardrailDecision?.decision === 'zero_diff_no_reviewable_scope') {
            result.required_reviews[reviewType] = false;
        } else if (currentValue === true) {
            result.required_reviews[reviewType] = true;
        } else if (
            guardrailDecision?.effective_value === true
            && (
                guardrailDecision.profile_wanted === true
                || guardrailDecision.decision === 'profile_forced'
                || guardrailDecision.decision === 'domain_triggered'
                || (reviewType === 'code' && codeReviewSafetyFloor)
            )
        ) {
            result.required_reviews[reviewType] = true;
        } else {
            result.required_reviews[reviewType] = false;
        }
    }
    result.profile_guardrails = reconcileProfileGuardrailsWithRequiredReviews(
        effectiveTaskPolicy.guardrail_diagnostics,
        result.required_reviews
    );
}
