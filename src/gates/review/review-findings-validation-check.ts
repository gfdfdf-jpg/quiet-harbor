import { invocationFileExists } from '../../core/invocation-file-observation';
import { hasSameBoundPath } from '../../core/paths';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import {
    readReviewArtifactFileSha256,
    readReviewArtifactJsonFile
} from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import { getReviewExecutionEvidenceContractViolations } from './review-evidence-contract';
import {
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE,
    type ReviewFindingsValidationArtifact,
    type ReviewFindingsValidationBindings
} from './review-findings-validation-contract';

export interface ReviewFindingsValidationArtifactCheckOptions {
    artifactPath: string;
    expectedTaskId: string;
    expectedReviewType: string;
    expectedReviewOutputSha256?: string | null;
    expectedReviewArtifactPath?: string | null;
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
    expectedArtifactSha256?: string | null;
    expectedValidationResultSha256?: string | null;
}

export interface ReviewFindingsValidationArtifactCheckResult {
    valid: boolean;
    accepted: boolean;
    artifact: ReviewFindingsValidationArtifact | null;
    artifact_sha256: string | null;
    violations: string[];
}

export function normalizeHash(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

export function normalizeNonEmptyPath(value: unknown): string | null {
    const normalized = normalizePath(String(value || '').trim());
    return normalized || null;
}

function parseValidationArtifact(value: unknown): ReviewFindingsValidationArtifact | null {
    if (!isPlainRecord(value)) {
        return null;
    }
    const record = value;
    if (
        record.schema_version !== REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION
        || record.artifact_type !== REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE
        || !record.validation_result
        || typeof record.validation_result !== 'object'
        || Array.isArray(record.validation_result)
        || typeof record.validation_result_sha256 !== 'string'
    ) {
        return null;
    }
    return record as unknown as ReviewFindingsValidationArtifact;
}

function validationArtifactHasRequiredShape(artifact: ReviewFindingsValidationArtifact): boolean {
    const result = artifact.validation_result;
    return isPlainRecord(result)
        && (result.status === 'accepted' || result.status === 'rejected')
        && typeof result.accepted === 'boolean'
        && typeof result.detected === 'boolean'
        && Array.isArray(result.violations)
        && isPlainRecord(result.normalized_inventory)
        && isPlainRecord(result.evidence_diagnostics)
        && isPlainRecord(result.bindings)
        && isPlainRecord(result.bindings.input)
        && isPlainRecord(result.bindings.output)
        && isPlainRecord(result.bindings.context)
        && isPlainRecord(result.bindings.scope)
        && isPlainRecord(result.bindings.tree)
        && (result.bindings.execution == null || isPlainRecord(result.bindings.execution));
}

function assertExpectedValue(
    violations: string[],
    subject: string,
    actual: string | null,
    expected: string | null | undefined
): void {
    const normalizedExpected = normalizeHash(expected);
    if (!normalizedExpected) {
        return;
    }
    if (actual !== normalizedExpected) {
        violations.push(`${subject} mismatch: expected ${normalizedExpected}, found ${actual || 'missing'}.`);
    }
}

function assertExpectedPath(
    violations: string[],
    subject: string,
    actual: string | null,
    expected: string | null | undefined
): void {
    const normalizedExpected = normalizeNonEmptyPath(expected);
    if (!normalizedExpected) {
        return;
    }
    const normalizedActual = normalizeNonEmptyPath(actual);
    if (!hasSameBoundPath(normalizedActual, normalizedExpected)) {
        violations.push(`${subject} mismatch: expected ${normalizedExpected}, found ${normalizedActual || 'missing'}.`);
    }
}

function getIdentityViolations(
    artifact: ReviewFindingsValidationArtifact,
    artifactPath: string,
    options: ReviewFindingsValidationArtifactCheckOptions
): string[] {
    const violations: string[] = [];
    if (artifact.task_id !== options.expectedTaskId) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' task_id mismatch: ` +
            `expected ${options.expectedTaskId}, found ${artifact.task_id || 'missing'}.`
        );
    }
    if (artifact.review_type !== options.expectedReviewType) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' review_type mismatch: ` +
            `expected ${options.expectedReviewType}, found ${artifact.review_type || 'missing'}.`
        );
    }
    const actualValidationResultSha256 = sha256RedactedJsonPayload(artifact.validation_result);
    if (artifact.validation_result_sha256 !== actualValidationResultSha256) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' validation_result_sha256 mismatch: ` +
            `expected ${actualValidationResultSha256}, found ${artifact.validation_result_sha256 || 'missing'}.`
        );
    }
    if (
        normalizeHash(options.expectedValidationResultSha256)
        && artifact.validation_result_sha256 !== normalizeHash(options.expectedValidationResultSha256)
    ) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' receipt validation_result_sha256 mismatch: ` +
            `expected ${normalizeHash(options.expectedValidationResultSha256)}, found ${artifact.validation_result_sha256 || 'missing'}.`
        );
    }
    return violations;
}

