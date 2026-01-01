import * as fs from 'node:fs';
import { fileSha256 } from '../../../../gate-runtime/hash';
import { emitReviewOutputCorrectionFullReviewRequiredEventAsync } from '../../../../gate-runtime/lifecycle-events';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import {
    computeRawReviewOutputSha256,
    continuesOriginalReviewer,
    getReviewOutputCorrectionArtifactPath,
    readReviewOutputCorrectionArtifact,
    updateReviewOutputCorrectionState,
    verifyCorrectedReviewOutput,
    type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionProducerAttestation,
    type ReviewOutputCorrectionProducerInvocationEvidence,
    type ReviewOutputCorrectionVerification
} from '../../../../gates/review/review-output-correction';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { normalizePath } from '../../../../gates/shared/helpers';
import { type ParsedOptionsRecord } from '../../shared-command-utils';
import { getStringField } from '../launch/review-launch-artifact-fields';
import { readDependencyTimelineEvents } from './review-dependency-timeline';
import { getAttestedReviewerAttemptId, getTimelineEventSha256 } from './review-launch-history';

export interface ReviewedLane {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    /** The review and receipt owner, who also corrects a rejected output. */
    reviewerIdentity: string;
}

/** A correction package bound to the reviewer attempt whose result is being recorded. */
export interface PendingReviewOutputCorrection {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    launchInputSha256: string;
    originalReviewerAttemptId: string;
    producerAttestation: ReviewOutputCorrectionProducerAttestation;
    producerInvocationEvidence: ReviewOutputCorrectionProducerInvocationEvidence | null;
    /** The submitted output is an answer to the package, not the rejected output sent again. */
    isCorrectionResponse: boolean;
}

function readProducerAttestation(options: ParsedOptionsRecord): ReviewOutputCorrectionProducerAttestation {
    return {
        producer_identity: String(options.correctionProducerIdentity || '').trim(),
        provider_invocation_id: String(options.correctionProviderInvocationId || '').trim(),
        provider_invocation_event_sha256: String(
            options.correctionProviderInvocationEventSha256 || ''
        ).trim().toLowerCase(),
        attestation_source: String(options.correctionAttestationSource || '').trim().toLowerCase(),
        launch_input_sha256: String(options.correctionLaunchInputSha256 || '').trim().toLowerCase(),
        fork_context: typeof options.correctionForkContext === 'boolean'
            ? options.correctionForkContext
            : null
    };
}

function findProviderResponseEvent(options: {
    timelineEvents: ReviewDependencyTimelineEvent[];
    lane: ReviewedLane;
    correctionArtifact: ReviewOutputCorrectionArtifact;
    correctionArtifactSha256: string;
    producerAttestation: ReviewOutputCorrectionProducerAttestation;
    responseOutputSha256: string;
}): ReviewDependencyTimelineEvent | null {
    const { lane, correctionArtifact, producerAttestation } = options;
    const selectedTransport = correctionArtifact.recovery.selected_transport;
    const expectedEventType =
        selectedTransport === 'live_reviewer_continuation'
            ? 'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION'
            : selectedTransport === 'api_conversation_continuation'
                ? 'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION'
                : '';
    const latest = [...options.timelineEvents].reverse().find((event) => {
        const details = event.details || {};
        return event.event_type === expectedEventType
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === lane.reviewType
            && getStringField(details, 'reviewer_identity', 'reviewerIdentity') === lane.reviewerIdentity
            && getStringField(details, 'provider_invocation_id', 'providerInvocationId')
                === producerAttestation.provider_invocation_id
            && getStringField(details, 'correction_artifact_sha256').toLowerCase()
                === String(correctionArtifact.artifact_sha256 || '').toLowerCase()
            && getStringField(details, 'correction_package_sha256').toLowerCase()
                === options.correctionArtifactSha256.toLowerCase()
            && !!getStringField(details, 'availability_provider_response_sha256');
    });
    return latest && getStringField(latest.details || {}, 'availability_attestation_source').toLowerCase() === producerAttestation.attestation_source
        && getStringField(latest.details || {}, 'availability_provider_response_sha256').toLowerCase() === options.responseOutputSha256
        ? latest : null;
}

