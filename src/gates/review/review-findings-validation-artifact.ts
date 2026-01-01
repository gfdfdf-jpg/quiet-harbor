import { missingFocusedValidationTargets } from './missing-focused-validation-marker';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { readReviewArtifactJsonFile } from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import type { ReviewCoverageContract } from './review-coverage-ledger';
import type { JsonReviewFindingsArtifactValidation } from './review-findings-artifact-verdict';
import {
    resolveReviewContextExecutionEvidenceBindings,
    type ReviewExecutionEvidenceBindings
} from './review-evidence-contract';
import { normalizeHash } from './review-findings-validation-check';
import {
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE,
    type ReviewFindingsValidationArtifact,
    type ReviewFindingsValidationBindings,
    type ReviewFindingsValidationResultCore
} from './review-findings-validation-contract';
import { buildNormalizedInventory, collectEvidenceDiagnostics } from './review-findings-validation-inventory';

export * from './review-findings-validation-contract';
export {
    validateReviewFindingsValidationArtifact,
    type ReviewFindingsValidationArtifactCheckOptions,
    type ReviewFindingsValidationArtifactCheckResult
} from './review-findings-validation-check';
export {
    normalizeReviewFindingsValidationReceiptReference,
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationReceiptCheckOptions,
    type ReviewFindingsValidationReceiptCheckResult,
    type ReviewFindingsValidationReceiptReference
} from './review-findings-validation-receipt';

export interface BuildReviewFindingsValidationArtifactOptions {
    taskId: string;
    reviewType: string;
    validation: JsonReviewFindingsArtifactValidation;
    reviewOutputSha256?: string | null;
    reviewArtifactPath?: string | null;
    reviewArtifactSha256?: string | null;
    reviewContextPath?: string | null;
    reviewContextSha256?: string | null;
    preflightPath?: string | null;
    preflightSha256?: string | null;
    scopeSha256?: string | null;
    reviewScopeSha256?: string | null;
    codeScopeSha256?: string | null;
    reviewTreeStateSha256?: string | null;
    coverageContract?: ReviewCoverageContract | null;
}

function buildValidationViolations(validation: JsonReviewFindingsArtifactValidation): string[] {
    const violations = [...validation.violations];
    if (!validation.detected && violations.length === 0) {
        violations.push('review output must be a JSON object.');
    }
    if (validation.detected && validation.valid === false && violations.length === 0) {
        violations.push('findings JSON report failed validation without a specific validator violation.');
    }
    return violations;
}

function buildBindings(options: BuildReviewFindingsValidationArtifactOptions): ReviewFindingsValidationBindings {
    let execution: ReviewExecutionEvidenceBindings | null = null;
    if (options.reviewContextPath) {
        try {
            const reviewContext = readReviewArtifactJsonFile(options.reviewContextPath);
            if (isPlainRecord(reviewContext)) {
                execution = resolveReviewContextExecutionEvidenceBindings(reviewContext).bindings;
            }
        } catch {
            execution = null;
        }
    }
    return {
        input: {
            review_output_sha256: normalizeHash(options.reviewOutputSha256)
        },
        output: {
            review_artifact_path: options.reviewArtifactPath ? normalizePath(options.reviewArtifactPath) : null,
            review_artifact_sha256: normalizeHash(options.reviewArtifactSha256)
        },
        context: {
            review_context_path: options.reviewContextPath ? normalizePath(options.reviewContextPath) : null,
            review_context_sha256: normalizeHash(options.reviewContextSha256)
        },
        scope: {
            preflight_path: options.preflightPath ? normalizePath(options.preflightPath) : null,
            preflight_sha256: normalizeHash(options.preflightSha256),
            scope_sha256: normalizeHash(options.scopeSha256),
            review_scope_sha256: normalizeHash(options.reviewScopeSha256),
            code_scope_sha256: normalizeHash(options.codeScopeSha256)
        },
        tree: {
            review_tree_state_sha256: normalizeHash(options.reviewTreeStateSha256)
        },
        coverage_contract_sha256: normalizeHash(options.coverageContract?.contract_sha256),
        ...(execution ? { execution } : {})
    };
}

export function buildReviewFindingsValidationArtifact(
    options: BuildReviewFindingsValidationArtifactOptions
): ReviewFindingsValidationArtifact {
    const accepted = options.validation.valid && options.validation.report !== null;
    const violations = buildValidationViolations(options.validation);
    const validationResult: ReviewFindingsValidationResultCore = {
        status: accepted ? 'accepted' : 'rejected',
        accepted,
        detected: options.validation.detected,
        violations,
        coverage_status: options.validation.coverage_validation,
        normalized_inventory: buildNormalizedInventory(options.validation.report),
        evidence_diagnostics: collectEvidenceDiagnostics(options.validation.report),
        bindings: buildBindings(options)
    };
    return {
        schema_version: REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION,
        artifact_type: REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE,
        task_id: options.taskId,
        review_type: options.reviewType,
        validation_result: validationResult,
        validation_result_sha256: sha256RedactedJsonPayload(validationResult)
    };
}

export function reviewFindingsValidationArtifactHasActiveFindings(
    artifact: ReviewFindingsValidationArtifact | null
): boolean {
    if (!artifact?.validation_result.accepted) {
        return false;
    }
    const inventory = artifact.validation_result.normalized_inventory;
    return inventory.finding_count > 0 || inventory.residual_risk_count > 0;
}

export function findReviewFindingsValidationMissingFocusedValidationTestPaths(
    artifact: ReviewFindingsValidationArtifact | null
): string[] {
    if (!artifact?.validation_result.accepted) {
        return [];
    }
    const findings = [
        ...artifact.validation_result.normalized_inventory.findings_by_severity.critical,
        ...artifact.validation_result.normalized_inventory.findings_by_severity.high,
        ...artifact.validation_result.normalized_inventory.findings_by_severity.medium,
        ...artifact.validation_result.normalized_inventory.findings_by_severity.low
    ];
    return [...new Set(findings
        .flatMap(finding => [finding.title, finding.description].flatMap(missingFocusedValidationTargets)))]
        .sort();
}
