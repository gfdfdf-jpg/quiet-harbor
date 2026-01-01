import * as fs from 'node:fs';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import {
    readReviewArtifactFileSnapshot,
    readReviewArtifactJsonFile,
    readReviewArtifactTextFile
} from '../../gate-runtime/review-artifacts';
import * as gateHelpers from '../shared/helpers';
import type { ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import {
    validateHistoricalReviewRecordedReceiptSnapshot,
    validateHistoricalReviewRecordedReviewArtifactPath
} from './review-reuse-telemetry';

export interface HistoricalReviewReuseCandidate {
    telemetryReceiptPath: string;
    sourceReceiptPath: string;
    sourceReceiptSha256: string | null;
    sourceArtifactPath: string;
    sourceKind: 'latest_receipt' | 'historical_review_recorded';
    sourceEvent: ReviewDependencyTimelineEvent | null;
    sourceDescription: string;
}

export function normalizeReceiptSha256(value: unknown): string | null {
    const text = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(text) ? text : null;
}

export function describeHistoricalReviewRecordedSource(event: ReviewDependencyTimelineEvent): string {
    const taskSequence = event.integrity?.task_sequence;
    const eventSha256 = String(event.integrity?.event_sha256 || '').trim().toLowerCase();
    return [
        'historical REVIEW_RECORDED',
        `seq=${event.sequence}`,
        Number.isInteger(taskSequence) ? `task_sequence=${taskSequence}` : null,
        eventSha256 ? `event_sha256=${eventSha256}` : null
    ].filter(Boolean).join(' ');
}

function normalizeLowerText(value: unknown): string {
    return String(value || '').trim().toLowerCase();
}

export function readVerifiedCandidateReceipt(
    sourceKind: HistoricalReviewReuseCandidate['sourceKind'],
    sourceEvent: ReviewDependencyTimelineEvent,
    repoRoot: string,
    taskId: string,
    reviewType: string
): {
    receipt: ReviewReceipt | null;
    receiptPath: string | null;
    receiptSha256: string | null;
    reason: string | null;
} {
    if (!isPlainRecord(sourceEvent.details)) {
        return {
            receipt: null,
            receiptPath: null,
            receiptSha256: null,
            reason: 'historical REVIEW_RECORDED telemetry is missing receipt details'
        };
    }
    const snapshotValidation = validateHistoricalReviewRecordedReceiptSnapshot(sourceEvent.details, repoRoot, { taskId, reviewType });
    if (!snapshotValidation.valid) {
        return {
            receipt: null,
            receiptPath: null,
            receiptSha256: null,
            reason: snapshotValidation.message
        };
    }
    const receiptPath = snapshotValidation.resolvedPath;
    try {
        const receipt = readReviewArtifactJsonFile(receiptPath) as ReviewReceipt;
        const fileSnapshot = readReviewArtifactFileSnapshot(receiptPath);
        return {
            receipt,
            receiptPath,
            receiptSha256: String(
                (fileSnapshot.active
                    ? (fileSnapshot.valid ? fileSnapshot.sha256 : null)
                    : gateHelpers.fileSha256(receiptPath)) || ''
            ).trim().toLowerCase() || null,
            reason: null
        };
    } catch {
        return {
            receipt: null,
            receiptPath: null,
            receiptSha256: null,
            reason: sourceKind === 'historical_review_recorded'
                ? 'historical review receipt snapshot is not valid JSON'
                : 'latest mutable receipt is not valid JSON'
        };
    }
}

export function readVerifiedCandidateReviewArtifact(
    sourceEvent: ReviewDependencyTimelineEvent,
    repoRoot: string,
    taskId: string,
    reviewType: string
): { artifactPath: string | null; artifactText: string | null; reason: string | null } {
    if (!isPlainRecord(sourceEvent.details)) {
        return {
            artifactPath: null,
            artifactText: null,
            reason: 'historical REVIEW_RECORDED telemetry is missing review artifact details'
        };
    }
    const artifactValidation = validateHistoricalReviewRecordedReviewArtifactPath(sourceEvent.details, repoRoot, {
        taskId,
        reviewType
    });
    if (!artifactValidation.valid) {
        return {
            artifactPath: artifactValidation.resolvedPath,
            artifactText: null,
            reason: artifactValidation.message
        };
    }
    const artifactPath = artifactValidation.resolvedPath;
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return {
            artifactPath,
            artifactText: null,
            reason: `prior review artifact is missing at ${gateHelpers.normalizePath(artifactPath)}`
        };
    }
    try {
        return {
            artifactPath,
            artifactText: readReviewArtifactTextFile(artifactPath),
            reason: null
        };
    } catch {
        return {
            artifactPath,
            artifactText: null,
            reason: `prior review artifact is unreadable at ${gateHelpers.normalizePath(artifactPath)}`
        };
    }
}

export function findHistoricalReviewRecordedEventForLatestReceiptCandidate(options: {
    candidate: HistoricalReviewReuseCandidate;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
}): { event: ReviewDependencyTimelineEvent | null; reason: string | null } {
    const receiptSha256 = normalizeReceiptSha256(options.candidate.sourceReceiptSha256);
    if (!receiptSha256) {
        return {
            event: null,
            reason: 'latest mutable receipt hash is unavailable'
        };
    }
    const expectedReceiptPath = gateHelpers.normalizePath(options.candidate.telemetryReceiptPath).toLowerCase();
    for (let index = options.timelineEvents.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:review-reuse-validation:event:405');
        const event = options.timelineEvents[index];
        if (
            event.sequence >= options.latestCompilePassSequence
            || event.event_type !== 'REVIEW_RECORDED'
            || !isPlainRecord(event.details)
        ) {
            continue;
        }
        const details = event.details;
        if (
            normalizeLowerText(details.review_type ?? details.reviewType) !== normalizeLowerText(options.reviewType)
            || (String(details.task_id ?? details.taskId ?? '').trim()
                && String(details.task_id ?? details.taskId).trim() !== options.taskId)
            || gateHelpers.normalizePath(details.receipt_path ?? details.receiptPath ?? '').toLowerCase() !== expectedReceiptPath
        ) {
            continue;
        }
        const recordedReceiptSha256 = normalizeReceiptSha256(details.receipt_sha256 ?? details.receiptSha256);
        if (recordedReceiptSha256 !== receiptSha256) {
            continue;
        }
        const snapshotValidation = validateHistoricalReviewRecordedReceiptSnapshot(details, options.repoRoot, {
            taskId: options.taskId,
            reviewType: options.reviewType
        });
        if (!snapshotValidation.valid) {
            return {
                event: null,
                reason: snapshotValidation.message
            };
        }
        return { event, reason: null };
    }
    return {
        event: null,
        reason: 'latest mutable receipt hash does not match historical REVIEW_RECORDED telemetry'
    };
}