function buildProducerInvocationEvidence(
    timelineEvents: ReviewDependencyTimelineEvent[],
    producerAttestation: ReviewOutputCorrectionProducerAttestation,
    providerResponseEvent: ReviewDependencyTimelineEvent | null
): ReviewOutputCorrectionProducerInvocationEvidence | null {
    const invocationEventSha256 = producerAttestation.provider_invocation_event_sha256;
    const producerInvocation = invocationEventSha256
        ? timelineEvents.find((event) => getTimelineEventSha256(event) === invocationEventSha256)
        : undefined;
    if (!producerInvocation) {
        return null;
    }
    const invocationDetails = producerInvocation.details || {};
    return {
        event_type: String(producerInvocation.event_type || '').trim(),
        event_sha256: getTimelineEventSha256(producerInvocation),
        reviewer_identity: getStringField(
            invocationDetails,
            'reviewer_identity',
            'reviewerIdentity',
            'reviewer_session_id',
            'reviewerSessionId'
        ),
        reviewer_attempt_id: getAttestedReviewerAttemptId(producerInvocation),
        provider_invocation_id: getStringField(
            invocationDetails,
            'provider_invocation_id',
            'providerInvocationId',
            'controller_invocation_id',
            'controllerInvocationId'
        ),
        attestation_source: getStringField(
            invocationDetails,
            'reviewer_launch_attestation_source',
            'attestation_source',
            'attestationSource'
        ).toLowerCase(),
        review_context_sha256: getStringField(
            invocationDetails,
            'review_context_sha256',
            'reviewContextSha256'
        ).toLowerCase(),
        provider_response_event_type: String(providerResponseEvent?.event_type || '').trim(),
        provider_response_event_sha256: getTimelineEventSha256(providerResponseEvent),
        provider_response_sha256: getStringField(
            providerResponseEvent?.details || {},
            'availability_provider_response_sha256'
        ).toLowerCase()
    };
}

async function refuseUnreadableCorrectionPackage(
    lane: ReviewedLane,
    correctionArtifactPath: string,
    violations: string[]
): Promise<never> {
    await emitReviewOutputCorrectionFullReviewRequiredEventAsync(
        gateHelpers.joinOrchestratorPath(lane.repoRoot, ''),
        lane.taskId,
        lane.reviewType,
        {
            task_id: lane.taskId,
            review_type: lane.reviewType,
            reviewer_identity: lane.reviewerIdentity,
            correction_artifact_path: normalizePath(correctionArtifactPath),
            reasons: violations
        }
    );
    throw new Error(
        `Review output correction evidence is unavailable or tampered for '${lane.reviewType}'. ` +
        'Restart the review cycle and launch a fresh full reviewer.'
    );
}

/** The correction this result answers, or null when no package binds the current reviewer attempt and context. */
export async function resolvePendingReviewOutputCorrection(
    lane: ReviewedLane,
    timelinePath: string,
    options: ParsedOptionsRecord,
    submitted: { reviewArtifactPath: string; reviewContextSha256: string; reviewContent: string }
): Promise<PendingReviewOutputCorrection | null> {
    const { taskId, reviewType, reviewerIdentity } = lane;
    const { reviewContextSha256 } = submitted;
    const artifactPath = getReviewOutputCorrectionArtifactPath(submitted.reviewArtifactPath);
    if (!fs.existsSync(artifactPath)) {
        return null;
    }
    const { artifact, violations } = readReviewOutputCorrectionArtifact(artifactPath);
    if (!artifact) {
        return refuseUnreadableCorrectionPackage(lane, artifactPath, violations);
    }
    const timelineEvents = readDependencyTimelineEvents(timelinePath);
    const originalReviewerAttemptId = getAttestedReviewerAttemptId([...timelineEvents].reverse().find((event) => {
        const details = event.details || {};
        return event.event_type === 'REVIEWER_INVOCATION_ATTESTED'
            && getStringField(details, 'review_type', 'reviewType').toLowerCase() === reviewType
            && getStringField(details, 'reviewer_identity', 'reviewerIdentity') === reviewerIdentity
            && getStringField(details, 'review_context_sha256', 'reviewContextSha256').toLowerCase() === reviewContextSha256;
    }));
    const launchInputSha256 = fileSha256(artifactPath) || '';
    if (
        artifact.task_id !== taskId
        || artifact.review_type !== reviewType
        || artifact.binding.review_context_sha256 !== reviewContextSha256.toLowerCase()
        || artifact.binding.reviewer_identity !== reviewerIdentity
        || artifact.binding.reviewer_attempt_id !== originalReviewerAttemptId
    ) {
        return null;
    }
    if (violations.length > 0) {
        return refuseUnreadableCorrectionPackage(lane, artifactPath, violations);
    }
    if (artifact.state === 'REVIEW_OUTPUT_CORRECTION_REQUIRED' && !continuesOriginalReviewer(artifact)) {
        throw new Error(
            `Correction transport '${artifact.recovery.selected_transport}' is no longer supported. `
            + 'Run next-step and restart this review in FULL.'
        );
    }
    const producerAttestation = readProducerAttestation(options);
    const submittedOutputSha256 = computeRawReviewOutputSha256(submitted.reviewContent);
    const hasProducerClaim = Boolean(
        producerAttestation.producer_identity
        || producerAttestation.provider_invocation_id
        || producerAttestation.provider_invocation_event_sha256
        || producerAttestation.attestation_source
        || producerAttestation.launch_input_sha256
        || producerAttestation.fork_context !== null
    );
    return {
        artifactPath,
        artifact,
        launchInputSha256,
        originalReviewerAttemptId,
        producerAttestation,
        producerInvocationEvidence: buildProducerInvocationEvidence(
            timelineEvents,
            producerAttestation,
            findProviderResponseEvent({
                timelineEvents,
                lane,
                correctionArtifact: artifact,
                correctionArtifactSha256: launchInputSha256,
                producerAttestation,
                responseOutputSha256: submittedOutputSha256
            })
        ),
        isCorrectionResponse: submittedOutputSha256 !== artifact.binding.original_output_sha256 || hasProducerClaim
    };
}

