import { readPendingDeltaFollowUps } from '../next-step/next-step-review-artifact-readers';
import { buildObligations } from '../review/review-follow-up-obligations';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence
} from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import { validateReviewFindingsValidationArtifactForReceipt } from '../review/review-findings-validation-artifact';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../review-reuse/review-reuse';
import {
    getReceiptString,
    type RequiredReviewFiles,
    type ReviewedCompletionScope
} from './completion-required-review-files';
import { getReviewFindingsEvidenceFromValidationArtifact } from './completion-verdict-findings';

type ValidationArtifact = NonNullable<ReturnType<typeof validateReviewFindingsValidationArtifactForReceipt>['artifact']>;
export type FindingsDispositionEvidence = ReturnType<typeof validateReviewFindingsDispositionEvidence>;

export interface FindingsOnlyReviewEvidence {
    findingsEvidence: ReturnType<typeof getReviewFindingsEvidenceFromValidationArtifact>;
    /** Null when the validation artifact itself is not accepted. */
    disposition: FindingsDispositionEvidence | null;
    followUpsRetained: boolean;
}

function normalizeSha256(value: unknown): string | null {
    const candidate = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(candidate) ? candidate : null;
}

function getPreflightScopeSha256(preflight: Record<string, unknown>): string | null {
    const metrics = preflight.metrics && typeof preflight.metrics === 'object' && !Array.isArray(preflight.metrics)
        ? preflight.metrics as Record<string, unknown>
        : null;
    return normalizeSha256(metrics?.scope_sha256 || metrics?.changed_files_sha256);
}

function getReceiptOutputContractString(receipt: ReviewReceipt, key: string): string | null {
    const contract = (receipt as unknown as Record<string, unknown>).review_output_contract;
    const value = contract && typeof contract === 'object' && !Array.isArray(contract)
        ? (contract as Record<string, unknown>)[key]
        : null;
    return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null;
}

function getReviewContextTreeStateSha256(reviewContext: Record<string, unknown> | null): string | null {
    const treeState = reviewContext?.tree_state;
    if (!treeState || typeof treeState !== 'object' || Array.isArray(treeState)) {
        return null;
    }
    return normalizeSha256((treeState as Record<string, unknown>).tree_state_sha256);
}

function getCoverageContractSha256(reviewContext: Record<string, unknown> | null): string | null {
    const coverageContract = reviewContext?.coverage_contract;
    if (!coverageContract || typeof coverageContract !== 'object' || Array.isArray(coverageContract)) {
        return null;
    }
    const value = (coverageContract as Record<string, unknown>).contract_sha256;
    return typeof value === 'string' ? normalizeSha256(value) : null;
}

/** A fresh review binds to this cycle; a reused one binds to the review it was taken from. */
function validateFindingsArtifact(
    scope: ReviewedCompletionScope,
    files: RequiredReviewFiles,
    reviewContext: Record<string, unknown> | null,
    receipt: ReviewReceipt
) {
    const { repoRoot, preflight } = scope;
    const { reviewKey, artifactPath, reviewContextPath } = files;
    const reusedExistingReview = receipt.reused_existing_review === true;
    const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(preflight, repoRoot);
    const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(reviewKey, preflight, repoRoot);
    return validateReviewFindingsValidationArtifactForReceipt({
        receipt: receipt as unknown as Record<string, unknown>,
        reviewArtifactPath: artifactPath,
        expectedTaskId: scope.taskId,
        expectedReviewType: reviewKey,
        expectedReviewOutputSha256: getReceiptString(receipt, 'review_output_sha256'),
        expectedReviewArtifactSha256: readReviewArtifactFileSha256(artifactPath),
        expectedReviewContextPath: reusedExistingReview ? null : reviewContextPath,
        expectedReviewContextSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_review_context_sha256')
            : readReviewArtifactFileSha256(reviewContextPath),
        expectedPreflightPath: reusedExistingReview ? null : scope.preflightPath,
        expectedPreflightSha256: reusedExistingReview ? null : scope.preflightSha256,
        expectedScopeSha256: reusedExistingReview ? null : getPreflightScopeSha256(preflight),
        expectedReviewScopeSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_review_scope_sha256')
            : String(reviewScopeFingerprint.review_scope_sha256 || '').trim().toLowerCase() || null,
        expectedCodeScopeSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_code_scope_sha256')
            : isNonTestReviewScope(reviewKey)
                ? String(codeScopeFingerprint.code_scope_sha256 || '').trim().toLowerCase() || null
                : null,
        expectedReviewTreeStateSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_review_tree_state_sha256')
            : getReviewContextTreeStateSha256(reviewContext),
        expectedCoverageContractSha256: reusedExistingReview
            ? getReceiptOutputContractString(receipt, 'coverage_contract_sha256')
            : getCoverageContractSha256(reviewContext),
        expectedReviewContext: reviewContext,
        requireAccepted: true
    });
}

