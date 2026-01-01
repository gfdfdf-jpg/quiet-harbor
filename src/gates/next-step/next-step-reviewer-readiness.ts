import { readDependencyTimelineEvents } from '../../cli/commands/gate-review-handlers/result/review-dependency-timeline';
import { buildReviewVerdictTokenSet, formatAcceptedReviewVerdictTokens } from '../../gate-runtime/review-context';
import {
    REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION,
    REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION,
    REVIEWER_FRESH_CONTEXT_LAUNCH_INSTRUCTION,
    REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION,
    REVIEWER_SESSION_REUSE_BOUNDARY_INSTRUCTION
} from '../../gate-runtime/reviewer-session-contract';
import { buildDefaultReviewScratchCommandPath } from '../review/review-scratch-paths';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import {
    buildPrepareReviewerLaunchCommand,
    buildRecordReviewerInvocationCommand,
    buildRecordReviewResultCommand,
    buildRestartReviewCycleCommand,
    buildReviewRoutingCommand
} from './next-step-review-command-builders';
import {
    buildReviewGateChainStatusSummary,
    getHiddenReviewTimingTrustRemediation,
    isReviewResultRecordingInterrupted
} from './next-step-review-evidence';
import type { finalizeReviewEvidenceOnlyRestartRoute } from './next-step-review-evidence-only-restart';
import {
    type resolveDelegatedReadinessLifecycleRoute,
    resolveDelegatedReviewerIdentityBinding
} from './next-step-review-lifecycle-routes';
import type { DelegatedReviewReadinessRouteOptions } from './next-step-review-readiness-routing';
import { buildReviewerLaunchTransitionCommands } from './next-step-reviewer-launch-command-binding';
import {
    buildProviderNativeReviewerLaunchTargetSummary,
    buildReviewerAttemptSummary,
    describeOwnReviewerProvider,
    isCurrentLaunchOutputOlderThanPrepared,
    timelineHasDelegatedReviewRoutingAfterCompile,
    type CurrentReviewerLaunchArtifactEvidence
} from './next-step-reviewer-launch-evidence';
import { LOST_LAUNCH_CONTROL_ORPHANED_REASON, readLaunchFailuresWithoutResult } from './next-step-reviewer-launch-failures';

/** The selected review lane, whose review context exists and is current. */
export interface ReviewerLaunchLane {
    state: ReviewArtifactState;
    /** Launch evidence the caller already verified for this review context; it is not read again here. */
    launch: CurrentReviewerLaunchArtifactEvidence;
    reviewDepth: number;
    reviewReuseRecorded: boolean;
    reviewEvidenceSatisfied: boolean;
    invocationAttested: boolean;
    reviewerReadinessChain: string;
}

export interface ReviewerLaunchRouteOptions {
    taskIntent: string;
    navigatorCommand: string;
    /** Called only when the chosen route offers an evidence-only restart of the named review. */
    buildEvidenceOnlyRestartOptions: (reviewType: string) =>
        ReturnType<Parameters<typeof finalizeReviewEvidenceOnlyRestartRoute>[1]>;
}

/** What the launch commands and their typed descriptors both name about the current launch attempt. */
type ReviewerLaunchAttempt = ReturnType<typeof describeLaunchAttempt>;

const REVIEWER_LAUNCH_INSTRUCTIONS: DelegatedReviewReadinessRouteOptions['instructions'] = {
    opaqueHandoff: REVIEW_CONTEXT_OPAQUE_HANDOFF_INSTRUCTION,
    freshContextLaunch: REVIEWER_FRESH_CONTEXT_LAUNCH_INSTRUCTION,
    sessionReuseBoundary: REVIEWER_SESSION_REUSE_BOUNDARY_INSTRUCTION,
    realSubagentOrStop: REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION,
    cleanupAfterReceipt: REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION
};

