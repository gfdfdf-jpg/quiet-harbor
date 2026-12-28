import * as fs from 'node:fs';

import { sha256RedactedJsonPayload } from '../../core/redaction';
import { fileSha256 } from '../../gate-runtime/hash';
import { normalizePath } from '../shared/helpers';
import { isRecord, normalizeSha256 } from './review-output-correction-content';
import { REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE, REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE,
    REVIEW_OUTPUT_CORRECTION_REQUIRED, REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION, type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionTransportBinding } from './review-output-correction-contract';
import { artifactRequiresFailClosedAvailabilityEvidence, computeReviewOutputCorrectionProviderCapabilitiesSha256,
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource } from './review-output-correction-transport';

function validateProviderContinuationReceipt(artifact: ReviewOutputCorrectionArtifact, binding: ReviewOutputCorrectionTransportBinding,
    violations: string[]): void {
    const transportAttestation = binding.availability_attestation;
    const providerContinuationAccepted = artifact.state === 'CORRECTION_ACCEPTED'
        && ['live_reviewer_continuation', 'api_conversation_continuation'].includes(
            artifact.recovery.selected_transport
        );
    const acceptedContinuationSessionAvailability =
        artifact.recovery.selected_transport === 'live_reviewer_continuation'
            ? 'available'
            : 'stateless';
    if (
        providerContinuationAccepted
        && (
            binding.session_availability
                !== acceptedContinuationSessionAvailability
            || !transportAttestation
            || transportAttestation.reviewer_identity !== artifact.binding.reviewer_identity
            || transportAttestation.provider_invocation_id
                !== binding.provider_invocation_id
            || transportAttestation.evidence_type !== 'provider_native_session_receipt'
            || normalizeSha256(transportAttestation.provider_invocation_event_sha256)
                !== artifact.binding.reviewer_invocation_event_sha256
            || !normalizeSha256(transportAttestation.provider_response_event_sha256)
            || !normalizeSha256(transportAttestation.provider_response_sha256)
            || !isProviderOwnedReviewOutputCorrectionSessionAttestationSource(
                transportAttestation.attestation_source
            )
        )
    ) {
        violations.push('Persisted provider correction response receipt is invalid.');
    }
}

function validateCorrectionOnlyReceipt(artifact: ReviewOutputCorrectionArtifact, violations: string[]): void {
    const correctionOnlyAccepted = artifact.state === 'CORRECTION_ACCEPTED'
        && artifact.recovery.selected_transport === 'correction_only_invocation';
    const producerResponseAttestation = artifact.producer_response_attestation;
    if (
        correctionOnlyAccepted
        && (
            !producerResponseAttestation
            || producerResponseAttestation.reviewer_identity === artifact.binding.reviewer_identity
            || !/^agent:[^\s<>]+$/u.test(producerResponseAttestation.reviewer_identity)
            || /^agent:pending:/iu.test(producerResponseAttestation.reviewer_identity)
            || !producerResponseAttestation.provider_invocation_id
            || producerResponseAttestation.evidence_type !== 'provider_native_session_receipt'
            || !normalizeSha256(producerResponseAttestation.provider_invocation_event_sha256)
            || !normalizeSha256(producerResponseAttestation.provider_response_event_sha256)
            || !normalizeSha256(producerResponseAttestation.provider_response_sha256)
            || !isProviderOwnedReviewOutputCorrectionSessionAttestationSource(
                producerResponseAttestation.attestation_source
            )
        )
    ) {
        violations.push('Persisted correction-only provider response receipt is invalid.');
    }
}

function validateTransportEvidence(artifact: ReviewOutputCorrectionArtifact, binding: ReviewOutputCorrectionTransportBinding,
    violations: string[]): void {
    if (
        !isRecord(binding)
        || !isRecord(binding.provider_capabilities)
        || !['pending', 'available', 'closed', 'stateless', 'not_applicable'].includes(
            String(binding.session_availability || '')
        )
        || binding.provider_capabilities_sha256
            !== computeReviewOutputCorrectionProviderCapabilitiesSha256({
                providerId: binding.provider_id,
                capabilities: binding.provider_capabilities
            })
    ) {
        violations.push('Review output correction transport capability binding is invalid.');
    }
    validateProviderContinuationReceipt(artifact, binding, violations);
    if (
        artifactRequiresFailClosedAvailabilityEvidence(artifact)
        && (
            !binding.availability_attestation
            || binding.availability_attestation.attestation_source
                !== REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
            || binding.availability_attestation.evidence_type !== 'fail_closed_no_provider_session_receipt'
        )
    ) {
        violations.push('Correction transport fail-closed availability evidence is invalid.');
    }
    validateCorrectionOnlyReceipt(artifact, violations);
}

