import {
    isPlannedReviewerIdentity,
    isResolvedReviewerIdentity
} from '../../gate-runtime/review/reviewer-identity-contract';
import {
    REVIEWER_LAUNCH_ACCESS,
    REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION
} from '../../gate-runtime/reviewer-session-contract';
import {
    REVIEWER_CALLER_OUTPUT_CHECK_NOTE,
    REVIEWER_RETURNED_OUTPUT_SAVE_NOTE,
    COMPLETED_REVIEW_OUTPUT_NOTE,
    REVIEWER_START_PLACEHOLDER_NOTE,
    REVIEWER_STARTED_LAUNCH_OUTCOME_NOTE,
    SECURITY_REVIEW_OTHER_MODEL_NOTE
} from '../review/reviewer-execution-contract';
import {
    LOST_LAUNCH_CONTROL_ORPHANED_REASON,
    LOST_REVIEW_OUTPUT_ORPHANED_REASON,
    MAX_LAUNCH_FAILURES_WITHOUT_RESULT,
    SILENT_LAUNCH_ORPHANED_REASON
} from './next-step-reviewer-launch-failures';

export type DelegatedReviewLaunchArtifactState =
    'missing_or_invalid'
    | 'prepared'
    | 'delegation_start_recovery'
    | 'delegation_started'
    | 'completion_recovery'
    | 'provider_failed'
    | 'orphaned'
    | 'launched';

export interface DelegatedReviewReadinessCommand {
    label: string;
    command: string;
}

export interface DelegatedReviewReadinessRoute {
    status: 'BLOCKED';
    nextGate: string;
    title: string;
    reason: string;
    commands: DelegatedReviewReadinessCommand[];
    /** Set when only the operator decides whether the commands may run. */
    decision?: 'operator';
}

export interface DelegatedReviewReadinessRouteOptions {
    reviewType: string;
    currentReviewReuseRecorded: boolean;
    currentReviewEvidenceSatisfied: boolean;
    currentReviewContextInvocationAttested: boolean;
    routingCurrent: boolean;
    artifactExists: boolean;
    receiptExists: boolean;
    reviewFailed: boolean;
    stateReady: boolean;
    recordedAttemptIsCurrent?: boolean;
    stateViolationsText: string;
    reviewerIdentity: string;
    contextReviewerIdentity: string;
    reviewerIdentityIsPlanned: boolean;
    launchArtifactState: DelegatedReviewLaunchArtifactState;
    launchOutputOlderThanPrepared?: boolean;
    launchArtifactOrphanedReason?: string | null;
    /** Failed launches of this review since its last recorded result, including the current one. */
    launchFailuresWithoutResult?: number;
    /** The result files were written, but the process stopped before their event. */
    resultRecordingInterrupted?: boolean;
    providerLaunchTargetSummary: string;
    reviewerReadinessChain: string;
    reviewRoutingChain: string;
    launchPreparationChain: string;
    launchCompletionChain: string;
    reviewInvocationChain: string;
    reviewResultChain: string;
    acceptedVerdictTokens: string;
    hiddenTimingTrustRemediation: string | null;
    reusedExistingReview: boolean;
    oneShotLaunchHint: string | null;
    instructions: {
        opaqueHandoff: string;
        freshContextLaunch: string;
        sessionReuseBoundary: string;
        realSubagentOrStop: string;
        cleanupAfterReceipt: string;
    };
    commands: {
        recordRouting: DelegatedReviewReadinessCommand;
        prepareLaunch: DelegatedReviewReadinessCommand;
        recordDelegationStartedChoices: DelegatedReviewReadinessCommand[];
        recordDelegationStarted: DelegatedReviewReadinessCommand;
        completeLaunch: DelegatedReviewReadinessCommand;
        recordLaunchFailed: DelegatedReviewReadinessCommand;
        recoverOrphanedLaunch: DelegatedReviewReadinessCommand;
        recoverFailedLaunch: DelegatedReviewReadinessCommand;
        recordInvocation: DelegatedReviewReadinessCommand;
        recordResult: DelegatedReviewReadinessCommand;
    };
}

