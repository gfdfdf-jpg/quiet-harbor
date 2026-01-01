import type { CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import {
    getReviewExecutionPreparationOrder,
    type EffectiveReviewExecutionPolicyMode
} from '../../core/review-execution-policy';
import { resolveEffectiveReviewLaneSetOrLegacy } from '../../policy/effective-review-lane-set';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';

/** The required reviews of this cycle, the policy that orders them and what each lane has recorded. */
export interface RequiredReviewLanes {
    requiredReviewTypes: string[];
    requiredReviews: Record<string, boolean>;
    reviewPolicyMode: EffectiveReviewExecutionPolicyMode;
    dependencyGraph: CompiledReviewDependencyGraph | null;
    reviewStates: readonly ReviewArtifactState[];
    isReviewSatisfied: (state: ReviewArtifactState) => boolean;
}

/** Presentation order is separate from the immutable dependency graph's launch order. */
export function resolveNextStepRequiredReviewTypes(preflight: Record<string, unknown> | null): string[] {
    const laneSet = resolveEffectiveReviewLaneSetOrLegacy(preflight);
    const required = new Set(laneSet.required_review_ids);
    const builtInOrder = getReviewExecutionPreparationOrder();
    const builtInIds = new Set(builtInOrder);
    return [
        ...builtInOrder.filter(id => required.has(id)),
        ...laneSet.required_review_ids.filter(id => !builtInIds.has(id)).sort()
    ];
}
