import * as fs from 'node:fs';

import { sha256RedactedJsonPayload } from '../../core/redaction';
import { normalizePath } from '../shared/helpers';
import { classifyReviewOutputCorrectionDiagnostics, computeReviewFindingsSemanticFingerprint, normalizeSha256 } from './review-output-correction-content';
import { DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT, REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE,
    REVIEW_OUTPUT_CORRECTION_REQUIRED, REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION, type ReviewOutputCorrectionArtifact,
    type ReviewOutputCorrectionCapabilities, type ReviewOutputCorrectionSessionAvailability,
    type ReviewOutputCorrectionState } from './review-output-correction-contract';
import { assertFailClosedCorrectionAttestationSource, assertProviderOwnedCorrectionSessionAttestationSource,
    buildReviewOutputCorrectionHandoff, computeReviewOutputCorrectionProviderCapabilitiesSha256,
    resolveReviewOutputCorrectionTransport } from './review-output-correction-transport';

export const UNTRUSTED_FINDINGS_REASON =
    'Reviewer output cannot be authenticated against its completed launch or restored from its verified copy; a fresh review is required.';

export function withArtifactSha256(
    artifact: Omit<ReviewOutputCorrectionArtifact, 'artifact_sha256'>
): ReviewOutputCorrectionArtifact {
    const unhashed = { ...artifact } as ReviewOutputCorrectionArtifact;
    delete unhashed.artifact_sha256;
    return {
        ...unhashed,
        artifact_sha256: sha256RedactedJsonPayload(unhashed)
    };
}

