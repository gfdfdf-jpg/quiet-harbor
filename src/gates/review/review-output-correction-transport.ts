import { sha256RedactedJsonPayload } from '../../core/redaction';
import { normalizePath } from '../shared/helpers';
import { DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT, REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE,
    type ReviewOutputCorrectionArtifact, type ReviewOutputCorrectionCapabilities, type ReviewOutputCorrectionDiagnostic,
    type ReviewOutputCorrectionHandoff, type ReviewOutputCorrectionSessionAvailability, type ReviewOutputCorrectionTransport,
    type ReviewOutputCorrectionTransportBinding } from './review-output-correction-contract';

const CORRECTION_DELIVERY = 'Pipe the exact UTF-8 reply to record-review-output-correction-response with --review-output-stdin. '
    + 'Garda saves the report. Then use the navigator-provided record-review-result command.';

export function buildReviewOutputCorrectionHandoff(options: {
    transport: ReviewOutputCorrectionTransport;
    reviewerIdentity: string;
    correctionArtifactPath?: string | null;
    correctionAttempt?: number;
    /** Audit only: reproduce the instruction text that packages persisted before provider-agnostic correction carry. */
    legacyInstructions?: boolean;
    previousInstructions?: boolean;
}): ReviewOutputCorrectionHandoff {
    const launchInputArtifactPath = options.correctionArtifactPath ? normalizePath(options.correctionArtifactPath) : null;
    const common = {
        launch_input_mode: 'review_output_correction_artifact_path' as const,
        launch_input_artifact_path: launchInputArtifactPath,
        provider_response_output_path: null,
        result_delivery: 'record_review_result_stdin' as const
    };
    if (options.transport === 'live_reviewer_continuation') {
        return {
            ...common,
            provider_action: 'continue_delegated_reviewer',
            target_reviewer_identity: options.reviewerIdentity,
            fork_context: null,
            instruction:
                'Continue the named delegated reviewer with only ReviewerCorrectionInputArtifactPath. ' +
                'The reviewer must apply the bound validator diagnostics, preserve any existing findings, and return exactly one corrected JSON object. ' +
                'Keep the same reviewer session open until the result is accepted and its receipt is persisted; then close or release it. ' +
                (options.legacyInstructions ? 'Pipe the returned object to the navigator-provided record-review-result command.'
                    : options.previousInstructions ? 'Write the returned object to the original ReviewOutputPath and use the navigator-provided recording commands.'
                        : CORRECTION_DELIVERY)
        };
    }
    if (options.transport === 'api_conversation_continuation') {
        return {
            ...common,
            provider_action: 'continue_api_conversation',
            target_reviewer_identity: options.reviewerIdentity,
            fork_context: null,
            instruction:
                'Continue the bound provider conversation with only ReviewerCorrectionInputArtifactPath. ' +
                'Return exactly one corrected JSON object preserving any existing findings' +
                (options.legacyInstructions ? ', then pipe it to the navigator-provided record-review-result command. '
                    : options.previousInstructions ? ', write it to the original ReviewOutputPath, then use the navigator-provided recording commands. '
                        : '. ' + CORRECTION_DELIVERY + ' ') +
                'Keep the conversation available for correction until the result is accepted and its receipt is persisted.'
        };
    }
    if (options.transport === 'wait_for_original_reviewer') {
        return {
            ...common,
            provider_action: 'wait_for_original_reviewer',
            target_reviewer_identity: options.reviewerIdentity,
            fork_context: null,
            instruction: 'Keep the original reviewer open and restore its authenticated continuation. ' +
                'Wait for that reviewer to correct the report; do not launch another reviewer.'
        };
    }
    if (options.transport === 'correction_only_invocation') {
        return {
            ...common,
            provider_response_output_path: launchInputArtifactPath
                ? normalizePath(`${options.correctionArtifactPath}.attempt-${Math.max(1, options.correctionAttempt || 1)}.provider-response.json`)
                : null,
            provider_action: 'launch_correction_only_reviewer',
            target_reviewer_identity: null,
            fork_context: false,
            instruction:
                'Launch one clean-context correction-only reviewer with only ReviewerCorrectionInputArtifactPath. ' +
                'The reviewer must read the latest rejected review JSON from binding.correction_input_path, apply only the bound diagnostics, ' +
                'and preserve any existing findings object exactly. ' +
                // Only historical packages select this transport. Reproduce their exact authenticated text.
                'It must write exactly one corrected review JSON object, without a wrapper or prose, to recovery.handoff.provider_response_output_path, return those same bytes, and stop. ' +
                'The reviewer must not run Garda, invoke workflow gates, or modify any other source, task, review, receipt, or control artifact. ' +
                'The main agent must wait for the reviewer, rerun next-step, and use the navigator-provided commands; ' +
                'the reviewer must not record its own result.'
        };
    }
    return {
        ...common,
        provider_action: options.transport === 'gate_normalization'
            ? 'gate_normalization'
            : 'launch_full_reviewer',
        target_reviewer_identity: null,
        fork_context: options.transport === 'full_reviewer_relaunch' ? false : null,
        instruction: options.transport === 'gate_normalization'
            ? 'No provider action is required; the gate owns deterministic normalization.'
            : 'Correction-only recovery is unavailable; restart the review cycle and launch one fresh full reviewer.'
    };
}

