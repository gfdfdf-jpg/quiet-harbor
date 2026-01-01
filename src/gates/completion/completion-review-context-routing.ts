import { normalizeCompatibilityReviewerExecutionMode } from '../../gate-runtime/review-context';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import { resolveReviewContextRoutingIdentity } from '../review-context/review-context-routing';
import {
    normalizeRuntimeIdentitySource,
    type ReviewerRoutingPolicy
} from '../review/reviewer-routing';
import { normalizeTimelineDetailString } from './completion-evidence';
import type { ReviewSkillEvidenceResult } from './completion-review-skill-contracts';
import type { RequiredReviewLane } from './completion-review-skill-telemetry';

/** The runtime identity the active task runs with; every review context must name the same one. */
export interface ActiveReviewRuntimeIdentity {
    canonicalSourceOfTruth: string | null;
    executionProvider: string | null;
    executionProviderSource: string | null;
}

/** Who reviewed, how, and which tree state, as the review context declares it. */
export interface ReviewContextRouting {
    executionMode: ReturnType<typeof normalizeCompatibilityReviewerExecutionMode>;
    reviewerSessionId: string | null;
    fallbackReason: string | null;
    treeStateSha256: string | null;
}

function getReviewContextTreeStateSha256(reviewContext: Record<string, unknown>): string | null {
    const treeState = reviewContext.tree_state && typeof reviewContext.tree_state === 'object' && !Array.isArray(reviewContext.tree_state)
        ? reviewContext.tree_state as Record<string, unknown>
        : null;
    return normalizeTimelineDetailString(treeState?.tree_state_sha256 ?? treeState?.treeStateSha256);
}

function contextRuntimeIdentityViolations(
    key: string,
    reviewerRouting: Record<string, unknown>,
    active: ActiveReviewRuntimeIdentity
): string[] {
    const violations: string[] = [];
    const contextIdentity = resolveReviewContextRoutingIdentity({
        reviewerRouting,
        canonicalSourceOfTruth: active.canonicalSourceOfTruth,
        executionProvider: active.executionProvider
    });
    const executionProviderSource = normalizeRuntimeIdentitySource(reviewerRouting.execution_provider_source);
    if (!active.canonicalSourceOfTruth) {
        violations.push(
            `Required review '${key}' cannot be validated because the active workspace is missing canonical SourceOfTruth.`
        );
    } else if (!contextIdentity.canonical_source_of_truth) {
        violations.push(
            `Required review '${key}' review-context is missing canonical_source_of_truth.`
        );
    } else if (contextIdentity.canonical_source_of_truth !== active.canonicalSourceOfTruth) {
        violations.push(
            `Required review '${key}' review-context canonical_source_of_truth (${contextIdentity.canonical_source_of_truth}) ` +
            `does not match canonical provider (${active.canonicalSourceOfTruth}).`
        );
    }
    if (!active.executionProvider) {
        violations.push(
            `Required review '${key}' cannot be validated because the active task is missing execution provider identity.`
        );
    } else if (!contextIdentity.execution_provider) {
        violations.push(
            `Required review '${key}' review-context is missing execution_provider.`
        );
    } else if (contextIdentity.execution_provider !== active.executionProvider) {
        violations.push(
            `Required review '${key}' review-context execution_provider (${contextIdentity.execution_provider}) ` +
            `does not match active runtime provider (${active.executionProvider}).`
        );
    }
    if (contextIdentity.explicit_split_identity_present && !executionProviderSource) {
        violations.push(
            `Required review '${key}' review-context is missing execution_provider_source.`
        );
    } else if (
        contextIdentity.explicit_split_identity_present
        && active.executionProviderSource
        && executionProviderSource !== active.executionProviderSource
    ) {
        violations.push(
            `Required review '${key}' review-context execution_provider_source (${executionProviderSource}) ` +
            `does not match active runtime source (${active.executionProviderSource}).`
        );
    }
    if (!contextIdentity.identity_status) {
        violations.push(
            `Required review '${key}' review-context is missing identity_status.`
        );
    } else if (contextIdentity.identity_status !== 'resolved') {
        violations.push(
            `Required review '${key}' review-context runtime identity status must be 'resolved', got '${contextIdentity.identity_status}'.`
        );
    }
    return violations;
}

