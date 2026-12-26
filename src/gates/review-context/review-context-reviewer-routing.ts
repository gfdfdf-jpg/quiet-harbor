import {
    REVIEW_CONTEXT_ROUTING_OPAQUE_HANDOFF_INSTRUCTION,
    REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION,
    REVIEWER_FRESH_CONTEXT_LAUNCH_INSTRUCTION,
    REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION,
    REVIEWER_SESSION_REUSE_BOUNDARY_INSTRUCTION
} from '../../gate-runtime/reviewer-session-contract';
import type { RuntimeReviewerIdentity } from '../review/reviewer-routing';

/** A context is built only for a pinned runtime identity that can launch a delegated reviewer. */
export function assertReviewerLaunchReady(
    runtimeIdentity: RuntimeReviewerIdentity,
    taskId: string | null,
    reviewType: string
): void {
    const runtimeIdentityViolations = [...runtimeIdentity.violations];
    if (!runtimeIdentity.canonical_source_of_truth) {
        runtimeIdentityViolations.push('Pinned canonical_source_of_truth is missing from task-mode identity evidence.');
    }
    if (!runtimeIdentity.execution_provider) {
        runtimeIdentityViolations.push('Pinned execution_provider is missing from task-mode identity evidence.');
    }
    if (runtimeIdentity.identity_status !== 'resolved') {
        runtimeIdentityViolations.push(
            `Active runtime identity for task '${taskId || '<unknown>'}' is '${runtimeIdentity.identity_status}'. ` +
            'Re-enter task mode with explicit runtime identity before preparing review context.'
        );
    }
    if (runtimeIdentityViolations.length > 0) {
        throw new Error(
            `Review context cannot be built because runtime identity is invalid. ${runtimeIdentityViolations.join(' ')}`
        );
    }
    if (runtimeIdentity.reviewer_subagent_launch_status !== 'launchable') {
        const launchReason = runtimeIdentity.reviewer_subagent_launch_reason || 'Reviewer subagent launch is unavailable for this runtime session.';
        const launchRemediation = runtimeIdentity.reviewer_subagent_launch_remediation
            ? ` ${runtimeIdentity.reviewer_subagent_launch_remediation}`
            : '';
        throw new Error(
            `Review context cannot be built for review '${reviewType}' because delegated reviewer launch is not attested. ` +
            `${launchReason}${launchRemediation} ${REVIEWER_FRESH_CONTEXT_LAUNCH_INSTRUCTION} ` +
            `${REVIEWER_REAL_SUBAGENT_OR_STOP_INSTRUCTION} ` +
            'Re-enter task mode, rerun handshake-diagnostics, and then rerun build-review-context.'
        );
    }
}

export function buildReviewerRoutingSection(runtimeIdentity: RuntimeReviewerIdentity, requiredReview: boolean) {
    return {
        source_of_truth: runtimeIdentity.execution_provider,
        canonical_source_of_truth: runtimeIdentity.canonical_source_of_truth,
        canonical_entrypoint: runtimeIdentity.canonical_entrypoint,
        execution_provider: runtimeIdentity.execution_provider,
        execution_provider_source: runtimeIdentity.execution_provider_source,
        routed_to: runtimeIdentity.routed_to,
        provider_bridge: runtimeIdentity.provider_bridge,
        identity_status: runtimeIdentity.identity_status,
        capability_level: runtimeIdentity.capability_level,
        delegation_required: requiredReview && runtimeIdentity.delegation_required,
        expected_execution_mode: runtimeIdentity.expected_execution_mode,
        fallback_allowed: runtimeIdentity.fallback_allowed,
        fallback_reason_required: runtimeIdentity.fallback_reason_required,
        no_delegate_mode: runtimeIdentity.no_delegate_mode,
        reviewer_subagent_launch_status: runtimeIdentity.reviewer_subagent_launch_status,
        reviewer_subagent_launch_route: runtimeIdentity.reviewer_subagent_launch_route,
        reviewer_subagent_launch_reason: runtimeIdentity.reviewer_subagent_launch_reason,
        reviewer_subagent_launch_remediation: runtimeIdentity.reviewer_subagent_launch_remediation,
        reviewer_execution_mode_required: requiredReview,
        reviewer_identity_required: requiredReview,
        fresh_context_required: requiredReview,
        fresh_context_instruction: requiredReview ? REVIEWER_FRESH_CONTEXT_LAUNCH_INSTRUCTION : null,
        opaque_handoff_required: requiredReview,
        opaque_handoff_instruction: requiredReview ? REVIEW_CONTEXT_ROUTING_OPAQUE_HANDOFF_INSTRUCTION : null,
        reviewer_session_reuse_forbidden: requiredReview,
        reviewer_session_reuse_note: requiredReview ? REVIEWER_SESSION_REUSE_BOUNDARY_INSTRUCTION : null,
        cleanup_required_after_receipt: requiredReview,
        cleanup_instruction: requiredReview ? REVIEWER_CLEANUP_AFTER_RECEIPT_INSTRUCTION : null,
        actual_execution_mode: null as string | null,
        reviewer_session_id: null as string | null,
        fallback_reason: null as string | null,
        note: runtimeIdentity.note,
        identity_violations: runtimeIdentity.violations
    };
}
