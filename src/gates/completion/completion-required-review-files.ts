import * as fs from 'node:fs';

import { isPlainRecord } from '../../core/records';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import {
    readReviewArtifactFileSha256,
    readReviewArtifactJsonFile
} from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import {
    buildReviewContextPreflightDiffExpectations,
    getReviewContextContractViolations
} from '../review-context/review-context-contract';
import {
    getReviewLaneArtifactEvidenceViolations,
    isCustomReviewLaneInSnapshot
} from '../review-context/review-context-lane';
import {
    resolvePersistedRemediationReviewExecutionAuthority
} from '../review-remediation/review-remediation-execution-authority';
import type { ReviewRemediationReviewContract } from '../review-remediation/review-remediation-review-contract';
import { getReviewReceiptExecutionEvidenceContractViolations } from '../review/review-evidence-contract';

/** The classified scope that every required review of this completion must have reviewed. */
export interface ReviewedCompletionScope {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    preflight: Record<string, unknown>;
    preflightPath: string;
    preflightSha256: string;
}

export interface RequiredReviewFiles {
    reviewKey: string;
    artifactPath: string;
    reviewContextPath: string;
    receiptPath: string;
}

export function getReceiptString(receipt: ReviewReceipt, key: string): string | null {
    const value = (receipt as unknown as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function readRequiredReviewContext(
    scope: ReviewedCompletionScope,
    { reviewKey, reviewContextPath, receiptPath }: RequiredReviewFiles,
    errors: string[]
): Record<string, unknown> | null {
    if (!fs.existsSync(reviewContextPath) || !fs.statSync(reviewContextPath).isFile()) {
        errors.push(`Required review-context artifact not found: ${normalizePath(reviewContextPath)}`);
        return null;
    }
    let reviewContext: Record<string, unknown> | null = null;
    try {
        const parsedReviewContext = readReviewArtifactJsonFile(reviewContextPath);
        if (isPlainRecord(parsedReviewContext)) {
            reviewContext = parsedReviewContext;
            const diffExpectations = buildReviewContextPreflightDiffExpectations(scope.preflight, reviewKey);
            const reviewExecution = isPlainRecord(reviewContext.review_execution)
                ? reviewContext.review_execution as unknown as ReviewRemediationReviewContract
                : null;
            const reviewExecutionValidationAuthority = reviewExecution
                ? resolvePersistedRemediationReviewExecutionAuthority({
                    reviewsRoot: scope.reviewsRoot,
                    taskId: scope.taskId,
                    reviewType: reviewKey,
                    preflightSha256: scope.preflightSha256,
                    preflightPath: scope.preflightPath,
                    fullReviewScope: diffExpectations.expectedChangedFiles,
                    reviewExecution,
                    reviewContextPath,
                    receiptPath
                })
                : null;
            errors.push(...getReviewContextContractViolations({
                contextPath: reviewContextPath,
                reviewContext,
                expectedTaskId: scope.taskId,
                expectedReviewType: reviewKey,
                expectedPreflightPath: scope.preflightPath,
                expectedPreflightSha256: scope.preflightSha256,
                requireReviewType: true,
                requireTaskId: true,
                requirePreflightPath: true,
                requirePreflightSha256: true,
                expectedPreflightPayload: scope.preflight,
                repoRoot: scope.repoRoot,
                expectedReviewExecutionValidationAuthority: reviewExecutionValidationAuthority ?? undefined,
                ...diffExpectations
            }));
        }
    } catch {
        errors.push(`Required review-context artifact is invalid JSON: ${normalizePath(reviewContextPath)}`);
    }
    return reviewContext;
}

export function readRequiredReviewReceipt(
    preflight: Record<string, unknown>,
    { reviewKey, artifactPath, receiptPath }: RequiredReviewFiles,
    reviewContext: Record<string, unknown> | null,
    errors: string[]
): ReviewReceipt | null {
    if (!fs.existsSync(receiptPath) || !fs.statSync(receiptPath).isFile()) {
        errors.push(`Required review receipt not found: ${normalizePath(receiptPath)}`);
        return null;
    }
    let receipt: ReviewReceipt | null = null;
    try {
        const parsedReceipt = readReviewArtifactJsonFile(receiptPath);
        if (isPlainRecord(parsedReceipt)) {
            receipt = parsedReceipt as unknown as ReviewReceipt;
            const recordedReviewArtifactSha256 = getReceiptString(
                receipt,
                'review_artifact_sha256'
            )?.toLowerCase() ?? null;
            const actualReviewArtifactSha256 = readReviewArtifactFileSha256(artifactPath);
            if (
                recordedReviewArtifactSha256
                && recordedReviewArtifactSha256 !== actualReviewArtifactSha256
            ) {
                errors.push(
                    `Required review receipt for '${reviewKey}' has review_artifact_sha256 ` +
                    `that does not match the review artifact hash.`
                );
            }
            errors.push(...getReviewReceiptExecutionEvidenceContractViolations({
                reviewContext,
                receipt: parsedReceipt
            }));
            errors.push(...customReviewLaneViolations(preflight, reviewKey, parsedReceipt));
        }
    } catch {
        errors.push(`Required review receipt is invalid JSON: ${normalizePath(receiptPath)}`);
    }
    return receipt;
}

function customReviewLaneViolations(
    preflight: Record<string, unknown>,
    reviewKey: string,
    receipt: Record<string, unknown>
): string[] {
    if (!isCustomReviewLaneInSnapshot(preflight, reviewKey)) return [];
    try {
        return getReviewLaneArtifactEvidenceViolations({
            artifact: receipt,
            preflight,
            reviewType: reviewKey,
            label: `Required review receipt for '${reviewKey}'`
        });
    } catch (error: unknown) {
        return [error instanceof Error ? error.message : String(error)];
    }
}
