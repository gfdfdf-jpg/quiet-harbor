import { isFullSuiteNotRequiredForDocsOnlyScope } from '../full-suite/full-suite-validation-results';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { resolveCompiledReviewDependencyGraphFromPreflight } from '../../core/review-dependency-graph';
import { getReviewFollowUpTaskClosurePolicySnapshotViolations } from '../../core/review-follow-up-task-closure-policy';
import { fileSha256, normalizePath } from '../shared/helpers';
import type { ReviewFindingsDispositionArtifact } from './review-findings-disposition-artifact';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import { authenticatedGroupedReuse } from './review-follow-up-grouped-admission';
import { normalizeText, readJsonFile, resolveInputPathInsideRepo } from './review-follow-up-input-files';
import { normalizeSha256, sha256JsonPayload } from './review-follow-up-obligations';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function deriveReceiptPath(params: {
    repoRoot: string;
    explicitReceiptPath?: string | null;
    validationArtifact: ReviewFindingsValidationArtifact | null;
    dispositionArtifactPath: string;
}): string | null {
    if (params.explicitReceiptPath) {
        return resolveInputPathInsideRepo(params.repoRoot, params.explicitReceiptPath, 'ReceiptPath');
    }
    const reviewArtifactPath = normalizeText(
        params.validationArtifact?.validation_result.bindings.output.review_artifact_path || ''
    );
    if (reviewArtifactPath && /\.md$/u.test(reviewArtifactPath)) {
        return resolveInputPathInsideRepo(params.repoRoot, reviewArtifactPath, 'ReviewArtifactPath')
            .replace(/\.md$/u, '-receipt.json');
    }
    if (/-findings-disposition\.json$/u.test(params.dispositionArtifactPath)) {
        return params.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-receipt.json');
    }
    return null;
}

function validateHashField(
    violations: string[],
    subject: string,
    actual: unknown,
    expected: string | null
): void {
    const normalizedActual = normalizeSha256(actual);
    if (!expected) {
        return;
    }
    if (normalizedActual !== expected) {
        violations.push(`${subject} mismatch: expected ${expected}, found ${normalizedActual || 'missing'}.`);
    }
}

function validatePathField(
    violations: string[],
    subject: string,
    actual: unknown,
    expectedPath: string
): void {
    const actualText = normalizeText(actual);
    if (!actualText) {
        violations.push(`${subject} is missing.`);
        return;
    }
    const normalizedActual = normalizePath(path.isAbsolute(actualText) ? path.resolve(actualText) : actualText);
    const normalizedExpected = normalizePath(expectedPath);
    if (normalizedActual !== normalizedExpected) {
        violations.push(`${subject} mismatch: expected ${normalizedExpected}, found ${normalizedActual}.`);
    }
}

function requireReceiptEvidence(
    violations: string[], receipt: Record<string, unknown>, field: string
): Record<string, unknown> | null {
    const evidence = receipt[field];
    if (isPlainRecord(evidence)) return evidence;
    violations.push(`Review receipt is missing ${field} evidence.`);
    return null;
}