export function buildReviewOutputCorrectionArtifact(options: {
    taskId: string;
    reviewType: string;
    rejectedOutputPath: string;
    rejectedOutputSha256: string;
    rejectedOutputContent?: string;
    findingsUntrusted?: boolean;
    reviewContextPath: string;
    reviewContextSha256: string;
    reviewTreeStateSha256: string;
    reviewerIdentity: string;
    reviewerAttemptId: string;
    reviewerInvocationEventSha256: string | null;
    validationArtifactPath: string;
    validationArtifactSha256: string;
    violations: readonly string[];
    correctionAttempt?: number;
    maxCorrectionAttempts?: number;
    capabilities?: Partial<ReviewOutputCorrectionCapabilities>;
    providerId?: string | null;
    providerInvocationId?: string | null;
    sessionAvailability?: ReviewOutputCorrectionSessionAvailability;
    now?: string;
}): ReviewOutputCorrectionArtifact {
    const diagnostics = classifyReviewOutputCorrectionDiagnostics(options.violations);
    const correctionAttempt = Math.max(1, options.correctionAttempt || 1);
    const maxCorrectionAttempts = Math.max(1, options.maxCorrectionAttempts || DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT);
    const rejectedContent = options.rejectedOutputContent ?? (
        fs.existsSync(options.rejectedOutputPath)
            ? fs.readFileSync(options.rejectedOutputPath, 'utf8')
            : ''
    );
    const findingsSemanticFingerprint = rejectedContent && !options.findingsUntrusted
        ? computeReviewFindingsSemanticFingerprint(rejectedContent)
        : null;
    const capabilities: ReviewOutputCorrectionCapabilities = {
        gate_normalization: options.capabilities?.gate_normalization === true,
        live_reviewer_continuation: options.capabilities?.live_reviewer_continuation === true,
        api_conversation_continuation: options.capabilities?.api_conversation_continuation === true,
        correction_only_invocation: options.capabilities?.correction_only_invocation !== false
    };
    const providerCapabilities = {
        live_reviewer_continuation: capabilities.live_reviewer_continuation,
        api_conversation_continuation: capabilities.api_conversation_continuation,
        correction_only_invocation: capabilities.correction_only_invocation
    };
    const sessionAvailability = options.sessionAvailability || (
        !capabilities.live_reviewer_continuation && capabilities.api_conversation_continuation ? 'stateless' : 'pending'
    );
    const recovery = resolveReviewOutputCorrectionTransport({
        diagnostics,
        capabilities,
        correctionAttempt,
        maxCorrectionAttempts,
        sessionAvailability,
        findingsSemanticFingerprint,
        forceFullReviewReasons: options.findingsUntrusted ? [UNTRUSTED_FINDINGS_REASON] : []
    });
    const timestamp = options.now || new Date().toISOString();
    const artifact: Omit<ReviewOutputCorrectionArtifact, 'artifact_sha256'> = {
        schema_version: REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION,
        artifact_type: REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE,
        task_id: options.taskId,
        review_type: options.reviewType,
        state: recovery.transport === 'full_reviewer_relaunch'
            ? 'FULL_REVIEW_REQUIRED'
            : REVIEW_OUTPUT_CORRECTION_REQUIRED,
        created_at_utc: timestamp,
        updated_at_utc: timestamp,
        binding: {
            original_output_path: normalizePath(options.rejectedOutputPath),
            original_output_sha256: options.rejectedOutputSha256.toLowerCase(),
            correction_input_path: normalizePath(options.rejectedOutputPath),
            correction_input_sha256: options.rejectedOutputSha256.toLowerCase(),
            review_context_path: normalizePath(options.reviewContextPath),
            review_context_sha256: options.reviewContextSha256.toLowerCase(),
            review_tree_state_sha256: options.reviewTreeStateSha256.toLowerCase(),
            reviewer_identity: options.reviewerIdentity,
            reviewer_attempt_id: options.reviewerAttemptId,
            reviewer_invocation_event_sha256: normalizeSha256(options.reviewerInvocationEventSha256),
            findings_semantic_fingerprint: findingsSemanticFingerprint,
            findings_fingerprint_version: findingsSemanticFingerprint ? 2 : null,
            validation_artifact_path: normalizePath(options.validationArtifactPath),
            validation_artifact_sha256: options.validationArtifactSha256.toLowerCase()
        },
        transport_binding: {
            provider_id: String(options.providerId || '').trim() || null,
            provider_invocation_id: String(options.providerInvocationId || '').trim() || null,
            provider_capabilities: providerCapabilities,
            provider_capabilities_sha256: computeReviewOutputCorrectionProviderCapabilitiesSha256({
                providerId: options.providerId || null,
                capabilities: providerCapabilities
            }),
            session_availability: recovery.transport === 'full_reviewer_relaunch' && sessionAvailability === 'stateless'
                ? 'pending' : sessionAvailability,
            availability_attestation: null
        },
        diagnostics,
        recovery: {
            correction_attempt: correctionAttempt,
            max_correction_attempts: maxCorrectionAttempts,
            selected_transport: recovery.transport,
            available_transports: recovery.available,
            reason: recovery.reason,
            handoff: buildReviewOutputCorrectionHandoff({
                transport: recovery.transport,
                reviewerIdentity: options.reviewerIdentity,
                correctionAttempt
            })
        }
    };
    return withArtifactSha256(artifact);
}

