import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import type { CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import {
    resolveRuntimeReviewerIdentity,
    resolveReviewerRoutingPolicy
} from '../review';
import { eventMatchesStage, type TimelineEventEntry } from './completion-evidence';
import { validateStrictDeferredReviewFollowups } from './completion-deferred-followups';
import {
    collectRequiredReviewEvidence,
    resolveCompletionReviewTrustSummary,
    type CompletionReviewArtifactEvidence
} from './completion-required-review-evidence';
import {
    REVIEW_CONTRACTS,
    REVIEW_SKILL_CANDIDATES,
    getRequiredReviewKeys,
    resolveCompletionReviewContracts,
    resolveCompletionReviewSkillCandidates,
    type ReviewContract
} from './completion-review-skill-contracts';
import { validateReviewSkillEvidence } from './completion-verdict-review-skill';

type RuntimeReviewerIdentity = ReturnType<typeof resolveRuntimeReviewerIdentity>;

function runtimeReviewerIdentityViolations(
    runtimeIdentity: RuntimeReviewerIdentity,
    requiredReviews: Record<string, unknown>
): string[] {
    const violations: string[] = [];
    if (runtimeIdentity.identity_status !== 'resolved') {
        violations.push(
            `Runtime reviewer identity must stay resolved for completion, got '${runtimeIdentity.identity_status}'.`
        );
    }
    violations.push(...runtimeIdentity.violations);
    const requiredReviewTypes = getRequiredReviewKeys(requiredReviews).sort();
    if (requiredReviewTypes.length > 0 && runtimeIdentity.reviewer_subagent_launch_status !== 'launchable') {
        const launchReason = runtimeIdentity.reviewer_subagent_launch_reason
            || 'Reviewer subagent launch is not currently attested.';
        const launchRemediation = runtimeIdentity.reviewer_subagent_launch_remediation
            ? ` ${runtimeIdentity.reviewer_subagent_launch_remediation}`
            : '';
        violations.push(
            `Completion cannot accept mandatory review evidence because delegated reviewer launch is ` +
            `'${runtimeIdentity.reviewer_subagent_launch_status}' for required reviews ` +
            `${requiredReviewTypes.join(', ')}. ${launchReason}${launchRemediation}`
        );
    }
    return violations;
}

function buildReviewerRoutingEnforcement(
    runtimeIdentity: RuntimeReviewerIdentity,
    observedExecutionModes: string[]
) {
    const routingPolicy = resolveReviewerRoutingPolicy(
        runtimeIdentity.execution_provider,
        runtimeIdentity.execution_provider_source
    );
    return {
        canonical_source_of_truth: runtimeIdentity.canonical_source_of_truth,
        canonical_entrypoint: runtimeIdentity.canonical_entrypoint,
        execution_provider: runtimeIdentity.execution_provider,
        execution_provider_source: runtimeIdentity.execution_provider_source,
        routed_to: runtimeIdentity.routed_to,
        provider_bridge: runtimeIdentity.provider_bridge,
        identity_status: runtimeIdentity.identity_status,
        identity_violations: runtimeIdentity.violations,
        no_delegate_mode: runtimeIdentity.no_delegate_mode,
        reviewer_subagent_launch_status: runtimeIdentity.reviewer_subagent_launch_status,
        reviewer_subagent_launch_reason: runtimeIdentity.reviewer_subagent_launch_reason,
        reviewer_subagent_launch_remediation: runtimeIdentity.reviewer_subagent_launch_remediation,
        source_of_truth: routingPolicy.source_of_truth,
        capability_level: routingPolicy.capability_level,
        delegation_required: routingPolicy.delegation_required,
        expected_execution_mode: routingPolicy.expected_execution_mode,
        fallback_allowed: routingPolicy.fallback_allowed,
        fallback_reason_required: routingPolicy.fallback_reason_required,
        observed_execution_modes: observedExecutionModes,
        enforcement_level: 'hard_block'
    };
}

function resolveActiveProfile(preflight: Record<string, unknown>): string | null {
    const profileSelection = preflight.profile_selection && typeof preflight.profile_selection === 'object' && !Array.isArray(preflight.profile_selection)
        ? preflight.profile_selection as Record<string, unknown>
        : {};
    return String(profileSelection.effective_profile || profileSelection.task_profile || '').trim() || null;
}

function hasIncompleteRequiredReviewArtifact(
    reviewContracts: readonly ReviewContract[],
    requiredReviews: Record<string, unknown>,
    reviewArtifacts: Record<string, CompletionReviewArtifactEvidence>
): boolean {
    return reviewContracts.some(([reviewKey]) => {
        if (!requiredReviews[reviewKey]) {
            return false;
        }
        const artifact = reviewArtifacts[reviewKey];
        if (!artifact) {
            return true;
        }
        return !artifact.content
            || !artifact.reviewContext
            || !artifact.receipt
            || artifact.findings_evidence.violations.length > 0;
    });
}

/** Everything completion requires from the reviews of this cycle: reviewer identity, artifacts, telemetry and follow-ups. */
export function collectCompletionReviewVerdict(input: {
    repoRoot: string;
    taskId: string | null;
    taskModePath: string;
    reviewsRoot: string;
    reviewEvidencePath: string;
    timelinePath: string;
    preflight: Record<string, unknown>;
    preflightPath: string;
    preflightSha256: string;
    codeChanged: boolean;
    orderedEvents: TimelineEventEntry[];
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    reviewDependencyGraph: CompiledReviewDependencyGraph | null;
}) {
    const { repoRoot, preflight, orderedEvents } = input;
    const taskId = input.taskId || '';
    const requiredReviews = typeof preflight.required_reviews === 'object'
        ? preflight.required_reviews as Record<string, unknown>
        : {};
    const violations: string[] = [];
    let reviewContracts = REVIEW_CONTRACTS;
    let reviewSkillCandidates = REVIEW_SKILL_CANDIDATES;
    try {
        reviewContracts = resolveCompletionReviewContracts(preflight);
        reviewSkillCandidates = resolveCompletionReviewSkillCandidates(preflight);
    } catch (error: unknown) {
        violations.push(error instanceof Error ? error.message : String(error));
    }
    const runtimeIdentity = resolveRuntimeReviewerIdentity({
        repoRoot,
        taskId: input.taskId,
        taskModePath: input.taskModePath
    });
    violations.push(...runtimeReviewerIdentityViolations(runtimeIdentity, requiredReviews));
    const scopeCategory = typeof preflight.scope_category === 'string' ? preflight.scope_category : null;

    const {
        reviewArtifacts, groupedFollowUpRequired,
        receiptReviewTrustSummary,
        reviewGateTrustSummary
    } = collectRequiredReviewEvidence({
        reviewsRoot: input.reviewsRoot,
        taskId,
        preflight,
        preflightPath: input.preflightPath,
        preflightSha256: input.preflightSha256,
        reviewEvidencePath: input.reviewEvidencePath,
        requiredReviews,
        scopeCategory,
        orderedEvents,
        errors: violations
    });

    // Review-skill invocation evidence for code-changing tasks.
    const reviewSkillEvidence = validateReviewSkillEvidence(
        orderedEvents,
        requiredReviews,
        reviewArtifacts,
        input.codeChanged,
        input.timelinePath,
        runtimeIdentity.execution_provider,
        runtimeIdentity.canonical_source_of_truth,
        runtimeIdentity.execution_provider_source,
        input.reviewExecutionPolicyMode,
        repoRoot,
        reviewSkillCandidates,
        input.reviewDependencyGraph
    );
    violations.push(...reviewSkillEvidence.violations);

    const reviewerRoutingEnforcement = buildReviewerRoutingEnforcement(
        runtimeIdentity,
        reviewSkillEvidence.reviewer_execution_modes
    );
    const reviewTrustSummary = resolveCompletionReviewTrustSummary({
        requiredReviews,
        scopeCategory,
        receiptReviewTrustSummary,
        reviewGateTrustSummary
    });
    const deferredFollowupEvidence = validateStrictDeferredReviewFollowups({
        repoRoot,
        taskId,
        activeProfile: resolveActiveProfile(preflight),
        reviewFindings: Object.entries(reviewArtifacts).map(([reviewType, artifact]) => ({
            reviewType,
            artifactPath: artifact.path,
            findings: artifact.findings_evidence.deferred_findings
        }))
    });
    violations.push(...deferredFollowupEvidence.violations);

    return {
        scopeCategory,
        reviewArtifacts,
        groupedFollowUpRequired,
        reviewSkillEvidence,
        reviewerRoutingEnforcement,
        reviewTrustSummary,
        deferredFollowupEvidence,
        /** A required review or the review gate pass is missing or unusable: a new review cycle can repair it. */
        reviewCycleIncomplete: reviewSkillEvidence.violations.length > 0
            || !orderedEvents.some((entry) => eventMatchesStage(entry, 'REVIEW_GATE_PASSED'))
            || hasIncompleteRequiredReviewArtifact(reviewContracts, requiredReviews, reviewArtifacts),
        violations
    };
}