export function validateReceiptEvidence(params: {
    receipt: Record<string, unknown> | null;
    receiptPath: string | null;
    taskId: string;
    reviewType: string;
    validationArtifactPath: string;
    validationArtifactSha256: string | null;
    validationResultSha256: string | null;
    dispositionArtifactPath: string;
    dispositionArtifactSha256: string | null;
    dispositionResultSha256: string | null;
}): { receiptSha256: string | null; violations: string[] } {
    const violations: string[] = [];
    const { receipt } = params;
    const receiptSha256 = params.receiptPath ? fileSha256(params.receiptPath) : null;
    if (!params.receiptPath || !receipt) {
        return {
            receiptSha256,
            violations: ['Review receipt is required to carry receipt hash evidence for materialized follow-up tasks.']
        };
    }
    if (normalizeText(receipt.task_id) !== params.taskId) {
        violations.push(`Review receipt task_id mismatch: expected ${params.taskId}, found ${normalizeText(receipt.task_id) || 'missing'}.`);
    }
    if (normalizeText(receipt.review_type) !== params.reviewType) {
        violations.push(`Review receipt review_type mismatch: expected ${params.reviewType}, found ${normalizeText(receipt.review_type) || 'missing'}.`);
    }
    const validation = requireReceiptEvidence(violations, receipt, 'review_findings_validation');
    if (validation) {
        validatePathField(violations, 'Review receipt review_findings_validation.artifact_path', validation.artifact_path, normalizePath(params.validationArtifactPath));
        validateHashField(violations, 'Review receipt review_findings_validation.artifact_sha256', validation.artifact_sha256, params.validationArtifactSha256);
        validateHashField(violations, 'Review receipt review_findings_validation.validation_result_sha256', validation.validation_result_sha256, params.validationResultSha256);
        if (validation.accepted !== true) {
            violations.push('Review receipt review_findings_validation.accepted must be true.');
        }
        if (validation.status !== 'accepted') {
            violations.push('Review receipt review_findings_validation.status must be accepted.');
        }
    }
    const disposition = requireReceiptEvidence(violations, receipt, 'review_findings_disposition_artifact');
    if (disposition) {
        validatePathField(violations, 'Review receipt review_findings_disposition_artifact.artifact_path', disposition.artifact_path, normalizePath(params.dispositionArtifactPath));
        validateHashField(violations, 'Review receipt review_findings_disposition_artifact.artifact_sha256', disposition.artifact_sha256, params.dispositionArtifactSha256);
        validateHashField(violations, 'Review receipt review_findings_disposition_artifact.disposition_result_sha256', disposition.disposition_result_sha256, params.dispositionResultSha256);
    }
    const embeddedDisposition = requireReceiptEvidence(violations, receipt, 'review_findings_disposition');
    if (embeddedDisposition) {
        validateHashField(
            violations,
            'Review receipt review_findings_disposition payload sha256',
            sha256RedactedJsonPayload(embeddedDisposition),
            params.dispositionResultSha256
        );
    }
    const contract = requireReceiptEvidence(violations, receipt, 'review_output_contract');
    if (contract) {
        validateHashField(violations, 'Review receipt review_output_contract.validation_artifact_sha256', contract.validation_artifact_sha256, params.validationArtifactSha256);
        validateHashField(violations, 'Review receipt review_output_contract.validation_result_sha256', contract.validation_result_sha256, params.validationResultSha256);
        validateHashField(violations, 'Review receipt review_output_contract.disposition_artifact_sha256', contract.disposition_artifact_sha256, params.dispositionArtifactSha256);
        validateHashField(violations, 'Review receipt review_output_contract.disposition_result_sha256', contract.disposition_result_sha256, params.dispositionResultSha256);
    }
    return { receiptSha256, violations };
}

export function validateDispositionClosurePolicyBinding(
    disposition: ReviewFindingsDispositionArtifact,
    currentClosurePolicy: FollowUpMaterializationContext['review_follow_up_task_closure_policy']
): string[] {
    const policy = disposition.policy as unknown as Record<string, unknown>;
    const dispositionClosurePolicy = policy.review_follow_up_task_closure_policy;
    if (dispositionClosurePolicy === undefined) {
        return currentClosurePolicy.eligible || currentClosurePolicy.configured
            ? [
                'Review findings disposition artifact is missing the frozen follow-up task closure-policy binding.'
            ]
            : [];
    }
    const violations = getReviewFollowUpTaskClosurePolicySnapshotViolations(dispositionClosurePolicy);
    if (violations.length > 0) {
        return violations.map((violation) => (
            `Review findings disposition closure-policy binding ${violation}`
        ));
    }
    if (sha256JsonPayload(dispositionClosurePolicy) !== sha256JsonPayload(currentClosurePolicy)) {
        return [
            'Review findings disposition closure-policy snapshot does not match the frozen current preflight snapshot.'
        ];
    }
    return [];
}

/** Null means the context could not be read; the reason is already in violations. */
function readBoundReviewContext(params: {
    repoRoot: string;
    reviewsRoot: string;
    contextPathText: string;
    expectedContextSha256: string;
    receiptContextSha256: unknown;
}, violations: string[]): Record<string, unknown> | null {
    let contextPath: string;
    try {
        contextPath = resolveInputPathInsideRepo(params.repoRoot, params.contextPathText, 'ReviewContextPath');
    } catch (error: unknown) {
        violations.push(errorMessage(error));
        return null;
    }
    const normalizedReviewsRoot = `${normalizePath(path.resolve(params.reviewsRoot)).replace(/\/$/u, '')}/`;
    if (!normalizePath(contextPath).startsWith(normalizedReviewsRoot)) {
        violations.push(`ReviewContextPath must stay inside the reviews root: ${normalizedReviewsRoot}`);
        return null;
    }
    const contextRead = readJsonFile(contextPath, 'Review context artifact');
    violations.push(...contextRead.violations);
    validateHashField(
        violations,
        'Review context artifact sha256',
        fileSha256(contextPath),
        params.expectedContextSha256
    );
    validateHashField(
        violations,
        'Review receipt review_context_sha256',
        params.receiptContextSha256,
        params.expectedContextSha256
    );
    return contextRead.value;
}

