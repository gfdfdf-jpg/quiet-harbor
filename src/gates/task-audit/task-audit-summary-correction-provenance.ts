import {
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource,
    type ReviewOutputCorrectionArtifact
} from '../review/review-output-correction';
import {
    validateCurrentCorrectionArtifactChain,
    validateHistoricalCorrectionArtifactChain,
    type CorrectionArtifactSource
} from './task-audit-summary-correction-artifacts';
import {
    filterCorrectionEvents,
    findCorrectionEvent,
    isSha256,
    isDirectCorrectionResponse,
    stringValue,
    type CorrectionTransportClaim,
    type CorrectionTransportEvidenceWindow,
    type IndexedCorrectionEvent
} from './task-audit-summary-correction-events';

/** Timeline indexes of the responses and invocations that some selection already accounts for. */
export interface ConsumedCorrectionEvidence {
    acceptedResponses: Set<number>;
    invocationAttestations: Set<number>;
}

const FINGERPRINTLESS_TRANSPORTS = ['live_reviewer_continuation', 'api_conversation_continuation'];

function isConsecutiveRetryRejection(
    { details }: IndexedCorrectionEvent,
    taskId: string,
    claim: CorrectionTransportClaim,
    nextSelectionPreviousPackageSha256: string | null,
    eventArtifactPath: string
): boolean {
    return stringValue(details.task_id) === taskId
        && stringValue(details.review_type) === claim.reviewType
        && typeof details.correction_attempt === 'number'
        && Number.isInteger(details.correction_attempt)
        && details.correction_attempt === (claim.correctionAttempt || 0) + 1
        && stringValue(details.correction_package_sha256) === nextSelectionPreviousPackageSha256
        && !!claim.reviewerAttemptId
        && stringValue(details.reviewer_attempt_id) === claim.reviewerAttemptId
        && stringValue(details.reviewer_identity) === claim.reviewerIdentity
        && stringValue(details.reviewer_invocation_event_sha256) === claim.reviewerInvocationEventSha256
        && stringValue(details.provider_id) === claim.providerId
        && stringValue(details.provider_invocation_id) === claim.providerInvocationId
        && stringValue(details.provider_capabilities_sha256) === claim.providerCapabilitiesSha256
        && stringValue(details.correction_artifact_path) === eventArtifactPath;
}

function historicalInvocationMatches(attestation: IndexedCorrectionEvent, taskId: string, claim: CorrectionTransportClaim): boolean {
    const invocation = attestation.details;
    return attestation.nativeInvocationBindingValid !== false
        && stringValue(invocation.task_id) === taskId
        && stringValue(invocation.review_type) === claim.reviewType
        && stringValue(invocation.original_reviewer_identity) === claim.reviewerIdentity
        && stringValue(invocation.reviewer_attempt_id) === claim.reviewerAttemptId
        && stringValue(invocation.reviewer_invocation_event_sha256) === claim.reviewerInvocationEventSha256
        && !!stringValue(invocation.correction_producer_identity)
        && (attestation.nativeInvocationBindingValid === true
            || stringValue(invocation.provider_invocation_id) === claim.providerInvocationId)
        && isProviderOwnedReviewOutputCorrectionSessionAttestationSource(
            stringValue(invocation.attestation_source) || ''
        )
        && isSha256(stringValue(invocation.corrected_output_sha256))
        && isSha256(stringValue(invocation.provider_response_event_sha256))
        && stringValue(invocation.selected_transport) === claim.transport
        && stringValue(invocation.correction_package_sha256) === claim.packageSha256
        && stringValue(invocation.provider_id) === claim.providerId
        && stringValue(invocation.provider_capabilities_sha256) === claim.providerCapabilitiesSha256
        && stringValue(invocation.session_availability) === claim.sessionAvailability
        && typeof invocation.correction_attempt === 'number'
        && invocation.correction_attempt === claim.correctionAttempt;
}