export function resolveDelegatedReviewReadinessRoute(
    options: DelegatedReviewReadinessRouteOptions
): DelegatedReviewReadinessRoute | null {
    if (options.hiddenTimingTrustRemediation && options.receiptExists && options.stateReady
        && options.currentReviewContextInvocationAttested && options.recordedAttemptIsCurrent) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Replace '${options.reviewType}' timing-untrusted reviewer evidence.`,
            reason: `Required review '${options.reviewType}' evidence is not sufficiently trustworthy. `
                + `${options.hiddenTimingTrustRemediation} The recorded attempt cannot gain a trustworthy work window `
                + 'by rebuilding its context or recording its output again. Restart through '
                + 'review-evidence-only recovery, then launch a fresh reviewer and record its result.',
            commands: [options.commands.recoverFailedLaunch]
        };
    }
    if (
        !options.currentReviewReuseRecorded
        && options.launchArtifactState !== 'orphaned'
        && (
            !options.contextReviewerIdentity.startsWith('agent:')
            || !options.routingCurrent
        )
    ) {
        return {
            status: 'BLOCKED',
            nextGate: 'record-review-routing',
            title: `Record '${options.reviewType}' delegated reviewer routing.`,
            reason:
                `Required review '${options.reviewType}' needs current REVIEWER_DELEGATION_ROUTED telemetry after the latest compile pass before a review receipt can be recorded. ` +
                `${options.providerLaunchTargetSummary} ${options.instructions.opaqueHandoff} ` +
                `${options.instructions.freshContextLaunch} ${options.instructions.sessionReuseBoundary} ` +
                `${REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION} ` +
                `${options.reviewerReadinessChain} ${options.reviewRoutingChain}`,
            commands: [options.commands.recordRouting]
        };
    }

    if (options.launchArtifactState === 'launched' && options.launchOutputOlderThanPrepared
        && !options.currentReviewReuseRecorded && !options.stateReady) {
        return {
            status: 'BLOCKED',
            nextGate: 'prepare-reviewer-launch',
            title: `Relaunch the '${options.reviewType}' reviewer.`,
            reason:
                `Required review '${options.reviewType}' has a completed reviewer launch whose output is older than that launch attempt's preparation, ` +
                'so record-review-result refuses that output on every retry. Relaunch only this review type with a fresh prepare-reviewer-launch attempt; other review types stay untouched. ' +
                `${REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION} ` +
                `${options.providerLaunchTargetSummary} ${options.reviewerReadinessChain} ${options.launchPreparationChain}`,
            commands: [options.commands.prepareLaunch]
        };
    }

    if (launchEvidenceIsPending(options)) {
        return resolveLaunchStartRoute(options)
            ?? resolveLaunchCompletionRoute(options)
            ?? resolveFailedLaunchRoute(options)
            ?? buildLaunchInvocationRoute(options);
    }
    return resolveReviewResultRoute(options);
}

/** The current review still lacks an attested reviewer launch that its files or recorded state call for. */
function launchEvidenceIsPending(options: DelegatedReviewReadinessRouteOptions): boolean {
    const { reviewerIdentity, contextReviewerIdentity } = options;
    return !options.currentReviewReuseRecorded
        && !options.currentReviewContextInvocationAttested
        && (
            options.launchArtifactState !== 'missing_or_invalid'
            || options.reviewerIdentityIsPlanned
            || !options.artifactExists
            || !options.receiptExists
            || Boolean(
                reviewerIdentity
                && contextReviewerIdentity
                && reviewerIdentity !== contextReviewerIdentity
                && !(isPlannedReviewerIdentity(contextReviewerIdentity) && isResolvedReviewerIdentity(reviewerIdentity))
            )
            || options.stateReady
            || options.reviewFailed
        );
}