/** Task-test evidence belongs in the review context only when the full suite runs before this review. */
function reviewRequiresTaskTests(
    preflight: Record<string, unknown>, reviewType: string, violations: string[]
): boolean {
    try {
        const graph = resolveCompiledReviewDependencyGraphFromPreflight(preflight);
        if (isFullSuiteNotRequiredForDocsOnlyScope(preflight)) return false;
        return !graph || (graph.full_suite_barrier.enabled === true
            && graph.full_suite_barrier.before_review_ids.includes(reviewType));
    } catch (error: unknown) {
        violations.push(
            `Grouped follow-up source task-test policy binding is invalid: ${errorMessage(error)}`
        );
        return false;
    }
}

function validateTaskTestCycle(
    context: Record<string, unknown>, expectedPreflightSha256: string, expectedCompileTimestamp: string, violations: string[]
): void {
    const fullSuite = isPlainRecord(context.full_suite_validation) ? context.full_suite_validation : null;
    const cycleBinding = isPlainRecord(fullSuite?.cycle_binding) ? fullSuite.cycle_binding : null;
    if (!fullSuite || fullSuite.cycle_binding_valid !== true || fullSuite.matches_current_preflight !== true
        || fullSuite.matches_current_compile_gate !== true) {
        violations.push('Review context task-test evidence is not valid for the current preflight and compile cycle.');
    }
    validateHashField(
        violations,
        'Review context task-test preflight_sha256',
        cycleBinding?.preflight_sha256,
        expectedPreflightSha256
    );
    const contextCompileTimestamp = normalizeText(
        fullSuite?.compile_gate_timestamp_utc || cycleBinding?.compile_gate_timestamp
    );
    if (contextCompileTimestamp !== expectedCompileTimestamp) {
        violations.push(
            `Review context compile gate timestamp mismatch: expected ${expectedCompileTimestamp}, ` +
            `found ${contextCompileTimestamp || 'missing'}.`
        );
    }
}

export function validateGroupedSourceCycleEvidence(params: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    materializationContext: FollowUpMaterializationContext;
    validationArtifact: ReviewFindingsValidationArtifact;
    receipt: Record<string, unknown> | null;
    receiptPath: string | null;
}): string[] {
    const { repoRoot, reviewsRoot, taskId, reviewType, materializationContext, receipt } = params;
    if (materializationContext.mode !== 'grouped_by_parent') {
        return [];
    }
    const violations: string[] = [];
    const expectedPreflightSha256 = materializationContext.preflight_sha256;
    const expectedCompileTimestamp = materializationContext.compile_gate_timestamp;
    if (!expectedPreflightSha256 || !expectedCompileTimestamp) {
        return ['Grouped follow-up source evidence cannot be bound because the current materialization cycle is incomplete.'];
    }

    const reused = receipt?.reused_existing_review === true && params.receiptPath
        ? authenticatedGroupedReuse({
            repoRoot, reviewsRoot, taskId, reviewType, context: materializationContext, receiptPath: params.receiptPath
        })
        : null;
    if (reused && !reused.evidence) return reused.diagnostics;
    const { bindings } = params.validationArtifact.validation_result;
    if (!reused) {
        validateHashField(
            violations,
            'Review findings validation preflight_sha256',
            bindings.scope.preflight_sha256,
            expectedPreflightSha256
        );
    }
    validateHashField(violations, 'Review receipt preflight_sha256', receipt?.preflight_sha256, expectedPreflightSha256);

    const contextPathText = reused?.evidence?.reviewContextPath || normalizeText(bindings.context.review_context_path);
    const expectedContextSha256 = reused?.evidence
        ? fileSha256(reused.evidence.reviewContextPath)
        : normalizeSha256(bindings.context.review_context_sha256);
    if (!contextPathText || !expectedContextSha256) {
        violations.push('Grouped follow-up source validation is missing its review context path or sha256 binding.');
        return violations;
    }
    const context = readBoundReviewContext({
        repoRoot, reviewsRoot, contextPathText, expectedContextSha256, receiptContextSha256: receipt?.review_context_sha256
    }, violations);
    if (!context) {
        return violations;
    }
    if (normalizeText(context.task_id) !== taskId) {
        violations.push('Review context task_id does not match the grouped follow-up parent task.');
    }
    if (normalizeText(context.review_type) !== reviewType) {
        violations.push('Review context review_type does not match the grouped follow-up source lane.');
    }
    const preflightRead = readJsonFile(path.join(reviewsRoot, `${taskId}-preflight.json`), 'Preflight artifact');
    violations.push(...preflightRead.violations);
    if (preflightRead.value && reviewRequiresTaskTests(preflightRead.value, reviewType, violations)) {
        validateTaskTestCycle(context, expectedPreflightSha256, expectedCompileTimestamp, violations);
    }
    return violations;
}
