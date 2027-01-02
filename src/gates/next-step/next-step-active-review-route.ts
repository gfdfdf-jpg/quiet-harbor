import * as path from 'node:path';

import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import {
    buildCommand,
    formatNextStepInlineValue,
    toRepoDisplayPath
} from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { resolveFailedReviewRecoveryRoute } from './next-step-failed-review-recovery';
import { findFinishedReviewToRecord } from './next-step-finished-review';
import { buildFollowUpMaterializationCommand } from './next-step-follow-up-materialization-command';
import { getEffectiveDepthForPostPreflightRules } from './next-step-lifecycle-command-builders';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { resolveReviewContextPreparationRoute } from './next-step-review-context-route';
import { resolveReviewLaunchableLanePreparationRoute } from './next-step-review-cycle-routing';
import { buildReviewGateChainStatusSummary } from './next-step-review-evidence';
import { buildEvidenceOnlyRestartOptions, finalizeReviewEvidenceOnlyRestartRoute } from './next-step-review-evidence-only-restart';
import { readReviewLaneEvidence } from './next-step-review-lane-evidence';
import {
    describeBlockedReviewDependencies,
    getDownstreamReviewTypesFor
} from './next-step-review-launch-planner';
import {
    resolveActiveReviewLifecycleDecisionRoute,
    resolveFindingsFollowUpLifecycleRoute
} from './next-step-review-lifecycle-routes';
import {
    resolveCurrentCycleReuseDecisionRoute,
    resolveStrictSequentialUpstreamReuseDecisionRoute,
    type ReviewGateSequences
} from './next-step-review-reuse-decisions';
import { resolveReviewerLaunchRoute } from './next-step-reviewer-launch-route';
import { buildTaskCoherentRestartCommand } from './next-step-scope-restart-commands';

interface ActiveReviewOptions {
    taskIntent: string;
    navigatorCommand: string;
    integrityStatus: string;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    gateSequences: ReviewGateSequences;
    /** Authenticated digests of the review contexts that needed a recovery check, by review type. */
    recordedContextSha256: ReadonlyMap<string, string>;
    /** Reviews whose launch was already prepared on that recorded context. */
    contextAttemptsPrepared: ReadonlySet<string>;
    reviewGatePassed: boolean;
    buildUpstreamEvidenceRestartRoute: (refusal: { upstreamReviewType: string; refusal: string }) => NextStepDecisionRoutePayload;
    /** A corrupt or lost report-correction package, decided before any other recovery of the failed review. */
    resolveUnusableCorrectionPackageRoute: (state: ReviewArtifactState) => NextStepDecisionRoutePayload | null;
}

interface ActiveReviewLane {
    reviewType: string;
    state: ReviewArtifactState | undefined;
    /** Upstream reviews the launch plan still waits for. */
    dependencies: readonly string[];
    reviewDepth: number;
    evidence: ReturnType<typeof readReviewLaneEvidence>;
}

