import { normalizeCompatibilityReviewerExecutionMode } from '../../gate-runtime/review-context';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import {
    normalizeRuntimeIdentitySource,
    resolveReviewerRoutingPolicy,
    type ReviewerRoutingPolicy
} from '../review/reviewer-routing';
import { getMandatoryDelegatedReviewTrustViolation } from '../review/review-trust-policy';
import {
    resolveReviewContextRoutingIdentity,
    type ResolvedReviewContextRoutingIdentity
} from '../review-context/review-context-routing';
import { toPlainRecord } from '../shared/helpers';
import type { ReviewReceiptTrustEvidence } from './required-reviews-check-receipt';

/** Normalized identity of the runtime that asks for the review evidence. */
export interface ActiveReviewRuntimeIdentity {
    canonicalSourceOfTruth: string | null;
    executionProvider: string | null;
    executionProviderSource: string | null;
}

/** Reviewer routing recorded in the review context. */
export interface ReviewContextRouting {
    metadata: Record<string, unknown> | null;
    executionMode: string | null;
    reviewerSessionId: string;
    fallbackReason: string;
    executionProviderSource: string | null;
    identity: ResolvedReviewContextRoutingIdentity;
    policy: ReviewerRoutingPolicy;
}

export function resolveReviewContextRouting(
    reviewContext: Record<string, unknown> | undefined,
    activeIdentity: ActiveReviewRuntimeIdentity,
    allowLegacyCompatibility: boolean
): ReviewContextRouting {
    const metadata = toPlainRecord(reviewContext?.reviewer_routing);
    const identity = resolveReviewContextRoutingIdentity({
        reviewerRouting: metadata,
        canonicalSourceOfTruth: activeIdentity.canonicalSourceOfTruth,
        executionProvider: activeIdentity.executionProvider,
        allowLegacyCompatibility
    });
    const executionProviderSource = normalizeRuntimeIdentitySource(metadata?.execution_provider_source);
    return {
        metadata,
        executionMode: normalizeCompatibilityReviewerExecutionMode(metadata?.actual_execution_mode),
        reviewerSessionId: typeof metadata?.reviewer_session_id === 'string' ? metadata.reviewer_session_id.trim() : '',
        fallbackReason: typeof metadata?.fallback_reason === 'string' ? metadata.fallback_reason.trim() : '',
        executionProviderSource,
        identity,
        policy: resolveReviewerRoutingPolicy(
            identity.execution_provider ?? identity.legacy_source_of_truth,
            executionProviderSource
        )
    };
}

export function buildReviewerRoutingPolicySummary(routing: ReviewContextRouting): Record<string, unknown> {
    const { metadata, identity, policy } = routing;
    return {
        source_of_truth: identity.legacy_source_of_truth,
        canonical_source_of_truth: identity.canonical_source_of_truth,
        execution_provider: identity.execution_provider,
        execution_provider_source: routing.executionProviderSource,
        identity_status: identity.identity_status,
        explicit_split_identity_present: identity.explicit_split_identity_present,
        legacy_identity_compatibility_applied: identity.legacy_identity_compatibility_applied,
        routed_to: typeof metadata?.routed_to === 'string' ? metadata.routed_to.trim() || null : null,
        provider_bridge: typeof metadata?.provider_bridge === 'string' ? metadata.provider_bridge.trim() || null : null,
        routing_provider: policy.source_of_truth,
        capability_level: policy.capability_level,
        delegation_required: policy.delegation_required,
        expected_execution_mode: policy.expected_execution_mode,
        fallback_allowed: policy.fallback_allowed,
        fallback_reason_required: policy.fallback_reason_required
    };
}

