import { computeRawReviewOutputSha256, computeReviewFindingsSemanticFingerprint, normalizeSha256 } from './review-output-correction-content';
import { continuesOriginalReviewer, REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE, REVIEW_OUTPUT_CORRECTION_REQUIRED,
    type ReviewOutputCorrectionArtifact, type ReviewOutputCorrectionBinding, type ReviewOutputCorrectionProducerAttestation,
    type ReviewOutputCorrectionProducerInvocationEvidence, type ReviewOutputCorrectionTransport,
    type ReviewOutputCorrectionTransportBinding, type ReviewOutputCorrectionVerification } from './review-output-correction-contract';
import { artifactRequiresFailClosedAvailabilityEvidence, computeReviewOutputCorrectionProviderCapabilitiesSha256,
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource } from './review-output-correction-transport';

interface CorrectedReviewOutput {
    artifact: ReviewOutputCorrectionArtifact;
    correctedOutput: string;
    reviewContextSha256: string;
    reviewTreeStateSha256: string;
    originalReviewerIdentity: string;
    originalReviewerAttemptId: string;
    correctionArtifactSha256: string;
    producerAttestation: ReviewOutputCorrectionProducerAttestation;
    producerInvocationEvidence: ReviewOutputCorrectionProducerInvocationEvidence | null;
}

/** The rejected output still belongs to the same reviewer attempt on the same reviewed tree. */
function validateRejectedOutputProvenance(options: Pick<CorrectedReviewOutput, 'artifact' | 'reviewContextSha256' | 'reviewTreeStateSha256'
    | 'originalReviewerIdentity' | 'originalReviewerAttemptId'>, violations: string[]): void {
    const { artifact } = options;
    const { binding } = artifact;
    if (binding.review_context_sha256 !== options.reviewContextSha256.toLowerCase()) {
        violations.push('Review context changed after correction was requested.');
    }
    if (binding.review_tree_state_sha256 !== options.reviewTreeStateSha256.toLowerCase()) {
        violations.push('Review tree state changed after correction was requested.');
    }
    if (binding.reviewer_identity !== options.originalReviewerIdentity) {
        violations.push('Reviewer identity does not match the rejected output provenance.');
    }
    if (binding.reviewer_attempt_id !== options.originalReviewerAttemptId) {
        violations.push('Reviewer attempt does not match the rejected output provenance.');
    }
    if (artifact.state !== REVIEW_OUTPUT_CORRECTION_REQUIRED) {
        violations.push('Review output correction is not in a pending correction state.');
    }
    if (!continuesOriginalReviewer(artifact)) {
        violations.push(`Correction transport '${artifact.recovery.selected_transport}' does not continue the original reviewer.`);
    }
}

function validateTransportAvailability(artifact: ReviewOutputCorrectionArtifact, transportBinding: ReviewOutputCorrectionTransportBinding,
    violations: string[]): void {
    const { binding } = artifact;
    const expectedCapabilitiesSha256 = computeReviewOutputCorrectionProviderCapabilitiesSha256({
        providerId: transportBinding.provider_id,
        capabilities: transportBinding.provider_capabilities
    });
    if (transportBinding.provider_capabilities_sha256 !== expectedCapabilitiesSha256) {
        violations.push('Correction transport provider capability evidence is invalid.');
    }
    if (
        artifact.recovery.selected_transport === 'live_reviewer_continuation'
        && !['pending', 'available'].includes(transportBinding.session_availability)
    ) {
        violations.push('Live reviewer continuation has invalid session availability state.');
    }
    if (
        artifactRequiresFailClosedAvailabilityEvidence(artifact)
        && (
            transportBinding.availability_attestation?.attestation_source
                !== REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
            || transportBinding.availability_attestation?.evidence_type
                !== 'fail_closed_no_provider_session_receipt'
        )
    ) {
        violations.push('Correction transport fail-closed availability evidence is invalid.');
    }
    if (
        (
            ['available', 'closed'].includes(transportBinding.session_availability)
            || (
                transportBinding.session_availability === 'stateless'
                && transportBinding.provider_capabilities.live_reviewer_continuation
            )
        )
        && (
            !transportBinding.availability_attestation
            || transportBinding.availability_attestation.reviewer_identity !== binding.reviewer_identity
            || transportBinding.availability_attestation.provider_invocation_id
                !== transportBinding.provider_invocation_id
        )
    ) {
        violations.push('Correction transport availability attestation is missing or does not match the original invocation.');
    }
}

function validateProducerClaim(producer: ReviewOutputCorrectionProducerAttestation, correctionArtifactSha256: string, violations: string[]): void {
    if (
        !/^agent:[^\s<>]+$/u.test(producer.producer_identity)
        || /^agent:pending:/iu.test(producer.producer_identity)
    ) {
        violations.push('Correction producer identity must be a resolved provider-owned agent identity.');
    }
    if (
        !producer.provider_invocation_id
        || /^(?:unknown|n\/a|na|null|none|manual|mock|test|placeholder|<.*>)$/iu.test(producer.provider_invocation_id)
    ) {
        violations.push('Correction provider invocation id must identify the actual provider invocation.');
    }
    if (!normalizeSha256(producer.provider_invocation_event_sha256)) {
        violations.push('Correction producer must reference provider-owned reviewer invocation evidence.');
    }
    if (!isProviderOwnedReviewOutputCorrectionSessionAttestationSource(producer.attestation_source)) {
        violations.push('Correction attestation source must be provider/controller-owned invocation evidence.');
    }
    if (
        !normalizeSha256(correctionArtifactSha256)
        || normalizeSha256(producer.launch_input_sha256) !== normalizeSha256(correctionArtifactSha256)
    ) {
        violations.push('Correction producer launch input does not match the persisted correction package.');
    }
}