/** Bind the evidence and commands to the same launch attempt before selecting a route. */
export function prepareReviewerReadiness(
    context: NextStepResolutionContext,
    lane: ReviewerLaunchLane,
    options: ReviewerLaunchRouteOptions
) {
    const { eventsRoot, taskId } = context;
    const { state, launch, reviewerReadinessChain } = lane;
    const { reviewType } = state;
    const contextReviewerIdentity = state.contextReviewerIdentity || '';
    const routingCurrent = contextReviewerIdentity.startsWith('agent:')
        && timelineHasDelegatedReviewRoutingAfterCompile(eventsRoot, taskId, reviewType, contextReviewerIdentity);
    const attempt = describeLaunchAttempt(context, lane);
    const gateChains = buildLaunchGateChains(context, lane);
    const recoverFailedLaunch = buildEvidenceOnlyRestartCommand(
        context, options.taskIntent, reviewType, 'Restart/supersede failed delegated reviewer launch'
    );
    const readiness: Parameters<typeof resolveDelegatedReadinessLifecycleRoute>[0] = {
        contextReady: true,
        contextReviewerIdentity,
        recordedReviewerIdentity: state.reviewerIdentity || '',
        reviewerAttemptSummary: buildReviewerAttemptSummary(launch),
        launchArtifactState: launch.state,
        identityBinding: attempt.identity,
        launchInputArtifactPath: launch.launchInputArtifactPath,
        launchInputArtifactSha256: launch.launchInputArtifactSha256,
        decision: {
            reviewType,
            currentReviewReuseRecorded: lane.reviewReuseRecorded,
            currentReviewEvidenceSatisfied: lane.reviewEvidenceSatisfied,
            currentReviewContextInvocationAttested: lane.invocationAttested,
            routingCurrent,
            artifactExists: state.artifactExists,
            receiptExists: state.receiptExists,
            reviewFailed: state.failed,
            stateReady: state.ready,
            recordedAttemptIsCurrent: state.reviewerProvenance?.attestation_type === 'reviewer_invocation_attestation'
                && state.reviewerProvenance.reviewer_launch_artifact_sha256 === launch.sha256,
            stateViolationsText: state.violations.length > 0
                ? state.violations.join('; ')
                : 'review artifact or receipt is missing',
            // Judged only where the relaunch route can use it, on the launch bytes this call already read and on
            // the events this invocation's timeline snapshot already parsed (no second parse of the history).
            launchOutputOlderThanPrepared: launch.state === 'launched' && !lane.reviewReuseRecorded && !state.ready
                && isCurrentLaunchOutputOlderThanPrepared(launch.path,
                    readDependencyTimelineEvents(context.taskEventsPath, { fromSnapshot: true })),
            launchArtifactOrphanedReason: launch.orphanedReason,
            // Losing the control files of a failed launch does not clear its recorded failure.
            launchFailuresWithoutResult: launch.state === 'provider_failed'
                || launch.orphanedReason === LOST_LAUNCH_CONTROL_ORPHANED_REASON
                ? readLaunchFailuresWithoutResult(
                    readDependencyTimelineEvents(context.taskEventsPath, { fromSnapshot: true }), reviewType
                ).failures
                : 0,
            resultRecordingInterrupted: launch.state === 'launched' && state.ready && !state.reusedExistingReview
                && isReviewResultRecordingInterrupted(eventsRoot, taskId, state),
            providerLaunchTargetSummary: buildProviderNativeReviewerLaunchTargetSummary(context.taskMode, launch.state),
            reviewerReadinessChain,
            ...gateChains,
            acceptedVerdictTokens: formatAcceptedReviewVerdictTokens(
                buildReviewVerdictTokenSet(reviewType, state.passToken || null, state.failToken || null)
            ),
            hiddenTimingTrustRemediation: getHiddenReviewTimingTrustRemediation(eventsRoot, taskId, state),
            reusedExistingReview: state.reusedExistingReview,
            instructions: REVIEWER_LAUNCH_INSTRUCTIONS,
            commands: buildLaunchCommands(context, reviewType, attempt, recoverFailedLaunch, options)
        }
    };
    return { attempt, recoverFailedLaunch, readiness };
}

function describeLaunchAttempt(context: NextStepResolutionContext, lane: ReviewerLaunchLane) {
    const { state, launch } = lane;
    const identity = resolveDelegatedReviewerIdentityBinding({
        contextReviewerIdentity: state.contextReviewerIdentity || '',
        launchArtifactState: launch.state,
        launchReviewerIdentity: launch.reviewerIdentity
    });
    const defaultLaunchArtifactPath = buildDefaultReviewScratchCommandPath(
        context.repoRoot, context.taskId, state.reviewType, 'reviewer-launch.json'
    );
    return {
        identity,
        launch,
        defaultLaunchArtifactPath,
        currentLaunchArtifactPath: launch.path
            ? toRepoDisplayPath(context.repoRoot, launch.path)
            : defaultLaunchArtifactPath,
        // Set only while a persisted launch transition waits for its telemetry recovery.
        recoverPublicationSha256: launch.state === 'delegation_start_recovery' || launch.state === 'completion_recovery'
            ? launch.sha256
            : null
    };
}

