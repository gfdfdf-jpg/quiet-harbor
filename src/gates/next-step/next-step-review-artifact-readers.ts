import * as path from 'node:path';

import { measureNextStepPhase } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { ValidationEvidenceInspection } from '../project-validation/attempt-evidence';
import {
    buildReviewContextPreflightDiffExpectations,
    getScopedDiffMetadataContractViolations
} from '../review-context/review-context-contract';
import type { TaskQueueFollowUpFingerprintIndex } from '../review/review-follow-up-queue';
import { buildReviewTrustSummary, type ReviewTrustSummary } from '../review/review-trust-summary';
import { normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { fileExists } from './next-step-review-artifact-files';
import type { ReviewArtifactState } from './next-step-review-artifact-types';
import { readReviewLaneState } from './next-step-review-lane-state';
export { buildTaskQueueFollowUpFingerprintIndex, followUpArtifactMatchesCurrentTaskQueue, publishedFollowUpArtifactMatchesCurrentTaskQueue } from '../review/review-follow-up-queue';
export type { TaskQueueFollowUpFingerprintIndex } from '../review/review-follow-up-queue';
export { extractParentFollowUpArtifactPaths } from '../review/review-follow-up-artifact-identity';
export {
    readHistoricalGroupedObligations,
    resolveFollowUpArtifactPath,
    resolveRetainedGroupedObligations,
    type RetainedReviewReference
} from '../review/review-follow-up-history';
export { retainedItemMatches } from '../review/review-follow-up-obligations';
export { discoverGroupedFollowUpArtifactPaths, type PriorGroupedPublication } from './next-step-review-grouped-discovery';
export { resolveAuthenticatedGroupedReviewFollowUpScope, type AuthenticatedReviewFollowUpScope } from './next-step-review-follow-up-scope';
export { resolveAuthenticatedReviewFollowUpSources } from './next-step-review-follow-up-sources';
export { readPendingDeltaFollowUps } from './next-step-review-pending-delta-follow-ups';
export type { ReviewArtifactState } from './next-step-review-artifact-types';
export {
    resolveCurrentReviewFollowUpMaterializationBinding,
    type CurrentReviewFollowUpMaterializationBinding
} from './next-step-review-materialization-binding';
export { resolveAuthenticatedReviewReceiptSnapshot } from './next-step-review-receipt-snapshot';
export { reviewReceiptDomainScopeMatchesCurrentPreflight } from './next-step-review-recorded-result';
export type { ReviewOutputCorrectionHandoffEvidence } from './next-step-review-output-correction-evidence';

export function readReviewArtifactState(
    reviewsRoot: string,
    taskId: string,
    reviewType: string,
    preflightPath: string,
    preflightSha256: string | null,
    preflightPayload: Record<string, unknown> | null,
    repoRoot?: string,
    taskQueueFollowUpFingerprintIndex?: TaskQueueFollowUpFingerprintIndex | null,
    inspection: ValidationEvidenceInspection = 'active'
): ReviewArtifactState {
    return measureNextStepPhase('review:' + taskId + ':' + reviewType, () => readReviewLaneState({
        reviewsRoot, taskId, reviewType, preflightPath, preflightSha256, preflightPayload, repoRoot,
        contextPath: path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`),
        artifactPath: path.join(reviewsRoot, `${taskId}-${reviewType}.md`),
        receiptPath: path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`)
    }, inspection, taskQueueFollowUpFingerprintIndex));
}

export function scopedDiffExpectedForReview(options: {
    preflight: Record<string, unknown> | null;
    reviewType: string;
}): boolean {
    return buildReviewContextPreflightDiffExpectations(options.preflight, options.reviewType).expectedScopedDiff;
}

export function getScopedDiffMetadataReadiness(options: {
    metadataPath: string;
    preflight: Record<string, unknown> | null;
    preflightPath: string;
    preflightSha256: string | null;
    reviewType: string;
}): { ready: boolean; reason: string } {
    const metadataPath = options.metadataPath;
    if (!fileExists(metadataPath)) {
        return {
            ready: false,
            reason: `Scoped diff metadata is missing: ${normalizePath(metadataPath)}.`
        };
    }
    const metadata = safeReadJson(metadataPath);
    if (!isPlainRecord(metadata)) {
        return {
            ready: false,
            reason: `Scoped diff metadata is invalid JSON: ${normalizePath(metadataPath)}.`
        };
    }
    if (typeof metadata.parse_error === 'string' && metadata.parse_error.trim()) {
        return {
            ready: false,
            reason: `Scoped diff metadata contains parse_error: ${metadata.parse_error.trim()}.`
        };
    }
    const outputDiffLineCount = typeof metadata.output_diff_line_count === 'number'
        ? metadata.output_diff_line_count
        : Number(metadata.output_diff_line_count);
    if (!Number.isFinite(outputDiffLineCount) || outputDiffLineCount <= 0) {
        return {
            ready: false,
            reason: `Scoped diff metadata has no output diff lines: ${normalizePath(metadataPath)}.`
        };
    }

    // Only the scoped-diff part of the contract applies to bare metadata. A full contract derivation here counted as
    // one more review context on every scoped-diff lane step and overran the security and refactor work budgets.
    const contractViolations = getScopedDiffMetadataContractViolations({
        contextPath: metadataPath,
        reviewContext: {
            scoped_diff: {
                expected: true,
                metadata_path: normalizePath(metadataPath),
                metadata
            }
        },
        expectedReviewType: options.reviewType,
        expectedPreflightPath: options.preflightPath,
        expectedPreflightSha256: options.preflightSha256,
        ...buildReviewContextPreflightDiffExpectations(options.preflight, options.reviewType),
        expectedScopedDiff: true
    });
    if (contractViolations.length > 0) {
        return {
            ready: false,
            reason: `Scoped diff metadata is stale or mismatched: ${contractViolations.join(' ')}`
        };
    }
    return { ready: true, reason: 'Scoped diff metadata is ready.' };
}

export function readReviewTrust(
    reviewsRoot: string,
    taskId: string,
    requiredReviewTypes: string[],
    scopeCategory: string | null
): ReviewTrustSummary | null {
    const entries = requiredReviewTypes.flatMap((reviewType) => {
        const receipt = safeReadJson(path.join(reviewsRoot, `${taskId}-${reviewType}-receipt.json`));
        if (!receipt) {
            return [];
        }
        return [{
            review_type: reviewType,
            trust_level: typeof receipt.trust_level === 'string' ? receipt.trust_level : null,
            reviewer_execution_mode: typeof receipt.reviewer_execution_mode === 'string'
                ? receipt.reviewer_execution_mode
                : null,
            reviewer_identity: typeof receipt.reviewer_identity === 'string'
                ? receipt.reviewer_identity
                : null,
            reviewer_fallback_reason: typeof receipt.reviewer_fallback_reason === 'string'
                ? receipt.reviewer_fallback_reason
                : null,
            reviewer_provenance: receipt.reviewer_provenance ?? null,
            reused_existing_review: receipt.reused_existing_review === true
        }];
    });
    return buildReviewTrustSummary(entries, scopeCategory, requiredReviewTypes.length);
}
