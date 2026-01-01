import * as path from 'node:path';

import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    reviewStateHasCurrentRecordedEvidence,
    timelineHasReviewContextPreparedAfterCompile,
    timelineHasReviewReuseRecordedAfterCompile
} from './next-step-review-evidence';
import { readReviewScopedDiff, type ReviewScopedDiff } from './next-step-review-scoped-diff';
import {
    buildReviewerReadinessChainSummary,
    getCurrentReviewerLaunchArtifactEvidenceForInvocation,
    timelineHasDelegatedReviewInvocationForCurrentContext,
    type CurrentReviewerLaunchArtifactEvidence
} from './next-step-reviewer-launch-evidence';
import { findRecordedReviewerHandoffInputRefusal } from './next-step-reviewer-handoff-inputs';

/** What the current cycle already proves about the selected review lane. A lane without a state proves nothing. */
interface ReviewLaneEvidence {
    reviewReuseRecorded: boolean;
    reviewEvidenceSatisfied: boolean;
    recordedEvidenceCurrent: boolean;
    invocationAttested: boolean;
    contextPrepared: boolean;
    launch: CurrentReviewerLaunchArtifactEvidence | null;
    scopedDiff: ReviewScopedDiff;
    reviewerReadinessChain: string;
    /** Nothing is read until this is called: the lost upstream review the dependency gate would refuse again, or null. */
    readUpstreamRefusal: () => { upstreamReviewType: string; refusal: string } | null;
}

/** Reads the facts every active-review route of the lane is decided from, once and in this order. It selects no route. */
export function readReviewLaneEvidence(
    context: NextStepResolutionContext,
    lane: {
        reviewType: string;
        state: ReviewArtifactState | undefined;
        isReviewSatisfied: (state: ReviewArtifactState) => boolean;
    }
): ReviewLaneEvidence {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, taskModePath, preflight, preflightPath } = context;
    const { reviewType, state, isReviewSatisfied } = lane;
    return {
        reviewReuseRecorded: state
            ? state.reusedExistingReview && timelineHasReviewReuseRecordedAfterCompile(eventsRoot, taskId, state)
            : false,
        reviewEvidenceSatisfied: state ? isReviewSatisfied(state) : false,
        recordedEvidenceCurrent: state
            ? reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, state)
            : false,
        invocationAttested: state
            ? timelineHasDelegatedReviewInvocationForCurrentContext(repoRoot, eventsRoot, taskId, state)
            : false,
        contextPrepared: state
            ? timelineHasReviewContextPreparedAfterCompile(eventsRoot, taskId, reviewType, state.contextPath)
            : false,
        launch: state
            ? getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, state)
            : null,
        scopedDiff: readReviewScopedDiff(context, reviewType),
        reviewerReadinessChain: buildReviewerReadinessChainSummary(
            repoRoot, eventsRoot, taskId, reviewType, state, isReviewSatisfied
        ),
        readUpstreamRefusal: () => {
            const refusal = findRecordedReviewerHandoffInputRefusal({
                repoRoot, eventsRoot, taskId, reviewType,
                contextPath: state?.contextPath || path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`),
                gateName: 'build-review-context', upstreamOnly: true,
                dependencyOptions: preflight ? { preflightPath, preflightPayload: preflight, taskModePath } : undefined
            });
            return refusal && typeof refusal !== 'string' ? refusal : null;
        }
    };
}