function buildLaunchGateChains(context: NextStepResolutionContext, lane: ReviewerLaunchLane): Pick<
    DelegatedReviewReadinessRouteOptions,
    'reviewRoutingChain' | 'launchPreparationChain' | 'launchCompletionChain' | 'reviewInvocationChain' | 'reviewResultChain'
> {
    const { repoRoot, eventsRoot, taskId } = context;
    const { reviewType } = lane.state;
    const buildChain = (edgeId: string, reason: string): string => buildReviewGateChainStatusSummary({
        repoRoot,
        eventsRoot,
        taskId,
        edgeId,
        reason
    });
    return {
        reviewRoutingChain: buildChain('review-context-to-routing',
            `current '${reviewType}' review context is ready for routing before reviewer launch preparation`),
        launchPreparationChain: buildChain('review-routing-to-launch-prepared',
            `current '${reviewType}' routing telemetry is ready before reviewer launch preparation`),
        launchCompletionChain: buildChain('review-launch-prepared-to-launch-completed',
            `prepared '${reviewType}' launch metadata is ready to be completed with provider-owned invocation evidence`),
        reviewInvocationChain: buildChain('review-launch-completed-to-invocation',
            `completed '${reviewType}' launch evidence is ready for invocation attestation before review output materialization`),
        reviewResultChain: buildChain('review-invocation-to-result',
            `current '${reviewType}' invocation attestation is ready before review result materialization`)
    };
}

function buildLaunchCommands(
    context: NextStepResolutionContext,
    reviewType: string,
    attempt: ReviewerLaunchAttempt,
    recoverFailedLaunch: ReturnType<typeof buildCommand>,
    options: ReviewerLaunchRouteOptions
): DelegatedReviewReadinessRouteOptions['commands'] {
    const { repoRoot, cliPrefix, taskId, taskModePath, preflightCommandPath } = context;
    const { identity, launch, currentLaunchArtifactPath, defaultLaunchArtifactPath, recoverPublicationSha256 } = attempt;
    return {
        // Routing and preparation render no reviewer identity.
        recordRouting: buildCommand(
            'Record fresh delegated review routing',
            buildReviewRoutingCommand(repoRoot, cliPrefix, taskId, reviewType, null, taskModePath)
        ),
        prepareLaunch: buildCommand(
            'Prepare delegated reviewer launch metadata',
            buildPrepareReviewerLaunchCommand(
                repoRoot, cliPrefix, taskId, reviewType, null, defaultLaunchArtifactPath, taskModePath
            )
        ),
        ...buildReviewerLaunchTransitionCommands({
            cliPrefix,
            taskId,
            reviewType,
            reviewerIdentity: identity.delegatedReviewerIdentity,
            launchArtifactPath: currentLaunchArtifactPath,
            launch,
            reviewerProvider: describeOwnReviewerProvider(),
            recoverPublicationSha256,
            navigatorCommand: options.navigatorCommand
        }),
        recoverOrphanedLaunch: buildEvidenceOnlyRestartCommand(
            context, options.taskIntent, reviewType, 'Restart/supersede orphaned delegated reviewer launch'
        ),
        recoverFailedLaunch,
        recordInvocation: buildCommand(
            'Record delegated reviewer launch attestation',
            buildRecordReviewerInvocationCommand(
                repoRoot, cliPrefix, taskId, reviewType, identity.reviewerIdentity, currentLaunchArtifactPath, taskModePath
            )
        ),
        recordResult: buildCommand(
            launch.reviewOutputPath
                ? 'Record delegated review output file, then close reviewer'
                : 'Pipe delegated review output into stdin, then close reviewer',
            buildRecordReviewResultCommand(
                repoRoot, cliPrefix, taskId, reviewType, identity.reviewerIdentity, preflightCommandPath, taskModePath,
                launch.reviewOutputPath
            )
        )
    };
}

export function buildEvidenceOnlyRestartCommand(
    context: NextStepResolutionContext,
    taskIntent: string,
    reviewType: string,
    label: string
): ReturnType<typeof buildCommand> {
    return buildCommand(label, buildRestartReviewCycleCommand(
        context.repoRoot, context.cliPrefix, context.taskId, taskIntent, context.preflightCommandPath, context.taskModePath, [],
        { includeChangedFileScope: false, reviewType, reviewEvidenceOnly: true }
    ));
}