export function verifyPendingCorrectionOutput(
    pending: PendingReviewOutputCorrection,
    submitted: { reviewContent: string; reviewContextSha256: string; reviewTreeStateSha256: string },
    originalReviewerIdentity: string
): ReviewOutputCorrectionVerification {
    return verifyCorrectedReviewOutput({
        artifact: pending.artifact,
        correctedOutput: submitted.reviewContent,
        reviewContextSha256: submitted.reviewContextSha256,
        reviewTreeStateSha256: submitted.reviewTreeStateSha256,
        originalReviewerIdentity,
        originalReviewerAttemptId: pending.originalReviewerAttemptId,
        correctionArtifactSha256: pending.launchInputSha256,
        producerAttestation: pending.producerAttestation,
        producerInvocationEvidence: pending.producerInvocationEvidence
    });
}

/** Close the correction package for this attempt, record why, and refuse the submitted output. */
export async function requireFullReviewAfterCorrection(
    pending: PendingReviewOutputCorrection,
    lane: ReviewedLane,
    violations: string[],
    options: { recordCorrectionAttempt: boolean }
): Promise<never> {
    const reasons = pending.artifact.state === 'FULL_REVIEW_REQUIRED'
        ? [pending.artifact.recovery.reason]
        : violations;
    const updated = updateReviewOutputCorrectionState({
        artifactPath: pending.artifactPath,
        artifact: pending.artifact,
        state: 'FULL_REVIEW_REQUIRED',
        reason: reasons.join(' ')
    });
    await emitReviewOutputCorrectionFullReviewRequiredEventAsync(
        gateHelpers.joinOrchestratorPath(lane.repoRoot, ''),
        lane.taskId,
        lane.reviewType,
        {
            task_id: lane.taskId,
            review_type: lane.reviewType,
            reviewer_identity: lane.reviewerIdentity,
            reviewer_attempt_id: pending.originalReviewerAttemptId,
            correction_artifact_path: normalizePath(pending.artifactPath),
            correction_artifact_sha256: updated.artifact_sha256,
            correction_package_sha256: fileSha256(pending.artifactPath),
            ...(options.recordCorrectionAttempt ? { correction_attempt: updated.recovery.correction_attempt } : {}),
            reasons
        }
    );
    throw new Error(
        `Corrected review output cannot reuse the '${lane.reviewType}' reviewer attempt: ${reasons.join(' ')} ` +
        'Restart the review cycle and launch a fresh full reviewer.'
    );
}

/** A recorded correction must keep the bound attempt and findings; otherwise the review starts again in full. */
export async function assertPendingCorrectionPreserved(
    pending: PendingReviewOutputCorrection,
    lane: ReviewedLane,
    submitted: Parameters<typeof verifyPendingCorrectionOutput>[1]
): Promise<void> {
    const verification = verifyPendingCorrectionOutput(pending, submitted, lane.reviewerIdentity);
    if (pending.artifact.state === 'FULL_REVIEW_REQUIRED' || verification.requires_full_review) {
        await requireFullReviewAfterCorrection(pending, lane, verification.violations, {
            recordCorrectionAttempt: false
        });
    }
}