/** Whether the routing recorded in the review context belongs to the active runtime. */
export function getReviewContextRoutingViolations(
    reviewKey: string,
    routing: ReviewContextRouting,
    activeIdentity: ActiveReviewRuntimeIdentity
): string[] {
    const { metadata, identity, executionProviderSource } = routing;
    const errors: string[] = [];
    if (metadata?.actual_execution_mode && !routing.executionMode) {
        errors.push(
            `Review '${reviewKey}' review-context has invalid reviewer_routing.actual_execution_mode ` +
            `('${String(metadata.actual_execution_mode)}').`
        );
    }
    if (!activeIdentity.canonicalSourceOfTruth) {
        errors.push(
            `Review '${reviewKey}' cannot be validated because the active workspace is missing canonical SourceOfTruth.`
        );
    } else if (!identity.canonical_source_of_truth) {
        errors.push(`Review '${reviewKey}' review-context is missing canonical_source_of_truth.`);
    } else if (identity.canonical_source_of_truth !== activeIdentity.canonicalSourceOfTruth) {
        errors.push(
            `Review '${reviewKey}' review-context canonical_source_of_truth (${identity.canonical_source_of_truth}) does not match canonical provider (${activeIdentity.canonicalSourceOfTruth}).`
        );
    }
    if (!activeIdentity.executionProvider) {
        errors.push(
            `Review '${reviewKey}' cannot be validated because the active task is missing execution provider identity.`
        );
    } else if (!identity.execution_provider) {
        errors.push(`Review '${reviewKey}' review-context is missing execution_provider.`);
    } else if (identity.execution_provider !== activeIdentity.executionProvider) {
        errors.push(
            `Review '${reviewKey}' review-context execution_provider (${identity.execution_provider}) does not match active runtime provider (${activeIdentity.executionProvider}).`
        );
    }
    if (identity.explicit_split_identity_present && !executionProviderSource) {
        errors.push(`Review '${reviewKey}' review-context is missing execution_provider_source.`);
    } else if (
        identity.explicit_split_identity_present
        && activeIdentity.executionProviderSource
        && executionProviderSource !== activeIdentity.executionProviderSource
    ) {
        errors.push(
            `Review '${reviewKey}' review-context execution_provider_source (${executionProviderSource}) ` +
            `does not match active runtime source (${activeIdentity.executionProviderSource}).`
        );
    }
    if (!identity.identity_status) {
        errors.push(`Review '${reviewKey}' review-context is missing identity_status.`);
    } else if (identity.identity_status !== 'resolved') {
        errors.push(
            `Review '${reviewKey}' review-context runtime identity status must be 'resolved', got '${identity.identity_status}'.`
        );
    }
    return errors;
}

/** Whether the receipt and the review context name the same reviewer execution. */
function getReviewerBindingViolations(
    reviewKey: string,
    resolvedTaskId: string | null,
    receiptEvidence: ReviewReceiptTrustEvidence,
    routing: ReviewContextRouting
): string[] {
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason, reusedExistingReview } = receiptEvidence;
    const errors: string[] = [];
    if (!reviewerExecutionMode) {
        errors.push(`Review receipt for '${reviewKey}' is missing reviewer_execution_mode.`);
    }
    if (!reviewerIdentity) {
        errors.push(`Review receipt for '${reviewKey}' is missing reviewer_identity.`);
    }
    if (!reusedExistingReview && !routing.executionMode) {
        errors.push(`Review '${reviewKey}' is missing reviewer_routing.actual_execution_mode in review-context.`);
    }
    if (!reusedExistingReview && !routing.reviewerSessionId) {
        errors.push(`Review '${reviewKey}' is missing reviewer_routing.reviewer_session_id in review-context.`);
    }
    if (!reusedExistingReview && reviewerExecutionMode && routing.executionMode && reviewerExecutionMode !== routing.executionMode) {
        errors.push(
            `Review '${reviewKey}' has inconsistent execution mode between receipt (${reviewerExecutionMode}) ` +
            `and review-context (${routing.executionMode}).`
        );
    }
    if (
        !reusedExistingReview
        && reviewerIdentity
        && routing.reviewerSessionId
        && !reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: routing.reviewerSessionId,
            expectedIdentity: reviewerIdentity,
            taskId: resolvedTaskId || '',
            reviewType: reviewKey
        })
    ) {
        errors.push(
            `Review '${reviewKey}' has inconsistent reviewer identity between receipt (${reviewerIdentity}) ` +
            `and review-context (${routing.reviewerSessionId}).`
        );
    }
    if (reviewerFallbackReason && routing.fallbackReason && reviewerFallbackReason !== routing.fallbackReason) {
        errors.push(`Review '${reviewKey}' has inconsistent fallback reason between receipt and review-context.`);
    }
    return errors;
}

