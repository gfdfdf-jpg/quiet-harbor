// Extracted from required-reviews-check.ts; keep behavior changes in the facade tests.
import * as path from 'node:path';

import { REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE } from '../../core/orchestration-constants';
import { normalizeExecutionProviderId } from '../../core/provider/execution-provider';
import { auditReviewArtifactCompaction } from '../../gate-runtime/review-context';
import {
    getReviewArtifactFindingsEvidence,
    isTrivialReview
} from '../completion/completion-verdict-findings';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { rememberReviewTimelineSource } from '../review/review-artifact-recovery';
import { reviewContextLaneScopeMatchesCurrentPreflight } from '../scope/domain-scope-fingerprints';
import type { ReviewTreeStateFreshnessCache } from '../review/review-tree-state';
import { type ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import { normalizeRuntimeIdentitySource, normalizeSourceOfTruthValue } from '../review/reviewer-routing';
import { reviewContextRequiresFindingsOnlyArtifact } from '../review/review-findings-artifact-verdict';
import { getRequiredReviewContextViolations } from './required-reviews-check-context';
import {
    resolvePreflightPayloadForReviewValidation,
    resolveReviewContextTreeStateSha256,
    type ReviewArtifactEntry
} from './required-reviews-check-evidence';
import {
    createEmptyReviewReceiptTrustEvidence,
    readReviewReceiptTrustEvidence,
    type ReviewReceiptTrustEvidence
} from './required-reviews-check-receipt';
import {
    buildReviewerRoutingPolicySummary,
    getReviewContextRoutingViolations,
    getReviewerTrustViolations,
    resolveReviewContextRouting
} from './required-reviews-check-routing';
import { getDelegatedReviewTelemetryViolations } from './required-reviews-check-telemetry';

export interface ReviewArtifactGateEligibilityResult {
    compactionAudit: ReturnType<typeof auditReviewArtifactCompaction> | null;
    receiptValid: boolean;
    reusedExistingReview: boolean;
    reviewerExecutionMode: string | null;
    reviewerIdentity: string | null;
    reviewerFallbackReason: string | null;
    trustLevel: string | null;
    reviewerRoutingPolicy: Record<string, unknown> | null;
    trivialReview: boolean;
    findingsEvidence: ReturnType<typeof getReviewArtifactFindingsEvidence> | null;
    findingsDisposition: ReviewReceiptTrustEvidence['findingsDisposition'];
    violations: string[];
}

export interface ReviewArtifactGateEligibilityOptions {
    resolvedTaskId: string | null;
    reviewKey: string;
    required: boolean;
    reviewArtifact: ReviewArtifactEntry;
    preflightPath?: string | null;
    preflightSha256?: string | null;
    preflightPayload?: Record<string, unknown> | null;
    repoRoot?: string | null;
    sourceOfTruth?: string | null;
    canonicalSourceOfTruth?: string | null;
    executionProvider?: string | null;
    executionProviderSource?: string | null;
    allowLegacyReviewContextIdentityFallback?: boolean;
    allowLaneDomainPreflightBinding?: boolean;
    requireFindingsDispositionEvidence?: boolean;
    timelineEvents?: readonly ReviewDependencyTimelineEvent[];
    treeStateFreshnessCache?: ReviewTreeStateFreshnessCache | null;
}

export function validateReviewArtifactGateEligibility(
    options: ReviewArtifactGateEligibilityOptions
): ReviewArtifactGateEligibilityResult {
    const { resolvedTaskId, reviewKey, reviewArtifact, timelineEvents } = options;
    const { path: artifactPath, content: artifactContent, reviewContext } = reviewArtifact;
    const evidenceRequired = options.required;
    const repoRoot = options.repoRoot || null;
    const errors: string[] = [];
    if (repoRoot && resolvedTaskId && timelineEvents) {
        rememberReviewTimelineSource(timelineEvents,
            joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${resolvedTaskId}.jsonl`)));
    }
    const activeIdentity = {
        canonicalSourceOfTruth: normalizeSourceOfTruthValue(options.canonicalSourceOfTruth),
        executionProvider: normalizeExecutionProviderId(options.executionProvider),
        executionProviderSource: normalizeRuntimeIdentitySource(options.executionProviderSource)
    };
    const routing = resolveReviewContextRouting(
        reviewContext,
        activeIdentity,
        options.allowLegacyReviewContextIdentityFallback === true
    );
    const preflightPayload = resolvePreflightPayloadForReviewValidation({
        preflightPayload: options.preflightPayload,
        preflightPath: options.preflightPath
    });
    let compactionAudit: ReviewArtifactGateEligibilityResult['compactionAudit'] = null;
    let trivialReview = false;
    let findingsEvidence: ReviewArtifactGateEligibilityResult['findingsEvidence'] = null;
    let receiptEvidence = createEmptyReviewReceiptTrustEvidence();

    if (artifactPath && artifactContent) {
        let laneDomainPreflightBindingAllowed = false;
        compactionAudit = auditReviewArtifactCompaction({
            artifactPath,
            content: artifactContent,
            reviewContext
        });
        if (evidenceRequired) {
            trivialReview = isTrivialReview(artifactContent);
            if (trivialReview) {
                errors.push(
                    `Review artifact '${normalizePath(artifactPath)}' is trivial or obviously synthetic. ` +
                    REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE
                );
            }
            if (!reviewContextRequiresFindingsOnlyArtifact(reviewContext)) {
                findingsEvidence = getReviewArtifactFindingsEvidence(artifactPath, artifactContent);
                errors.push(...findingsEvidence.violations);
            }
            laneDomainPreflightBindingAllowed = options.allowLaneDomainPreflightBinding === true
                && reviewContextLaneScopeMatchesCurrentPreflight(reviewKey, reviewContext || null, preflightPayload);
            errors.push(...getRequiredReviewContextViolations({
                resolvedTaskId,
                reviewKey,
                reviewArtifact,
                repoRoot,
                preflightPath: options.preflightPath,
                preflightSha256: options.preflightSha256,
                preflightPayload,
                laneDomainPreflightBindingAllowed,
                treeStateFreshnessCache: options.treeStateFreshnessCache
            }));
            errors.push(...getReviewContextRoutingViolations(reviewKey, routing, activeIdentity));
        }

        const receiptPath = artifactPath.replace(/\.md$/, '-receipt.json');
        receiptEvidence = readReviewReceiptTrustEvidence({
            resolvedTaskId,
            reviewKey,
            reviewArtifact,
            receiptPath,
            evidenceRequired,
            repoRoot,
            preflightPath: options.preflightPath,
            preflightSha256: options.preflightSha256,
            preflightPayload,
            requireFindingsDispositionEvidence: options.requireFindingsDispositionEvidence !== false
        }, errors);

        if (evidenceRequired && receiptEvidence.receiptValid) {
            const { reviewerExecutionMode, reviewerIdentity } = receiptEvidence;
            errors.push(...getReviewerTrustViolations(reviewKey, resolvedTaskId, receiptEvidence, routing));
            if (reviewerExecutionMode === 'delegated_subagent' && reviewerIdentity && timelineEvents && timelineEvents.length > 0) {
                errors.push(...getDelegatedReviewTelemetryViolations({
                    repoRoot,
                    resolvedTaskId,
                    reviewKey,
                    artifactPath,
                    receiptPath,
                    timelineEvents,
                    receiptEvidence,
                    reviewerExecutionMode,
                    reviewerIdentity,
                    reviewContextTreeStateSha256: resolveReviewContextTreeStateSha256(reviewContext),
                    contextRouting: routing,
                    laneDomainPreflightBindingAllowed
                }));
            }
        }
    } else if (evidenceRequired) {
        errors.push(`Review artifact missing for '${reviewKey}'.`);
    }

    return {
        compactionAudit,
        receiptValid: receiptEvidence.receiptValid,
        reusedExistingReview: receiptEvidence.reusedExistingReview,
        reviewerExecutionMode: receiptEvidence.reviewerExecutionMode,
        reviewerIdentity: receiptEvidence.reviewerIdentity,
        reviewerFallbackReason: receiptEvidence.reviewerFallbackReason,
        trustLevel: receiptEvidence.trustLevel,
        reviewerRoutingPolicy: buildReviewerRoutingPolicySummary(routing),
        trivialReview,
        findingsEvidence: receiptEvidence.findingsEvidence ?? findingsEvidence,
        findingsDisposition: receiptEvidence.findingsDisposition,
        violations: errors
    };
}
