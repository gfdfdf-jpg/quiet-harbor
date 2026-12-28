import { REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE } from '../../../../core/orchestration-constants';
import { isPlainRecord } from '../../../../core/records';
import {
    assertReviewArtifactFileSha256,
    writeReviewArtifactsWithRollback
} from '../../../../gate-runtime/review-artifacts';
import { isTrivialReview } from '../../../../gates/completion/completion-verdict-findings';
import { readReviewedTreeDeltaBase } from '../../../../gates/review-remediation/reviewed-tree-delta-base';
import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import type { ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import {
    validateReviewFindingsContract,
    type JsonReviewFindingsArtifactValidation
} from '../../../../gates/review/review-findings-artifact-verdict';
import { validateReviewFindingsValidationArtifact } from '../../../../gates/review/review-findings-validation-artifact';
import { parseReviewReportJson } from '../../../../gates/review/review-report-json';
import { getReviewOutputTerminalCaseViolations } from '../../../../gates/review/validation-terminal';
import { normalizePath } from '../../../../gates/shared/helpers';
import {
    evaluateReviewFindingsReportDispositionsFromPreflight,
    type ReviewFindingsValidationEvidence
} from './review-findings-evidence';

export async function writeRejectedReviewFindingsValidationEvidence(
    evidence: ReviewFindingsValidationEvidence, recordsCorrection: boolean
): Promise<void> {
    // Without a correction event the previous accepted validation must remain at its recorded path.
    const preserveAccepted = !recordsCorrection && validateReviewFindingsValidationArtifact({
        artifactPath: evidence.artifactPath,
        expectedTaskId: evidence.payload.task_id,
        expectedReviewType: evidence.payload.review_type
    }).valid;
    const paths = preserveAccepted ? [evidence.snapshotPath] : [evidence.artifactPath, evidence.snapshotPath];
    await writeReviewArtifactsWithRollback(paths.map(artifactPath => ({
        artifactPath, contentType: 'json' as const, payload: evidence.payload
    })), async () => {
        for (const artifactPath of paths) {
            assertReviewArtifactFileSha256(artifactPath, evidence.artifactSha256, 'Review findings validation artifact');
        }
    });
}

export function validateFindingsOnlyReviewOutput(options: {
    reviewContent: string;
    taskId: string;
    reviewType: string;
    reviewContextSha256: string;
    reviewContext: Record<string, unknown>;
    reviewTreeStateSha256: string | null;
    coverageContract: ReviewCoverageContract | null | undefined;
    expectedReviewExecutionContract: ReviewRemediationReviewContract;
    repoRoot: string;
    evidenceSnapshotCommit?: string | null;
    preflight: Record<string, unknown>;
    artifactPath: string;
}): JsonReviewFindingsArtifactValidation {
    // Only the context-bound, hash-verified text is authoritative after a file changes.
    const snapshot = options.reviewTreeStateSha256 && Array.isArray(options.preflight.changed_files)
        ? readReviewedTreeDeltaBase({ repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType,
            reviewContext: options.reviewContext, reviewTreeStateSha256: options.reviewTreeStateSha256,
            changedFiles: options.preflight.changed_files }) : null;
    const reviewedText = new Map<string, string>();
    for (const entry of snapshot?.entries ?? []) {
        if (entry.status === 'text' && entry.line_hashes && entry.redacted_lines && !entry.redaction_applied)
            reviewedText.set(entry.path, entry.redacted_lines.join(''));
    }
    const validation = validateReviewFindingsContract({
        content: options.reviewContent,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        expectedReviewContextSha256: options.reviewContextSha256,
        expectedTreeStateSha256: options.reviewTreeStateSha256,
        coverageContract: options.coverageContract,
        expectedReviewExecutionContract: options.expectedReviewExecutionContract,
        repoRoot: options.repoRoot,
        reviewedText,
        evidenceSnapshotCommit: options.evidenceSnapshotCommit
    });
    if (!validation.detected) {
        const violations = ['review output must be a JSON object.'];
        try { parseReviewReportJson(options.reviewContent); }
        catch (error) { violations.push(`Invalid JSON: ${error instanceof Error ? error.message : String(error)}`); }
        return { ...validation, violations };
    }
    // The later gates read the recorded output's own content with these same checks; accept nothing they refuse.
    // Like required-reviews-check, the trivial-output check applies to a required review (skips are a later gate option).
    const required = isPlainRecord(options.preflight.required_reviews)
        && options.preflight.required_reviews[options.reviewType] === true;
    // An honest negative report already fails its review by its own blocking findings and is recorded as FAIL for
    // remediation. The gate refuses an open terminal case only in a report that would otherwise pass, so only that one is
    // refused here; a policy that cannot be read keeps the refusal.
    let failsByOwnFindings = false;
    if (validation.valid && validation.report) {
        try {
            failsByOwnFindings = evaluateReviewFindingsReportDispositionsFromPreflight(validation.report, options.preflight)
                .blocking_count > 0;
        } catch { failsByOwnFindings = false; }
    }
    const gateViolations = [
        ...(required && isTrivialReview(options.reviewContent) ? [`Review artifact '${normalizePath(options.artifactPath)}' is `
            + `trivial or obviously synthetic. ${REVIEW_TRIVIAL_OUTPUT_THRESHOLD_MESSAGE}`] : []),
        ...(validation.valid && !failsByOwnFindings ? getReviewOutputTerminalCaseViolations({ repoRoot: options.repoRoot,
            preflight: options.preflight, reviewType: options.reviewType, coverageContract: options.coverageContract,
            content: options.reviewContent }) : [])
    ];
    if (gateViolations.length === 0) return validation;
    return { ...validation, valid: false, report: null,
        violations: [...new Set([...validation.violations, ...gateViolations])] };
}
