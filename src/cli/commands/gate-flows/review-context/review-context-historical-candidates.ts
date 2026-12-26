import * as fs from 'node:fs';
import * as path from 'node:path';

import { findLostReviewGateEvidence } from '../../../../gates/review/review-artifact-recovery';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import {
    describeHistoricalReviewRecordedSource,
    normalizeReceiptSha256,
    type HistoricalReviewReuseCandidate
} from '../../../../gates/review-reuse/review-reuse-validation';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { findLatestTimelineSequence } from '../../../../gates/required-reviews/required-reviews-check-dependencies';
import { isRecord, normalizeLowerText } from './review-context-flow-json';

/** Whether recorded evidence of this review was lost and no fresh review has replaced it since. */
export function isRecordedReviewEvidenceLost(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    reviewType: string
): boolean {
    const latestLostEvidenceSequence = findLatestTimelineSequence(timelineEvents, entry => (
        entry.event_type === 'REVIEW_GATE_FAILED'
        && Array.isArray(entry.details?.violations)
        && findLostReviewGateEvidence(entry.details.violations.filter((value): value is string => typeof value === 'string')) !== null
    ) || (
        // A coherent restart names the reviews whose recorded receipt or report it found lost.
        entry.event_type === 'COHERENT_CYCLE_RESTARTED'
        && Array.isArray(entry.details?.lost_review_evidence_types)
        && entry.details.lost_review_evidence_types.some((value: unknown) => normalizeLowerText(value) === reviewType)
    ));
    return latestLostEvidenceSequence != null && !timelineEvents.some(entry =>
        entry.sequence > latestLostEvidenceSequence
        && entry.event_type === 'REVIEW_RECORDED'
        && normalizeLowerText(entry.details?.review_type ?? entry.details?.reviewType) === reviewType
        && entry.details?.reused_existing_review !== true);
}

/** Whether this review was already routed or recorded afresh after the current compile pass. */
export function hasFreshCurrentCycleReviewEvidence(
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    reviewType: string,
    latestCompilePassSequence: number
): boolean {
    return timelineEvents.some((entry) => {
        if (
            entry.sequence <= latestCompilePassSequence
            || (
                entry.event_type !== 'REVIEWER_DELEGATION_ROUTED'
                && entry.event_type !== 'REVIEW_RECORDED'
            )
            || String(entry.details?.review_type || entry.details?.reviewType || '').trim().toLowerCase() !== reviewType
        ) {
            return false;
        }
        return entry.event_type === 'REVIEWER_DELEGATION_ROUTED'
            || entry.details?.reused_existing_review !== true;
    });
}

function resolveHistoricalArtifactPath(repoRoot: string, rawPath: unknown, fallbackPath: string): string {
    const text = String(rawPath || '').trim();
    if (!text) {
        return fallbackPath;
    }
    return path.isAbsolute(text) ? text : path.resolve(repoRoot, text);
}

export function collectHistoricalReviewReuseCandidates(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    receiptPath: string;
    artifactPath: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
}): { candidates: HistoricalReviewReuseCandidate[]; latestReceiptReadFailure: string | null } {
    const candidates: HistoricalReviewReuseCandidate[] = [];
    let latestReceiptReadFailure: string | null = null;
    if (fs.existsSync(options.receiptPath) && fs.statSync(options.receiptPath).isFile()) {
        try {
            candidates.push({
                telemetryReceiptPath: options.receiptPath,
                sourceReceiptPath: options.receiptPath,
                sourceReceiptSha256: String(gateHelpers.fileSha256(options.receiptPath) || '').trim().toLowerCase() || null,
                sourceArtifactPath: options.artifactPath,
                sourceKind: 'latest_receipt',
                sourceEvent: null,
                sourceDescription: `latest mutable receipt ${gateHelpers.normalizePath(options.receiptPath)}`
            });
        } catch {
            latestReceiptReadFailure = 'latest mutable receipt is not valid JSON';
        }
    } else {
        latestReceiptReadFailure = 'no prior review receipt exists for this review type';
    }

    for (let index = options.timelineEvents.length - 1; index >= 0; index -= 1) {
        const event = options.timelineEvents[index];
        if (
            event.sequence >= options.latestCompilePassSequence
            || event.event_type !== 'REVIEW_RECORDED'
            || !isRecord(event.details)
        ) {
            continue;
        }
        const details = event.details;
        if (
            normalizeLowerText(details.review_type ?? details.reviewType) !== normalizeLowerText(options.reviewType)
            || (String(details.task_id ?? details.taskId ?? '').trim()
                && String(details.task_id ?? details.taskId).trim() !== options.taskId)
        ) {
            continue;
        }
        candidates.push({
            telemetryReceiptPath: resolveHistoricalArtifactPath(
                options.repoRoot,
                details.receipt_path ?? details.receiptPath,
                options.receiptPath
            ),
            sourceReceiptPath: resolveHistoricalArtifactPath(
                options.repoRoot,
                details.receipt_snapshot_path ?? details.receiptSnapshotPath,
                ''
            ),
            sourceReceiptSha256: normalizeReceiptSha256(
                details.receipt_snapshot_sha256 ?? details.receiptSnapshotSha256
            ),
            sourceArtifactPath: resolveHistoricalArtifactPath(
                options.repoRoot,
                details.review_artifact_snapshot_path ?? details.reviewArtifactSnapshotPath,
                options.artifactPath
            ),
            sourceKind: 'historical_review_recorded',
            sourceEvent: event,
            sourceDescription: describeHistoricalReviewRecordedSource(event)
        });
    }

    return { candidates, latestReceiptReadFailure };
}
