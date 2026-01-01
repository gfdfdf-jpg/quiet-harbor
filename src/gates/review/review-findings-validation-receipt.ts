import { hasSameBoundPath } from '../../core/paths';
import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';
import { getReviewExecutionEvidenceBindingViolations } from './review-evidence-contract';
import {
    normalizeHash,
    normalizeNonEmptyPath,
    validateReviewFindingsValidationArtifact,
    type ReviewFindingsValidationArtifactCheckResult
} from './review-findings-validation-check';
import {
    getReviewFindingsValidationArtifactPath,
    type ReviewFindingsValidationBindings,
    type ReviewFindingsValidationResultCore,
    type ReviewFindingsValidationStatus
} from './review-findings-validation-contract';

export interface ReviewFindingsValidationReceiptReference {
    artifact_path: string;
    artifact_sha256: string;
    snapshot_path: string | null;
    snapshot_sha256: string | null;
    status: ReviewFindingsValidationStatus;
    accepted: boolean;
    validation_result_sha256: string;
    violation_count: number;
}

export interface ReviewFindingsValidationReceiptCheckOptions {
    receipt: Record<string, unknown>;
    reviewArtifactPath: string;
    expectedTaskId: string;
    expectedReviewType: string;
    expectedReviewOutputSha256?: string | null;
    expectedReviewArtifactSha256?: string | null;
    expectedReviewContextPath?: string | null;
    expectedReviewContextSha256?: string | null;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    expectedScopeSha256?: string | null;
    expectedReviewScopeSha256?: string | null;
    expectedCodeScopeSha256?: string | null;
    expectedReviewTreeStateSha256?: string | null;
    expectedCoverageContractSha256?: string | null;
    expectedReviewContext?: Record<string, unknown> | null;
    requireAccepted?: boolean;
    preferSnapshot?: boolean;
    allowLegacyMissingExecutionBinding?: boolean;
}

export interface ReviewFindingsValidationReceiptCheckResult extends ReviewFindingsValidationArtifactCheckResult {
    reference: ReviewFindingsValidationReceiptReference | null;
}

function normalizeStatus(value: unknown): ReviewFindingsValidationStatus | null {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized === 'accepted' || normalized === 'rejected'
        ? normalized
        : null;
}

export function normalizeReviewFindingsValidationReceiptReference(
    value: unknown
): ReviewFindingsValidationReceiptReference | null {
    if (!isPlainRecord(value)) {
        return null;
    }
    const artifactPath = normalizeNonEmptyPath(value.artifact_path);
    const artifactSha256 = normalizeHash(value.artifact_sha256);
    const validationResultSha256 = normalizeHash(value.validation_result_sha256);
    const status = normalizeStatus(value.status);
    if (!artifactPath || !artifactSha256 || !validationResultSha256 || !status || typeof value.accepted !== 'boolean') {
        return null;
    }
    return {
        artifact_path: artifactPath,
        artifact_sha256: artifactSha256,
        snapshot_path: normalizeNonEmptyPath(value.snapshot_path),
        snapshot_sha256: normalizeHash(value.snapshot_sha256),
        status,
        accepted: value.accepted,
        validation_result_sha256: validationResultSha256,
        violation_count: Number.isInteger(value.violation_count) ? Number(value.violation_count) : -1
    };
}

/** A reused receipt keeps the execution binding of the review it reuses under its reused_from_ fields. */
function getReceiptExecutionBindingViolations(
    options: Pick<ReviewFindingsValidationReceiptCheckOptions, 'receipt' | 'allowLegacyMissingExecutionBinding'>,
    validationBindings: ReviewFindingsValidationBindings
): string[] {
    const { receipt } = options;
    const reusedExistingReview = receipt.reused_existing_review === true;
    const receiptField = (name: string): unknown => receipt[reusedExistingReview ? `reused_from_${name}` : name];
    const expectedExecution = {
        review_execution_mode: receiptField('review_execution_mode'),
        review_execution_contract_sha256: receiptField('review_execution_contract_sha256'),
        review_execution_full_scope_sha256: receiptField('review_execution_full_scope_sha256'),
        review_execution_complete_scope_lineage_sha256: receiptField('review_execution_complete_scope_lineage_sha256'),
        review_execution_finding_reconciliation_sha256: receiptField('review_execution_finding_reconciliation_sha256')
    };
    const validationExecutionDeclared = Object.prototype.hasOwnProperty.call(validationBindings, 'execution');
    const receiptExecutionDeclared = Object.values(expectedExecution).some((value) => (
        value != null && String(value).trim().length > 0
    ));
    const authenticatedLegacySchema3 = options.allowLegacyMissingExecutionBinding === true
        || (reusedExistingReview && Number(receipt.reused_from_review_context_schema_version) === 3);
    if (!validationExecutionDeclared && !receiptExecutionDeclared && authenticatedLegacySchema3) {
        return [];
    }
    return getReviewExecutionEvidenceBindingViolations({
        expectedEvidence: expectedExecution,
        evidence: isPlainRecord(validationBindings.execution) ? validationBindings.execution : null,
        evidenceLabel: 'review findings validation artifact execution binding',
        expectedEvidenceLabel: reusedExistingReview
            ? 'the authenticated historical review receipt execution binding'
            : 'the authenticated review receipt execution binding'
    });
}

