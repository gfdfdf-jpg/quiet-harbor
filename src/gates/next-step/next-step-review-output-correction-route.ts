import { buildReviewerSelfCheckCommand, quoteCommandValue } from '../../core/command-quoting';
import type { ReviewOutputCorrectionHandoffEvidence } from './next-step-review-artifact-readers';
import type { ReviewReuseRoutingCommand, ReviewReuseRoutingRoute } from './next-step-review-reuse-routing';

/** Returns a rejected findings report to its bound reviewer and records the corrected result. */
export function buildReviewOutputCorrectionRoute(options: {
    taskId: string;
    reviewType: string;
    failureReason: string | null;
    handoff: ReviewOutputCorrectionHandoffEvidence | null;
    recordResult: ReviewReuseRoutingCommand;
    restartReviewCycle: ReviewReuseRoutingCommand;
}): ReviewReuseRoutingRoute {
    const { handoff, recordResult, restartReviewCycle } = options;
    const recordResultCommand = handoff?.originalReviewOutputPath
        ? bindRecordResultOutputPath(recordResult.command, handoff.originalReviewOutputPath)
        : recordResult.command;
    const prefix = recordResultCommand.split(' gate record-review-result')[0];
    const responseCommand = handoff?.correctionArtifactPath && handoff.originalReviewOutputPath
        && handoff.targetReviewerIdentity && handoff.originalProviderInvocationId && handoff.correctionAttestationSource
        ? `${prefix} gate record-review-output-correction-response --task-id ${quoteCommandValue(options.taskId)}` +
            ` --review-type ${quoteCommandValue(options.reviewType)}` +
            ` --correction-artifact-path ${quoteCommandValue(handoff.correctionArtifactPath)}` +
            ` --review-output-path ${quoteCommandValue(handoff.originalReviewOutputPath)}` +
            ` --reviewer-identity ${quoteCommandValue(handoff.targetReviewerIdentity)}` +
            ` --provider-invocation-id ${quoteCommandValue(handoff.originalProviderInvocationId)}` +
            ` --attestation-source ${quoteCommandValue(handoff.correctionAttestationSource)} --repo-root "."`
        : null;
    const selfCheckCommand = handoff?.originalReviewOutputPath
        ? buildReviewerSelfCheckCommand(prefix, options.taskId, options.reviewType, handoff.originalReviewContextPath ?? null) +
            ` --review-output-path ${quoteCommandValue(handoff.originalReviewOutputPath)} --repo-root "."`
        : null;
    return {
        status: 'BLOCKED',
        nextGate: 'record-review-result',
        title: `Execute the bound '${options.reviewType}' correction handoff, then record its result.`,
        reason:
            `System validation rejected the '${options.reviewType}' review findings report ` +
            `(${options.failureReason || 'review findings validation rejected'}). ` +
            'Ask your reviewer to correct its report and submit the corrected report with the command below. ' +
            'Execute the persisted ReviewerCorrectionHandoff through provider tools before running the command below; it binds the original reviewer or API conversation. ' +
            'Write the returned corrected JSON to the original ReviewOutputPath and record it before remediation or downstream reviews; ' +
            'do not author findings in the main-agent session.' +
            (selfCheckCommand ? ` Before returning, the reviewer must fix diagnostics until this read-only check passes: ${selfCheckCommand}.` : '') +
            (responseCommand ? ` First record the corrected response using: ${responseCommand}.` : '') +
            ` If your reviewer cannot be reached, launch a new FULL reviewer by running: ${restartReviewCycle.command}`,
        commands: [buildAttestedCorrectionRecordResultCommand(recordResult, recordResultCommand, handoff), restartReviewCycle]
    };
}

function buildAttestedCorrectionRecordResultCommand(
    recordResult: ReviewReuseRoutingCommand,
    recordResultCommand: string,
    handoff: ReviewOutputCorrectionHandoffEvidence | null
): ReviewReuseRoutingCommand {
    const providerAction = handoff?.providerAction || null;
    const targetIdentity = handoff?.targetReviewerIdentity || null;
    const launchInputSha256 = handoff?.launchInputSha256 || null;
    const providerInvocationEventSha256 = handoff?.reviewerInvocationEventSha256 || null;
    const attestedProducerIdentity = handoff?.correctionProducerIdentity || null;
    const attestedProviderInvocationId = providerAction === 'continue_api_conversation'
        ? handoff?.originalProviderInvocationId || null
        : handoff?.correctionProviderInvocationId || null;
    const attestedSource = handoff?.correctionAttestationSource || null;
    const correctionProducerIdentity = targetIdentity || attestedProducerIdentity
        || '<agent:resolved-provider-correction-reviewer-id>';
    return {
        ...recordResult,
        label: 'After the bound reviewer correction returns, record its attested corrected review result',
        command:
            `${recordResultCommand} ` +
            `--correction-producer-identity ${quoteCommandValue(correctionProducerIdentity)} ` +
            `--correction-provider-invocation-id ${quoteCommandValue(
                attestedProviderInvocationId || '<provider-owned correction invocation id>'
            )} ` +
            `--correction-provider-invocation-event-sha256 ${quoteCommandValue(
                providerInvocationEventSha256 || '<provider-owned correction invocation event sha256>'
            )} ` +
            `--correction-attestation-source ${quoteCommandValue(
                attestedSource || '<provider-owned correction attestation source>'
            )} ` +
            `--correction-launch-input-sha256 ${quoteCommandValue(
                launchInputSha256 || '<persisted correction input sha256>'
            )}`
    };
}

function bindRecordResultOutputPath(command: string, reviewOutputPath: string): string {
    const pipedInputPrefix = "'<paste exact delegated reviewer output here>' | ";
    const unpipedCommand = command.startsWith(pipedInputPrefix)
        ? command.slice(pipedInputPrefix.length)
        : command;
    const outputPathArgument = `--review-output-path ${quoteCommandValue(reviewOutputPath)}`;
    if (unpipedCommand.includes('--review-output-stdin')) {
        return unpipedCommand.replace('--review-output-stdin', outputPathArgument);
    }
    if (unpipedCommand.includes('--review-output-path')) {
        return unpipedCommand;
    }
    return `${unpipedCommand} ${outputPathArgument}`;
}
