import * as path from 'node:path';

import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations
} from '../../../../gates/review-context/review-context-contract';
import {
    getReviewContextFullSuiteValidationViolations
} from '../../../../gates/review-context/review-context-validation-evidence';
import {
    resolvePersistedRemediationReviewExecutionAuthority
} from '../../../../gates/review-remediation/review-remediation-execution-authority';
import type {
    ReviewRemediationReviewContract,
    ReviewRemediationReviewContractValidationAuthority
} from '../../../../gates/review-remediation/review-remediation-review-contract';
import {
    resolveReviewerPromptArtifactBinding
} from '../../../../gates/review/review-prompt-artifact';
import {
    assertReviewTreeStateFresh
} from '../../../../gates/review/review-tree-state';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    getReviewTreeStateSha256FromContext,
    getRuleContextArtifactPathFromContext,
    isRecord,
    normalizeLowerText,
    normalizeOptionalSha256,
    readJsonRecord
} from './review-context-flow-json';

export interface CurrentReviewRequest {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewContextPath: string;
}

export interface AuthenticatedCurrentReviewContext {
    reviewContext: Record<string, unknown>;
    reviewContextSha256: string;
    reviewTreeStateSha256: string;
    reviewExecution: Record<string, unknown> | null;
    promptPath: string;
    requiresCurrentCycleMaterialization: boolean;
}

/**
 * The authority that ordered the recorded review. One that only an earlier preflight granted is accepted as well, but
 * then the reuse still has to be recorded for the current cycle.
 */
function resolveCurrentReviewExecutionAuthority(
    options: CurrentReviewRequest,
    reviewExecution: Record<string, unknown> | null,
    preflightSha256: string | null,
    fullReviewScope: string[],
    receiptPath: string
): { authority: ReviewRemediationReviewContractValidationAuthority | null; requiresCurrentCycleMaterialization: boolean } {
    if (!reviewExecution || !preflightSha256) {
        return { authority: null, requiresCurrentCycleMaterialization: false };
    }
    const request = {
        reviewsRoot: path.dirname(options.preflightPath),
        taskId: options.taskId,
        reviewType: options.reviewType,
        preflightSha256,
        preflightPath: options.preflightPath,
        fullReviewScope,
        reviewExecution: reviewExecution as unknown as ReviewRemediationReviewContract,
        reviewContextPath: options.reviewContextPath,
        receiptPath
    };
    const currentAuthority = resolvePersistedRemediationReviewExecutionAuthority({ ...request, acceptPreservedPendingReuse: true });
    if (currentAuthority) {
        return { authority: currentAuthority, requiresCurrentCycleMaterialization: false };
    }
    const originAuthority = resolvePersistedRemediationReviewExecutionAuthority({ ...request, acceptPreservedOriginReuse: true });
    return { authority: originAuthority, requiresCurrentCycleMaterialization: Boolean(originAuthority) };
}

/** The prompt the reviewer was given, as long as the reviewed tree has not changed since. */
function resolveFreshReviewerPrompt(
    repoRoot: string,
    reviewContext: Record<string, unknown>,
    contextPath: string
): { promptPath: string } | { rejection: string } {
    const gateName = 'build-review-context current PASS reuse';
    try {
        assertReviewTreeStateFresh({ repoRoot, reviewContext, contextPath, gateName });
        return { promptPath: resolveReviewerPromptArtifactBinding({ repoRoot, reviewContext, contextPath, gateName }).promptPath };
    } catch (exc: unknown) {
        return { rejection: exc instanceof Error ? exc.message : String(exc) };
    }
}

/** Accepts the review context on disk when it still describes the current preflight, scope and tree, or explains the refusal. */
export function authenticateCurrentReviewContext(
    options: CurrentReviewRequest,
    currentPreflightHash: string | null,
    receiptPath: string
): AuthenticatedCurrentReviewContext | { rejection: string } {
    const { repoRoot, taskId, reviewType, preflightPath, reviewContextPath } = options;
    const reviewContext = readJsonRecord(reviewContextPath);
    if (!reviewContext) {
        return { rejection: `existing review context is missing or corrupt at ${gateHelpers.normalizePath(reviewContextPath)}` };
    }
    const fullSuiteViolations = getReviewContextFullSuiteValidationViolations({
        repoRoot,
        taskId,
        reviewType,
        preflightPath,
        preflightSha256: currentPreflightHash,
        reviewContext
    });
    if (fullSuiteViolations.length > 0) {
        return { rejection: fullSuiteViolations[0] };
    }
    const reviewContextSha256 = normalizeOptionalSha256(gateHelpers.fileSha256(reviewContextPath));
    const reviewTreeStateSha256 = getReviewTreeStateSha256FromContext(reviewContext);
    const ruleContextArtifactPath = getRuleContextArtifactPathFromContext(reviewContext);
    const normalizedPreflightPath = gateHelpers.normalizePath(preflightPath);
    const reviewExecution = isRecord(reviewContext.review_execution)
        ? reviewContext.review_execution
        : null;
    if (
        String(reviewContext.task_id || '').trim() !== taskId
        || normalizeLowerText(reviewContext.review_type) !== normalizeLowerText(reviewType)
        || gateHelpers.normalizePath(reviewContext.preflight_path).toLowerCase() !== normalizedPreflightPath.toLowerCase()
        || normalizeOptionalSha256(reviewContext.preflight_sha256) !== currentPreflightHash
    ) {
        return { rejection: 'existing review context is bound to a different task, review type, or preflight hash' };
    }
    if (!reviewContextSha256 || !reviewTreeStateSha256) {
        return { rejection: 'existing review context is missing a verifiable context hash or review tree-state hash' };
    }
    if (!ruleContextArtifactPath) {
        return { rejection: 'existing review context is missing the rule-context artifact path' };
    }
    const preflightDiffExpectations = buildReviewContextPreflightDiffExpectations(
        options.preflightPayload,
        reviewType
    );
    const { authority: reviewExecutionValidationAuthority, requiresCurrentCycleMaterialization } =
        resolveCurrentReviewExecutionAuthority(options, reviewExecution, currentPreflightHash,
            preflightDiffExpectations.expectedChangedFiles, receiptPath);
    const reviewContextContractViolations = getReviewContextContractViolations({
        contextPath: reviewContextPath,
        reviewContext,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedPreflightPath: preflightPath,
        expectedPreflightSha256: currentPreflightHash,
        requireReviewType: true,
        requireTaskId: true,
        requirePreflightPath: true,
        requirePreflightSha256: true,
        expectedPreflightPayload: options.preflightPayload,
        repoRoot,
        expectedReviewExecutionValidationAuthority: reviewExecutionValidationAuthority ?? undefined,
        ...preflightDiffExpectations
    });
    if (reviewContextContractViolations.length > 0) {
        return { rejection: `existing review context contract is stale: ${reviewContextContractViolations.join(' ')}` };
    }
    const prompt = resolveFreshReviewerPrompt(repoRoot, reviewContext, reviewContextPath);
    if ('rejection' in prompt) {
        return prompt;
    }
    return {
        reviewContext, reviewContextSha256, reviewTreeStateSha256, reviewExecution,
        promptPath: prompt.promptPath, requiresCurrentCycleMaterialization
    };
}