export function resolveReviewOutputCorrectionTransport(options: {
    diagnostics: readonly ReviewOutputCorrectionDiagnostic[];
    capabilities: ReviewOutputCorrectionCapabilities;
    correctionAttempt: number;
    maxCorrectionAttempts?: number;
    forceFullReviewReasons?: readonly string[];
    sessionAvailability?: ReviewOutputCorrectionSessionAvailability;
    findingsSemanticFingerprint?: string | null;
}): { transport: ReviewOutputCorrectionTransport; reason: string; available: ReviewOutputCorrectionTransport[] } {
    const limit = options.maxCorrectionAttempts ?? DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT;
    const available: ReviewOutputCorrectionTransport[] = [];
    // The calling agent owns the reviewer relationship. A registry capability describes
    // an integration, not whether that agent can return to its reviewer.
    available.push('live_reviewer_continuation');
    available.push('api_conversation_continuation');
    if (options.capabilities.correction_only_invocation) available.push('correction_only_invocation');
    available.push('full_reviewer_relaunch');
    const forceReasons = (options.forceFullReviewReasons || []).map((reason) => reason.trim()).filter(Boolean);
    if (forceReasons.length > 0) {
        return { transport: 'full_reviewer_relaunch', reason: forceReasons.join(' '), available };
    }
    if (options.correctionAttempt > limit) {
        return {
            transport: 'full_reviewer_relaunch',
            reason: `Correction recovery exhausted its bound of ${limit} attempt(s).`,
            available
        };
    }
    // An existing provider conversation can be continued even when it has no live
    // reviewer session. This is still the same reviewer and requires the same receipt.
    if (options.sessionAvailability === 'stateless') {
        return { transport: 'api_conversation_continuation', reason: 'Continue the bound provider conversation.', available };
    }
    if (
        !['closed', 'stateless'].includes(options.sessionAvailability || 'available')
    ) {
        return {
            transport: 'live_reviewer_continuation',
            reason: options.sessionAvailability === 'pending'
                ? 'Ask the original reviewer to correct its report; authenticate the returned response.'
                : 'The original delegated reviewer session is available.',
            available
        };
    }
    // A closed or unreachable reviewer cannot provide a correction to this launch.
    // Historical API and correction-only packages remain readable.
    return {
        transport: 'full_reviewer_relaunch',
        reason: 'The original reviewer correction transport is unavailable; repeat this review in FULL.',
        available
    };
}

/**
 * The capability-gated transport choice that packages persisted before provider-agnostic correction recorded.
 * Audit only: it lets a historical package re-derive its exact predecessor bytes. Never use it for routing.
 */