function getBindingViolations(
    bindings: ReviewFindingsValidationBindings,
    options: ReviewFindingsValidationArtifactCheckOptions
): string[] {
    const violations: string[] = [];
    assertExpectedValue(violations, 'review_output_sha256', bindings.input.review_output_sha256, options.expectedReviewOutputSha256);
    assertExpectedPath(violations, 'review_artifact_path', bindings.output.review_artifact_path, options.expectedReviewArtifactPath);
    assertExpectedValue(violations, 'review_artifact_sha256', bindings.output.review_artifact_sha256, options.expectedReviewArtifactSha256);
    assertExpectedPath(violations, 'review_context_path', bindings.context.review_context_path, options.expectedReviewContextPath);
    assertExpectedValue(violations, 'review_context_sha256', bindings.context.review_context_sha256, options.expectedReviewContextSha256);
    assertExpectedPath(violations, 'preflight_path', bindings.scope.preflight_path, options.expectedPreflightPath);
    assertExpectedValue(violations, 'preflight_sha256', bindings.scope.preflight_sha256, options.expectedPreflightSha256);
    assertExpectedValue(violations, 'scope_sha256', bindings.scope.scope_sha256, options.expectedScopeSha256);
    assertExpectedValue(violations, 'review_scope_sha256', bindings.scope.review_scope_sha256, options.expectedReviewScopeSha256);
    assertExpectedValue(violations, 'code_scope_sha256', bindings.scope.code_scope_sha256, options.expectedCodeScopeSha256);
    assertExpectedValue(violations, 'review_tree_state_sha256', bindings.tree.review_tree_state_sha256, options.expectedReviewTreeStateSha256);
    assertExpectedValue(violations, 'coverage_contract_sha256', bindings.coverage_contract_sha256, options.expectedCoverageContractSha256);
    return violations;
}

function unusableArtifact(artifactSha256: string | null, violations: string[]): ReviewFindingsValidationArtifactCheckResult {
    return { valid: false, accepted: false, artifact: null, artifact_sha256: artifactSha256, violations };
}

export function validateReviewFindingsValidationArtifact(
    options: ReviewFindingsValidationArtifactCheckOptions
): ReviewFindingsValidationArtifactCheckResult {
    const artifactPath = normalizePath(options.artifactPath);
    if (!invocationFileExists(artifactPath)) {
        return unusableArtifact(null, [`Review findings validation artifact '${artifactPath}' is missing.`]);
    }
    const artifactSha256 = readReviewArtifactFileSha256(artifactPath);
    const violations: string[] = [];
    if (normalizeHash(options.expectedArtifactSha256) && artifactSha256 !== normalizeHash(options.expectedArtifactSha256)) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' sha256 mismatch: ` +
            `expected ${normalizeHash(options.expectedArtifactSha256)}, found ${artifactSha256}.`
        );
    }
    let parsed: unknown;
    try {
        parsed = readReviewArtifactJsonFile(artifactPath);
    } catch {
        return unusableArtifact(artifactSha256,
            [...violations, `Review findings validation artifact '${artifactPath}' is not valid JSON.`]);
    }
    const artifact = parseValidationArtifact(parsed);
    if (!artifact || !validationArtifactHasRequiredShape(artifact)) {
        return unusableArtifact(artifactSha256,
            [...violations, `Review findings validation artifact '${artifactPath}' has invalid shape.`]);
    }
    const bindings = artifact.validation_result.bindings;
    violations.push(...getIdentityViolations(artifact, artifactPath, options));
    violations.push(...getBindingViolations(bindings, options));
    violations.push(...getReviewExecutionEvidenceContractViolations({
        reviewContext: options.expectedReviewContext ?? null,
        evidence: isPlainRecord(bindings.execution) ? bindings.execution : null,
        evidenceLabel: 'review findings validation artifact execution binding'
    }));
    if (options.requireAccepted !== false && !artifact.validation_result.accepted) {
        violations.push(
            `Review findings validation artifact '${artifactPath}' is rejected: ` +
            artifact.validation_result.violations.join(' ')
        );
    }
    return {
        valid: violations.length === 0,
        accepted: artifact.validation_result.accepted,
        artifact,
        artifact_sha256: artifactSha256,
        violations
    };
}
