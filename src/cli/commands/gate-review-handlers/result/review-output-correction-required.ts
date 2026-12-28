import * as fs from 'node:fs';
import { isPlainRecord } from '../../../../core/records';
import { fileSha256 } from '../../../../gate-runtime/hash';
import {
    emitReviewOutputCorrectionFullReviewRequiredEventAsync,
    emitReviewOutputCorrectionRequiredEventAsync,
    emitReviewOutputCorrectionTransportEventAsync
} from '../../../../gate-runtime/lifecycle-events';
import { taskEventAppendHasBlockingFailure } from '../../../../gate-runtime/task-events';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import {
    buildReviewOutputCorrectionArtifact,
    computeRawReviewOutputSha256,
    getRejectedReviewOutputArtifactPath,
    getReviewOutputCorrectionArtifactPath,
    persistReviewOutputCorrection,
    persistReviewOutputCorrectionTransportSelection,
    readReviewOutputCorrectionArtifact,
    REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE,
    type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionBinding
} from '../../../../gates/review/review-output-correction';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { captureReviewArtifactFile, restoreReviewArtifactFile } from './review-artifact-family-rollback';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { type ReviewFindingsValidationEvidence } from './review-findings-evidence';
import { writeRejectedReviewFindingsValidationEvidence } from './review-findings-output-validation';
import {
    getAttestedReviewerAttemptId,
    getReviewTaskTimelinePath,
    getTimelineEventSha256
} from './review-launch-history';
import { resolveAuthenticatedReviewOutputCorrectionCapabilities } from './review-output-correction-capabilities';
import {
    buildCorrectionTransportEventDetails,
    correctionTransportEventMatchesPersistedSelection
} from './review-output-correction-transport-selection';

type PersistedReviewOutputCorrection = ReturnType<typeof persistReviewOutputCorrection>;

interface CorrectionLane {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
}

function isInvocationConsumedByRecordedReview(
    timelineEvents: ReviewDependencyTimelineEvent[],
    invocation: ReviewDependencyTimelineEvent | undefined,
    lane: CorrectionLane
): boolean {
    const invocationIndex = invocation ? timelineEvents.lastIndexOf(invocation) : -1;
    return invocationIndex >= 0 && timelineEvents.slice(invocationIndex + 1).some((event) => {
        const details = event.details || {};
        return event.event_type === 'REVIEW_RECORDED'
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === lane.reviewType
            && getStringField(details, 'reviewer_identity', 'reviewerIdentity') === lane.reviewerIdentity;
    });
}

/** A repeated rejection of the same reviewer attempt continues its count; any other binding starts again at one. */
function resolveNextCorrectionAttempt(
    correctionArtifactPath: string,
    binding: Pick<ReviewOutputCorrectionBinding,
        'review_context_sha256' | 'review_tree_state_sha256' | 'reviewer_identity' | 'reviewer_attempt_id'>
): number {
    const previous = readReviewOutputCorrectionArtifact(correctionArtifactPath);
    return previous.artifact
        && previous.violations.length === 0
        && previous.artifact.binding.review_context_sha256 === binding.review_context_sha256
        && previous.artifact.binding.review_tree_state_sha256 === binding.review_tree_state_sha256
        && previous.artifact.binding.reviewer_identity === binding.reviewer_identity
        && previous.artifact.binding.reviewer_attempt_id === binding.reviewer_attempt_id
        ? previous.artifact.recovery.correction_attempt + 1
        : 1;
}

/** Capture the current package and rejected-output files; the returned function restores them in reverse. */
function captureCorrectionPackageFiles(repoRoot: string, reviewArtifactPath: string, rawOutputSha256: string): () => void {
    const rejectedOutputPath = getRejectedReviewOutputArtifactPath(reviewArtifactPath, rawOutputSha256);
    const correctionArtifact = captureReviewArtifactFile(
        repoRoot,
        getReviewOutputCorrectionArtifactPath(reviewArtifactPath)
    );
    const rejectedOutput = captureReviewArtifactFile(repoRoot, rejectedOutputPath);
    return () => {
        restoreReviewArtifactFile(repoRoot, rejectedOutput);
        restoreReviewArtifactFile(repoRoot, correctionArtifact);
    };
}