export function buildReviewOutputCorrectionTransportSelection(options: {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    sessionAvailability: Extract<ReviewOutputCorrectionSessionAvailability, 'closed' | 'stateless'>;
    reviewerIdentity: string;
    providerInvocationId: string;
    attestationSource: string;
    now?: string;
}): ReviewOutputCorrectionArtifact {
    if (options.artifact.state !== REVIEW_OUTPUT_CORRECTION_REQUIRED) {
        throw new Error('Correction transport selection requires a pending correction package.');
    }
    const binding = options.artifact.transport_binding;
    if (!binding) {
        throw new Error('Correction transport selection requires provider capability evidence.');
    }
    if (binding.session_availability !== 'pending') {
        throw new Error('Correction transport availability is already frozen for this correction attempt.');
    }
    const expectedCapabilitiesSha256 = computeReviewOutputCorrectionProviderCapabilitiesSha256({
        providerId: binding.provider_id,
        capabilities: binding.provider_capabilities
    });
    if (binding.provider_capabilities_sha256 !== expectedCapabilitiesSha256) {
        throw new Error('Correction transport provider capability evidence is invalid.');
    }
    if (options.reviewerIdentity !== options.artifact.binding.reviewer_identity) {
        throw new Error('Correction transport availability must attest the original reviewer identity.');
    }
    if (
        !binding.provider_invocation_id
        || options.providerInvocationId !== binding.provider_invocation_id
    ) {
        throw new Error('Correction transport availability does not match the original provider invocation.');
    }
    const attestationSource = assertFailClosedCorrectionAttestationSource(options.attestationSource);
    const capabilities: ReviewOutputCorrectionCapabilities = {
        gate_normalization: false,
        ...binding.provider_capabilities
    };
    const recovery = resolveReviewOutputCorrectionTransport({
        diagnostics: options.artifact.diagnostics,
        capabilities,
        correctionAttempt: options.artifact.recovery.correction_attempt,
        maxCorrectionAttempts: options.artifact.recovery.max_correction_attempts,
        sessionAvailability: options.sessionAvailability,
        findingsSemanticFingerprint: options.artifact.binding.findings_semantic_fingerprint
    });
    const timestamp = options.now || new Date().toISOString();
    const correctionInputPath = options.artifact.binding.correction_input_path
        || options.artifact.binding.original_output_path;
    const correctionInputSha256 = normalizeSha256(
        options.artifact.binding.correction_input_sha256
    ) || normalizeSha256(options.artifact.binding.original_output_sha256);
    if (!correctionInputSha256) {
        throw new Error('Correction transport selection requires an authenticated correction input binding.');
    }
    const updatedWithoutHash: Omit<ReviewOutputCorrectionArtifact, 'artifact_sha256'> = {
        ...options.artifact,
        schema_version: REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION,
        updated_at_utc: timestamp,
        binding: {
            ...options.artifact.binding,
            correction_input_path: correctionInputPath,
            correction_input_sha256: correctionInputSha256
        },
        transport_binding: {
            ...binding,
            session_availability: options.sessionAvailability,
            availability_attestation: {
                reviewer_identity: options.reviewerIdentity,
                provider_invocation_id: options.providerInvocationId,
                attestation_source: attestationSource,
                evidence_type: 'fail_closed_no_provider_session_receipt',
                recorded_at_utc: timestamp
            }
        },
        state: recovery.transport === 'full_reviewer_relaunch'
            ? 'FULL_REVIEW_REQUIRED' as const
            : REVIEW_OUTPUT_CORRECTION_REQUIRED,
        recovery: {
            ...options.artifact.recovery,
            selected_transport: recovery.transport,
            available_transports: recovery.available,
            reason: recovery.reason,
            handoff: buildReviewOutputCorrectionHandoff({
                transport: recovery.transport,
                reviewerIdentity: options.artifact.binding.reviewer_identity,
                correctionArtifactPath: options.artifactPath,
                correctionAttempt: options.artifact.recovery.correction_attempt
            })
        }
    };
    return withArtifactSha256(updatedWithoutHash);
}

interface ReviewOutputCorrectionProviderContinuationAcceptanceOptions {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    reviewerIdentity: string;
    providerInvocationId: string;
    providerInvocationEventSha256: string;
    providerResponseEventSha256: string;
    providerResponseSha256: string;
    attestationSource: string;
    reason: string;
    now?: string;
}

