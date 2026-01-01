import { isPlainRecord } from '../../core/records';
import {
    buildReviewVerdictTokenSet,
    extractReviewVerdictSectionTokenMatch,
    type ReviewReceipt
} from '../../gate-runtime/review-context';
import {
    normalizeReviewFindingsValidationReceiptReference,
    validateReviewFindingsValidationArtifactForReceipt
} from '../review/review-findings-validation-artifact';
import {
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence,
    reviewFindingsValidationArtifactHasBlockingFindings
} from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import { normalizeReceiptSha256 } from './review-reuse-candidate-evidence';
import type { ReviewEvidenceHashes } from './review-reuse-receipt-bindings';
import { getReviewPassVerdict } from './review-reuse-telemetry-normalization';

export function artifactHasPassVerdict(reviewType: string, artifactText: string): boolean {
    const tokenMatch = extractReviewVerdictSectionTokenMatch(
        artifactText,
        buildReviewVerdictTokenSet(reviewType, getReviewPassVerdict(reviewType))
    );
    return tokenMatch?.outcome === 'pass';
}

export function getReceiptRecordString(receipt: ReviewReceipt, key: string): string | null {
    const value = (receipt as unknown as Record<string, unknown>)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function getReceiptOutputContract(receipt: ReviewReceipt): Record<string, unknown> | null {
    const contract = (receipt as unknown as Record<string, unknown>).review_output_contract;
    return isPlainRecord(contract) ? contract : null;
}

function getReceiptOutputContractString(receipt: ReviewReceipt, key: string): string | null {
    const value = getReceiptOutputContract(receipt)?.[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function receiptRequiresFindingsValidation(receipt: ReviewReceipt): boolean {
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const format = String(
        receiptRecord.review_output_format
        || getReceiptOutputContract(receipt)?.format
        || ''
    ).trim().toLowerCase();
    return format === 'findings_json'
        || normalizeReviewFindingsValidationReceiptReference(receiptRecord.review_findings_validation) !== null;
}

function getReceiptBoundFindingsReviewArtifactPath(receipt: ReviewReceipt): string | null {
    const reference = normalizeReviewFindingsValidationReceiptReference(
        (receipt as unknown as Record<string, unknown>).review_findings_validation
    );
    if (!reference?.artifact_path.endsWith('-findings-validation.json')) {
        return null;
    }
    return reference.artifact_path.replace(/-findings-validation\.json$/u, '.md');
}

function validateFindingsValidationForHistoricalReuse(options: {
    preflightPayload: Record<string, unknown>;
    repoRoot: string;
    receipt: ReviewReceipt;
    receiptPath: string;
    receiptSha256: string;
    taskId: string;
    reviewType: string;
    reviewArtifactPath: string;
    artifactSha256: string;
    reviewed: ReviewEvidenceHashes;
    preferSnapshot: boolean;
    allowLegacyMissingExecutionBinding: boolean;
}): string | null {
    const reusedExistingReview = options.receipt.reused_existing_review === true;
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: options.receipt as unknown as Record<string, unknown>,
        reviewArtifactPath: options.reviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: getReceiptRecordString(options.receipt, 'review_output_sha256')
            || getReceiptOutputContractString(options.receipt, 'raw_output_sha256'),
        expectedReviewArtifactSha256: options.artifactSha256,
        expectedReviewContextSha256: options.reviewed.reviewContextSha256,
        expectedPreflightSha256: reusedExistingReview
            ? null
            : getReceiptRecordString(options.receipt, 'preflight_sha256'),
        expectedScopeSha256: reusedExistingReview
            ? null
            : getReceiptRecordString(options.receipt, 'scope_sha256'),
        expectedReviewScopeSha256: options.reviewed.reviewScopeSha256,
        expectedCodeScopeSha256: options.reviewed.codeScopeSha256,
        expectedReviewTreeStateSha256: options.reviewed.reviewTreeStateSha256,
        expectedCoverageContractSha256: getReceiptOutputContractString(options.receipt, 'coverage_contract_sha256'),
        requireAccepted: true,
        preferSnapshot: options.preferSnapshot,
        allowLegacyMissingExecutionBinding: options.allowLegacyMissingExecutionBinding
    });
    if (!validation.valid) {
        return `prior findings validation artifact is invalid: ${validation.violations.join(' ')}`;
    }
    if (!validation.artifact || !validation.reference || !validation.artifact_sha256) {
        return 'prior findings validation artifact is missing complete authenticated evidence';
    }
    const policyResolution = resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(
        options.receipt as unknown as Record<string, unknown>
    );
    const dispositionReceiptPath = reusedExistingReview
        ? getReceiptRecordString(options.receipt, 'reused_from_receipt_path') || options.receiptPath
        : options.receiptPath;
    const dispositionReceiptSha256 = reusedExistingReview
        ? normalizeReceiptSha256(options.receipt.reused_from_receipt_sha256) || options.receiptSha256
        : options.receiptSha256;
    const disposition = validateReviewFindingsDispositionEvidence({
        repoRoot: options.repoRoot,
        receipt: options.receipt as unknown as Record<string, unknown>,
        receiptPath: options.receiptPath,
        reviewArtifactPath: options.reviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        validationArtifact: validation.artifact,
        validationArtifactPath: validation.reference.artifact_path,
        validationArtifactSha256: validation.artifact_sha256,
        policyResolution,
        expectedReceiptPath: dispositionReceiptPath,
        expectedReceiptSha256: dispositionReceiptSha256,
        preferSnapshot: options.preferSnapshot,
        allowPendingGroupedFollowUp: true,
        authenticatedPreflight: options.preflightPayload
    });
    if (!disposition.valid) {
        return `prior findings disposition evidence is not satisfied: ${disposition.violations.join(' ')}`;
    }
    if (reviewFindingsValidationArtifactHasBlockingFindings(
        validation.artifact,
        policyResolution
    )) {
        return 'prior findings validation artifact contains policy-blocking active findings or residual risks';
    }
    return null;
}

/** Why the recorded review is not an accepted PASS, or null. */
export function getHistoricalReviewVerdictViolation(options: {
    preflightPayload: Record<string, unknown>;
    repoRoot: string;
    receipt: ReviewReceipt;
    receiptPath: string;
    receiptSha256: string;
    taskId: string;
    reviewType: string;
    sourceEventDetails: unknown;
    artifactPath: string;
    artifactText: string;
    artifactSha256: string;
    reviewed: ReviewEvidenceHashes;
    preferSnapshot: boolean;
    allowLegacyMissingExecutionBinding: boolean;
}): string | null {
    if (!receiptRequiresFindingsValidation(options.receipt)) {
        return artifactHasPassVerdict(options.reviewType, options.artifactText)
            ? null
            : 'prior review artifact is not a PASS verdict';
    }
    const details = isPlainRecord(options.sourceEventDetails) ? options.sourceEventDetails : null;
    const reviewArtifactPath = String(
        getReceiptBoundFindingsReviewArtifactPath(options.receipt)
        ?? details?.review_artifact_path
        ?? details?.reviewArtifactPath
        ?? options.artifactPath
    ).trim();
    return validateFindingsValidationForHistoricalReuse({ ...options, reviewArtifactPath });
}
