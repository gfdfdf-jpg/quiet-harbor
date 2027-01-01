import { writeFileAtomically } from '../../../../core/filesystem';
import { createHash } from 'node:crypto';
import { runReviewOutputSelfCheck } from './review-output-self-check';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { emitReviewOutputCorrectionTransportEventAsync } from '../../../../gate-runtime/lifecycle-events';
import { isResolvedReviewerIdentity } from '../../../../gate-runtime/review/reviewer-identity-contract';
import { taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import { assertReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import {
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource,
    type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionTransportBinding
} from '../../../../gates/review/review-output-correction';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { resolveReviewerLaunchArtifactPathForWrite } from '../launch/review-artifact-path-support';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { getReviewTaskTimelinePath, getTimelineEventSha256 } from './review-launch-history';
import {
    printCorrectionNextStep,
    readCanonicalCorrectionPackage,
    REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK,
    runReviewOutputCorrectionCommand,
    type ReviewOutputCorrectionCommand
} from './review-output-correction-command';
import { type ReviewResultHandlersDependencies, recordReviewOutputCorrectionResponseOptionDefinitions } from './review-result-handler-contract';

interface ProviderContinuation {
    transport: 'live_reviewer_continuation' | 'api_conversation_continuation';
    binding: ReviewOutputCorrectionTransportBinding;
}

interface AttestedResponseReviewer {
    reviewerIdentity: string;
    providerInvocationId: string;
    attestationSource: string;
}

/** Only a pending package that continues the original provider session can receive an attested response. */
function resolvePendingProviderContinuation(correctionArtifact: ReviewOutputCorrectionArtifact): ProviderContinuation {
    const selectedTransport = correctionArtifact.recovery.selected_transport;
    const isLiveContinuation = selectedTransport === 'live_reviewer_continuation';
    const isApiContinuation = selectedTransport === 'api_conversation_continuation';
    const binding = correctionArtifact.transport_binding;
    if (
        correctionArtifact.state !== 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        || !binding
        || (!isLiveContinuation && !isApiContinuation)
        || (isLiveContinuation && binding.session_availability !== 'pending')
        || (isApiContinuation && binding.session_availability !== 'stateless')
    ) {
        throw new Error('Correction response attestation requires a pending provider-continuation package.');
    }
    return {
        transport: isLiveContinuation ? 'live_reviewer_continuation' : 'api_conversation_continuation',
        binding
    };
}

function readAttestedResponseReviewer(
    options: ReviewOutputCorrectionCommand['options'],
    correctionArtifact: ReviewOutputCorrectionArtifact,
    binding: ReviewOutputCorrectionTransportBinding
): AttestedResponseReviewer {
    const reviewerIdentity = String(options.reviewerIdentity || '').trim();
    const providerInvocationId = String(options.providerInvocationId || '').trim();
    const attestationSource = String(options.attestationSource || '').trim().toLowerCase();
    if (
        !isResolvedReviewerIdentity(reviewerIdentity)
        || reviewerIdentity !== correctionArtifact.binding.reviewer_identity
        || providerInvocationId !== binding.provider_invocation_id
        || !isProviderOwnedReviewOutputCorrectionSessionAttestationSource(attestationSource)
    ) {
        throw new Error('Correction response attestation does not match the provider-owned reviewer session.');
    }
    return { reviewerIdentity, providerInvocationId, attestationSource };
}

function readTaskOwnedResponseOutput(
    { repoRoot, taskId, reviewType, options }: ReviewOutputCorrectionCommand
): { path: string; sha256: string; mtimeMs: number } {
    const canonicalOutputRoot = gateHelpers.joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'tmp', 'reviews', taskId, reviewType)
    );
    const reviewOutputPath = path.resolve(repoRoot, String(options.reviewOutputPath || '').trim());
    const relativeOutputPath = path.relative(path.resolve(canonicalOutputRoot), reviewOutputPath);
    const outputStat = fs.lstatSync(reviewOutputPath);
    if (
        !relativeOutputPath
        || path.isAbsolute(relativeOutputPath)
        || relativeOutputPath === '..'
        || relativeOutputPath.startsWith(`..${path.sep}`)
        || outputStat.isSymbolicLink()
        || !outputStat.isFile()
    ) {
        throw new Error('Correction response attestation requires a regular task-owned review output file.');
    }
    if (!gateHelpers.isPathRealpathInsideRoot(reviewOutputPath, canonicalOutputRoot)) {
        throw new Error(
            'Correction response attestation output must not escape through symlinks or junctions.'
        );
    }
    const realReviewOutputPath = fs.realpathSync.native(reviewOutputPath);
    if (
        normalizePath(realReviewOutputPath).toLowerCase()
        !== normalizePath(reviewOutputPath).toLowerCase()
    ) {
        throw new Error(
            'Correction response attestation output must not traverse symlinks or junctions.'
        );
    }
    const sha256 = fileSha256(reviewOutputPath) || '';
    if (!/^[0-9a-f]{64}$/u.test(sha256)) {
        throw new Error('Correction response attestation could not hash the provider response.');
    }
    return { path: reviewOutputPath, sha256, mtimeMs: outputStat.mtimeMs };
}

