import { buildCommand } from './next-step-command-formatters';
import {
    buildCompleteReviewerLaunchCommand,
    buildRecordReviewerDelegationStartedCommand,
    buildRecordReviewerLaunchFailedCommand
} from './next-step-review-command-builders';
import { SILENT_LAUNCH_ORPHANED_REASON } from './next-step-reviewer-launch-failures';
import type { DelegatedReviewReadinessRouteOptions } from './next-step-review-readiness-routing';
import {
    attachNextStepCommandExecution,
    type NextStepReviewerBookkeepingArguments,
    type NextStepReviewerBookkeepingOperation
} from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { DelegatedReviewerIdentityBinding } from './next-step-review-lifecycle-routes';
import type { CurrentReviewerLaunchArtifactEvidence } from './next-step-reviewer-launch-evidence';

type ReviewerLaunchLaneArguments = Pick<
    NextStepReviewerBookkeepingArguments,
    'task_id' | 'preflight_path' | 'task_mode_path' | 'review_type'
>;

function buildBookkeepingArguments(
    lane: ReviewerLaunchLaneArguments,
    launchArtifactPath: string,
    reviewerIdentity: string,
    launch: CurrentReviewerLaunchArtifactEvidence
): NextStepReviewerBookkeepingArguments {
    return {
        ...lane,
        launch_artifact_path: launchArtifactPath,
        reviewer_identity: reviewerIdentity || null,
        provider_invocation_id: launch.providerInvocationId,
        controller_invocation_id: launch.controllerInvocationId,
        launch_input_mode: launch.launchInputMode,
        launch_input_sha256: launch.launchInputSha256,
        launch_input_artifact_path: launch.launchInputArtifactPath,
        review_output_path: launch.reviewOutputPath,
        attestation_source: launch.attestationSource ?? null
    };
}

/** A persisted launch transition is replayed only with every value it already recorded; null otherwise. */
function buildRecoveryArguments(
    args: NextStepReviewerBookkeepingArguments,
    delegatedReviewerIdentity: string,
    recoverPublicationSha256: string | null
): NextStepReviewerBookkeepingArguments | null {
    return recoverPublicationSha256 && args.launch_input_mode && args.launch_input_sha256
        && args.attestation_source && (args.provider_invocation_id || args.controller_invocation_id)
        ? { ...args, reviewer_identity: delegatedReviewerIdentity, recover_publication_sha256: recoverPublicationSha256 }
        : null;
}

/**
 * The typed step that records a returned review, so `advance --reviewer-phase returned` can run it; null while the
 * launch names no report, or was completed without one.
 */
export function buildReturnedReviewOperation(
    operationId: 'complete-reviewer-launch' | 'record-review-invocation' | 'record-review-result',
    options: {
        lane: ReviewerLaunchLaneArguments;
        launchArtifactPath: string;
        reviewerIdentity: string;
        launch: CurrentReviewerLaunchArtifactEvidence;
    }
): NextStepReviewerBookkeepingOperation | null {
    const { launch } = options;
    const args = buildBookkeepingArguments(options.lane, options.launchArtifactPath, options.reviewerIdentity, launch);
    return args.launch_input_mode && args.review_output_path && (launch.state === 'delegation_started' || launch.reviewOutputSha256)
        ? { operation_id: operationId, arguments: args } : null;
}