export function resolveLegacyReviewOutputCorrectionTransport(
    options: Parameters<typeof resolveReviewOutputCorrectionTransport>[0]
): ReturnType<typeof resolveReviewOutputCorrectionTransport> {
    const limit = options.maxCorrectionAttempts ?? DEFAULT_REVIEW_OUTPUT_CORRECTION_LIMIT;
    const available: ReviewOutputCorrectionTransport[] = [];
    if (options.capabilities.gate_normalization) available.push('gate_normalization');
    if (options.capabilities.live_reviewer_continuation) available.push('live_reviewer_continuation');
    if (options.capabilities.api_conversation_continuation) available.push('api_conversation_continuation');
    if (options.capabilities.correction_only_invocation) available.push('correction_only_invocation');
    available.push('full_reviewer_relaunch');
    const forceReasons = (options.forceFullReviewReasons || []).map((reason) => reason.trim()).filter(Boolean);
    if (forceReasons.length > 0) {
        return { transport: 'full_reviewer_relaunch', reason: forceReasons.join(' '), available };
    }
    if (options.correctionAttempt > limit) {
        return {
            transport: 'full_reviewer_relaunch',
            reason: `Correction recovery exhausted its bound of ${limit} attempt(s).`,
            available
        };
    }
    const mechanicalOnly = options.diagnostics.length > 0
        && options.diagnostics.every((diagnostic) => diagnostic.mechanically_correctable);
    if (options.findingsSemanticFingerprint !== null && mechanicalOnly && options.capabilities.gate_normalization) {
        return { transport: 'gate_normalization', reason: 'All violations are mechanically derivable bindings.', available };
    }
    if (
        options.capabilities.live_reviewer_continuation
        && !['closed', 'stateless', 'not_applicable'].includes(options.sessionAvailability || 'available')
    ) {
        return {
            transport: 'live_reviewer_continuation',
            reason: options.sessionAvailability === 'pending'
                ? 'The provider declares live continuation; controller availability must be attested.'
                : 'The original delegated reviewer session is available.',
            available
        };
    }
    if (options.capabilities.api_conversation_continuation) {
        return { transport: 'api_conversation_continuation', reason: 'The provider supports bound conversation continuation.', available };
    }
    if (options.findingsSemanticFingerprint !== null && options.capabilities.correction_only_invocation) {
        return { transport: 'correction_only_invocation', reason: 'Use one bounded correction-only invocation.', available };
    }
    return {
        transport: 'full_reviewer_relaunch',
        reason: 'The original reviewer correction transport is unavailable; repeat this review in FULL.',
        available
    };
}

export function computeReviewOutputCorrectionProviderCapabilitiesSha256(options: {
    providerId: string | null;
    capabilities: Pick<
    ReviewOutputCorrectionCapabilities,
    'live_reviewer_continuation' | 'api_conversation_continuation' | 'correction_only_invocation'
    >;
}): string {
    return sha256RedactedJsonPayload({
        provider_id: String(options.providerId || '').trim() || null,
        live_reviewer_continuation: options.capabilities.live_reviewer_continuation === true,
        api_conversation_continuation: options.capabilities.api_conversation_continuation === true,
        correction_only_invocation: options.capabilities.correction_only_invocation === true
    });
}

export function assertFailClosedCorrectionAttestationSource(value: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized !== REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE) {
        throw new Error(
            'Closed or stateless correction transport must use the canonical fail-closed attestation source.'
        );
    }
    return normalized;
}

export function isProviderOwnedReviewOutputCorrectionSessionAttestationSource(value: string): boolean {
    const normalized = String(value || '').trim().toLowerCase();
    return Boolean(normalized)
        && normalized !== REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
        // The source must match the already authenticated original invocation; its
        // spelling is not a provider capability or evidence of a continuation.
        && !/^(?:unknown|n\/a|na|null|none|manual|mock|test|placeholder|garda_prepare_reviewer_launch|orchestrator_mock|<.*>)$/iu.test(normalized);
}

export function assertProviderOwnedCorrectionSessionAttestationSource(value: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!isProviderOwnedReviewOutputCorrectionSessionAttestationSource(normalized)) {
        throw new Error(
            'Live correction transport requires a provider/controller-owned live-session attestation source.'
        );
    }
    return normalized;
}

export function requiresReviewOutputCorrectionFailClosedAvailabilityEvidence(options: {
    sessionAvailability: ReviewOutputCorrectionSessionAvailability;
    selectedTransport: ReviewOutputCorrectionTransport;
    providerCapabilities: Pick<
        ReviewOutputCorrectionTransportBinding['provider_capabilities'],
        'live_reviewer_continuation'
    >;
}
): boolean {
    if (options.sessionAvailability === 'closed') return true;
    if (options.sessionAvailability !== 'stateless') return false;
    return !(
        options.selectedTransport === 'api_conversation_continuation'
        && !options.providerCapabilities.live_reviewer_continuation
    );
}

export function artifactRequiresFailClosedAvailabilityEvidence(
    artifact: ReviewOutputCorrectionArtifact
): boolean {
    const binding = artifact.transport_binding;
    if (!binding) return false;
    if (
        artifact.state === 'CORRECTION_ACCEPTED'
        && artifact.recovery.selected_transport === 'api_conversation_continuation'
        && binding.availability_attestation?.evidence_type === 'provider_native_session_receipt'
    ) {
        return false;
    }
    return requiresReviewOutputCorrectionFailClosedAvailabilityEvidence({
        sessionAvailability: binding.session_availability,
        selectedTransport: artifact.recovery.selected_transport,
        providerCapabilities: binding.provider_capabilities
    });
}
