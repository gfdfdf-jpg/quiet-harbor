import type { ReviewReceipt } from '../../../../gate-runtime/review-context';
import { validateReviewFindingsDispositionEvidence } from '../../../../gates/review/review-findings-disposition-evidence';
import { validateReviewFindingsValidationArtifactForReceipt } from '../../../../gates/review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence,
    reviewFindingsValidationArtifactHasBlockingFindings
} from '../../../../gates/review/review-finding-disposition';
import { getReceiptRecordString } from '../../../../gates/review-reuse/review-reuse-historical-verdict';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { isRecord, normalizeOptionalPath, normalizeOptionalSha256 } from './review-context-flow-json';

/** The values a receipt of the current review must be bound to. */
export interface CurrentReviewBindings {
    reviewContextPath: string;
    reviewContextSha256: string;
    reviewTreeStateSha256: string;
    preflightPath: string;
    preflightSha256: string | null;
    scopeSha256: string | null;
    reviewScopeSha256: string | null;
    /** Null when the review type also covers tests. */
    codeScopeSha256: string | null;
    reviewArtifactPath: string;
    reviewArtifactSha256: string | null;
}

export interface CurrentPassFindingsEvidence {
    findingsValidationArtifactPath: string;
    findingsValidationArtifactSha256: string;
    findingsDispositionArtifactPath: string;
    findingsDispositionArtifactSha256: string;
}

function getReceiptOutputContractString(receipt: ReviewReceipt, key: string): string | null {
    const contract = (receipt as unknown as Record<string, unknown>).review_output_contract;
    if (!contract || typeof contract !== 'object' || Array.isArray(contract)) {
        return null;
    }
    const value = (contract as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** A reused receipt keeps the bindings of the review it came from; a fresh one must match the current review. */
function resolveExpectedFindingsBindings(
    receipt: ReviewReceipt,
    current: CurrentReviewBindings,
    reviewContext: Record<string, unknown>
) {
    if (receipt.reused_existing_review === true) {
        return {
            expectedReviewContextPath: null,
            expectedReviewContextSha256: normalizeOptionalSha256(receipt.reused_from_review_context_sha256),
            expectedPreflightPath: null,
            expectedPreflightSha256: null,
            expectedScopeSha256: null,
            expectedReviewScopeSha256: normalizeOptionalSha256(receipt.reused_from_review_scope_sha256),
            expectedCodeScopeSha256: normalizeOptionalSha256(receipt.reused_from_code_scope_sha256),
            expectedReviewTreeStateSha256: normalizeOptionalSha256(receipt.reused_from_review_tree_state_sha256),
            expectedCoverageContractSha256: normalizeOptionalSha256(getReceiptOutputContractString(receipt, 'coverage_contract_sha256'))
        };
    }
    return {
        expectedReviewContextPath: current.reviewContextPath,
        expectedReviewContextSha256: current.reviewContextSha256,
        expectedPreflightPath: current.preflightPath,
        expectedPreflightSha256: current.preflightSha256,
        expectedScopeSha256: current.scopeSha256,
        expectedReviewScopeSha256: current.reviewScopeSha256,
        expectedCodeScopeSha256: current.codeScopeSha256,
        expectedReviewTreeStateSha256: current.reviewTreeStateSha256,
        expectedCoverageContractSha256: isRecord(reviewContext.coverage_contract)
            ? normalizeOptionalSha256(reviewContext.coverage_contract.contract_sha256)
            : null
    };
}

/** Accepts the findings validation and disposition artifacts named by the receipt, or explains the refusal. */
export function authenticateCurrentPassFindings(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPayload: Record<string, unknown>;
    reviewContext: Record<string, unknown>;
    receipt: ReviewReceipt;
    receiptPath: string;
    current: CurrentReviewBindings;
}): CurrentPassFindingsEvidence | { rejection: string } {
    const { receipt, current } = options;
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const reusedExistingReview = receipt.reused_existing_review === true;
    const findingsValidation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: receiptRecord,
        reviewArtifactPath: current.reviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: getReceiptRecordString(receipt, 'review_output_sha256')
            || getReceiptOutputContractString(receipt, 'raw_output_sha256'),
        expectedReviewArtifactSha256: current.reviewArtifactSha256,
        ...resolveExpectedFindingsBindings(receipt, current, options.reviewContext),
        requireAccepted: true,
        preferSnapshot: reusedExistingReview
    });
    if (!findingsValidation.valid) {
        return { rejection: `review findings validation artifact is invalid for current PASS reuse: ${findingsValidation.violations.join(' ')}` };
    }
    if (!findingsValidation.artifact || !findingsValidation.reference || !findingsValidation.artifact_sha256) {
        return { rejection: 'review findings validation artifact is missing complete authenticated evidence for current PASS reuse' };
    }
    const policyResolution = reusedExistingReview
        ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receiptRecord)
        : resolveLockedReviewFindingPolicyFromPreflight(options.preflightPayload);
    const dispositionEvidence = validateReviewFindingsDispositionEvidence({
        repoRoot: options.repoRoot,
        receipt: receiptRecord,
        receiptPath: options.receiptPath,
        reviewArtifactPath: current.reviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        validationArtifact: findingsValidation.artifact,
        validationArtifactPath: findingsValidation.reference.artifact_path,
        validationArtifactSha256: findingsValidation.artifact_sha256,
        policyResolution,
        expectedReceiptPath: reusedExistingReview ? normalizeOptionalPath(receipt.reused_from_receipt_path) : null,
        expectedReceiptSha256: reusedExistingReview ? normalizeOptionalSha256(receipt.reused_from_receipt_sha256) : null,
        preferSnapshot: reusedExistingReview,
        allowPendingGroupedFollowUp: true,
        authenticatedPreflight: options.preflightPayload
    });
    if (!dispositionEvidence.valid) {
        return {
            rejection: `review findings disposition evidence is not satisfied for current PASS reuse: ` +
                dispositionEvidence.violations.join(' ')
        };
    }
    const dispositionReference = receiptRecord.review_findings_disposition_artifact;
    const dispositionPath = isRecord(dispositionReference)
        ? reusedExistingReview && typeof dispositionReference.snapshot_path === 'string'
            ? dispositionReference.snapshot_path
            : dispositionReference.artifact_path
        : null;
    if (!dispositionEvidence.artifact_sha256 || typeof dispositionPath !== 'string' || !dispositionPath.trim()) {
        return { rejection: 'review findings disposition artifact is missing complete authenticated evidence for current PASS reuse' };
    }
    if (reviewFindingsValidationArtifactHasBlockingFindings(findingsValidation.artifact, policyResolution)) {
        return { rejection: 'review findings validation artifact contains fix_now findings or residual risks' };
    }
    return {
        findingsValidationArtifactPath: gateHelpers.normalizePath(
            reusedExistingReview && findingsValidation.reference.snapshot_path
                ? findingsValidation.reference.snapshot_path
                : findingsValidation.reference.artifact_path
        ),
        findingsValidationArtifactSha256: findingsValidation.artifact_sha256,
        findingsDispositionArtifactPath: gateHelpers.normalizePath(dispositionPath),
        findingsDispositionArtifactSha256: dispositionEvidence.artifact_sha256
    };
}