/** Binds typed descriptors to the commands of a delegated launch route; a command left unbound stays a plain stop. */
export function bindReviewerLaunchCommandExecution(options: {
    route: Pick<NextStepDecisionRoutePayload, 'nextGate' | 'commands'>;
    lane: ReviewerLaunchLaneArguments;
    identity: Pick<DelegatedReviewerIdentityBinding, 'delegatedReviewerIdentity' | 'reviewerIdentity'>;
    launch: CurrentReviewerLaunchArtifactEvidence;
    currentLaunchArtifactPath: string;
    defaultLaunchArtifactPath: string;
    reviewerProvider: string;
    recoverPublicationSha256: string | null;
}): void {
    const { lane, launch, recoverPublicationSha256 } = options;
    const { nextGate, commands } = options.route;
    const args = buildBookkeepingArguments(lane, options.currentLaunchArtifactPath, options.identity.reviewerIdentity, launch);
    const recoveryArgs = buildRecoveryArguments(args, options.identity.delegatedReviewerIdentity, recoverPublicationSha256);
    const command = commands[0];
    switch (nextGate) {
        case 'record-review-routing':
            // The rendered routing command names no reviewer identity: the gate derives the planned one.
            attachNextStepCommandExecution(command, 'mechanical', { operation_id: nextGate, arguments: {
                task_id: lane.task_id, review_type: lane.review_type, task_mode_path: lane.task_mode_path
            } });
            break;
        case 'prepare-reviewer-launch':
            attachNextStepCommandExecution(command, 'mechanical', { operation_id: nextGate, arguments: {
                ...args, launch_artifact_path: options.defaultLaunchArtifactPath
            } });
            break;
        case 'record-reviewer-delegation-started':
            if (recoveryArgs) {
                attachNextStepCommandExecution(command, 'mechanical', { operation_id: nextGate, arguments: recoveryArgs });
            } else if (launch.state === 'prepared') {
                attachNextStepCommandExecution(command, 'agent', { operation_id: nextGate, arguments: {
                    ...args, reviewer_provider: options.reviewerProvider, launch_input_mode: 'launch_artifact_path',
                    launch_input_sha256: launch.launchInputArtifactSha256
                } });
                attachNextStepCommandExecution(commands[1], 'agent', { operation_id: nextGate, arguments: {
                    ...args, reviewer_provider: options.reviewerProvider, launch_input_mode: 'copy_paste_prompt', launch_input_artifact_path: null,
                    launch_input_sha256: launch.copyPasteReviewerLaunchPromptSha256
                } });
            } else if (args.launch_input_mode && !recoverPublicationSha256) {
                attachNextStepCommandExecution(command, 'agent', { operation_id: nextGate, arguments: args });
            }
            break;
        case 'complete-reviewer-launch':
            if (recoverPublicationSha256) {
                // Composite completion requires a persisted returned-report binding. The gate rechecks it.
                if (recoveryArgs?.review_output_path && launch.reviewOutputSha256) {
                    attachNextStepCommandExecution(
                        command, launch.completionRecoveryOutputVerified ? 'mechanical' : 'agent',
                        { operation_id: nextGate, arguments: recoveryArgs }
                    );
                }
                break;
            }
            // Ordinary completion still requires the agent's returned-review inputs.
            // falls through
        case 'record-review-invocation':
        case 'record-review-result': {
            const operation = recoverPublicationSha256 ? null : buildReturnedReviewOperation(nextGate, {
                lane, launchArtifactPath: options.currentLaunchArtifactPath, reviewerIdentity: options.identity.reviewerIdentity, launch
            });
            if (operation) attachNextStepCommandExecution(command, 'agent', operation);
            break;
        }
    }
}

/**
 * Builds the delegation-start and completion commands purely from launch evidence the caller already read.
 * Launch commands that resolve repository paths or read files stay with the caller.
 */
export function buildReviewerLaunchTransitionCommands(options: {
    cliPrefix: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    launchArtifactPath: string;
    launch: CurrentReviewerLaunchArtifactEvidence;
    /** The client whose own reviewer a prepared launch starts. */
    reviewerProvider: string;
    recoverPublicationSha256: string | null;
    /** Stands in for a transition whose launch evidence recorded no launch-input mode. */
    navigatorCommand: string;
}): Pick<
    DelegatedReviewReadinessRouteOptions['commands'],
    'recordDelegationStartedChoices' | 'recordDelegationStarted' | 'completeLaunch' | 'recordLaunchFailed'
> {
    const { launch, navigatorCommand } = options;
    const attempt = {
        cliPrefix: options.cliPrefix,
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewerIdentity: options.reviewerIdentity,
        launchArtifactPath: options.launchArtifactPath,
        providerInvocationId: launch.providerInvocationId,
        controllerInvocationId: launch.controllerInvocationId,
        attestationSource: launch.attestationSource
    };
    const recordedAttempt = launch.launchInputMode
        ? {
            ...attempt,
            launchInputMode: launch.launchInputMode,
            launchInputArtifactPath: launch.launchInputArtifactPath,
            launchInputSha256: launch.launchInputSha256,
            recoverPublicationSha256: options.recoverPublicationSha256
        }
        : null;
    return {
        recordDelegationStartedChoices: [
            buildCommand(
                'Record delegated reviewer start from reviewer-facing launch artifact',
                buildRecordReviewerDelegationStartedCommand({
                    ...attempt,
                    reviewerProvider: options.reviewerProvider,
                    launchInputMode: 'launch_artifact_path',
                    launchInputArtifactPath: launch.launchInputArtifactPath,
                    launchInputSha256: launch.launchInputArtifactSha256
                })
            ),
            buildCommand(
                'Record delegated reviewer start from exact copy-paste prompt',
                buildRecordReviewerDelegationStartedCommand({
                    ...attempt,
                    reviewerProvider: options.reviewerProvider,
                    launchInputMode: 'copy_paste_prompt',
                    launchInputSha256: launch.copyPasteReviewerLaunchPromptSha256
                })
            )
        ],
        recordDelegationStarted: buildCommand(
            'Record delegated reviewer start',
            recordedAttempt ? buildRecordReviewerDelegationStartedCommand(recordedAttempt) : navigatorCommand
        ),
        completeLaunch: buildCommand(
            'Complete delegated reviewer launch metadata',
            recordedAttempt
                ? buildCompleteReviewerLaunchCommand({ ...recordedAttempt, recordInvocation: true })
                : navigatorCommand
        ),
        recordLaunchFailed: buildCommand(
            'If the reviewer retracted its report and cannot replace it, or returned none, record the failed launch',
            buildRecordReviewerLaunchFailedCommand({
                ...attempt,
                ...(launch.orphanedReason === SILENT_LAUNCH_ORPHANED_REASON
                    ? { failureReason: 'The started reviewer left no report before the controller session resumed.' } : {})
            })
        )
    };
}