/** Fallback reviews are retired, and a delegated claim must name an agent-scoped reviewer. */
function getDelegatedExecutionClaimViolations(
    reviewKey: string,
    receiptEvidence: ReviewReceiptTrustEvidence,
    routing: ReviewContextRouting
): string[] {
    const { reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason, reusedExistingReview } = receiptEvidence;
    const errors: string[] = [];
    if (reviewerExecutionMode === 'same_agent_fallback') {
        errors.push(
            `Review '${reviewKey}' used deprecated same_agent_fallback evidence. ` +
            'Record a fresh delegated_subagent review for the current cycle.'
        );
    }
    if (!reusedExistingReview && routing.executionMode === 'same_agent_fallback') {
        errors.push(
            `Review '${reviewKey}' review-context records deprecated same_agent_fallback routing. ` +
            'Record fresh delegated reviewer routing for the current cycle.'
        );
    }
    if (reviewerFallbackReason) {
        errors.push(
            `Review '${reviewKey}' receipt includes reviewer_fallback_reason, but mandatory reviews now require delegated_subagent only.`
        );
    }
    if (!reusedExistingReview && routing.fallbackReason) {
        errors.push(
            `Review '${reviewKey}' review-context includes reviewer_routing.fallback_reason, but mandatory reviews now require delegated_subagent only.`
        );
    }
    if (reviewerExecutionMode === 'delegated_subagent' && reviewerIdentity && reviewerIdentity.startsWith('self:')) {
        errors.push(`Review '${reviewKey}' claims delegated_subagent execution but reviewer_identity is self-scoped (${reviewerIdentity}).`);
    } else if (reviewerExecutionMode === 'delegated_subagent' && reviewerIdentity && !reviewerIdentity.startsWith('agent:')) {
        errors.push(`Review '${reviewKey}' claims delegated_subagent execution but reviewer_identity must be agent-scoped (expected prefix 'agent:').`);
    }
    if (!reusedExistingReview && routing.executionMode === 'delegated_subagent' && routing.reviewerSessionId) {
        if (routing.reviewerSessionId.startsWith('self:')) {
            errors.push(`Review '${reviewKey}' review-context claims delegated_subagent execution but reviewer_session_id is self-scoped (${routing.reviewerSessionId}).`);
        } else if (!routing.reviewerSessionId.startsWith('agent:')) {
            errors.push(`Review '${reviewKey}' review-context claims delegated_subagent execution but reviewer_session_id must be agent-scoped (expected prefix 'agent:').`);
        }
    }
    return errors;
}

function getReviewerPolicyViolations(
    reviewKey: string,
    receiptEvidence: ReviewReceiptTrustEvidence,
    policy: ReviewerRoutingPolicy
): string[] {
    const { reviewerExecutionMode, reviewerProvenance, trustLevel } = receiptEvidence;
    const errors: string[] = [];
    if (policy.delegation_required && reviewerExecutionMode !== 'delegated_subagent') {
        errors.push(
            `Review '${reviewKey}' must use delegated_subagent for provider '${policy.source_of_truth || 'unknown'}'. ` +
            'Same-agent self-review is invalid for the mandatory review workflow.'
        );
    }
    if (policy.expected_execution_mode !== 'delegated_subagent' || !policy.delegation_required) {
        errors.push(
            `Review '${reviewKey}' resolved non-delegated reviewer policy metadata for provider '${policy.source_of_truth || 'unknown'}'. ` +
            'Mandatory reviews require delegated_subagent routing.'
        );
    }
    if (policy.fallback_allowed || policy.fallback_reason_required) {
        errors.push(
            `Review '${reviewKey}' resolved stale fallback-capable reviewer policy metadata for provider '${policy.source_of_truth || 'unknown'}'.`
        );
    }
    if (reviewerExecutionMode === 'delegated_subagent') {
        if (trustLevel === 'LOCAL_AUDITED' && !reviewerProvenance) {
            errors.push(
                `Review receipt for '${reviewKey}' is missing reviewer_provenance for LOCAL_AUDITED delegated_subagent execution.`
            );
        }
        const trustViolation = getMandatoryDelegatedReviewTrustViolation({
            reviewKey,
            trustLevel,
            provenanceAttestationType: reviewerProvenance?.attestation_type
        });
        if (trustViolation) {
            errors.push(trustViolation);
        }
    }
    return errors;
}

export function getReviewerTrustViolations(
    reviewKey: string,
    resolvedTaskId: string | null,
    receiptEvidence: ReviewReceiptTrustEvidence,
    routing: ReviewContextRouting
): string[] {
    return [
        ...getReviewerBindingViolations(reviewKey, resolvedTaskId, receiptEvidence, routing),
        ...getDelegatedExecutionClaimViolations(reviewKey, receiptEvidence, routing),
        ...getReviewerPolicyViolations(reviewKey, receiptEvidence, routing.policy)
    ];
}