function historicalAcceptanceMatches(
    acceptance: IndexedCorrectionEvent,
    attestation: IndexedCorrectionEvent,
    snapshot: ReviewOutputCorrectionArtifact,
    eventArtifactPath: string,
    taskId: string,
    claim: CorrectionTransportClaim
): boolean {
    const accepted = acceptance.details;
    const invocation = attestation.details;
    return acceptance.eventIndex > attestation.eventIndex
        && stringValue(accepted.task_id) === taskId
        && stringValue(accepted.review_type) === claim.reviewType
        && stringValue(accepted.reviewer_identity) === claim.reviewerIdentity
        && !!claim.reviewerAttemptId
        && stringValue(accepted.reviewer_attempt_id) === claim.reviewerAttemptId
        && stringValue(accepted.correction_producer_identity)
            === stringValue(invocation.correction_producer_identity)
        && stringValue(accepted.provider_invocation_id) === stringValue(invocation.provider_invocation_id)
        && stringValue(accepted.attestation_source) === stringValue(invocation.attestation_source)
        && stringValue(accepted.provider_response_event_sha256)
            === stringValue(invocation.provider_response_event_sha256)
        && stringValue(accepted.corrected_output_sha256) === stringValue(invocation.corrected_output_sha256)
        && stringValue(accepted.selected_transport) === claim.transport
        && stringValue(accepted.correction_artifact_path) === eventArtifactPath
        && stringValue(accepted.correction_artifact_sha256) === snapshot.artifact_sha256
        && stringValue(accepted.correction_package_sha256) === claim.packageSha256
        && isSha256(stringValue(accepted.original_output_sha256))
        && (isSha256(stringValue(accepted.findings_semantic_fingerprint))
            || (snapshot.binding.findings_semantic_fingerprint === null
                && accepted.findings_semantic_fingerprint === null
                && FINGERPRINTLESS_TRANSPORTS.includes(claim.transport)))
        && stringValue(accepted.provider_id) === claim.providerId
        && stringValue(accepted.provider_capabilities_sha256) === claim.providerCapabilitiesSha256
        && stringValue(accepted.session_availability) === claim.sessionAvailability;
}

/** A replaced selection needs one invocation, answered by one acceptance or by the rejection that led to the next one. */
export function validateHistoricalCorrectionTransport(
    source: CorrectionArtifactSource,
    claim: CorrectionTransportClaim,
    window: CorrectionTransportEvidenceWindow,
    consumed: ConsumedCorrectionEvidence,
    nextSelectionPreviousPackageSha256: string | null,
    replaced: boolean
): string[] {
    const { taskId } = source;
    const { workMetrics } = source.cache;
    const { artifact: snapshot, eventArtifactPath, violations } = validateHistoricalCorrectionArtifactChain(source, claim,
        replaced || isDirectCorrectionResponse(claim) || (window.invocationAttestations.length === 1
            && window.invocationAttestations[0].nativeInvocationBindingValid === true));
    if (!snapshot || !eventArtifactPath || claim.transport === 'full_reviewer_relaunch') {
        return violations;
    }
    const belongsToTask = ({ details }: IndexedCorrectionEvent): boolean => stringValue(details.task_id) === taskId;
    const acceptedResponses = filterCorrectionEvents(window.acceptedResponses, workMetrics, belongsToTask);
    const invocationAttestations = filterCorrectionEvents(window.invocationAttestations, workMetrics, belongsToTask);
    const retryRejection = findCorrectionEvent(window.retryRejections, workMetrics, (event) => (
        isConsecutiveRetryRejection(event, taskId, claim, nextSelectionPreviousPackageSha256, eventArtifactPath)
    ));
    if (replaced && !acceptedResponses.length && !invocationAttestations.length && !window.retryRejections.length) return violations;
    if (isDirectCorrectionResponse(claim)) {
        if (invocationAttestations.length) return ['Direct continuation has an unexpected provider invocation.'];
        if (!acceptedResponses.length && retryRejection && retryRejection.eventIndex > claim.eventIndex) return [];
        const [accepted] = acceptedResponses;
        const evidence = accepted?.details;
        if (acceptedResponses.length !== 1 || accepted.eventIndex <= claim.eventIndex
            || !isSha256(stringValue(evidence.correction_artifact_sha256))
            || !isProviderOwnedReviewOutputCorrectionSessionAttestationSource(stringValue(claim.details.availability_attestation_source) || '')
            || !acceptanceMatchesPersisted(accepted, snapshot, {
                reviewer_identity: claim.reviewerIdentity!, provider_invocation_id: claim.providerInvocationId!,
                provider_response_event_sha256: claim.eventSha256!, attestation_source: stringValue(claim.details.availability_attestation_source)!,
                provider_response_sha256: stringValue(claim.details.availability_provider_response_sha256)!
            }, eventArtifactPath, taskId, claim, true)) {
            return ['Historical reviewer response does not match the recorded acceptance.'];
        }
        consumed.acceptedResponses.add(accepted.eventIndex);
        return [];
    }
    if (acceptedResponses.length === 0 && invocationAttestations.length === 0) {
        return ['Historical correction transport lacks a package-bound invocation or accepted response.'];
    }
    if (invocationAttestations.length !== 1) {
        return ['Historical correction transport lacks exactly one provider invocation attestation.'];
    }
    const invocationAttestation = invocationAttestations[0];
    if (!historicalInvocationMatches(invocationAttestation, taskId, claim)) {
        return ['Historical correction transport is not bound to its provider invocation attestation.'];
    }
    if (acceptedResponses.length === 0) {
        if (!retryRejection || retryRejection.eventIndex <= invocationAttestation.eventIndex) {
            return ['Historical correction invocation lacks a consecutive rejected-output retry.'];
        }
        consumed.invocationAttestations.add(invocationAttestation.eventIndex);
        return violations;
    }
    if (acceptedResponses.length !== 1) {
        return ['Historical correction transport lacks exactly one accepted response.'];
    }
    const acceptedResponse = acceptedResponses[0];
    if (!historicalAcceptanceMatches(acceptedResponse, invocationAttestation, snapshot, eventArtifactPath, taskId, claim)) {
        return ['Historical correction acceptance is not bound to its transport and invocation.'];
    }
    consumed.invocationAttestations.add(invocationAttestation.eventIndex);
    consumed.acceptedResponses.add(acceptedResponse.eventIndex);
    return violations;
}

