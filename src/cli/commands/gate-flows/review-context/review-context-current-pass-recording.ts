import {
    normalizeReviewReceiptReviewerProvenance,
    type ReviewReceipt
} from '../../../../gate-runtime/review-context';
import type { ReviewDependencyTimelineEvent } from '../../../../gates/review/review-dependencies';
import {
    evaluateHiddenReviewTimingTrust,
    stripReviewTimingProvenanceTimestamps
} from '../../../../gates/review/review-timing-trust';
import { validateStrictReusedReviewEvidence } from '../../../../gates/review-reuse/review-reuse-telemetry';
import type { CurrentReviewBindings } from './review-context-current-pass-findings';
import {
    isRecord,
    normalizeLowerText,
    normalizeOptionalPath,
    normalizeOptionalSha256
} from './review-context-flow-json';

function findLatestCurrentCycleReviewRecordedEvent(options: {
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
    taskId: string;
    reviewType: string;
    receiptPath: string;
    receiptSha256: string | null;
    reviewContextPath: string;
    reviewContextSha256: string | null;
    reviewArtifactPath: string;
    reviewArtifactSha256: string | null;
    minSequenceExclusive?: number | null;
}): ReviewDependencyTimelineEvent | null {
    const normalizedReceiptPath = normalizeOptionalPath(options.receiptPath);
    const normalizedReviewContextPath = normalizeOptionalPath(options.reviewContextPath);
    const normalizedReviewArtifactPath = normalizeOptionalPath(options.reviewArtifactPath);
    for (let index = options.timelineEvents.length - 1; index >= 0; index -= 1) {
        const entry = options.timelineEvents[index];
        if (
            entry.sequence <= options.latestCompilePassSequence
            || (options.minSequenceExclusive != null && entry.sequence <= options.minSequenceExclusive)
            || entry.event_type !== 'REVIEW_RECORDED'
            || !entry.integrity
            || !isRecord(entry.details)
        ) {
            continue;
        }
        const details = entry.details;
        const detailsReviewType = normalizeLowerText(details.review_type ?? details.reviewType);
        const detailsTaskId = String(details.task_id ?? details.taskId ?? '').trim();
        if (
            detailsReviewType !== normalizeLowerText(options.reviewType)
            || (detailsTaskId && detailsTaskId !== options.taskId)
        ) {
            continue;
        }
        if (
            normalizeOptionalPath(details.receipt_path ?? details.receiptPath) !== normalizedReceiptPath
            || normalizeOptionalPath(details.review_context_path ?? details.reviewContextPath) !== normalizedReviewContextPath
            || normalizeOptionalPath(details.review_artifact_path ?? details.reviewArtifactPath) !== normalizedReviewArtifactPath
            || normalizeOptionalSha256(details.receipt_sha256 ?? details.receiptSha256) !== options.receiptSha256
            || normalizeOptionalSha256(details.review_context_sha256 ?? details.reviewContextSha256) !== options.reviewContextSha256
            || normalizeOptionalSha256(
                details.review_artifact_sha256
                ?? details.reviewArtifactSha256
                ?? details.review_artifact_snapshot_sha256
                ?? details.reviewArtifactSnapshotSha256
            ) !== options.reviewArtifactSha256
        ) {
            continue;
        }
        return entry;
    }
    return null;
}

function findMatchingInvocationAttestation(options: {
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
    taskId: string;
    reviewType: string;
    eventSha256: string;
    reviewContextSha256: string | null;
    reviewTreeStateSha256: string | null;
    reviewerExecutionMode: string | null;
    reviewerIdentity: string | null;
}): ReviewDependencyTimelineEvent | null {
    for (const entry of options.timelineEvents) {
        if (
            entry.sequence <= options.latestCompilePassSequence
            || entry.event_type !== 'REVIEWER_INVOCATION_ATTESTED'
            || !entry.integrity
            || entry.integrity.event_sha256 !== options.eventSha256
            || !isRecord(entry.details)
        ) {
            continue;
        }
        const details = entry.details;
        if (
            String(details.task_id ?? details.taskId ?? '').trim() === options.taskId
            && normalizeLowerText(details.review_type ?? details.reviewType) === normalizeLowerText(options.reviewType)
            && normalizeOptionalSha256(details.review_context_sha256 ?? details.reviewContextSha256) === options.reviewContextSha256
            && normalizeOptionalSha256(details.review_tree_state_sha256 ?? details.reviewTreeStateSha256) === options.reviewTreeStateSha256
            && String(details.reviewer_execution_mode ?? details.reviewerExecutionMode ?? '').trim() === options.reviewerExecutionMode
            && String(details.reviewer_identity ?? details.reviewerIdentity ?? details.reviewer_session_id ?? '').trim() === options.reviewerIdentity
        ) {
            return entry;
        }
    }
    return null;
}

interface CurrentPassRecordingOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    timelineEvents: ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
    receipt: ReviewReceipt;
    receiptPath: string;
    receiptSha256: string | null;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    current: CurrentReviewBindings;
}