function getReceiptReferenceViolations(
    reference: ReviewFindingsValidationReceiptReference,
    result: ReviewFindingsValidationResultCore
): string[] {
    const violations: string[] = [];
    if (reference.status !== result.status) {
        violations.push(
            `Review receipt review_findings_validation status mismatch: ` +
            `expected ${result.status}, found ${reference.status}.`
        );
    }
    if (reference.accepted !== result.accepted) {
        violations.push(
            `Review receipt review_findings_validation accepted mismatch: ` +
            `expected ${String(result.accepted)}, found ${String(reference.accepted)}.`
        );
    }
    if (
        reference.violation_count >= 0
        && reference.violation_count !== result.violations.length
    ) {
        violations.push(
            `Review receipt review_findings_validation violation_count mismatch: ` +
            `expected ${result.violations.length}, found ${reference.violation_count}.`
        );
    }
    return violations;
}

export function validateReviewFindingsValidationArtifactForReceipt(
    options: ReviewFindingsValidationReceiptCheckOptions
): ReviewFindingsValidationReceiptCheckResult {
    const reusedExistingReview = options.receipt.reused_existing_review === true;
    const reference = normalizeReviewFindingsValidationReceiptReference(options.receipt.review_findings_validation);
    const expectedArtifactPath = getReviewFindingsValidationArtifactPath(options.reviewArtifactPath);
    if (!reference) {
        return {
            valid: false,
            accepted: false,
            reference: null,
            artifact: null,
            artifact_sha256: null,
            violations: ['Review receipt is missing complete review_findings_validation evidence.']
        };
    }
    const violations: string[] = [];
    if (!hasSameBoundPath(reference.artifact_path, normalizePath(expectedArtifactPath))) {
        violations.push(
            `Review receipt review_findings_validation artifact_path mismatch: ` +
            `expected ${normalizePath(expectedArtifactPath)}, found ${reference.artifact_path}.`
        );
    }
    const artifactPathToRead = options.preferSnapshot && reference.snapshot_path
        ? reference.snapshot_path
        : reference.artifact_path;
    const artifactSha256ToRead = options.preferSnapshot && reference.snapshot_sha256
        ? reference.snapshot_sha256
        : reference.artifact_sha256;
    const result = validateReviewFindingsValidationArtifact({
        artifactPath: artifactPathToRead,
        expectedTaskId: options.expectedTaskId,
        expectedReviewType: options.expectedReviewType,
        expectedReviewOutputSha256: options.expectedReviewOutputSha256,
        expectedReviewArtifactPath: options.reviewArtifactPath,
        expectedReviewArtifactSha256: options.expectedReviewArtifactSha256,
        expectedReviewContextPath: options.expectedReviewContextPath,
        expectedReviewContextSha256: options.expectedReviewContextSha256,
        expectedPreflightPath: options.expectedPreflightPath,
        expectedPreflightSha256: options.expectedPreflightSha256,
        expectedScopeSha256: options.expectedScopeSha256,
        expectedReviewScopeSha256: options.expectedReviewScopeSha256,
        expectedCodeScopeSha256: options.expectedCodeScopeSha256,
        expectedReviewTreeStateSha256: options.expectedReviewTreeStateSha256,
        expectedCoverageContractSha256: options.expectedCoverageContractSha256,
        expectedReviewContext: reusedExistingReview ? null : options.expectedReviewContext,
        requireAccepted: options.requireAccepted,
        expectedArtifactSha256: artifactSha256ToRead,
        expectedValidationResultSha256: reference.validation_result_sha256
    });
    violations.push(...result.violations);
    if (result.artifact) {
        violations.push(...getReceiptExecutionBindingViolations(options, result.artifact.validation_result.bindings));
        violations.push(...getReceiptReferenceViolations(reference, result.artifact.validation_result));
    }
    return {
        ...result,
        reference,
        valid: violations.length === 0,
        violations
    };
}