function buildCorrectionRequiredEventDetails(
    { artifact, artifactPath, rejectedOutputPath }: PersistedReviewOutputCorrection,
    validationEvidence: ReviewFindingsValidationEvidence
): Record<string, unknown> {
    return {
        task_id: artifact.task_id,
        review_type: artifact.review_type,
        state: artifact.state,
        reviewer_identity: artifact.binding.reviewer_identity,
        reviewer_attempt_id: artifact.binding.reviewer_attempt_id,
        reviewer_invocation_event_sha256: artifact.binding.reviewer_invocation_event_sha256,
        review_context_sha256: artifact.binding.review_context_sha256,
        review_tree_state_sha256: artifact.binding.review_tree_state_sha256,
        rejected_output_path: normalizePath(rejectedOutputPath),
        rejected_output_sha256: artifact.binding.original_output_sha256,
        findings_semantic_fingerprint: artifact.binding.findings_semantic_fingerprint,
        validation_artifact_path: normalizePath(validationEvidence.artifactPath),
        validation_artifact_sha256: validationEvidence.artifactSha256,
        correction_artifact_path: normalizePath(artifactPath),
        correction_artifact_sha256: artifact.artifact_sha256,
        correction_package_sha256: fileSha256(artifactPath),
        correction_attempt: artifact.recovery.correction_attempt,
        max_correction_attempts: artifact.recovery.max_correction_attempts,
        selected_transport: artifact.recovery.selected_transport,
        diagnostic_codes: artifact.diagnostics.map((diagnostic) => diagnostic.code),
        provider_id: artifact.transport_binding?.provider_id || null,
        provider_invocation_id: artifact.transport_binding?.provider_invocation_id || null,
        provider_capabilities: artifact.transport_binding?.provider_capabilities || null,
        provider_capabilities_sha256: artifact.transport_binding?.provider_capabilities_sha256 || null,
        session_availability: artifact.transport_binding?.session_availability || null
    };
}

/** Persist the package and record its state event; a failure of either restores the previous package files. */
async function publishReviewOutputCorrection(options: {
    repoRoot: string;
    reviewArtifactPath: string;
    rawOutput: string;
    findingsUntrusted?: boolean;
    artifact: ReviewOutputCorrectionArtifact;
    validationEvidence: ReviewFindingsValidationEvidence;
}): Promise<PersistedReviewOutputCorrection> {
    const { validationEvidence, ...correction } = options;
    const { repoRoot, reviewArtifactPath } = correction;
    const { task_id: taskId, review_type: reviewType } = correction.artifact;
    const restorePreviousCorrection = captureCorrectionPackageFiles(
        repoRoot,
        reviewArtifactPath,
        computeRawReviewOutputSha256(correction.rawOutput)
    );
    let persisted: PersistedReviewOutputCorrection;
    try {
        persisted = persistReviewOutputCorrection(correction);
    } catch (error) {
        restorePreviousCorrection();
        throw error;
    }
    const details = buildCorrectionRequiredEventDetails(persisted, validationEvidence);
    try {
        const emitCorrectionState = persisted.artifact.state === 'FULL_REVIEW_REQUIRED'
            ? emitReviewOutputCorrectionFullReviewRequiredEventAsync
            : emitReviewOutputCorrectionRequiredEventAsync;
        const event = await emitCorrectionState(
            gateHelpers.joinOrchestratorPath(repoRoot, ''),
            taskId,
            reviewType,
            details
        );
        if (!event || taskEventAppendHasBlockingFailure(event, false)) {
            throw new Error(
                `Review output correction state could not be recorded for '${reviewType}'. ` +
                `Correction package: ${normalizePath(persisted.artifactPath)}.`
            );
        }
    } catch (error) {
        restorePreviousCorrection();
        throw error;
    }
    return persisted;
}

/** A transport that needs no live session is frozen as stateless right after its package is published. */
async function selectInitialStatelessTransport(options: {
    lane: CorrectionLane;
    persisted: PersistedReviewOutputCorrection;
    providerInvocationId: string;
    timelinePath: string;
}): Promise<void> {
    const { repoRoot, taskId, reviewType, reviewerIdentity } = options.lane;
    const pendingArtifactSnapshot = captureReviewArtifactFile(repoRoot, options.persisted.artifactPath);
    let selection: ReturnType<typeof persistReviewOutputCorrectionTransportSelection> | null = null;
    try {
        selection = persistReviewOutputCorrectionTransportSelection({
            repoRoot,
            artifactPath: options.persisted.artifactPath,
            artifact: options.persisted.artifact,
            sessionAvailability: 'stateless',
            reviewerIdentity,
            providerInvocationId: options.providerInvocationId,
            attestationSource: REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
        });
        const selectedTransport = selection.artifact.recovery.selected_transport;
        if (selectedTransport !== 'api_conversation_continuation') {
            throw new Error(
                `Initial stateless correction selection produced unsupported transport '${selectedTransport}'.`
            );
        }
        const transportEvent = await emitReviewOutputCorrectionTransportEventAsync(
            gateHelpers.joinOrchestratorPath(repoRoot, ''),
            taskId,
            reviewType,
            selectedTransport,
            buildCorrectionTransportEventDetails(selection, {
                taskId,
                reviewType,
                reviewerIdentity,
                providerInvocationId: selection.artifact.transport_binding?.provider_invocation_id || null
            })
        );
        if (!transportEvent || taskEventAppendHasBlockingFailure(transportEvent, false)) {
            throw new Error(`Initial correction transport telemetry failed for '${reviewType}'.`);
        }
    } catch (error) {
        if (!correctionTransportEventMatchesPersistedSelection({
            timelinePath: options.timelinePath,
            reviewType,
            selection
        })) {
            restoreReviewArtifactFile(repoRoot, pendingArtifactSnapshot);
        }
        throw error;
    }
}