type ProviderResponseAttestation = NonNullable<ReviewOutputCorrectionArtifact['producer_response_attestation']>
    | NonNullable<NonNullable<ReviewOutputCorrectionArtifact['transport_binding']>['availability_attestation']>;

function acceptanceMatchesPersisted(
    { details: accepted }: IndexedCorrectionEvent,
    persisted: ReviewOutputCorrectionArtifact,
    response: Pick<ProviderResponseAttestation, 'reviewer_identity' | 'provider_invocation_id' | 'provider_response_event_sha256' | 'attestation_source' | 'provider_response_sha256'>,
    eventArtifactPath: string,
    taskId: string,
    claim: CorrectionTransportClaim,
    historicalResponse = false
): boolean {
    const binding = persisted.transport_binding;
    return stringValue(accepted.task_id) === taskId
        && stringValue(accepted.review_type) === claim.reviewType
        && stringValue(accepted.selected_transport) === claim.transport
        && stringValue(accepted.reviewer_identity) === persisted.binding.reviewer_identity
        && stringValue(accepted.reviewer_attempt_id) === persisted.binding.reviewer_attempt_id
        && stringValue(accepted.correction_producer_identity) === response.reviewer_identity
        && stringValue(accepted.provider_invocation_id) === response.provider_invocation_id
        && stringValue(accepted.attestation_source) === response.attestation_source
        && stringValue(accepted.provider_response_event_sha256) === response.provider_response_event_sha256
        && stringValue(accepted.corrected_output_sha256) === response.provider_response_sha256
        && stringValue(accepted.correction_artifact_path) === eventArtifactPath
        && (historicalResponse || stringValue(accepted.correction_artifact_sha256) === persisted.artifact_sha256)
        && stringValue(accepted.correction_package_sha256) === claim.packageSha256
        && stringValue(accepted.original_output_sha256) === persisted.binding.original_output_sha256
        && stringValue(accepted.findings_semantic_fingerprint)
            === persisted.binding.findings_semantic_fingerprint
        && stringValue(accepted.provider_id) === binding?.provider_id
        && stringValue(accepted.provider_capabilities_sha256)
            === binding?.provider_capabilities_sha256
        && stringValue(accepted.session_availability) === (historicalResponse ? claim.sessionAvailability : binding?.session_availability);
}

function invocationMatchesPersisted(
    { details: invocation, nativeInvocationBindingValid }: IndexedCorrectionEvent,
    persisted: ReviewOutputCorrectionArtifact,
    response: ProviderResponseAttestation,
    taskId: string,
    claim: CorrectionTransportClaim
): boolean {
    const binding = persisted.transport_binding;
    return nativeInvocationBindingValid !== false
        && stringValue(invocation.task_id) === taskId
        && stringValue(invocation.review_type) === claim.reviewType
        && stringValue(invocation.original_reviewer_identity) === persisted.binding.reviewer_identity
        && stringValue(invocation.reviewer_attempt_id) === persisted.binding.reviewer_attempt_id
        && stringValue(invocation.correction_producer_identity) === response.reviewer_identity
        && stringValue(invocation.provider_invocation_id) === response.provider_invocation_id
        && stringValue(invocation.attestation_source) === response.attestation_source
        && stringValue(invocation.corrected_output_sha256) === response.provider_response_sha256
        && stringValue(invocation.provider_response_event_sha256) === response.provider_response_event_sha256
        && typeof invocation.correction_attempt === 'number'
        && invocation.correction_attempt === claim.correctionAttempt
        && stringValue(invocation.reviewer_invocation_event_sha256) === claim.reviewerInvocationEventSha256
        && stringValue(invocation.selected_transport) === claim.transport
        && stringValue(invocation.correction_package_sha256) === claim.packageSha256
        && stringValue(invocation.provider_id) === binding?.provider_id
        && stringValue(invocation.provider_capabilities_sha256)
            === binding?.provider_capabilities_sha256
        && stringValue(invocation.session_availability) === binding?.session_availability;
}

