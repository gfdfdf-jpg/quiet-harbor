import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { resolveActiveReviewRoute } from './next-step-active-review-route';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedCycle } from './next-step-navigated-cycle';
import { resolveDownstreamDependencyRebindDecisionRoute } from './next-step-post-review-routes';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewContextRecovery } from './next-step-review-context-recovery';
import { REVIEW_EVIDENCE_ONLY_FLAG } from './next-step-review-evidence-only-restart';
import { selectActiveReviewLane } from './next-step-review-lane-selection';
import type { NextStepReviewerLaneRequest } from './next-step-review-launch-planner';
import { findUnaffectedStartedReview } from './next-step-reviewer-launch-route';

interface ReviewPhaseInputs {
    cycle: Pick<NavigatedCycle, 'reviews'>;
    nextReviewType: string;
    returnedSibling: string | undefined;
    reviewerLaneRequest: NextStepReviewerLaneRequest | undefined;
    contextRecovery: ReviewContextRecovery;
    taskIntent: string;
    navigatorCommand: string;
    integrityStatus: string;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    recoveryRoutes: Pick<Parameters<typeof resolveActiveReviewRoute>[3],
        'buildUpstreamEvidenceRestartRoute' | 'resolveUnusableCorrectionPackageRoute'>;
}

/** Restarting one preparation replaces the shared decision that a running reviewer still needs. */
export function finishReviewBeforeRestart(
    context: NextStepResolutionContext, lanes: RequiredReviewLanes, reviewType: string, restart: NextStepDecisionRoutePayload | null
): { route: NextStepDecisionRoutePayload; runningReviewType: string } | null {
    if (restart?.nextGate !== 'restart-review-cycle' || restart.decision === 'operator'
        || !restart.commands[0]?.command.includes(REVIEW_EVIDENCE_ONLY_FLAG)) return null;
    const running = findUnaffectedStartedReview(context,
        lanes.reviewStates.filter(state => state.reviewType !== reviewType && !lanes.isReviewSatisfied(state)));
    if (!running) return null;
    return { runningReviewType: running.reviewType, route: {
        // Literal gates keep the route visible to the navigator's source route inventory.
        status: 'BLOCKED', nextGate: running.gate === 'complete-reviewer-launch' ? 'complete-reviewer-launch'
            : running.gate === 'record-review-invocation' ? 'record-review-invocation' : 'record-review-result',
        commands: running.commands,
        title: `Finish the started '${running.reviewType}' review.`,
        reason: `The reviewed files are unchanged. Record the result before restarting the '${reviewType}' review.`
    } };
}

/** Continues the one review this cycle works on now; the lane is null for a rebind of lanes that already passed. */
export function resolveReviewPhase(
    context: NextStepResolutionContext,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: ReviewPhaseInputs
): { route: NextStepDecisionRoutePayload; lane: { reviewType: string; dependencies: string[] } | null } | null {
    const { cycle: { reviews }, taskIntent, contextRecovery } = inputs;
    // Rebind preserved lanes before preparing another reviewer: a later rebind changes
    // downstream inputs and would otherwise make that fresh review stale immediately.
    const dependencyRebindRoute = resolveDownstreamDependencyRebindDecisionRoute({
        ...context, ...reviews.lanes, reviewGateAlreadyPassed: reviews.gatePassed
    });
    if (dependencyRebindRoute) return { route: dependencyRebindRoute, lane: null };
    const lane = selectActiveReviewLane(context, reviews.lanes.reviewStates, {
        launchPlan: reviews.launchPlan, laneRequest: inputs.reviewerLaneRequest,
        nextReviewType: inputs.nextReviewType, returnedSibling: inputs.returnedSibling
    });
    const activeReview = resolveActiveReviewRoute(context, lane, reviews.lanes, {
        taskIntent,
        navigatorCommand: inputs.navigatorCommand,
        integrityStatus: inputs.integrityStatus,
        workspaceSnapshotRequest: inputs.workspaceSnapshotRequest,
        gateSequences: reviews.gateSequences,
        recordedContextSha256: contextRecovery.recordedSha256,
        contextAttemptsPrepared: contextRecovery.preparedAttempts,
        reviewGatePassed: reviews.gatePassed,
        ...inputs.recoveryRoutes
    });
    const finish = finishReviewBeforeRestart(context, reviews.lanes, lane.reviewType, activeReview.route);
    if (finish) {
        const route = select('active-review', 'normal', finish.route);
        return route ? { route, lane: { reviewType: finish.runningReviewType, dependencies: [] } } : null;
    }
    const decision = select('active-review', activeReview.kind, activeReview.route);
    return decision ? { route: decision, lane } : null;
}