function buildReviewOutputCorrectionProviderContinuationAcceptance(
    options: ReviewOutputCorrectionProviderContinuationAcceptanceOptions,
    selectedTransport: 'live_reviewer_continuation' | 'api_conversation_continuation'
): ReviewOutputCorrectionArtifact {
    const binding = options.artifact.transport_binding;
    const invocationEventSha256 = normalizeSha256(options.providerInvocationEventSha256);
    const providerResponseEventSha256 = normalizeSha256(options.providerResponseEventSha256);
    const providerResponseSha256 = normalizeSha256(options.providerResponseSha256);
    const isLiveContinuation = selectedTransport === 'live_reviewer_continuation';
    const expectedSessionAvailability: ReviewOutputCorrectionSessionAvailability = isLiveContinuation
        ? 'pending'
        : 'stateless';
    if (
        options.artifact.state !== REVIEW_OUTPUT_CORRECTION_REQUIRED
        || options.artifact.recovery.selected_transport !== selectedTransport
        || !binding
        || binding.session_availability !== expectedSessionAvailability
    ) {
        throw new Error(
            `Provider correction acceptance requires a pending '${selectedTransport}' correction package.`
        );
    }
    if (
        options.reviewerIdentity !== options.artifact.binding.reviewer_identity
        || options.providerInvocationId !== binding.provider_invocation_id
        || invocationEventSha256 !== options.artifact.binding.reviewer_invocation_event_sha256
    ) {
        throw new Error('Provider correction acceptance does not match the original provider-owned reviewer invocation.');
    }
    if (!providerResponseEventSha256 || !providerResponseSha256) {
        throw new Error('Provider correction acceptance requires a provider-attested hashed correction response.');
    }
    const attestationSource = assertProviderOwnedCorrectionSessionAttestationSource(options.attestationSource);
    const timestamp = options.now || new Date().toISOString();
    return withArtifactSha256({
        ...options.artifact,
        state: 'CORRECTION_ACCEPTED',
        updated_at_utc: timestamp,
        transport_binding: {
            ...binding,
            session_availability: isLiveContinuation ? 'available' : 'stateless',
            availability_attestation: {
                reviewer_identity: options.reviewerIdentity,
                provider_invocation_id: options.providerInvocationId,
                provider_invocation_event_sha256: invocationEventSha256,
                provider_response_event_sha256: providerResponseEventSha256,
                provider_response_sha256: providerResponseSha256,
                attestation_source: attestationSource,
                evidence_type: 'provider_native_session_receipt',
                recorded_at_utc: timestamp
            }
        },
        recovery: {
            ...options.artifact.recovery,
            selected_transport: selectedTransport,
            reason: options.reason,
            handoff: buildReviewOutputCorrectionHandoff({
                transport: selectedTransport,
                reviewerIdentity: options.reviewerIdentity,
                correctionArtifactPath: options.artifactPath,
                correctionAttempt: options.artifact.recovery.correction_attempt
            })
        }
    });
}

export function buildReviewOutputCorrectionLiveContinuationAcceptance(
    options: ReviewOutputCorrectionProviderContinuationAcceptanceOptions
): ReviewOutputCorrectionArtifact {
    return buildReviewOutputCorrectionProviderContinuationAcceptance(
        options,
        'live_reviewer_continuation'
    );
}

export function buildReviewOutputCorrectionApiContinuationAcceptance(
    options: ReviewOutputCorrectionProviderContinuationAcceptanceOptions
): ReviewOutputCorrectionArtifact {
    return buildReviewOutputCorrectionProviderContinuationAcceptance(
        options,
        'api_conversation_continuation'
    );
}

export function buildReviewOutputCorrectionStateTransition(options: {
    artifactPath: string;
    artifact: ReviewOutputCorrectionArtifact;
    state: ReviewOutputCorrectionState;
    reason: string;
    now?: string;
}): ReviewOutputCorrectionArtifact {
    const updatedWithoutHash = {
        ...options.artifact,
        state: options.state,
        updated_at_utc: options.now || new Date().toISOString(),
        recovery: {
            ...options.artifact.recovery,
            ...(options.state === 'FULL_REVIEW_REQUIRED'
                ? {
                    selected_transport: 'full_reviewer_relaunch' as const,
                    handoff: buildReviewOutputCorrectionHandoff({
                        transport: 'full_reviewer_relaunch',
                        reviewerIdentity: options.artifact.binding.reviewer_identity,
                        correctionArtifactPath: options.artifactPath,
                        correctionAttempt: options.artifact.recovery.correction_attempt
                    })
                }
                : {}),
            reason: options.reason
        }
    };
    delete updatedWithoutHash.artifact_sha256;
    return withArtifactSha256(updatedWithoutHash);
}
