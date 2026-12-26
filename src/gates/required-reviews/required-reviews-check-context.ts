import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';
import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations
} from '../review-context/review-context-contract';
import {
    resolvePersistedRemediationReviewExecutionAuthority
} from '../review-remediation/review-remediation-execution-authority';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import { reviewContextRequiresFindingsOnlyArtifact } from '../review/review-findings-artifact-verdict';
import { resolveReviewerPromptArtifactBinding } from '../review/review-prompt-artifact';
import {
    assertReviewTreeStateFresh,
    type ReviewTreeStateFreshnessCache
} from '../review/review-tree-state';
import {
    resolveReviewContextTreeStateSha256,
    type ReviewArtifactEntry
} from './required-reviews-check-evidence';

export interface RequiredReviewContextOptions {
    resolvedTaskId: string | null;
    reviewKey: string;
    reviewArtifact: ReviewArtifactEntry;
    repoRoot: string | null;
    preflightPath?: string | null;
    preflightSha256?: string | null;
    preflightPayload: Record<string, unknown> | null;
    laneDomainPreflightBindingAllowed: boolean;
    treeStateFreshnessCache?: ReviewTreeStateFreshnessCache | null;
}

function getContextContractViolations(options: RequiredReviewContextOptions, reviewContextPath: string): string[] {
    const { resolvedTaskId, reviewKey, reviewArtifact, preflightPayload, laneDomainPreflightBindingAllowed } = options;
    const { reviewContext } = reviewArtifact;
    const diffExpectations = buildReviewContextPreflightDiffExpectations(preflightPayload, reviewKey);
    const reviewExecution = isPlainRecord(reviewContext?.review_execution)
        ? reviewContext.review_execution as unknown as ReviewRemediationReviewContract
        : null;
    const reviewExecutionValidationAuthority = reviewExecution
        && resolvedTaskId
        && options.preflightSha256
        ? resolvePersistedRemediationReviewExecutionAuthority({
            reviewsRoot: path.dirname(reviewContextPath),
            taskId: resolvedTaskId,
            reviewType: reviewKey,
            preflightSha256: options.preflightSha256,
            preflightPath: options.preflightPath || undefined,
            fullReviewScope: diffExpectations.expectedChangedFiles,
            reviewExecution,
            reviewContextPath,
            receiptPath: reviewArtifact.path.replace(/\.md$/, '-receipt.json')
        })
        : null;
    return getReviewContextContractViolations({
        contextPath: reviewContextPath,
        reviewContext: reviewContext || null,
        expectedTaskId: resolvedTaskId,
        expectedReviewType: reviewKey,
        expectedPreflightPath: laneDomainPreflightBindingAllowed ? null : options.preflightPath,
        expectedPreflightSha256: laneDomainPreflightBindingAllowed ? null : options.preflightSha256,
        requireReviewType: true,
        requireTaskId: true,
        requirePreflightPath: !laneDomainPreflightBindingAllowed,
        requirePreflightSha256: !laneDomainPreflightBindingAllowed,
        ...diffExpectations,
        expectedChangedFiles: laneDomainPreflightBindingAllowed ? [] : diffExpectations.expectedChangedFiles,
        expectedPreflightPayload: preflightPayload,
        repoRoot: options.repoRoot,
        expectedReviewExecutionValidationAuthority: reviewExecutionValidationAuthority ?? undefined,
        expectedChangedFilesSha256: laneDomainPreflightBindingAllowed ? null : diffExpectations.expectedChangedFilesSha256,
        expectedScopeContentSha256: laneDomainPreflightBindingAllowed ? null : diffExpectations.expectedScopeContentSha256,
        expectedScopeSha256: laneDomainPreflightBindingAllowed ? null : diffExpectations.expectedScopeSha256,
        expectedScopedDiff: laneDomainPreflightBindingAllowed ? false : diffExpectations.expectedScopedDiff,
        requireDiffMaterialForRequiredReview: !laneDomainPreflightBindingAllowed
    });
}

/** Whether the workspace tree and the reviewer prompt still match what the review context recorded. */
function getContextFreshnessViolations(
    repoRoot: string,
    reviewContext: Record<string, unknown>,
    contextPath: string,
    freshnessCache: ReviewTreeStateFreshnessCache | null | undefined
): string[] {
    const errors: string[] = [];
    try {
        assertReviewTreeStateFresh({
            repoRoot,
            reviewContext,
            contextPath,
            gateName: 'required-reviews-check',
            freshnessCache
        });
    } catch (exc: unknown) {
        errors.push(exc instanceof Error ? exc.message : String(exc));
    }
    try {
        resolveReviewerPromptArtifactBinding({
            repoRoot,
            reviewContext,
            contextPath,
            gateName: 'required-reviews-check'
        });
    } catch (exc: unknown) {
        errors.push(exc instanceof Error ? exc.message : String(exc));
    }
    return errors;
}

/** Whether the review context of a required review describes the current preflight, workspace and reviewer prompt. */
export function getRequiredReviewContextViolations(options: RequiredReviewContextOptions): string[] {
    const { reviewKey, reviewArtifact, repoRoot } = options;
    const { path: artifactPath, reviewContext } = reviewArtifact;
    const reviewContextPath = reviewArtifact.reviewContextPath
        || artifactPath.replace(/\.md$/, '-review-context.json');
    const errors: string[] = [];
    if (!reviewContext) {
        errors.push(`Required review '${reviewKey}' is missing a valid review-context artifact.`);
    }
    errors.push(...getContextContractViolations(options, reviewContextPath));
    if (!reviewContext) {
        return errors;
    }
    if (reviewContextRequiresFindingsOnlyArtifact(reviewContext) && !reviewArtifact.content.trim().startsWith('{')) {
        errors.push(
            `Review artifact '${normalizePath(artifactPath)}' must be verdict-free findings JSON for current '${reviewKey}' review context; ` +
            'legacy PASS/FAIL verdict-token artifacts are readable history only and cannot satisfy current review evidence.'
        );
    }
    if (!resolveReviewContextTreeStateSha256(reviewContext)) {
        errors.push(
            `Required review '${reviewKey}' review-context is missing tree_state.tree_state_sha256.`
        );
    }
    if (repoRoot) {
        errors.push(...getContextFreshnessViolations(repoRoot, reviewContext, reviewContextPath, options.treeStateFreshnessCache));
    }
    return errors;
}