function validateRetainedBindings(artifact: ReviewOutputCorrectionArtifact, violations: string[]): void {
    const declaredSha256 = normalizeSha256(artifact.artifact_sha256);
    const unhashed = { ...artifact };
    delete unhashed.artifact_sha256;
    if (!declaredSha256 || sha256RedactedJsonPayload(unhashed) !== declaredSha256) {
        violations.push('Review output correction artifact checksum is invalid.');
    }
    const originalOutputSha256 = normalizeSha256(artifact.binding.original_output_sha256);
    if (
        !originalOutputSha256
        || !fs.existsSync(artifact.binding.original_output_path)
        || fileSha256(artifact.binding.original_output_path) !== originalOutputSha256
    ) {
        violations.push('Review output correction original output binding is missing or tampered.');
    }
    if (artifact.schema_version >= 2) {
        const correctionInputSha256 = normalizeSha256(artifact.binding.correction_input_sha256);
        if (
            !correctionInputSha256
            || !artifact.binding.correction_input_path
            || !fs.existsSync(artifact.binding.correction_input_path)
            || fileSha256(artifact.binding.correction_input_path) !== correctionInputSha256
        ) {
            violations.push('Review output correction latest input binding is missing or tampered.');
        }
    }
    const validationArtifactSha256 = normalizeSha256(artifact.binding.validation_artifact_sha256);
    if (
        !validationArtifactSha256
        || !fs.existsSync(artifact.binding.validation_artifact_path)
        || fileSha256(artifact.binding.validation_artifact_path) !== validationArtifactSha256
    ) {
        violations.push('Review output correction validation evidence binding is missing or tampered.');
    }
}

export function readReviewOutputCorrectionArtifact(artifactPath: string): {
    artifact: ReviewOutputCorrectionArtifact | null;
    violations: string[];
} {
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return { artifact: null, violations: [`Review output correction artifact is missing: ${normalizePath(artifactPath)}.`] };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as unknown;
    } catch {
        return { artifact: null, violations: [`Review output correction artifact is not valid JSON: ${normalizePath(artifactPath)}.`] };
    }
    if (!isRecord(parsed)) {
        return { artifact: null, violations: ['Review output correction artifact must be a JSON object.'] };
    }
    const artifact = parsed as unknown as ReviewOutputCorrectionArtifact;
    const violations: string[] = [];
    if (
        ![1, REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION].includes(artifact.schema_version)
        || artifact.artifact_type !== REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE
        || !isRecord(artifact.binding)
        || !isRecord(artifact.recovery)
        || !Array.isArray(artifact.diagnostics)
    ) {
        violations.push('Review output correction artifact has invalid shape.');
        return { artifact: null, violations };
    }
    if (artifact.recovery.selected_transport === 'wait_for_original_reviewer'
        && (artifact.state !== REVIEW_OUTPUT_CORRECTION_REQUIRED
            || (artifact.binding.findings_semantic_fingerprint !== null
                && normalizeSha256(artifact.binding.findings_semantic_fingerprint)
                    !== artifact.binding.findings_semantic_fingerprint)
            || artifact.recovery.handoff?.provider_action !== 'wait_for_original_reviewer'
            || artifact.recovery.handoff.target_reviewer_identity !== artifact.binding.reviewer_identity)) {
        violations.push('Waiting for the original reviewer requires a pending correction bound to that reviewer and valid findings.');
    }
    if (artifact.transport_binding !== undefined) validateTransportEvidence(artifact, artifact.transport_binding, violations);
    validateRetainedBindings(artifact, violations);
    return { artifact, violations };
}
