import {
    buildReviewAuthorshipAttestation,
    checkRequiredReviews,
    resolveExpectedReviewVerdicts
} from '../../../../gates/required-reviews/required-reviews-check';
import { resolveRuntimeReviewerIdentity } from '../../../../gates/review/reviewer-routing';
import { readReviewGateArtifacts } from './review-flow-artifacts';
import type { ReviewFlowPreflightPipelineOutput } from './review-flow-preflight-pipeline';

/** Validates the verdicts, attestation and artifacts the caller claims. Violations found earlier stay first in the result. */
export function checkClaimedReviews(options: {
    repoRoot: string;
    pipeline: Pick<ReviewFlowPreflightPipelineOutput, 'preflight' | 'validatedPreflight'>;
    providedVerdicts: Record<string, string>;
    attestationJson: unknown;
    reviewsRoot?: string;
    taskModePath: string;
    compileGateAccepted: boolean;
    earlierViolations: string[];
}) {
    const { repoRoot, taskModePath } = options;
    const { preflight, validatedPreflight } = options.pipeline;
    const { required_reviews: required, resolved_task_id: taskId } = validatedPreflight;
    const verdicts = resolveExpectedReviewVerdicts(required, options.providedVerdicts);
    const attestation = buildReviewAuthorshipAttestation(required, options.attestationJson);
    const artifacts = readReviewGateArtifacts({
        repoRoot,
        taskId,
        requiredReviews: required,
        verdicts,
        reviewsRoot: options.reviewsRoot
    });
    const runtimeIdentity = resolveRuntimeReviewerIdentity({ repoRoot, taskId, taskModePath, allowLegacyFallback: true });
    const errors = [...options.earlierViolations, ...attestation.violations, ...artifacts.violations];
    if (runtimeIdentity.identity_status !== 'resolved') {
        errors.push(
            `Runtime reviewer identity must stay resolved for required-reviews-check, got '${runtimeIdentity.identity_status}'.`
        );
    }
    errors.push(...runtimeIdentity.violations);
    const result = checkRequiredReviews({
        validatedPreflight: { ...validatedPreflight, errors },
        verdicts,
        compileGateEvidence: options.compileGateAccepted ? { status: 'PASSED' } : null,
        reviewArtifacts: artifacts.entries,
        preflightPayload: preflight,
        canonicalSourceOfTruth: runtimeIdentity.canonical_source_of_truth,
        executionProvider: runtimeIdentity.execution_provider,
        executionProviderSource: runtimeIdentity.execution_provider_source,
        taskModePath,
        allowLegacyReviewContextIdentityFallback: runtimeIdentity.task_mode_identity_backfilled,
        repoRoot
    });
    return {
        requiredReviews: result.required_reviews,
        reviewChecks: result.review_checks,
        verdicts,
        attestation,
        audit: artifacts.audit,
        violations: [...result.violations, ...artifacts.audit.violations]
    };
}
