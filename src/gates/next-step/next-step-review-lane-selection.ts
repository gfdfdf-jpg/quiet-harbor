import type { ReviewLaunchPlan } from '../../core/review-execution-policy';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { readCompileReadiness } from './next-step-compile-readiness';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { reviewStateHasCurrentRecordedEvidence } from './next-step-review-evidence';
import {
    selectParallelReviewLane,
    selectReturnedParallelReviewLane,
    type NextStepReviewerLaneRequest
} from './next-step-review-launch-planner';
import {
    getCurrentReviewerLaunchArtifactEvidenceForInvocation,
    type CurrentReviewerLaunchArtifactEvidence
} from './next-step-reviewer-launch-evidence';
import { fileExists } from './next-step-workflow-guard-config';

interface ReviewLaneSelection {
    launchPlan: ReviewLaunchPlan;
    laneRequest: NextStepReviewerLaneRequest | undefined;
}

function readLaneLaunch(
    { repoRoot, eventsRoot, taskId }: NextStepResolutionContext,
    state: ReviewArtifactState | undefined
): CurrentReviewerLaunchArtifactEvidence | null {
    return state?.contextExists && state.contextCurrent
        ? getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, taskId, state)
        : null;
}

/** The sibling of a failed review whose reviewer already returned a report on the unchanged, compiled scope. */
export function findReturnedSiblingReview(
    context: NextStepResolutionContext,
    { requiredReviewTypes, reviewStates }: RequiredReviewLanes,
    failedReviewType: string,
    selection: ReviewLaneSelection & {
        /** The latest compile passed after the current preflight; its evidence is still read here. */
        compilePassed: boolean;
        workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    }
): string | undefined {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, preflightPath } = context;
    const returned = selectReturnedParallelReviewLane(selection.launchPlan, requiredReviewTypes, failedReviewType,
        selection.laneRequest, reviewType => {
            const state = reviewStates.find(candidate => candidate.reviewType === reviewType);
            if (!state || state.failed || reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, state)) return false;
            const launch = readLaneLaunch(context, state);
            // A piped reply has no draft yet. Only offer the requested active sibling for completion.
            // The composite still matches its invocation, handoff and output path before reading stdin.
            if (launch?.state === 'delegation_started' && launch.reviewOutputPath
                && selection.laneRequest?.phase === 'returned' && selection.laneRequest.reviewOutputStdin) return true;
            return (launch?.state === 'delegation_started' || launch?.state === 'launched'
                || launch?.state === 'completion_recovery')
                && Boolean(launch.reviewOutputPath && fileExists(launch.reviewOutputPath));
        });
    return returned && selection.compilePassed
        && readCompileReadiness(repoRoot, reviewsRoot, eventsRoot, taskId, preflightPath, selection.workspaceSnapshotRequest).ready
        ? returned : undefined;
}

/** The one review to continue now: the returned sibling, then the requested lane, then one no reviewer works on yet. */
export function selectActiveReviewLane(
    context: NextStepResolutionContext,
    reviewStates: readonly ReviewArtifactState[],
    selection: ReviewLaneSelection & { nextReviewType: string; returnedSibling: string | undefined }
): { reviewType: string; dependencies: string[] } {
    const { launchPlan } = selection;
    const reviewType = selection.returnedSibling ?? selectParallelReviewLane(launchPlan, selection.laneRequest, candidate => {
        const launch = readLaneLaunch(context, reviewStates.find(state => state.reviewType === candidate));
        return launch?.state === 'delegation_started'
            && !(launch.reviewOutputPath && fileExists(launch.reviewOutputPath));
    }) ?? selection.nextReviewType;
    return {
        reviewType,
        dependencies: launchPlan.blocked_review_lanes.find(lane => lane.review_type === reviewType)?.blocked_by ?? []
    };
}