/** The latest selection needs an accepted artifact with exactly one ordered invocation and acceptance. */
export function validatePersistedCorrectionTransport(
    source: CorrectionArtifactSource,
    claim: CorrectionTransportClaim,
    window: CorrectionTransportEvidenceWindow,
    consumed: ConsumedCorrectionEvidence
): string[] {
    const { taskId } = source;
    const { workMetrics } = source.cache;
    const { artifact: persisted, eventArtifactPath, violations } = validateCurrentCorrectionArtifactChain(source, claim);
    if (!persisted || !eventArtifactPath || claim.transport === 'full_reviewer_relaunch') {
        return violations;
    }
    if (persisted.state !== 'CORRECTION_ACCEPTED') {
        violations.push('Correction transport selection lacks accepted provider response provenance.');
        return violations;
    }
    if (!isSha256(stringValue(persisted.binding.findings_semantic_fingerprint))
        && !(persisted.binding.findings_semantic_fingerprint === null
            && FINGERPRINTLESS_TRANSPORTS.includes(claim.transport))) {
        violations.push('Correction acceptance has no authenticated findings fingerprint.');
        return violations;
    }
    const response = claim.transport === 'correction_only_invocation'
        ? persisted.producer_response_attestation
        : persisted.transport_binding?.availability_attestation;
    const matchingAcceptedResponses = response
        ? filterCorrectionEvents(window.acceptedResponses, workMetrics,
            (event) => acceptanceMatchesPersisted(event, persisted, response, eventArtifactPath, taskId, claim))
        : [];
    const acceptedResponse = matchingAcceptedResponses.length === 1
        ? matchingAcceptedResponses[0]
        : null;
    const matchingInvocationAttestations = response
        ? filterCorrectionEvents(window.invocationAttestations, workMetrics,
            (event) => invocationMatchesPersisted(event, persisted, response, taskId, claim))
        : [];
    const invocationAttestation = matchingInvocationAttestations.length === 1
        ? matchingInvocationAttestations[0]
        : null;
    const acceptedResponseIsOrdered = !!acceptedResponse
        && acceptedResponse.eventIndex > claim.eventIndex
        && !consumed.acceptedResponses.has(acceptedResponse.eventIndex);
    const invocationAttestationIsOrdered = !!invocationAttestation
        && invocationAttestation.eventIndex > claim.eventIndex
        && !!acceptedResponse
        && invocationAttestation.eventIndex < acceptedResponse.eventIndex
        && !consumed.invocationAttestations.has(invocationAttestation.eventIndex);
    // A native continuation is itself the attested response. Its original invocation was authenticated
    // before this check. Require the exact event and bytes in both the accepted package and its receipt.
    if (isDirectCorrectionResponse(claim) && response && acceptedResponse && acceptedResponseIsOrdered
        && window.invocationAttestations.length === 0 && !violations.length
        && response.provider_response_event_sha256 === claim.eventSha256
        && response.provider_response_sha256 === claim.details.availability_provider_response_sha256
        && response.provider_invocation_event_sha256 === claim.reviewerInvocationEventSha256
        && response.reviewer_identity === claim.reviewerIdentity
        && response.provider_invocation_id === claim.providerInvocationId
        && response.attestation_source === claim.details.availability_attestation_source
        && isProviderOwnedReviewOutputCorrectionSessionAttestationSource(response.attestation_source)) {
        consumed.acceptedResponses.add(acceptedResponse.eventIndex);
        return [];
    }
    if (!acceptedResponseIsOrdered || violations.length > 0) {
        violations.push(
            'Correction transport acceptance is not bound to the current attempt and persisted artifact.'
        );
    }
    if (!invocationAttestationIsOrdered || violations.length > 0) {
        violations.push(
            'Correction transport package is not bound to its provider invocation attestation.'
        );
    }
    if (acceptedResponseIsOrdered && invocationAttestationIsOrdered && violations.length === 0) {
        consumed.acceptedResponses.add(acceptedResponse.eventIndex);
        consumed.invocationAttestations.add(invocationAttestation.eventIndex);
    }
    return violations;
}
