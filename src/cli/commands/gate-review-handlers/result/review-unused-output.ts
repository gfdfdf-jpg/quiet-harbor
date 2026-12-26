import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { fileSha256 } from '../../../../gate-runtime/hash';
import type { ReviewRemediationReviewContract } from '../../../../gates/review-remediation/review-remediation-review-contract';
import { resolveReviewCoverageEvidenceSnapshotCommit, type ReviewCoverageContract } from '../../../../gates/review/review-coverage-ledger';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getReviewTreeStateSha256FromContext } from '../../gate-flows/review-context/review-context-flow-json';
import { evaluateReviewFindingsReportDispositionsFromPreflight } from './review-findings-evidence';
import { validateFindingsOnlyReviewOutput } from './review-findings-output-validation';

export interface UnusedReviewOutput {
    unused_review_output_sha256?: string | null;
    unused_review_output_status?: 'valid_report' | 'unusable' | 'unreadable';
    /** Findings disposition of a valid report, so a repeated review cannot hide an adverse one. */
    unused_review_output_verdict?: string;
    unused_review_output_blocking_count?: number;
}

function evaluateReport(content: string, lane: {
    repoRoot: string; taskId: string; reviewType: string; contextPath: string; preflightPath: string;
}): { verdict: string; blocking_count: number } | null {
    try {
        const preflight = JSON.parse(fs.readFileSync(lane.preflightPath, 'utf8')) as Record<string, unknown>;
        const context = JSON.parse(fs.readFileSync(lane.contextPath, 'utf8')) as Record<string, unknown>;
        const validation = validateFindingsOnlyReviewOutput({
            reviewContent: content, taskId: lane.taskId, reviewType: lane.reviewType, repoRoot: lane.repoRoot, preflight,
            reviewContextSha256: fileSha256(lane.contextPath) || '',
            reviewTreeStateSha256: getReviewTreeStateSha256FromContext(context),
            coverageContract: context.coverage_contract as ReviewCoverageContract | null | undefined,
            reviewContext: context,
            expectedReviewExecutionContract: context.review_execution as ReviewRemediationReviewContract,
            evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(preflight),
            artifactPath: lane.contextPath
        });
        return validation.detected && validation.valid && validation.report
            ? evaluateReviewFindingsReportDispositionsFromPreflight(validation.report, preflight) : null;
    } catch { return null; }
}

/** What a failed launch left at its output path. It is never a review, and reading it must not block recording the failure. */
export function describeUnusedReviewOutput(outputPath: string, lane: Parameters<typeof evaluateReport>[1]): UnusedReviewOutput {
    if (!outputPath) return {};
    try {
        const output = gateHelpers.resolvePathInsideRepo(outputPath, lane.repoRoot, { allowMissing: true, enforceInside: true });
        if (!output || !fs.existsSync(output)) return {};
        const bytes = fs.readFileSync(output);
        const report = evaluateReport(bytes.toString('utf8'), lane);
        return {
            unused_review_output_sha256: createHash('sha256').update(bytes).digest('hex'),
            unused_review_output_status: report ? 'valid_report' : 'unusable',
            ...(report ? { unused_review_output_verdict: report.verdict, unused_review_output_blocking_count: report.blocking_count } : {})
        };
    } catch {
        return { unused_review_output_sha256: null, unused_review_output_status: 'unreadable' };
    }
}
