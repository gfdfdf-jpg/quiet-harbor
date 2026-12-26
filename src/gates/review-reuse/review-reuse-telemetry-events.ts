// Extracted from review-reuse-telemetry.ts; keep behavior changes covered by facade tests.
import { normalizePath } from '../shared/helpers';
import {
    type HistoricalReviewRecordedTelemetryMatchInput,
    type ReviewReuseTelemetryDetails,
    type ReviewReuseTelemetryEventLike,
    type ReviewReuseTelemetryMatchInput,
    type ReviewReuseTelemetryMatchResult
} from './review-reuse-telemetry-types';
import {
    getReviewReuseTelemetryDetails,
    isSha256,
    normalizeEventSequence,
    normalizeEventType,
    normalizeLowerString,
    normalizeTaskSequence,
    optionalTestReviewCodeScopeMatches,
    isPlainRecord
} from './review-reuse-telemetry-normalization';
import {
    reviewerProvenanceMatches,
    validateHistoricalReviewRecordedReceiptSnapshot,
    validateHistoricalReviewRecordedReviewArtifactPath,
    validateHistoricalReviewRecordedSnapshotBindings
} from './review-reuse-telemetry-diagnostics';

type RecordedReviewBindings = Omit<ReviewReuseTelemetryMatchInput, 'event' | 'reviewContextSha256' | 'reviewArtifactSha256'
    | 'minTaskSequenceExclusive' | 'minEventSequenceExclusive'>;

function readRecordedEventIntegrity(
    event: ReviewReuseTelemetryEventLike | null | undefined
): Pick<ReviewReuseTelemetryMatchResult, 'hasIntegrity' | 'taskSequence' | 'eventSha256'> {
    const integrity = isPlainRecord(event?.integrity) ? event.integrity : {};
    const taskSequence = normalizeTaskSequence(integrity);
    const eventSha256 = normalizeLowerString(integrity.event_sha256);
    return {
        hasIntegrity: Number.isInteger(taskSequence) && isSha256(eventSha256),
        taskSequence,
        eventSha256: eventSha256 || null
    };
}

export function readRecordedReviewerIdentity(details: Record<string, unknown>): string {
    return String(
        details.reviewer_identity
            ?? details.reviewerIdentity
            ?? details.reviewer_session_id
            ?? details.reviewerSessionId
            ?? ''
    ).trim();
}

/** An omitted value is not compared; an explicit null requires the event to have none. */
function matchesUnlessOmitted(actual: string, expected: string | null | undefined): boolean {
    return expected === undefined || actual === normalizeLowerString(expected);
}

function matchesUnlessEmpty(actual: string, expected: string | null | undefined): boolean {
    const normalized = normalizeLowerString(expected);
    return !normalized || actual === normalized;
}

function recordedReviewBindingsMatch(actual: ReviewReuseTelemetryDetails, expected: RecordedReviewBindings): boolean {
    const expectedReviewType = normalizeLowerString(expected.reviewType);
    const codeScopeMatches = expectedReviewType === 'test' ? optionalTestReviewCodeScopeMatches : matchesUnlessOmitted;
    const expectedReusedFromReceiptPath = normalizePath(expected.reusedFromReceiptPath || '').toLowerCase();
    return actual.reviewType === expectedReviewType
        && actual.receiptPath === normalizePath(expected.receiptPath).toLowerCase()
        && matchesUnlessOmitted(actual.receiptSha256, expected.receiptSha256)
        && matchesUnlessOmitted(actual.reviewContextReuseSha256, expected.reviewContextReuseSha256)
        && matchesUnlessOmitted(actual.reviewTreeStateSha256, expected.reviewTreeStateSha256)
        && matchesUnlessOmitted(actual.reviewScopeSha256, expected.reviewScopeSha256)
        && codeScopeMatches(actual.codeScopeSha256, expected.codeScopeSha256)
        && (!expectedReusedFromReceiptPath || actual.reusedFromReceiptPath === expectedReusedFromReceiptPath)
        && matchesUnlessOmitted(actual.reusedFromReceiptSha256, expected.reusedFromReceiptSha256)
        && matchesUnlessEmpty(actual.reusedFromReviewContextSha256, expected.reusedFromReviewContextSha256)
        && matchesUnlessEmpty(actual.reusedFromReviewContextReuseSha256, expected.reusedFromReviewContextReuseSha256)
        && matchesUnlessEmpty(actual.reusedFromReviewTreeStateSha256, expected.reusedFromReviewTreeStateSha256)
        && matchesUnlessOmitted(actual.reusedFromReviewScopeSha256, expected.reusedFromReviewScopeSha256)
        && codeScopeMatches(actual.reusedFromCodeScopeSha256, expected.reusedFromCodeScopeSha256);
}