/** Reads the selected lane once and routes it from its recorded findings through to its reviewer launch. */
export function resolveActiveReviewRoute(
    context: NextStepResolutionContext,
    { reviewType, dependencies }: { reviewType: string; dependencies: readonly string[] },
    reviews: RequiredReviewLanes,
    options: ActiveReviewOptions
): { kind: 'failed-review' | 'normal'; route: NextStepDecisionRoutePayload | null } {
    const { requiredReviewTypes, reviewPolicyMode, reviewStates, isReviewSatisfied } = reviews;
    const { taskIntent, navigatorCommand } = options;
    const state = reviewStates.find(candidate => candidate.reviewType === reviewType);
    const lane: ActiveReviewLane = {
        reviewType, state, dependencies,
        evidence: readReviewLaneEvidence(context, { reviewType, state, isReviewSatisfied }),
        reviewDepth: getEffectiveDepthForPostPreflightRules(context.preflight, context.taskMode)
    };
    const { evidence, reviewDepth } = lane;
    const route = resolveActiveReviewLifecycleDecisionRoute({
        resolveFindingsFollowUpRoute: () => resolveLaneFindingsFollowUpRoute(context, lane),
        resolveCurrentCycleReuseRoute: () => state
            ? resolveCurrentCycleReuseDecisionRoute(context, { ...evidence, state, reviewDepth }, options.gateSequences) : null,
        resolveDependencyPreparationRoute: () => resolveDependencyPreparationRoute(context, lane, reviews, options),
        resolveStrictSequentialUpstreamReuseRoute: () => resolveStrictSequentialUpstreamReuseDecisionRoute(context, {
            downstreamReviewType: reviewType,
            reviewDepth,
            requiredReviews: reviews.requiredReviews,
            reviewPolicyMode,
            reviewStates,
            isReviewSatisfied
        }),
        resolveFailedReviewRemediationRoute: () => resolveFailedReviewRoute(context, lane, reviews, options),
        resolveContextPreparationRoute: () => resolveReviewContextPreparationRoute(context, {
            reviewType,
            state,
            contextPrepared: evidence.contextPrepared,
            recordedContextSha256: options.recordedContextSha256.get(reviewType),
            attemptPrepared: options.contextAttemptsPrepared.has(reviewType)
                || (!evidence.contextPrepared && evidence.launch !== null && evidence.launch.state !== 'missing_or_invalid'),
            reviewDepth,
            scopedDiff: evidence.scopedDiff,
            reviewerReadinessChain: evidence.reviewerReadinessChain
        }, {
            integrityStatus: options.integrityStatus,
            requiredReviewTypes,
            reviewPolicyMode,
            taskIntent,
            navigatorCommand,
            findFinishedReview: () => findFinishedReviewToRecord(context, { requiredReviewTypes, reviewStates }, reviewType),
            buildEvidenceOnlyRestartOptions: () => buildEvidenceOnlyRestartOptions(context, reviews, options, reviewType),
            buildCoherentRestartCommand: () => buildTaskCoherentRestartCommand(
                context, { requiresReviewRestartApproval: options.reviewGatePassed, taskIntent }
            )
        }),
        resolveDelegatedReadinessRoute: () => state?.contextExists && state.contextCurrent && evidence.launch
            ? resolveReviewerLaunchRoute(context, { ...evidence, state, launch: evidence.launch, reviewDepth }, {
                taskIntent,
                navigatorCommand,
                buildEvidenceOnlyRestartOptions: targetReviewType =>
                    buildEvidenceOnlyRestartOptions(context, reviews, options, targetReviewType)
            })
            : null
    });
    return { kind: state?.failed ? 'failed-review' : 'normal', route };
}