function validateInvocationEvidence(evidence: ReviewOutputCorrectionProducerInvocationEvidence,
    producer: ReviewOutputCorrectionProducerAttestation, reviewContextSha256: string, violations: string[]): void {
    if (evidence.event_type !== 'REVIEWER_INVOCATION_ATTESTED') {
        violations.push('Correction producer evidence is not a reviewer invocation attestation.');
    }
    if (
        evidence.event_sha256 !== normalizeSha256(producer.provider_invocation_event_sha256)
    ) {
        violations.push('Correction producer invocation evidence hash does not match the claimed provider event.');
    }
    if (evidence.reviewer_identity !== producer.producer_identity) {
        violations.push('Correction producer identity does not match provider-owned invocation evidence.');
    }
    if (evidence.provider_invocation_id !== producer.provider_invocation_id) {
        violations.push('Correction provider invocation id does not match provider-owned invocation evidence.');
    }
    if (evidence.attestation_source !== producer.attestation_source) {
        violations.push('Correction attestation source does not match provider-owned invocation evidence.');
    }
    if (evidence.review_context_sha256 !== reviewContextSha256) {
        violations.push('Correction producer invocation context does not match the rejected review context.');
    }
}

/** Both continuation transports return to the reviewer invocation that produced the rejected output. */
function validateContinuedInvocation(binding: ReviewOutputCorrectionBinding, originalInvocationId: string | null | undefined,
    producer: ReviewOutputCorrectionProducerAttestation, evidence: ReviewOutputCorrectionProducerInvocationEvidence | null,
    violations: string[]): void {
    if (producer.producer_identity !== binding.reviewer_identity) {
        violations.push('Correction continuation producer does not match the original reviewer identity.');
    }
    if (originalInvocationId && producer.provider_invocation_id !== originalInvocationId) {
        violations.push('Correction continuation provider invocation does not match transport capability evidence.');
    }
    if (
        !evidence
        || evidence.event_sha256 !== binding.reviewer_invocation_event_sha256
        || evidence.reviewer_attempt_id !== binding.reviewer_attempt_id
    ) {
        violations.push('Correction continuation is not bound to the original provider-owned reviewer invocation.');
    }
}

function validateFindingsPreserved(binding: ReviewOutputCorrectionBinding, correctedOutput: string, violations: string[]): void {
    const correctedFingerprint = computeReviewFindingsSemanticFingerprint(correctedOutput);
    if (binding.findings_semantic_fingerprint && binding.findings_fingerprint_version !== 2) {
        violations.push('The rejected output has a legacy redacted findings fingerprint; a fresh review is required.');
    }
    if (!correctedFingerprint) {
        violations.push('Corrected output must contain a findings object.');
    } else if (binding.findings_semantic_fingerprint && correctedFingerprint !== binding.findings_semantic_fingerprint) {
        violations.push('Corrected output changed the semantic findings fingerprint.');
    }
}

const RESPONSE_EVENT_TYPES: ReadonlyMap<ReviewOutputCorrectionTransport, string> = new Map([
    ['live_reviewer_continuation', 'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION'],
    ['api_conversation_continuation', 'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION']
]);

export function verifyCorrectedReviewOutput(options: CorrectedReviewOutput): ReviewOutputCorrectionVerification {
    const violations: string[] = [];
    const { artifact, correctionArtifactSha256, producerAttestation: producer, producerInvocationEvidence: invocationEvidence } = options;
    const { binding, transport_binding: transportBinding } = artifact;
    validateRejectedOutputProvenance(options, violations);
    if (!transportBinding) {
        violations.push('Correction transport provider capability evidence is missing.');
    } else {
        validateTransportAvailability(artifact, transportBinding, violations);
    }
    validateProducerClaim(producer, correctionArtifactSha256, violations);
    if (!invocationEvidence) {
        violations.push('Correction producer invocation is not present in provider-owned task telemetry.');
    } else {
        validateInvocationEvidence(invocationEvidence, producer, binding.review_context_sha256, violations);
    }
    if (continuesOriginalReviewer(artifact)) {
        validateContinuedInvocation(binding, transportBinding?.provider_invocation_id, producer, invocationEvidence, violations);
    }
    const responseEventType = RESPONSE_EVENT_TYPES.get(artifact.recovery.selected_transport);
    if (
        responseEventType
        && (
            invocationEvidence?.provider_response_event_type !== responseEventType
            || !normalizeSha256(invocationEvidence.provider_response_event_sha256)
            || invocationEvidence.provider_response_sha256 !== computeRawReviewOutputSha256(options.correctedOutput)
        )
    ) {
        violations.push('Provider correction output lacks a provider-owned response receipt bound to its bytes.');
    }
    if (artifact.recovery.correction_attempt > artifact.recovery.max_correction_attempts) {
        violations.push('Bounded review output correction attempts are exhausted.');
    }
    validateFindingsPreserved(binding, options.correctedOutput, violations);
    return {
        valid: violations.length === 0,
        requires_full_review: violations.length > 0,
        violations
    };
}
