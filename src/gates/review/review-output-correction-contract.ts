export const REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE = 'review_output_correction';
export const REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION = 2;
export const REVIEW_OUTPUT_CORRECTION_REQUIRED = 'REVIEW_OUTPUT_CORRECTION_REQUIRED';
export const DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT = 2;
export const REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE =
    'garda_fail_closed_no_provider_session_receipt';

export type ReviewOutputCorrectionState =
    | typeof REVIEW_OUTPUT_CORRECTION_REQUIRED
    | 'CORRECTION_ACCEPTED'
    | 'FULL_REVIEW_REQUIRED';

export type ReviewOutputCorrectionDiagnosticCategory = 'mechanical' | 'semantic' | 'provenance';

export type ReviewOutputCorrectionDiagnosticCode =
    | 'SCHEMA_BINDING'
    | 'TASK_BINDING'
    | 'REVIEW_TYPE_BINDING'
    | 'CONTEXT_BINDING'
    | 'TREE_BINDING'
    | 'COVERAGE_BINDING'
    | 'EXECUTION_BINDING'
    | 'FINDINGS_SEMANTICS'
    | 'PROVENANCE_BINDING'
    | 'EVIDENCE_QUOTE_NOT_FOUND'
    | 'UNCLASSIFIED_VALIDATION';

export interface ReviewOutputCorrectionDiagnostic {
    code: ReviewOutputCorrectionDiagnosticCode;
    category: ReviewOutputCorrectionDiagnosticCategory;
    message: string;
    mechanically_correctable: boolean;
}

export type ReviewOutputCorrectionTransport =
    | 'gate_normalization'
    | 'live_reviewer_continuation'
    | 'api_conversation_continuation'
    | 'correction_only_invocation'
    | 'wait_for_original_reviewer'
    | 'full_reviewer_relaunch';

export interface ReviewOutputCorrectionCapabilities {
    gate_normalization: boolean;
    live_reviewer_continuation: boolean;
    api_conversation_continuation: boolean;
    correction_only_invocation: boolean;
}

export type ReviewOutputCorrectionSessionAvailability =
    | 'pending'
    | 'available'
    | 'closed'
    | 'stateless'
    | 'not_applicable';

export interface ReviewOutputCorrectionTransportAttestation {
    reviewer_identity: string;
    provider_invocation_id: string;
    attestation_source: string;
    evidence_type: 'provider_native_session_receipt' | 'fail_closed_no_provider_session_receipt';
    provider_invocation_event_sha256?: string | null;
    provider_response_event_sha256?: string | null;
    provider_response_sha256?: string | null;
    recorded_at_utc: string;
}

export interface ReviewOutputCorrectionTransportBinding {
    provider_id: string | null;
    provider_invocation_id: string | null;
    provider_capabilities: {
        live_reviewer_continuation: boolean;
        api_conversation_continuation: boolean;
        correction_only_invocation: boolean;
    };
    provider_capabilities_sha256: string;
    session_availability: ReviewOutputCorrectionSessionAvailability;
    availability_attestation: ReviewOutputCorrectionTransportAttestation | null;
}

export interface ReviewOutputCorrectionBinding {
    original_output_path: string;
    original_output_sha256: string;
    correction_input_path?: string;
    correction_input_sha256?: string;
    review_context_path: string;
    review_context_sha256: string;
    review_tree_state_sha256: string;
    reviewer_identity: string;
    reviewer_attempt_id: string;
    reviewer_invocation_event_sha256: string | null;
    findings_semantic_fingerprint: string | null;
    findings_fingerprint_version?: 2 | null;
    validation_artifact_path: string;
    validation_artifact_sha256: string;
}

export type ReviewOutputCorrectionProviderAction =
    | 'gate_normalization'
    | 'continue_delegated_reviewer'
    | 'continue_api_conversation'
    | 'launch_correction_only_reviewer'
    | 'wait_for_original_reviewer'
    | 'launch_full_reviewer';

export interface ReviewOutputCorrectionHandoff {
    provider_action: ReviewOutputCorrectionProviderAction;
    launch_input_mode: 'review_output_correction_artifact_path';
    launch_input_artifact_path: string | null;
    provider_response_output_path: string | null;
    target_reviewer_identity: string | null;
    fork_context: false | null;
    result_delivery: 'record_review_result_stdin';
    instruction: string;
}

export interface ReviewOutputCorrectionArtifact {
    schema_version: 1 | typeof REVIEW_OUTPUT_CORRECTION_SCHEMA_VERSION;
    artifact_type: typeof REVIEW_OUTPUT_CORRECTION_ARTIFACT_TYPE;
    task_id: string;
    review_type: string;
    state: ReviewOutputCorrectionState;
    created_at_utc: string;
    updated_at_utc: string;
    binding: ReviewOutputCorrectionBinding;
    transport_binding?: ReviewOutputCorrectionTransportBinding;
    producer_response_attestation?: ReviewOutputCorrectionTransportAttestation;
    diagnostics: ReviewOutputCorrectionDiagnostic[];
    recovery: {
        correction_attempt: number;
        max_correction_attempts: number;
        selected_transport: ReviewOutputCorrectionTransport;
        available_transports: ReviewOutputCorrectionTransport[];
        reason: string;
        handoff?: ReviewOutputCorrectionHandoff;
    };
    artifact_sha256?: string;
}

/** Only the reviewer that wrote the rejected output corrects it. Packages of retired transports stay readable for the audit. */
export function continuesOriginalReviewer(artifact: ReviewOutputCorrectionArtifact): boolean {
    return ['live_reviewer_continuation', 'api_conversation_continuation'].includes(artifact.recovery.selected_transport);
}

export interface ReviewOutputCorrectionVerification {
    valid: boolean;
    requires_full_review: boolean;
    violations: string[];
}

export interface ReviewOutputCorrectionProducerAttestation {
    producer_identity: string;
    provider_invocation_id: string;
    provider_invocation_event_sha256: string;
    attestation_source: string;
    launch_input_sha256: string;
    fork_context: boolean | null;
}

export interface ReviewOutputCorrectionProducerInvocationEvidence {
    event_type: string;
    event_sha256: string;
    reviewer_identity: string;
    reviewer_attempt_id: string;
    provider_invocation_id: string;
    attestation_source: string;
    review_context_sha256: string;
    provider_response_event_type?: string;
    provider_response_event_sha256?: string;
    provider_response_sha256?: string;
}