export async function persistReviewOutputCorrectionRequired(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewerIdentity: string;
    reviewContextPath: string;
    rawReviewOutputContent: string;
    findingsUntrusted?: boolean;
    reviewOutputSourcePath?: string | null;
    validationEvidence: ReviewFindingsValidationEvidence;
}): Promise<void> {
    const { repoRoot, taskId, reviewType, reviewerIdentity, validationEvidence } = options;
    const lane: CorrectionLane = { repoRoot, taskId, reviewType, reviewerIdentity };
    const reviewContext = JSON.parse(
        fs.readFileSync(options.reviewContextPath, 'utf8')
    ) as Record<string, unknown>;
    const reviewContextSha256 = fileSha256(options.reviewContextPath) || '';
    const reviewTreeStateSha256 = getStringField(
        isPlainRecord(reviewContext.tree_state) ? reviewContext.tree_state : {},
        'tree_state_sha256',
        'treeStateSha256'
    ).toLowerCase();
    const timelinePath = getReviewTaskTimelinePath(repoRoot, taskId);
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    const invocation = [...timelineEvents].reverse().find((event) => {
        const details = event.details || {};
        return event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
            && getStringField(details, 'task_id', 'taskId') === taskId
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === reviewType
            && getStringField(details, 'reviewer_identity', 'reviewerIdentity') === reviewerIdentity
            && getStringField(details, 'review_context_sha256', 'reviewContextSha256').toLowerCase() === reviewContextSha256;
    });
    const reviewerAttemptId = getAttestedReviewerAttemptId(invocation);
    if (!reviewerAttemptId) {
        throw new Error(
            `Review output correction cannot authenticate the reviewer attempt for '${reviewType}'. ` +
            'A fresh full reviewer is required.'
        );
    }
    if (isInvocationConsumedByRecordedReview(timelineEvents, invocation, lane)) {
        return;
    }
    await writeRejectedReviewFindingsValidationEvidence(validationEvidence, true);
    const reviewArtifactPath = validationEvidence.payload.validation_result.bindings.output.review_artifact_path;
    if (!reviewArtifactPath) {
        throw new Error(`Review output correction requires a canonical review artifact path for '${reviewType}'.`);
    }
    const correctionAttempt = resolveNextCorrectionAttempt(getReviewOutputCorrectionArtifactPath(reviewArtifactPath), {
        review_context_sha256: reviewContextSha256.toLowerCase(),
        review_tree_state_sha256: reviewTreeStateSha256,
        reviewer_identity: reviewerIdentity,
        reviewer_attempt_id: reviewerAttemptId
    });
    const correctionCapabilities = resolveAuthenticatedReviewOutputCorrectionCapabilities({
        ...lane,
        reviewContextSha256,
        invocationDetails: invocation?.details || {}
    });
    const correctionArtifact = buildReviewOutputCorrectionArtifact({
        taskId,
        reviewType,
        rejectedOutputPath: options.reviewOutputSourcePath || reviewArtifactPath,
        rejectedOutputSha256: computeRawReviewOutputSha256(options.rawReviewOutputContent),
        rejectedOutputContent: options.rawReviewOutputContent,
        findingsUntrusted: options.findingsUntrusted,
        reviewContextPath: options.reviewContextPath,
        reviewContextSha256,
        reviewTreeStateSha256,
        reviewerIdentity,
        reviewerAttemptId,
        reviewerInvocationEventSha256: getTimelineEventSha256(invocation),
        validationArtifactPath: validationEvidence.snapshotPath,
        validationArtifactSha256: validationEvidence.artifactSha256,
        violations: validationEvidence.payload.validation_result.violations,
        correctionAttempt,
        capabilities: {
            gate_normalization: false,
            live_reviewer_continuation: correctionCapabilities.liveReviewerContinuation,
            api_conversation_continuation: correctionCapabilities.apiConversationContinuation,
            correction_only_invocation: true
        },
        providerId: correctionCapabilities.providerId,
        providerInvocationId: correctionCapabilities.providerInvocationId,
        sessionAvailability: 'pending'
    });
    const persisted = await publishReviewOutputCorrection({
        repoRoot,
        reviewArtifactPath,
        rawOutput: options.rawReviewOutputContent,
        findingsUntrusted: options.findingsUntrusted,
        artifact: correctionArtifact,
        validationEvidence
    });
    if (
        persisted.artifact.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'
        && persisted.artifact.recovery.selected_transport === 'api_conversation_continuation'
    ) {
        await selectInitialStatelessTransport({
            lane,
            persisted,
            providerInvocationId: correctionCapabilities.providerInvocationId || '',
            timelinePath
        });
    }
}