export function validateHistoricalReviewRecordedTelemetryEventMatch(
    input: HistoricalReviewRecordedTelemetryMatchInput
): ReviewReuseTelemetryMatchResult {
    const event = input.event;
    const base = readRecordedEventIntegrity(event);
    const { hasIntegrity, taskSequence } = base;
    if (!event) {
        return { ...base, matched: false, reason: 'missing_event' };
    }
    if (normalizeEventType(event.event_type) !== 'REVIEW_RECORDED') {
        return { ...base, matched: false, reason: 'wrong_event_type' };
    }
    if (!hasIntegrity) {
        return { ...base, matched: false, reason: 'missing_integrity' };
    }
    if (input.maxTaskSequenceExclusive != null && taskSequence != null && taskSequence >= input.maxTaskSequenceExclusive) {
        return { ...base, matched: false, reason: 'after_max_task_sequence' };
    }
    const eventSequence = normalizeEventSequence(event.sequence);
    if (input.maxEventSequenceExclusive != null && eventSequence != null && eventSequence >= input.maxEventSequenceExclusive) {
        return { ...base, matched: false, reason: 'after_max_event_sequence' };
    }

    const details = isPlainRecord(event.details) ? event.details : {};
    const actual = getReviewReuseTelemetryDetails(details);
    const expectedTaskId = String(input.taskId || '').trim();
    const eventTaskId = String(details.task_id ?? details.taskId ?? '').trim();
    const expectedReviewerIdentity = String(input.reviewerIdentity || '').trim();
    if (
        (expectedTaskId && eventTaskId !== expectedTaskId)
        || actual.reviewContextSha256 !== normalizeLowerString(input.reviewContextSha256)
        || actual.reviewArtifactSha256 !== normalizeLowerString(input.reviewArtifactSha256)
        || !recordedReviewBindingsMatch(actual, input)
        || !matchesUnlessEmpty(
            normalizeLowerString(details.reviewer_execution_mode ?? details.reviewerExecutionMode),
            input.reviewerExecutionMode
        )
        || (expectedReviewerIdentity && readRecordedReviewerIdentity(details) !== expectedReviewerIdentity)
    ) {
        return { ...base, matched: false, reason: 'details_mismatch' };
    }
    if (
        isPlainRecord(input.reviewerProvenance)
        && !reviewerProvenanceMatches(details.reviewer_provenance ?? details.reviewerProvenance, input.reviewerProvenance)
    ) {
        return { ...base, matched: false, reason: 'provenance_mismatch' };
    }
    if (input.verifyReceiptSnapshot === true) {
        const reviewArtifactValidation = validateHistoricalReviewRecordedReviewArtifactPath(details, input.repoRoot, {
            taskId: expectedTaskId || eventTaskId,
            reviewType: input.reviewType
        });
        if (!reviewArtifactValidation.valid) {
            return { ...base, matched: false, reason: reviewArtifactValidation.reason };
        }
        const receiptSnapshotValidation = validateHistoricalReviewRecordedReceiptSnapshot(details, input.repoRoot, {
            taskId: expectedTaskId || eventTaskId,
            reviewType: input.reviewType
        });
        if (!receiptSnapshotValidation.valid) {
            return { ...base, matched: false, reason: receiptSnapshotValidation.reason };
        }
        const snapshotBindingValidation = validateHistoricalReviewRecordedSnapshotBindings(details);
        if (!snapshotBindingValidation.valid) {
            return { ...base, matched: false, reason: snapshotBindingValidation.reason };
        }
    }
    return { ...base, matched: true, reason: null };
}

export function validateReviewReuseRecordedEventMatch(
    input: ReviewReuseTelemetryMatchInput
): ReviewReuseTelemetryMatchResult {
    const event = input.event;
    const base = readRecordedEventIntegrity(event);
    const { hasIntegrity, taskSequence } = base;
    if (!event) {
        return { ...base, matched: false, reason: 'missing_event' };
    }
    if (normalizeEventType(event.event_type) !== 'REVIEW_RECORDED') {
        return { ...base, matched: false, reason: 'wrong_event_type' };
    }
    if (!hasIntegrity) {
        return { ...base, matched: false, reason: 'missing_integrity' };
    }
    if (input.minTaskSequenceExclusive != null && taskSequence != null && taskSequence <= input.minTaskSequenceExclusive) {
        return { ...base, matched: false, reason: 'before_min_task_sequence' };
    }
    const eventSequence = normalizeEventSequence(event.sequence);
    if (input.minEventSequenceExclusive != null && eventSequence != null && eventSequence <= input.minEventSequenceExclusive) {
        return { ...base, matched: false, reason: 'before_min_event_sequence' };
    }

    const actual = getReviewReuseTelemetryDetails(event.details);
    if (
        actual.reusedExistingReview !== true
        || !matchesUnlessEmpty(actual.reviewContextSha256, input.reviewContextSha256)
        || !matchesUnlessEmpty(actual.reviewArtifactSha256, input.reviewArtifactSha256)
        || !recordedReviewBindingsMatch(actual, input)
    ) {
        return { ...base, matched: false, reason: 'details_mismatch' };
    }
    return { ...base, matched: true, reason: null };
}