function contextExecutionModeViolations(
    key: string,
    { executionMode, reviewerSessionId, fallbackReason }: ReviewContextRouting,
    routingPolicy: ReviewerRoutingPolicy
): string[] {
    const violations: string[] = [];
    const policyProvider = routingPolicy.source_of_truth || 'unknown';
    if (executionMode && routingPolicy.delegation_required && executionMode !== 'delegated_subagent') {
        violations.push(
            `Required review '${key}' must use delegated_subagent for provider '${policyProvider}'.`
        );
    }
    if (executionMode === 'same_agent_fallback') {
        violations.push(
            `Required review '${key}' used deprecated same_agent_fallback review-context routing. ` +
            'Record a fresh delegated_subagent reviewer for the current cycle.'
        );
    }
    if (executionMode && (routingPolicy.expected_execution_mode !== 'delegated_subagent' || !routingPolicy.delegation_required)) {
        violations.push(
            `Required review '${key}' resolved non-delegated reviewer policy metadata for provider '${policyProvider}'. ` +
            'Mandatory reviews require delegated_subagent routing.'
        );
    }
    if (executionMode && (routingPolicy.fallback_allowed || routingPolicy.fallback_reason_required)) {
        violations.push(
            `Required review '${key}' resolved stale fallback-capable reviewer policy metadata for provider '${policyProvider}'.`
        );
    }
    if (fallbackReason) {
        violations.push(
            `Required review '${key}' review-context includes reviewer_routing.fallback_reason, ` +
            'but mandatory reviews now require delegated_subagent only.'
        );
    }
    if (executionMode === 'delegated_subagent' && reviewerSessionId && !reviewerSessionId.startsWith('agent:')) {
        violations.push(
            `Required review '${key}' claims delegated_subagent execution but reviewer_routing.reviewer_session_id ` +
            `must be agent-scoped (expected prefix 'agent:').`
        );
    }
    return violations;
}

/** Check the routing a review context declares against the active task and the reviewer policy. */
export function validateReviewContextRouting(
    key: string,
    reviewContext: Record<string, unknown>,
    reviewerRouting: Record<string, unknown>,
    reusedExistingReview: boolean,
    activeIdentity: ActiveReviewRuntimeIdentity,
    routingPolicy: ReviewerRoutingPolicy,
    result: ReviewSkillEvidenceResult
): ReviewContextRouting {
    const contextRouting: ReviewContextRouting = {
        executionMode: normalizeCompatibilityReviewerExecutionMode(reviewerRouting.actual_execution_mode),
        reviewerSessionId: normalizeTimelineDetailString(reviewerRouting.reviewer_session_id),
        fallbackReason: normalizeTimelineDetailString(reviewerRouting.fallback_reason),
        treeStateSha256: getReviewContextTreeStateSha256(reviewContext)
    };
    const { executionMode } = contextRouting;
    if (!contextRouting.treeStateSha256) {
        result.violations.push(
            `Required review '${key}' review-context is missing tree_state.tree_state_sha256.`
        );
    }
    result.violations.push(...contextRuntimeIdentityViolations(key, reviewerRouting, activeIdentity));
    if (reviewerRouting.actual_execution_mode && !executionMode) {
        result.violations.push(
            `Required review '${key}' has invalid reviewer_routing.actual_execution_mode ` +
            `('${String(reviewerRouting.actual_execution_mode)}') in review-context.`
        );
    } else if (!executionMode && !reusedExistingReview) {
        result.violations.push(`Required review '${key}' is missing reviewer_routing.actual_execution_mode in review-context.`);
    } else {
        if (executionMode && !result.reviewer_execution_modes.includes(executionMode)) {
            result.reviewer_execution_modes.push(executionMode);
        }
        result.violations.push(...contextExecutionModeViolations(key, contextRouting, routingPolicy));
    }
    if (!contextRouting.reviewerSessionId && !reusedExistingReview) {
        result.violations.push(`Required review '${key}' is missing reviewer_routing.reviewer_session_id in review-context.`);
    }
    return contextRouting;
}

/** The routing event must name the same reviewer and execution mode as the review context. */
export function routingTelemetryMismatchViolations(
    { key, routingEvent }: RequiredReviewLane,
    contextRouting: ReviewContextRouting,
    receiptTaskId: unknown
): string[] {
    if (!routingEvent?.details) return [];
    const violations: string[] = [];
    const { executionMode, reviewerSessionId } = contextRouting;
    const routingExecutionMode = normalizeCompatibilityReviewerExecutionMode(
        routingEvent.details.reviewer_execution_mode ?? routingEvent.details.reviewerExecutionMode
    );
    const routingSessionId = normalizeTimelineDetailString(
        routingEvent.details.reviewer_session_id ?? routingEvent.details.reviewerSessionId
    );
    if (routingExecutionMode && executionMode && routingExecutionMode !== executionMode) {
        violations.push(
            `Required review '${key}' has inconsistent execution mode between REVIEWER_DELEGATION_ROUTED telemetry ` +
            `(${routingExecutionMode}) and review-context (${executionMode}).`
        );
    }
    if (
        routingSessionId
        && reviewerSessionId
        && !reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: routingSessionId,
            expectedIdentity: reviewerSessionId,
            taskId: normalizeTimelineDetailString(receiptTaskId) || '',
            reviewType: key
        })
    ) {
        violations.push(
            `Required review '${key}' has inconsistent reviewer identity between REVIEWER_DELEGATION_ROUTED telemetry ` +
            `(${routingSessionId}) and review-context (${reviewerSessionId}).`
        );
    }
    return violations;
}