function resolveLaneFindingsFollowUpRoute(
    { repoRoot, reviewsRoot, taskId, cliPrefix }: NextStepResolutionContext,
    { reviewType, state, evidence }: ActiveReviewLane
): NextStepDecisionRoutePayload | null {
    const dispositionArtifactPath = state?.reviewFindingsDispositionArtifactPath
        || path.join(reviewsRoot, `${taskId}-${reviewType}-findings-disposition.json`);
    const followUpArtifactPath = state?.reviewFindingsFollowUpArtifactPath
        || dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
    return resolveFindingsFollowUpLifecycleRoute({
        reviewType,
        findingsDispositionReady: Boolean(
            state?.reviewFindingsDisposition
            && state.ready
            && evidence.recordedEvidenceCurrent
        ),
        followUpCount: state?.reviewFindingsDisposition?.counts_by_action.create_follow_up || 0,
        followUpSatisfied: Boolean(state?.reviewFindingsFollowUpSatisfied),
        groupedByParent: state?.reviewFollowUpMaterializationMode === 'grouped_by_parent',
        validationArtifactDisplayPath: state?.reviewFindingsValidationArtifactPath
            ? formatNextStepInlineValue(toRepoDisplayPath(repoRoot, state.reviewFindingsValidationArtifactPath))
            : null,
        materializeFollowUpsCommand: buildFollowUpMaterializationCommand('Materialize review follow-up tasks', cliPrefix, {
            task_id: taskId, review_type: reviewType, review_types: [],
            disposition_artifact_path: toRepoDisplayPath(repoRoot, dispositionArtifactPath),
            receipt_path: toRepoDisplayPath(repoRoot, state?.receiptPath || path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`)),
            artifact_path: toRepoDisplayPath(repoRoot, followUpArtifactPath), reviews_root: null
        })
    });
}

/** Recovers an upstream review whose evidence the gate would refuse again, then waits for the unfinished ones. */
function resolveDependencyPreparationRoute(
    context: NextStepResolutionContext,
    { reviewType, dependencies, evidence }: ActiveReviewLane,
    reviews: RequiredReviewLanes,
    options: ActiveReviewOptions
): NextStepDecisionRoutePayload | null {
    const { reviewPolicyMode, reviewStates } = reviews;
    const { navigatorCommand } = options;
    const refusal = evidence.readUpstreamRefusal();
    if (refusal) {
        return finalizeReviewEvidenceOnlyRestartRoute(options.buildUpstreamEvidenceRestartRoute(refusal),
            () => buildEvidenceOnlyRestartOptions(context, reviews, options, refusal.upstreamReviewType));
    }
    return resolveReviewLaunchableLanePreparationRoute({
        reviewPolicyMode,
        reviewType,
        dependencies,
        dependencyDetails: dependencies.length > 0
            ? describeBlockedReviewDependencies(dependencies, reviewStates)
            : '',
        reviewerReadinessChain: evidence.reviewerReadinessChain,
        reviewContextChain: '',
        scopedDiffReadiness: { ready: true, reason: '' },
        stateExists: true,
        contextExists: true,
        contextCurrent: true,
        contextDetailsSuffix: '',
        commands: {
            finishUpstreamReview: attachNextStepCommandExecution(buildCommand(
                'Finish upstream review first',
                navigatorCommand
            ), 'agent'),
            buildScopedDiff: buildCommand('Build scoped diff', navigatorCommand),
            buildReviewContext: buildCommand('Build review context', navigatorCommand)
        }
    });
}

function resolveFailedReviewRoute(
    context: NextStepResolutionContext,
    { reviewType, state, reviewDepth, evidence }: ActiveReviewLane,
    reviews: RequiredReviewLanes,
    options: ActiveReviewOptions
): NextStepDecisionRoutePayload | null {
    if (!state?.failed) {
        return null;
    }
    const { repoRoot, eventsRoot, taskId } = context;
    const downstreamReviewTypes = getDownstreamReviewTypesFor(
        reviewType, reviews.requiredReviewTypes, reviews.requiredReviews, reviews.reviewPolicyMode, reviews.dependencyGraph
    );
    const reviewContextChain = buildReviewGateChainStatusSummary({
        repoRoot,
        eventsRoot,
        taskId,
        edgeId: 'compile-to-review-context',
        reason: `latest compile evidence is current before rebuilding '${reviewType}' review context`
    });
    const correctionPackageRoute = options.resolveUnusableCorrectionPackageRoute(state);
    if (correctionPackageRoute) {
        return correctionPackageRoute;
    }
    return resolveFailedReviewRecoveryRoute(context, {
        ...evidence,
        state,
        reviewDepth,
        scopedDiffReadiness: evidence.scopedDiff.readiness,
        reviewContextChain,
        downstreamReviewTypes
    }, {
        taskIntent: options.taskIntent,
        navigatorCommand: options.navigatorCommand,
        buildScopedDiffCommand: evidence.scopedDiff.buildCommand,
        buildEvidenceOnlyRestartOptions: () => buildEvidenceOnlyRestartOptions(context, reviews, options, reviewType)
    });
}
