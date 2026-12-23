import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import type { NextStepCommand } from './next-step';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { buildReviewContextCommand } from './next-step-lifecycle-command-builders';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    buildReviewGateChainStatusSummary,
    findStrictSequentialUpstreamNeedingCurrentCycleReuse,
    getHiddenReviewTimingTrustRemediation,
    timelineHasReviewReuseRecordedAfterCompile
} from './next-step-review-evidence';
import { resolveCurrentCycleReviewReuseRoute } from './next-step-review-lifecycle-routes';
import {
    resolveStrictSequentialUpstreamReuseRoute,
    type ReviewReuseCandidateHint
} from './next-step-review-reuse-routing';
import { readReviewScopedDiff, type ReviewScopedDiff } from './next-step-review-scoped-diff';
import {
    buildReviewerReadinessChainSummary,
    type CurrentReviewerLaunchArtifactEvidence
} from './next-step-reviewer-launch-evidence';

/** The selected review lane, whose recorded review may be rebound to the current cycle. */
export interface ReviewReuseLane {
    state: ReviewArtifactState;
    /** Launch evidence the caller already verified for this review context; it is not read again here. */
    launch: CurrentReviewerLaunchArtifactEvidence | null;
    reviewDepth: number;
    reviewReuseRecorded: boolean;
    reviewEvidenceSatisfied: boolean;
    invocationAttested: boolean;
    contextPrepared: boolean;
    scopedDiff: ReviewScopedDiff;
    reviewerReadinessChain: string;
}

/** Latest task-event sequences around a passed review gate; all are null until that gate has passed. */
export interface ReviewGateSequences {
    reviewGatePass: number | null;
    compilePass: number | null;
    completionFailure: number | null;
}

export interface StrictSequentialReuseInputs {
    downstreamReviewType: string;
    reviewDepth: number;
    requiredReviews: Record<string, boolean>;
    reviewPolicyMode: EffectiveReviewExecutionPolicyMode;
    reviewStates: readonly ReviewArtifactState[];
    isReviewSatisfied: (state: ReviewArtifactState) => boolean;
}

/** Rebinds the selected lane's own unchanged PASS review to the current cycle instead of launching a fresh reviewer. */
export function resolveCurrentCycleReuseDecisionRoute(
    context: NextStepResolutionContext,
    lane: ReviewReuseLane,
    sequences: ReviewGateSequences
): NextStepDecisionRoutePayload | null {
    // Preparation already attempted authenticated reuse. Without accepted reuse or a current
    // invocation, continue to delegation instead of retrying the same rejected reuse indefinitely.
    if (lane.contextPrepared && !lane.invocationAttested && !lane.reviewReuseRecorded) {
        return null;
    }
    if (isSupersededByAttestedLaunch(lane)) {
        return null;
    }
    const { state, reviewDepth, reviewEvidenceSatisfied, scopedDiff } = lane;
    const { reviewType } = state;
    const stateReady = state.ready
        && !getHiddenReviewTimingTrustRemediation(context.eventsRoot, context.taskId, state);
    const reusable = stateReady && state.contextExists && state.domainScopeCurrent && !state.failed
        && !reviewEvidenceSatisfied;
    const recoveryReason = describePostReviewGateRecovery(sequences);
    return resolveCurrentCycleReviewReuseRoute({
        reviewType,
        stateReady,
        contextExists: state.contextExists,
        domainScopeCurrent: state.domainScopeCurrent,
        reviewFailed: state.failed,
        currentReviewEvidenceSatisfied: reviewEvidenceSatisfied,
        postReviewGateFreshnessRecoveryActive: recoveryReason !== null,
        postReviewGateFreshnessRecoveryReason: recoveryReason ?? '',
        scopedDiffReadiness: scopedDiff.readiness,
        reviewerReadinessChain: lane.reviewerReadinessChain,
        // The chain resolves the lane's context path, so only a reusable lane builds it.
        reviewContextChain: !reusable ? '' : recoveryReason !== null
            ? buildReuseGateChain(context, state, reviewDepth, 'post-review-gate-to-review-reuse',
                `post-review gate freshness recovery must materialize '${reviewType}' current-cycle reuse before closeout`)
            : buildReuseGateChain(context, state, reviewDepth, 'compile-to-review-reuse',
                `latest compile evidence is current before materializing '${reviewType}' current-cycle review reuse`),
        commands: {
            buildScopedDiff: scopedDiff.buildCommand(),
            buildReviewContext: buildReuseContextCommand(context, 'Build review context', reviewType, reviewDepth)
        }
    });
}

