import {
    buildReviewOutputCorrectionApiContinuationAcceptance,
    buildReviewOutputCorrectionLiveContinuationAcceptance
} from '../../../../gates/review/review-output-correction';
import { normalizePath } from '../../../../gates/shared/helpers';
import { type PendingReviewOutputCorrection } from './review-pending-output-correction';
import { type ReviewOutputCorrectionAcceptanceTransaction } from './review-receipt-persistence';

/** Build the accepted package and its event; the receipt transaction writes them together with the receipt. */
export function buildReviewOutputCorrectionAcceptance(
    pending: PendingReviewOutputCorrection,
    lane: { taskId: string; reviewType: string; reviewerIdentity: string },
    correctedOutputSha256: string
): ReviewOutputCorrectionAcceptanceTransaction {
    const { taskId, reviewType, reviewerIdentity } = lane;
    const { artifactPath, artifact, launchInputSha256, producerAttestation } = pending;
    const buildAcceptance = artifact.recovery.selected_transport === 'live_reviewer_continuation'
        ? buildReviewOutputCorrectionLiveContinuationAcceptance
        : buildReviewOutputCorrectionApiContinuationAcceptance;
    const accepted = buildAcceptance({
        artifactPath,
        artifact,
        reviewerIdentity,
        providerInvocationId: producerAttestation.provider_invocation_id,
        providerInvocationEventSha256: producerAttestation.provider_invocation_event_sha256,
        providerResponseEventSha256: pending.producerInvocationEvidence?.provider_response_event_sha256 || '',
        providerResponseSha256: correctedOutputSha256,
        attestationSource: producerAttestation.attestation_source,
        reason: 'Attested corrected output preserved the bound reviewer attempt and findings semantic fingerprint.'
    });
    return {
        artifactPath,
        artifact: accepted,
        acceptedEventDetails: {
            task_id: taskId,
            review_type: reviewType,
            reviewer_identity: reviewerIdentity,
            reviewer_attempt_id: accepted.binding.reviewer_attempt_id,
            correction_producer_identity: producerAttestation.producer_identity,
            provider_invocation_id: producerAttestation.provider_invocation_id,
            attestation_source: producerAttestation.attestation_source,
            correction_artifact_path: normalizePath(artifactPath),
            correction_artifact_sha256: accepted.artifact_sha256,
            original_output_sha256: accepted.binding.original_output_sha256,
            corrected_output_sha256: correctedOutputSha256,
            provider_response_event_sha256:
                accepted.transport_binding?.availability_attestation?.provider_response_event_sha256 || null,
            findings_semantic_fingerprint: accepted.binding.findings_semantic_fingerprint,
            selected_transport: accepted.recovery.selected_transport,
            correction_package_sha256: launchInputSha256,
            provider_id: accepted.transport_binding?.provider_id || null,
            provider_capabilities_sha256:
                accepted.transport_binding?.provider_capabilities_sha256 || null,
            session_availability: accepted.transport_binding?.session_availability || null
        }
    };
}