function readOriginalProviderInvocation(
    timelineEvents: ReviewDependencyTimelineEvent[],
    correctionArtifact: ReviewOutputCorrectionArtifact,
    reviewer: AttestedResponseReviewer
): Record<string, unknown> {
    const invocationEvent = timelineEvents.find((event) => (
        getTimelineEventSha256(event) === correctionArtifact.binding.reviewer_invocation_event_sha256
    ));
    const invocationDetails = invocationEvent?.details || {};
    if (
        invocationEvent?.event_type !== 'REVIEWER_INVOCATION_ATTESTED'
        || getStringField(invocationDetails, 'reviewer_identity', 'reviewerIdentity')
            !== reviewer.reviewerIdentity
        || getStringField(invocationDetails, 'provider_invocation_id', 'providerInvocationId')
            !== reviewer.providerInvocationId
        || getStringField(
            invocationDetails,
            'reviewer_launch_attestation_source',
            'attestation_source',
            'attestationSource'
        ).toLowerCase() !== reviewer.attestationSource
    ) {
        throw new Error('Correction response attestation lacks matching provider-owned invocation telemetry.');
    }
    return invocationDetails;
}

/** Bind the destination for both transports. Only a file response takes its time from that file. */
function assertResponseMatchesProviderLaunch(
    { repoRoot, taskId, reviewType, options }: ReviewOutputCorrectionCommand,
    invocationDetails: Record<string, unknown>,
    output: { path: string; mtimeMs: number }
): void {
    const boundLaunchArtifactPath = resolveReviewerLaunchArtifactPathForWrite({
        repoRoot,
        taskId,
        reviewType,
        artifactPathValue: getStringField(
            invocationDetails,
            'reviewer_launch_artifact_path',
            'reviewerLaunchArtifactPath'
        ) || undefined
    });
    const boundLaunchArtifactSha256 = fileSha256(boundLaunchArtifactPath) || '';
    let boundLaunchArtifact: Record<string, unknown>;
    try {
        const parsed = JSON.parse(fs.readFileSync(boundLaunchArtifactPath, 'utf8')) as unknown;
        if (!isPlainRecord(parsed)) {
            throw new Error('not an object');
        }
        boundLaunchArtifact = parsed;
    } catch {
        throw new Error('Correction response attestation requires the intact provider launch artifact.');
    }
    const boundReviewOutputPath = gateHelpers.resolvePathInsideRepo(
        getStringField(boundLaunchArtifact, 'review_output_path', 'reviewOutputPath'),
        repoRoot,
        { allowMissing: false }
    );
    if (!boundReviewOutputPath) {
        throw new Error('Correction response launch output binding is missing.');
    }
    if (
        getStringField(
            invocationDetails,
            'reviewer_launch_artifact_sha256',
            'reviewerLaunchArtifactSha256'
        ).toLowerCase() !== boundLaunchArtifactSha256.toLowerCase()
        || normalizePath(path.resolve(boundReviewOutputPath)).toLowerCase()
            !== normalizePath(output.path).toLowerCase()
    ) {
        throw new Error(
            'Correction response output does not match the immutable provider launch output binding.'
        );
    }
    const delegationStartedAtMs = Date.parse(getStringField(
        invocationDetails,
        'delegation_started_at_utc',
        'delegationStartedAtUtc',
        'launched_at_utc',
        'launchedAtUtc'
    ));
    if (!options.reviewOutputStdin && Number.isFinite(delegationStartedAtMs) && output.mtimeMs + 1 < delegationStartedAtMs) {
        throw new Error('Correction response output predates the provider-owned reviewer delegation.');
    }
}

async function deliverCorrection(
    command: ReviewOutputCorrectionCommand, deps: ReviewResultHandlersDependencies,
    correctionArtifact: ReviewOutputCorrectionArtifact, output: ReturnType<typeof readTaskOwnedResponseOutput>,
    previous: string
): Promise<ReturnType<typeof readTaskOwnedResponseOutput>> {
    const returned = await deps.readReviewOutputFromStdin();
    await runReviewOutputSelfCheck(command, {
        reviewContextPath: correctionArtifact.binding.review_context_path, reviewOutputStdin: true
    }, { ...deps, readReviewOutputFromStdin: async () => returned }, true);
    const digest = createHash('sha256').update(returned).digest('hex');
    const bound = correctionArtifact.binding;
    if (![bound.original_output_sha256, bound.correction_input_sha256, previous, digest].includes(output.sha256)
        || readTaskOwnedResponseOutput(command).sha256 !== output.sha256) {
        throw new Error('Review output changed before correction delivery.');
    }
    if (output.sha256 !== digest) {
        writeFileAtomically(output.path, Buffer.from(returned));
        output = readTaskOwnedResponseOutput(command);
        if (output.sha256 !== digest) throw new Error('Review output changed during correction delivery.');
    }
    return output;
}