/** Under the strict sequential policy, rebinds an unchanged upstream PASS review before its downstream lane is prepared. */
export function resolveStrictSequentialUpstreamReuseDecisionRoute(
    context: NextStepResolutionContext,
    inputs: StrictSequentialReuseInputs
): NextStepDecisionRoutePayload | null {
    const { repoRoot, eventsRoot, taskId } = context;
    const { downstreamReviewType, reviewDepth, reviewPolicyMode } = inputs;
    const upstream = findStrictSequentialUpstreamNeedingCurrentCycleReuse({
        repoRoot,
        eventsRoot,
        taskId,
        targetReviewType: downstreamReviewType,
        requiredReviews: inputs.requiredReviews,
        policyMode: reviewPolicyMode,
        reviewStates: inputs.reviewStates
    });
    if (!upstream) {
        return null;
    }
    const { upstreamReviewType, upstreamState } = upstream;
    const upstreamScopedDiff = readReviewScopedDiff(context, upstreamReviewType);
    const upstreamReviewerReadinessChain = buildReviewerReadinessChainSummary(
        repoRoot, eventsRoot, taskId, upstreamReviewType, upstreamState, inputs.isReviewSatisfied
    );
    const upstreamReviewContextChain = buildReuseGateChain(
        context, upstreamState, reviewDepth, 'compile-to-review-context',
        `latest compile evidence is current before materializing '${upstreamReviewType}' review reuse ` +
            `for downstream '${downstreamReviewType}' preparation`
    );
    return resolveStrictSequentialUpstreamReuseRoute({
        reviewPolicyMode,
        downstreamReviewType,
        upstreamReviewType,
        reuseCandidateHint: readReviewReuseCandidateHint(eventsRoot, taskId, upstreamState),
        upstreamScopedDiffReadiness: upstreamScopedDiff.readiness,
        upstreamReviewerReadinessChain,
        upstreamReviewContextChain,
        commands: {
            buildScopedDiff: upstreamScopedDiff.buildCommand(),
            buildReviewContext: buildReuseContextCommand(
                context, 'Build upstream review context', upstreamReviewType, reviewDepth
            )
        }
    });
}

/** Whether the lane already recorded current-cycle reuse, or build-review-context must still validate its eligibility. */
export function readReviewReuseCandidateHint(
    eventsRoot: string,
    taskId: string,
    state: ReviewArtifactState
): ReviewReuseCandidateHint {
    return state.reusedExistingReview && timelineHasReviewReuseRecordedAfterCompile(eventsRoot, taskId, state)
        ? 'current-context-candidate'
        : 'validation-required';
}

/**
 * A reviewer launched and attested for the current launch artifact after this review was recorded supersedes it: its
 * output must be recorded. Reuse of the superseded review cannot bind it, so offering reuse here would only repeat an
 * accepted, skipped rebuild forever.
 */
function isSupersededByAttestedLaunch({ state, launch, invocationAttested }: ReviewReuseLane): boolean {
    const recordedLaunchSha256 = String(state.reviewerProvenance?.reviewer_launch_artifact_sha256 || '').trim().toLowerCase();
    const currentLaunchSha256 = String(launch?.sha256 || '').trim().toLowerCase();
    return invocationAttested && recordedLaunchSha256 !== '' && currentLaunchSha256 !== ''
        && recordedLaunchSha256 !== currentLaunchSha256;
}

/** Why a passed review gate no longer covers the current cycle; null while it still does or has not passed. */
function describePostReviewGateRecovery(sequences: ReviewGateSequences): string | null {
    const { reviewGatePass, compilePass, completionFailure } = sequences;
    if (reviewGatePass === null) {
        return null;
    }
    if (completionFailure !== null && completionFailure > reviewGatePass) {
        return `COMPLETION_GATE_FAILED seq ${completionFailure} followed review gate pass seq ${reviewGatePass}`;
    }
    if (compilePass !== null && compilePass > reviewGatePass) {
        return `COMPILE_GATE_PASSED seq ${compilePass} followed review gate pass seq ${reviewGatePass}`;
    }
    return null;
}

function buildReuseGateChain(
    context: NextStepResolutionContext,
    state: ReviewArtifactState,
    reviewDepth: number,
    edgeId: string,
    reason: string
): string {
    const { repoRoot, eventsRoot, taskId, preflightCommandPath } = context;
    return buildReviewGateChainStatusSummary({
        repoRoot,
        eventsRoot,
        taskId,
        reviewType: state.reviewType,
        edgeId,
        reason,
        preflightPath: preflightCommandPath,
        reviewContextPath: state.contextPath ? toRepoDisplayPath(repoRoot, state.contextPath) : undefined,
        depth: reviewDepth
    });
}

function buildReuseContextCommand(
    context: NextStepResolutionContext,
    label: string,
    reviewType: string,
    reviewDepth: number
): NextStepCommand {
    return buildCommand(label, buildReviewContextCommand(
        context.repoRoot, context.cliPrefix, context.taskId, reviewType, reviewDepth,
        context.preflightCommandPath, context.taskModePath
    ));
}
