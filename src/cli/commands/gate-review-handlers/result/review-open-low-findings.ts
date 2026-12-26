import * as fs from 'node:fs';
import * as path from 'node:path';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../../../core/review-follow-up-task-closure-policy';
import { markOpenLowReviewFindingsForRecheck, recordOpenLowReviewFindings } from '../../../../core/task-queue/task-queue-repository';
import { isPlainRecord } from '../../../../core/records';
import {
    type ReviewFindingsDispositionEvaluation
} from '../../../../gates/review/review-finding-disposition';
import { taskFilesChangedSinceReusedReview } from '../../../../gates/scope/domain-scope-fingerprints';

/**
 * A review follow-up task under the default finding policy passes a review with only low findings or residual risks; TASK.md links
 * them (Open LOW review findings). Any other result of the same review type clears that link. The receipt is already
 * persisted, so a TASK.md write failure only warns.
 */
export function recordFollowUpTaskOpenLowFindings(
    repoRoot: string,
    taskId: string,
    reviewType: string,
    result: Pick<ReviewFindingsDispositionEvaluation, 'blocking_count' | 'findings' | 'residual_risks'> | null | undefined,
    dispositionSnapshotPath: string,
    isCurrent?: () => boolean
): void {
    try {
        recordOpenLowReviewFindings(repoRoot, {
            taskId,
            reviewType,
            lowCount: result && result.blocking_count === 0 ? result.findings.low.count : 0,
            residualRiskCount: result && result.blocking_count === 0 ? result.residual_risks?.count : 0,
            dispositionArtifactPath: dispositionSnapshotPath,
            isCurrent
        });
    } catch (error: unknown) {
        console.log(`OpenLowReviewFindingsWarning: TASK.md was not updated: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/** A reused review of a follow-up task keeps its line; when task files changed after that review, the line asks for a recheck. */
export function markReusedFollowUpTaskOpenLowFindings(
    repoRoot: string, taskId: string, reviewType: string, receiptPath: string, preflight: Record<string, unknown>
): void {
    if (!isConfirmedReviewFollowUpTaskSnapshot(preflight.profile_policy_snapshot)) return;
    try {
        markOpenLowReviewFindingsForRecheck(repoRoot, taskId, reviewType, () => taskFilesChangedSinceReusedReview(
            JSON.parse(fs.readFileSync(receiptPath, 'utf8')) as Record<string, unknown>));
    } catch (error: unknown) {
        console.log(`OpenLowReviewFindingsWarning: TASK.md was not updated: ${error instanceof Error ? error.message : String(error)}`);
    }
}

/**
 * A TASK.md write that failed after a saved receipt (lock failure, crash) is repaired by the next result of any lane:
 * every other required lane of the same preflight cycle re-writes its line from its own fresh receipt and the
 * disposition snapshot that receipt binds. Reused, foreign or unreadable receipts are skipped. The receipt is re-read
 * inside the TASK.md transaction: a newer result of that lane saved meanwhile owns its line, so nothing is written.
 */
export function restoreFollowUpTaskOpenLowFindingsFromReceipts(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewArtifactPath: string;
    preflight: Record<string, unknown>;
    preflightSha256: string | null;
}): void {
    const preflightSha256 = String(options.preflightSha256 || '').toLowerCase();
    const requiredReviews = preflightSha256 && isPlainRecord(options.preflight.required_reviews) ? options.preflight.required_reviews : {};
    for (const [laneType, required] of Object.entries(requiredReviews)) {
        if (required !== true || laneType === options.reviewType) continue;
        const receiptPath = path.join(path.dirname(options.reviewArtifactPath), `${options.taskId}-${laneType}-receipt.json`);
        let receipt: Record<string, unknown>;
        let receiptText: string;
        try {
            if (!fs.existsSync(receiptPath)) continue;
            receiptText = fs.readFileSync(receiptPath, 'utf8');
            receipt = JSON.parse(receiptText) as Record<string, unknown>;
        } catch {
            continue;
        }
        const result = receipt.review_findings_disposition as ReviewFindingsDispositionEvaluation | undefined;
        const reference = isPlainRecord(receipt.review_findings_disposition_artifact) ? receipt.review_findings_disposition_artifact : {};
        const snapshotPath = typeof reference.snapshot_path === 'string' ? reference.snapshot_path : '';
        if (receipt.task_id !== options.taskId || receipt.review_type !== laneType
            || String(receipt.preflight_sha256 || '').toLowerCase() !== preflightSha256
            || receipt.reused_existing_review === true || !isPlainRecord(result) || !Number.isInteger(result.blocking_count)
            || !Number.isInteger(result.findings?.low?.count) || !snapshotPath
            || !fs.existsSync(path.resolve(options.repoRoot, snapshotPath))) continue;
        recordFollowUpTaskOpenLowFindings(options.repoRoot, options.taskId, laneType, result, snapshotPath, () => {
            try {
                return fs.readFileSync(receiptPath, 'utf8') === receiptText;
            } catch {
                return false;
            }
        });
    }
}
