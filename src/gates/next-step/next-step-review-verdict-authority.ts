import { getEffectiveReviewLaneContract } from '../../policy/effective-review-lane-set';
import { resolveReviewContextLaneBinding } from '../review-context/review-context-lane';

export interface NextStepReviewVerdictAuthority {
    passToken: string;
    failToken: string;
    violations: string[];
}

export function resolveVerifiedFindingsVerdict(
    reviewType: string, blockingCount: number, passToken: string, failToken: string
) {
    if (blockingCount > 0) {
        return {
            token: failToken || null,
            violation: `review findings validation artifact contains fix_now findings or residual risks; fix implementation and rerun compile plus '${reviewType}' review before launching dependent reviews`
        };
    }
    return { token: passToken || null, violation: null };
}

export function resolveNextStepReviewVerdictAuthority(
    preflight: Record<string, unknown> | null,
    reviewType: string
): NextStepReviewVerdictAuthority {
    try {
        const lane = getEffectiveReviewLaneContract(preflight, reviewType, { allowLegacyBuiltInFallback: true });
        const tokens = preflight?.effective_review_snapshot !== undefined
            ? resolveReviewContextLaneBinding(preflight, reviewType).verdict_tokens
            : { pass: lane.pass_token, fail: lane.fail_token };
        return {
            passToken: tokens.pass,
            // Retain the reader's historical code-failure spelling; the shared parser accepts both aliases.
            failToken: lane.id === 'code' && tokens.fail === 'REVIEW FAILED' ? 'CODE REVIEW FAILED' : tokens.fail,
            violations: []
        };
    } catch (error: unknown) {
        return {
            passToken: '',
            failToken: '',
            violations: [`Review verdict authority is invalid: ${error instanceof Error ? error.message : String(error)}`]
        };
    }
}