async function recordReviewOutputCorrectionResponse(command: ReviewOutputCorrectionCommand, deps: ReviewResultHandlersDependencies): Promise<void> {
    const { options, repoRoot, taskId, reviewType } = command;
    assertReviewLifecycleGuard(repoRoot, taskId, 'record-review-output-correction-response', 'review_phase');
    const { artifact: correctionArtifact, artifactPath: correctionArtifactPath } = readCanonicalCorrectionPackage(
        command,
        'Correction response attestation'
    );
    const { transport, binding } = resolvePendingProviderContinuation(correctionArtifact);
    const reviewer = readAttestedResponseReviewer(options, correctionArtifact, binding);
    let output = readTaskOwnedResponseOutput(command);
    const timelineEvents = readDependencyTimelineEvents(getReviewTaskTimelinePath(repoRoot, taskId));
    const invocationDetails = readOriginalProviderInvocation(timelineEvents, correctionArtifact, reviewer);
    assertResponseMatchesProviderLaunch(command, invocationDetails, output);

    const correctionPackageSha256 = fileSha256(correctionArtifactPath) || '';
    const isLiveContinuation = transport === 'live_reviewer_continuation';
    const expectedResponseEventType = isLiveContinuation
        ? 'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION'
        : 'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION';
    // Only the latest response is idempotent. Returning to earlier bytes is a new revision.
    const existingEvent = [...timelineEvents].reverse().find((event) => {
        const details = event.details || {};
        return event.event_type === expectedResponseEventType
            && getStringField(details, 'correction_artifact_sha256').toLowerCase()
                === String(correctionArtifact.artifact_sha256 || '').toLowerCase()
            && getStringField(details, 'correction_package_sha256').toLowerCase()
                === correctionPackageSha256
            && !!getStringField(details, 'availability_provider_response_sha256');
    });
    if (options.reviewOutputStdin === true) {
        const previous = getStringField(existingEvent?.details || {}, 'availability_provider_response_sha256');
        output = await deliverCorrection(command, deps, correctionArtifact, output, previous);
    }
    if (existingEvent && getStringField(existingEvent.details || {}, 'availability_provider_response_sha256').toLowerCase() === output.sha256) {
        console.log(`REVIEW_OUTPUT_CORRECTION_RESPONSE_ALREADY_ATTESTED: ${reviewType}`);
        console.log(`ProviderResponseEventSha256: ${existingEvent.integrity?.event_sha256 || ''}`);
        printCorrectionNextStep(repoRoot, taskId);
        return;
    }
    const event = await emitReviewOutputCorrectionTransportEventAsync(
        gateHelpers.joinOrchestratorPath(repoRoot, ''),
        taskId,
        reviewType,
        transport,
        {
            task_id: taskId,
            review_type: reviewType,
            reviewer_identity: reviewer.reviewerIdentity,
            reviewer_attempt_id: correctionArtifact.binding.reviewer_attempt_id,
            reviewer_invocation_event_sha256:
                correctionArtifact.binding.reviewer_invocation_event_sha256,
            provider_id: binding.provider_id,
            provider_invocation_id: reviewer.providerInvocationId,
            provider_capabilities: binding.provider_capabilities,
            provider_capabilities_sha256: binding.provider_capabilities_sha256,
            session_availability: isLiveContinuation ? 'available' : 'stateless',
            availability_attestation_source: reviewer.attestationSource,
            availability_evidence_type: 'provider_native_session_receipt',
            availability_provider_invocation_event_sha256:
                correctionArtifact.binding.reviewer_invocation_event_sha256,
            availability_provider_response_sha256: output.sha256,
            provider_response_output_path: normalizePath(output.path),
            selected_transport: transport,
            correction_attempt: correctionArtifact.recovery.correction_attempt,
            previous_correction_package_sha256: correctionPackageSha256,
            correction_package_sha256: correctionPackageSha256,
            correction_artifact_path: normalizePath(correctionArtifactPath),
            correction_artifact_sha256: correctionArtifact.artifact_sha256
        }
    );
    if (!event || taskEventAppendHasBlockingFailure(event, false)) {
        throw new Error(`Correction provider response attestation failed for '${reviewType}'.`);
    }
    console.log(`REVIEW_OUTPUT_CORRECTION_RESPONSE_ATTESTED: ${reviewType}`);
    console.log(`ProviderResponseSha256: ${output.sha256}`);
    console.log(`ProviderResponseEventSha256: ${event.integrity?.event_sha256 || ''}`);
    printCorrectionNextStep(repoRoot, taskId);
}

export async function handleRecordReviewOutputCorrectionResponse(gateArgv: string[], deps: ReviewResultHandlersDependencies): Promise<void> {
    await runReviewOutputCorrectionCommand(gateArgv, recordReviewOutputCorrectionResponseOptionDefinitions(), {
        fileName: REVIEW_OUTPUT_CORRECTION_TRANSPORT_LOCK,
        ownerName: 'record-review-output-correction-response'
    }, command => recordReviewOutputCorrectionResponse(command, deps));
}