/** A DELTA review keeps the follow-ups its earlier FULL review promised; they must stay readable. */
function readRetainedDeltaFollowUps(
    scope: ReviewedCompletionScope,
    { reviewKey, receiptPath }: RequiredReviewFiles,
    validation: ValidationArtifact,
    disposition: NonNullable<FindingsDispositionEvidence['artifact']>,
    dispositionArtifactSha256: string,
    errors: string[]
): boolean {
    const { taskId } = scope;
    const receiptSha256 = readReviewArtifactFileSha256(receiptPath);
    const built = buildObligations({ taskId, reviewType: reviewKey, disposition, dispositionArtifactSha256, validation });
    const retained = receiptSha256 && !built.violations.length ? readPendingDeltaFollowUps({
        repoRoot: scope.repoRoot, reviewsRoot: scope.reviewsRoot, taskId, reviewType: reviewKey,
        receiptSha256, currentObligations: built.obligations
    }) : null;
    if (!retained) errors.push(`Pending DELTA follow-up obligations cannot be authenticated for '${reviewKey}'.`);
    return !!retained && retained.obligations.length > 0;
}

/** Findings of a review whose artifact holds findings only: the validated artifact and its disposition decide. */
export function collectFindingsOnlyReviewEvidence(
    scope: ReviewedCompletionScope,
    files: RequiredReviewFiles,
    reviewContext: Record<string, unknown> | null,
    receipt: ReviewReceipt,
    errors: string[]
): FindingsOnlyReviewEvidence {
    const { reviewKey, artifactPath, receiptPath } = files;
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const reusedExistingReview = receipt.reused_existing_review === true;
    const validation = validateFindingsArtifact(scope, files, reviewContext, receipt);
    errors.push(...validation.violations);
    const policyResolution = reusedExistingReview
        ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptRecord)
        : resolveLockedReviewFindingPolicyFromPreflight(scope.preflight);
    const findingsEvidence = getReviewFindingsEvidenceFromValidationArtifact(
        artifactPath,
        validation.valid ? validation.artifact : null,
        policyResolution
    );
    if (!validation.valid || !validation.artifact || !validation.reference || !validation.artifact_sha256) {
        return { findingsEvidence, disposition: null, followUpsRetained: false };
    }
    const disposition = validateReviewFindingsDispositionEvidence({
        repoRoot: scope.repoRoot,
        receipt: receiptRecord,
        receiptPath,
        reviewArtifactPath: artifactPath,
        expectedTaskId: scope.taskId,
        expectedReviewType: reviewKey,
        validationArtifact: validation.artifact,
        validationArtifactPath: validation.reference.artifact_path,
        validationArtifactSha256: validation.artifact_sha256,
        policyResolution,
        deferGroupedPublication: true,
        authenticatedPreflight: scope.preflight,
        expectedReceiptPath: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_receipt_path')
            : null,
        expectedReceiptSha256: reusedExistingReview
            ? getReceiptString(receipt, 'reused_from_receipt_sha256')
            : null,
        preferSnapshot: reusedExistingReview
    });
    errors.push(...disposition.violations);
    const followUpsRetained = getReceiptString(receipt, 'review_execution_mode') === 'DELTA'
        && disposition.valid && !!disposition.artifact && !!disposition.artifact_sha256
        && readRetainedDeltaFollowUps(scope, files, validation.artifact, disposition.artifact, disposition.artifact_sha256, errors);
    return { findingsEvidence, disposition, followUpsRetained };
}
