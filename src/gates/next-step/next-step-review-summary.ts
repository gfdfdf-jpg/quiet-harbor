import { isPlainRecord } from '../../core/records';
import { resolveLockedReviewFindingPolicyFromPreflight } from '../review/review-finding-disposition';
import { normalizePath } from '../shared/helpers';
import type { NextStepReviewSummary } from './next-step';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { readReviewTrust } from './next-step-review-artifact-readers';
import type { ReviewCycleState } from './next-step-review-cycle-state';
import { toNextStepBlockedReviewLanes } from './next-step-review-launch-planner';
import type { ReviewExecutionPolicySource } from './next-step-review-policy';

export type ReviewFindingPolicySummary = Pick<NextStepReviewSummary,
    'review_finding_policy_id' | 'review_finding_policy_source' | 'review_finding_policy_actions'>;

export function summarizeReviewFindingPolicy({ taskId, taskMode, preflight }: NextStepResolutionContext): ReviewFindingPolicySummary {
    const resolution = resolveLockedReviewFindingPolicyFromPreflight(
        preflight || {
            task_id: taskId,
            profile_policy_snapshot: isPlainRecord(taskMode?.profile_policy_snapshot)
                ? taskMode.profile_policy_snapshot
                : null
        }
    );
    return {
        review_finding_policy_id: resolution.policy.policy_id,
        review_finding_policy_source: resolution.source,
        review_finding_policy_actions: {
            ...resolution.policy.findings,
            residual_risk: resolution.policy.residual_risk,
            fix_all_on_blocking: resolution.fix_all_on_blocking === true,
            try_follow_up_delta: resolution.policy.try_follow_up_delta === true
        }
    };
}

/** The review state every answer of this invocation prints. */
export function buildNextStepReviewSummary(
    { reviewsRoot, taskId, preflight }: NextStepResolutionContext,
    { lanes: { requiredReviewTypes, reviewPolicyMode }, launchPlan }: ReviewCycleState,
    policy: { source: ReviewExecutionPolicySource; findings: ReviewFindingPolicySummary; scopeCategory: string | null }
): NextStepReviewSummary {
    const trust = readReviewTrust(reviewsRoot, taskId, requiredReviewTypes, policy.scopeCategory);
    return {
        required_reviews: requiredReviewTypes,
        review_execution_policy_mode: reviewPolicyMode,
        review_execution_policy_source: policy.source,
        ...policy.findings,
        launchable_review_types: launchPlan.launchable_review_types,
        blocked_review_lanes: toNextStepBlockedReviewLanes(launchPlan),
        failed_review_type: launchPlan.failed_review_type,
        next_review_type: launchPlan.next_review_type,
        blocked_review_dependencies: launchPlan.blocked_review_dependencies,
        ordinary_doc_review_skips: getOrdinaryDocReviewSkips(preflight),
        trust,
        trust_note: trust?.visible_summary_line || (
            requiredReviewTypes.length > 0
                ? 'Review trust is unavailable until required review receipts exist.'
                : null
        )
    };
}

function getOrdinaryDocReviewSkips(preflight: Record<string, unknown> | null): { path: string; pattern: string }[] {
    const triggers = isPlainRecord(preflight?.triggers) ? preflight.triggers : {};
    const matches = Array.isArray(triggers.ordinary_doc_path_matches)
        ? triggers.ordinary_doc_path_matches
        : [];
    return matches
        .map((entry) => {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                return null;
            }
            const raw = entry as Record<string, unknown>;
            const matchedPath = normalizePath(raw.path);
            const pattern = normalizePath(raw.pattern);
            return matchedPath && pattern ? { path: matchedPath, pattern } : null;
        })
        .filter((entry): entry is { path: string; pattern: string } => entry !== null)
        .sort((left, right) => left.path.localeCompare(right.path) || left.pattern.localeCompare(right.pattern));
}

/** The same summary while the unchanged scope still waits for the fix of this failed review. */
export function withFixNowReview(summary: NextStepReviewSummary, failedReviewType: string): NextStepReviewSummary {
    return {
        ...summary,
        launchable_review_types: [],
        blocked_review_lanes: summary.blocked_review_lanes.filter(lane => lane.review_type !== failedReviewType),
        failed_review_type: failedReviewType,
        next_review_type: failedReviewType,
        blocked_review_dependencies: []
    };
}