/** Prepares a launch and records its real start, or repairs the start event a stopped process left out. */
function resolveLaunchStartRoute(
    options: DelegatedReviewReadinessRouteOptions
): DelegatedReviewReadinessRoute | null {
    if (options.launchArtifactState === 'missing_or_invalid') {
        return {
            status: 'BLOCKED',
            nextGate: 'prepare-reviewer-launch',
            title: `Prepare '${options.reviewType}' delegated reviewer launch metadata.`,
            reason:
                `Required review '${options.reviewType}' needs task-owned reviewer launch metadata bound to the current routing event and review context before launch. ` +
                `This prepares hashes and prompt paths only; it is not completed invocation evidence. ` +
                `${REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION} ` +
                `${options.reviewerIdentityIsPlanned ? 'Routing/prepare use a gate-owned planned reviewer identity until the provider launch returns the resolved reviewer id. ' : ''}` +
                `${options.providerLaunchTargetSummary} ${options.reviewerReadinessChain} ${options.launchPreparationChain}`,
            commands: [options.commands.prepareLaunch]
        };
    }

    if (options.launchArtifactState === 'prepared') {
        return {
            status: 'BLOCKED',
            nextGate: 'record-reviewer-delegation-started',
            title: `Record '${options.reviewType}' delegated reviewer start.`,
            reason:
                securityReviewNotice(options.reviewType) +
                `${REVIEWER_LAUNCH_ACCESS} ` +
                `${REVIEWER_RETURNED_OUTPUT_SAVE_NOTE} ${options.providerLaunchTargetSummary} ` +
                `Required review '${options.reviewType}' has prepared launch metadata for the current routing event and review context. ` +
                `Launch the delegated reviewer with exactly one opaque handoff mode: either the exact generated CopyPasteReviewerLaunchPrompt or the reviewer-facing ReviewerLaunchInputArtifactPath; treat ReviewerLaunchArtifactPath as main-agent control metadata only. Then run the matching mutually-exclusive record-reviewer-delegation-started command with the provider/controller invocation id so the gate records the real delegation start timestamp. Do not mix the two launch-input modes. For launch_artifact_path mode, pass the ReviewerLaunchInputArtifactSha256 value to the CLI flag --launch-input-sha256; do not invent a --launch-input-artifact-sha256 flag. Do not reconstruct reviewer prompts from memory. ` +
                `${REVIEWER_START_PLACEHOLDER_NOTE} Launch-input artifact path, launch-input hash, review type, and fork-context are already gate-owned command fragments when printed. ` +
                `${options.oneShotLaunchHint ? `${options.oneShotLaunchHint} ` : ''}` +
                `${REVIEWER_ONE_SHOT_LAUNCH_DEFAULT_INSTRUCTION} ` +
                `${options.instructions.opaqueHandoff} ${options.instructions.realSubagentOrStop} ` +
                `${options.reviewerReadinessChain} ${options.launchCompletionChain} ${REVIEWER_CALLER_OUTPUT_CHECK_NOTE}`,
            commands: options.commands.recordDelegationStartedChoices
        };
    }

    if (options.launchArtifactState === 'delegation_start_recovery') {
        return {
            status: 'BLOCKED',
            nextGate: 'record-reviewer-delegation-started',
            title: `Recover '${options.reviewType}' delegated reviewer start telemetry.`,
            reason:
                `Required review '${options.reviewType}' has a durable delegation-started control artifact, but its matching REVIEWER_DELEGATION_STARTED lifecycle event is absent. ` +
                `Retry record-reviewer-delegation-started with the provider/controller identity already preserved in the command; the gate will retain the original start timestamp and append only the missing event. ` +
                `${options.providerLaunchTargetSummary} ${options.instructions.opaqueHandoff} ${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.recordDelegationStarted]
        };
    }

    return null;
}

/** Completes a launch whose reviewer has started, or repairs a completion event a stopped process left out. */
function resolveLaunchCompletionRoute(
    options: DelegatedReviewReadinessRouteOptions
): DelegatedReviewReadinessRoute | null {
    if (options.launchArtifactState === 'delegation_started') {
        return {
            status: 'BLOCKED',
            nextGate: 'complete-reviewer-launch',
            title: `Complete '${options.reviewType}' delegated reviewer launch metadata.`,
            reason:
                `${REVIEWER_STARTED_LAUNCH_OUTCOME_NOTE} ` +
                `${REVIEWER_RETURNED_OUTPUT_SAVE_NOTE} ${REVIEWER_CALLER_OUTPUT_CHECK_NOTE} ` +
                `Required review '${options.reviewType}' has recorded reviewer delegation start evidence for the current routing event and review context. ` +
                `${options.providerLaunchTargetSummary} ` +
                `Only for fallback JSON with no recorded completion, run complete-reviewer-launch. ` +
                `Provider-owned placeholders in the command are only --attestation-source; replace it with the delegated reviewer launch result after provider completion. Launch-input artifact path, launch-input hash, reviewer identity, review type, and fork-context are already gate-owned command fragments when printed. ` +
                `${options.instructions.opaqueHandoff} ${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.completeLaunch, options.commands.recordLaunchFailed]
        };
    }

    if (options.launchArtifactState === 'completion_recovery') {
        return {
            status: 'BLOCKED',
            nextGate: 'complete-reviewer-launch',
            title: `Recover '${options.reviewType}' delegated reviewer completion telemetry.`,
            reason:
                `Required review '${options.reviewType}' has a durable launched control artifact, but its matching REVIEWER_LAUNCH_COMPLETED lifecycle event is absent. ` +
                `Retry complete-reviewer-launch with the provider/controller identity already preserved in the command; the gate will retain the original completion timestamp and append only the missing event. ` +
                `${options.providerLaunchTargetSummary} ${options.instructions.opaqueHandoff} ${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.completeLaunch]
        };
    }

    return null;
}

/** Repeats a launch that ended without a result, until repeated failures need the operator. */
function resolveFailedLaunchRoute(
    options: DelegatedReviewReadinessRouteOptions
): DelegatedReviewReadinessRoute | null {
    if (options.launchArtifactState === 'orphaned' && options.launchArtifactOrphanedReason === SILENT_LAUNCH_ORPHANED_REASON) {
        // Recorded as a failed launch, so a reviewer that stays silent uses up the same allowance as any other failure.
        return {
            status: 'BLOCKED',
            nextGate: 'record-reviewer-launch-failed',
            title: `Record the silent '${options.reviewType}' delegated reviewer launch as failed.`,
            reason:
                `Required review '${options.reviewType}' has delegated reviewer start evidence, but the current run appears to be a resumed controller session and the prepared review output artifact is still missing. ` +
                `Verify the reviewer is no longer reachable and its final reply is unavailable before declaring it lost. If it is still running, wait. Never fabricate review output. ` +
                `If this is an abandoned delegated reviewer launch, do not complete the old launch. Record the failure and rerun next-step for this review only. ` +
                `${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.recordLaunchFailed]
        };
    }

    const launchFailures = options.launchFailuresWithoutResult ?? 0;
    const failureIsRecorded = options.launchArtifactState === 'provider_failed'
        || options.launchArtifactOrphanedReason === LOST_LAUNCH_CONTROL_ORPHANED_REASON;
    if (failureIsRecorded && launchFailures >= MAX_LAUNCH_FAILURES_WITHOUT_RESULT) {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            decision: 'operator',
            title: `Ask the operator whether to launch the '${options.reviewType}' reviewer again.`,
            reason:
                securityReviewNotice(options.reviewType) +
                `${launchFailures} launches of the '${options.reviewType}' reviewer failed without a recorded result, so Garda does not repeat it again by itself. ` +
                'Ask the operator to fix the reviewer access or provider, or to allow one more attempt. ' +
                'Report the recorded failure reasons and any unused draft digest. Run the command only after their explicit approval. ' +
                'Finished reviews of other lanes stay valid. ' +
                `${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.recoverFailedLaunch]
        };
    }

    if (options.launchArtifactState === 'orphaned') {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Recover orphaned '${options.reviewType}' delegated reviewer launch.`,
            reason:
                `${describeOrphanedLaunchCause(options.reviewType, options.launchArtifactOrphanedReason)} ` +
                `Verify the reviewer is no longer reachable and its final reply is unavailable before declaring it lost. If it is still running, wait. Never fabricate review output. ` +
                `Restart or supersede the review cycle so a fresh delegated reviewer gets new launch/input evidence. ` +
                `${options.providerLaunchTargetSummary} ${options.instructions.opaqueHandoff} ${options.instructions.realSubagentOrStop} ` +
                `${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.recoverOrphanedLaunch]
        };
    }

    if (options.launchArtifactState === 'provider_failed') {
        return {
            status: 'BLOCKED',
            nextGate: 'restart-review-cycle',
            title: `Recover failed '${options.reviewType}' delegated reviewer launch.`,
            reason:
                securityReviewNotice(options.reviewType) +
                `Required review '${options.reviewType}' has delegated reviewer start evidence, but the provider recorded a failed launch before review output was available. ` +
                `Treat this as a failed delegated reviewer launch: do not complete the old launch, do not reuse the failed reviewer session, and do not fabricate review output. ` +
                'For a technical failure, repair access first. For a provider refusal, do not automatically resend the rejected request. ' +
                'Use a permitted new launch only after resolving the cause. If a final report already arrived, recover its registration instead. ' +
                'Keep the accepted reviews of other lanes. ' +
                `${options.providerLaunchTargetSummary} ${options.instructions.opaqueHandoff} ${options.instructions.realSubagentOrStop} ` +
                `${options.reviewerReadinessChain} ${options.launchCompletionChain}`,
            commands: [options.commands.recoverFailedLaunch]
        };
    }

    return null;
}

function describeOrphanedLaunchCause(reviewType: string, orphanedReason: string | null | undefined): string {
    switch (orphanedReason) {
        case LOST_LAUNCH_CONTROL_ORPHANED_REASON:
            return `The launch control files of required review '${reviewType}' (reviewer-launch.json or its lane reservation) are missing, damaged or do not match the task history and the current review inputs, so no launch gate accepts this attempt any more. ` +
                'Do not restore or reconstruct them. Only this review is repeated, in FULL with a fresh reviewer; finished reviews of other lanes stay valid.';
        case LOST_REVIEW_OUTPUT_ORPHANED_REASON:
            return `Required review '${reviewType}' has completed reviewer launch evidence, but the completed reviewer launch has no bound review output. ` +
                `If the original reviewer or its exact reply is available, first recover the missing file. ${COMPLETED_REVIEW_OUTPUT_NOTE} Rerun next-step after recovery. Without the original report, do the following.`;
        case 'review_context_changed_before_launch_completed':
            return `Required review '${reviewType}' has an open reviewer launch attempt that never completed, but its review context was rebuilt afterwards, so the attempt can no longer complete and routing refuses while it is open.`;
        case 'review_context_changed_after_launch_completed':
            return `Required review '${reviewType}' has completed reviewer launch evidence, but its original review context was lost or replaced before recording the result. The output cannot be authenticated against the replacement context.`;
        default:
            return `Required review '${reviewType}' has an open reviewer launch attempt that never completed, but its reviewer launch input artifact is missing or no longer matches its authenticated pin.`;
    }
}

function securityReviewNotice(reviewType: string): string {
    return reviewType === 'security' ? `${SECURITY_REVIEW_OTHER_MODEL_NOTE} ` : '';
}

function buildLaunchInvocationRoute(options: DelegatedReviewReadinessRouteOptions): DelegatedReviewReadinessRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'record-review-invocation',
        title: `Record '${options.reviewType}' delegated reviewer launch attestation.`,
        reason:
            `Required review '${options.reviewType}' has launch metadata for the current routing event and review context. ` +
            `The launch artifact already contains completed launch evidence; record that evidence with record-review-invocation. ` +
            `${options.reviewerReadinessChain} ${options.reviewInvocationChain}`,
        commands: [options.commands.recordInvocation]
    };
}

/** Records the result of an attested reviewer, or records it again while its evidence is incomplete. */
function resolveReviewResultRoute(
    options: DelegatedReviewReadinessRouteOptions
): DelegatedReviewReadinessRoute | null {
    if (!options.stateReady) {
        return {
            status: 'BLOCKED',
            nextGate: 'record-review-result',
            title: `Record '${options.reviewType}' review result from a delegated reviewer.`,
            reason:
                `Required review '${options.reviewType}' needs a valid delegated artifact and receipt (${options.stateViolationsText}). ` +
                `${COMPLETED_REVIEW_OUTPUT_NOTE} ` +
                `${options.acceptedVerdictTokens} ${options.instructions.cleanupAfterReceipt} ` +
                `${options.reviewerReadinessChain} ${options.reviewResultChain}`,
            commands: [options.commands.recordResult]
        };
    }

    if (!options.currentReviewEvidenceSatisfied) {
        const missingEvidenceReason = options.resultRecordingInterrupted
            ? `Recording the result of required review '${options.reviewType}' was interrupted: its files exist, but the REVIEW_RECORDED event does not. Run the command again with the same saved report; no new reviewer is needed.`
            : options.hiddenTimingTrustRemediation
            ? `Required review '${options.reviewType}' evidence is not sufficiently trustworthy. ${options.hiddenTimingTrustRemediation}`
            : options.reusedExistingReview && !options.currentReviewReuseRecorded
            ? `Required review '${options.reviewType}' is reused, but current-cycle REVIEW_RECORDED reuse telemetry is missing or does not match the receipt, review artifact, review context, and tree-state provenance, so rerun review reuse materialization or record a fresh delegated review result.`
            : `Required review '${options.reviewType}' has stale or invalid reviewer_provenance; fresh delegated-review launch evidence is missing, stale, or spoof-like for the current receipt, so launch a fresh delegated reviewer with the printed handoff artifacts and record the exact reviewer output again.`;
        return {
            status: 'BLOCKED',
            nextGate: 'record-review-result',
            title: `Record '${options.reviewType}' review result from a delegated reviewer.`,
            reason:
                `${missingEvidenceReason} ${options.acceptedVerdictTokens} ` +
                `${options.instructions.cleanupAfterReceipt} ${options.reviewerReadinessChain}`,
            commands: [options.commands.recordResult]
        };
    }

    return null;
}
