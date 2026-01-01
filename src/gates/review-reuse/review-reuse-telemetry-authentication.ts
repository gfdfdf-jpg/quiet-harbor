import { isPlainRecord } from '../../core/records';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import type { ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import {
    evaluateHiddenReviewTimingTrust,
    stripReviewTimingProvenanceTimestamps
} from '../review/review-timing-trust';
import type { HistoricalReviewReuseCandidate } from './review-reuse-candidate-evidence';
import { resolveHistoricalGroupedReuseWindow } from './review-reuse-historical-window';
import {
    hasRecordedReviewerInvocation,
    type AuthenticatedReviewReceipt,
    type ReceiptReviewBindings
} from './review-reuse-receipt-bindings';
import {
    validateHistoricalReviewRecordedTelemetryEventMatch,
    validateStrictReusedReviewEvidence,
    type StrictReusedReviewEvidenceValidationInput
} from './review-reuse-telemetry';

interface ReviewTelemetryRequest {
    candidate: Pick<HistoricalReviewReuseCandidate, 'telemetryReceiptPath'>;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPayload: Record<string, unknown>;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
}

/** A receipt that reuses an earlier review also needs the whole reuse chain recorded in strict telemetry. */
function authenticateReusedReceipt(
    receipt: ReviewReceipt,
    receiptSha256: string,
    sourceEvent: ReviewDependencyTimelineEvent,
    options: Omit<ReviewTelemetryRequest, 'candidate'>,
    evidence: Omit<StrictReusedReviewEvidenceValidationInput, 'events' | 'receiptSha256' | 'latestCompileEventSequence'>
): { groupedWindow: boolean; recordedDetails: Record<string, unknown> } | { reason: string } {
    const profileSnapshot = isPlainRecord(options.preflightPayload.profile_policy_snapshot)
        ? options.preflightPayload.profile_policy_snapshot : null;
    const followUpPolicy = isPlainRecord(profileSnapshot?.review_follow_up_policy)
        ? profileSnapshot.review_follow_up_policy : null;
    const groupedReuse = followUpPolicy?.schema_version === 1
        && followUpPolicy.materialization_mode === 'grouped_by_parent';
    const historicalWindow = groupedReuse ? resolveHistoricalGroupedReuseWindow({
        repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType,
        receipt, receiptSha256, sourceEvent,
        timelineEvents: options.timelineEvents, latestCompilePassSequence: options.latestCompilePassSequence
    }) : null;
    if (groupedReuse && !historicalWindow) {
        return { reason: 'historical grouped reused review has no authenticated uninterrupted compile window' };
    }
    const strictReuseValidation = validateStrictReusedReviewEvidence({
        ...evidence,
        events: historicalWindow?.events || options.timelineEvents,
        receiptSha256,
        latestCompileEventSequence: historicalWindow?.compileSequence ?? options.latestCompilePassSequence
    });
    if (!strictReuseValidation.valid) {
        return {
            reason: 'historical reused review evidence is missing strict reused evidence telemetry: '
                + strictReuseValidation.reason
        };
    }
    return {
        groupedWindow: historicalWindow !== null,
        recordedDetails: strictReuseValidation.historicalReviewRecordedDetails
    };
}

/** The timeline must show the delegated invocation, the recorded receipt and, for a reused review, its reuse chain. */
export function authenticateReviewTelemetry(
    receipt: ReviewReceipt,
    sourceEvent: ReviewDependencyTimelineEvent,
    bindings: ReceiptReviewBindings,
    reviewer: AuthenticatedReviewReceipt,
    reviewArtifactSha256: string,
    options: ReviewTelemetryRequest
): { groupedWindow: boolean } | { reason: string } {
    const { repoRoot, taskId, reviewType, timelineEvents, latestCompilePassSequence } = options;
    const { recorded, reviewed } = bindings;
    const { reviewerExecutionMode, reviewerIdentity, provenance } = reviewer;
    const reused = receipt.reused_existing_review === true;
    if (!hasRecordedReviewerInvocation({
        timelineEvents, latestCompilePassSequence, taskId, reviewType, reviewer,
        reviewTreeStateSha256: reviewed.reviewTreeStateSha256
    })) {
        return { reason: 'historical delegated reviewer invocation telemetry is missing or does not match the receipt' };
    }
    const recordedEvidence = {
        repoRoot,
        taskId,
        reviewType,
        receiptPath: options.candidate.telemetryReceiptPath,
        ...recorded,
        reviewArtifactSha256,
        reviewerExecutionMode,
        reviewerIdentity,
        reviewerProvenance: { ...provenance }
    };
    const reusedFromEvidence = {
        reusedFromReceiptPath: bindings.reviewedReceiptPath,
        reusedFromReceiptSha256: bindings.reviewedReceiptSha256,
        reusedFromReviewContextSha256: reviewed.reviewContextSha256,
        reusedFromReviewContextReuseSha256: reviewed.reviewContextReuseSha256,
        reusedFromReviewTreeStateSha256: reviewed.reviewTreeStateSha256,
        reusedFromReviewScopeSha256: reviewed.reviewScopeSha256,
        reusedFromCodeScopeSha256: reviewed.codeScopeSha256
    };
    if (!validateHistoricalReviewRecordedTelemetryEventMatch({
        ...recordedEvidence,
        ...(reused ? reusedFromEvidence : {}),
        event: sourceEvent,
        maxEventSequenceExclusive: latestCompilePassSequence,
        verifyReceiptSnapshot: true
    }).matched) {
        return { reason: 'historical REVIEW_RECORDED telemetry does not match the prior receipt' };
    }
    const reusedReceipt = reused
        ? authenticateReusedReceipt(receipt, reviewer.receiptSha256, sourceEvent, options, { ...recordedEvidence, ...reusedFromEvidence })
        : { groupedWindow: false, recordedDetails: isPlainRecord(sourceEvent.details) ? sourceEvent.details : null };
    if ('reason' in reusedReceipt) return reusedReceipt;
    const hiddenTimingTrust = evaluateHiddenReviewTimingTrust({
        reviewType,
        reusedExistingReview: reused,
        reviewerProvenance: stripReviewTimingProvenanceTimestamps(provenance),
        reviewResultRecordedAtUtc: typeof receipt.review_result_recorded_at_utc === 'string'
            ? receipt.review_result_recorded_at_utc
            : null,
        recordedAtUtc: typeof receipt.recorded_at_utc === 'string' ? receipt.recorded_at_utc : null,
        reviewOutputSourceMtimeUtc: typeof receipt.review_output_source_mtime_utc === 'string'
            ? receipt.review_output_source_mtime_utc
            : null,
        strictReusedReviewRecordedDetails: reusedReceipt.recordedDetails,
        timelineEvents,
        latestCompileSequence: latestCompilePassSequence
    });
    if (!hiddenTimingTrust.trusted) {
        return { reason: hiddenTimingTrust.message || 'historical review evidence failed hidden review timing trust validation' };
    }
    return { groupedWindow: reusedReceipt.groupedWindow };
}