/** Why the recorded reuse of an earlier review does not count for the current cycle, or null when it does. */
export function getReusedRecordingRejection(options: CurrentPassRecordingOptions): string | null {
    const { repoRoot, taskId, reviewType, timelineEvents, receipt, receiptPath, receiptSha256,
        reviewerExecutionMode, reviewerIdentity, current } = options;
    const reviewerProvenance = normalizeReviewReceiptReviewerProvenance(receipt.reviewer_provenance);
    const strictReuseValidation = validateStrictReusedReviewEvidence({
        repoRoot,
        taskId,
        reviewType,
        events: timelineEvents,
        receiptPath,
        receiptSha256,
        reviewContextSha256: current.reviewContextSha256,
        reviewContextReuseSha256: normalizeOptionalSha256(receipt.review_context_reuse_sha256),
        reviewTreeStateSha256: current.reviewTreeStateSha256,
        reviewScopeSha256: normalizeOptionalSha256(receipt.review_scope_sha256),
        codeScopeSha256: normalizeOptionalSha256(receipt.code_scope_sha256),
        reviewArtifactSha256: current.reviewArtifactSha256,
        reusedFromReceiptPath: typeof receipt.reused_from_receipt_path === 'string'
            ? receipt.reused_from_receipt_path
            : null,
        reusedFromReceiptSha256: normalizeOptionalSha256(receipt.reused_from_receipt_sha256),
        reusedFromReviewContextSha256: normalizeOptionalSha256(receipt.reused_from_review_context_sha256),
        reusedFromReviewContextReuseSha256: normalizeOptionalSha256(receipt.reused_from_review_context_reuse_sha256),
        reusedFromReviewTreeStateSha256: normalizeOptionalSha256(receipt.reused_from_review_tree_state_sha256),
        reusedFromReviewScopeSha256: normalizeOptionalSha256(receipt.reused_from_review_scope_sha256),
        reusedFromCodeScopeSha256: normalizeOptionalSha256(receipt.reused_from_code_scope_sha256),
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerProvenance: reviewerProvenance
            ? { ...reviewerProvenance }
            : null,
        latestCompileEventSequence: options.latestCompilePassSequence
    });
    if (!strictReuseValidation.valid) {
        return 'current-cycle reused PASS receipt is missing strict reused evidence telemetry: '
            + strictReuseValidation.reason;
    }
    const hiddenTimingTrust = evaluateHiddenReviewTimingTrust({
        reviewType,
        reusedExistingReview: true,
        reviewerProvenance: stripReviewTimingProvenanceTimestamps(reviewerProvenance),
        reviewResultRecordedAtUtc: typeof receipt.review_result_recorded_at_utc === 'string'
            ? receipt.review_result_recorded_at_utc
            : null,
        recordedAtUtc: typeof receipt.recorded_at_utc === 'string' ? receipt.recorded_at_utc : null,
        reviewOutputSourceMtimeUtc: typeof receipt.review_output_source_mtime_utc === 'string'
            ? receipt.review_output_source_mtime_utc
            : null,
        strictReusedReviewRecordedDetails: strictReuseValidation.historicalReviewRecordedDetails,
        timelineEvents,
        latestCompileSequence: options.latestCompilePassSequence
    });
    return hiddenTimingTrust.trusted
        ? null
        : hiddenTimingTrust.message || 'current-cycle reused PASS receipt failed hidden review timing trust validation';
}

/** Finds the REVIEW_RECORDED event that follows the attested invocation of the reviewer named by a fresh receipt. */
export function findFreshReviewRecording(
    options: CurrentPassRecordingOptions
): { sequence: number; eventSha256: string } | { rejection: string } {
    const { taskId, reviewType, timelineEvents, latestCompilePassSequence, current } = options;
    const reviewerProvenance = normalizeReviewReceiptReviewerProvenance(options.receipt.reviewer_provenance);
    const invocationEvent = reviewerProvenance?.controller_event_type === 'REVIEWER_INVOCATION_ATTESTED'
        ? findMatchingInvocationAttestation({
            timelineEvents,
            latestCompilePassSequence,
            taskId,
            reviewType,
            eventSha256: reviewerProvenance.event_sha256,
            reviewContextSha256: current.reviewContextSha256,
            reviewTreeStateSha256: current.reviewTreeStateSha256,
            reviewerExecutionMode: options.reviewerExecutionMode,
            reviewerIdentity: options.reviewerIdentity
        })
        : null;
    if (!invocationEvent) {
        return { rejection: 'fresh PASS receipt is missing matching current-cycle reviewer invocation attestation' };
    }
    const reviewRecorded = findLatestCurrentCycleReviewRecordedEvent({
        timelineEvents,
        latestCompilePassSequence,
        taskId,
        reviewType,
        receiptPath: options.receiptPath,
        receiptSha256: options.receiptSha256,
        reviewContextPath: current.reviewContextPath,
        reviewContextSha256: current.reviewContextSha256,
        reviewArtifactPath: current.reviewArtifactPath,
        reviewArtifactSha256: current.reviewArtifactSha256,
        minSequenceExclusive: invocationEvent.sequence
    });
    if (!reviewRecorded) {
        return {
            rejection: 'trusted current-cycle REVIEW_RECORDED telemetry is missing matching receipt/context/artifact bindings after reviewer invocation'
        };
    }
    const sequence = reviewRecorded.integrity?.task_sequence;
    if (sequence == null || sequence <= (invocationEvent.integrity?.task_sequence || 0)) {
        return { rejection: 'trusted current-cycle REVIEW_RECORDED telemetry must occur after reviewer invocation attestation' };
    }
    const eventSha256 = normalizeOptionalSha256(reviewRecorded.integrity?.event_sha256);
    return eventSha256
        ? { sequence, eventSha256 }
        : { rejection: 'trusted current-cycle REVIEW_RECORDED telemetry is missing an authenticated event hash' };
}
