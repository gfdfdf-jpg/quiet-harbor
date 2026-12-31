import { countNextStepWork } from '../../core/next-step-measurement';
import { selectVerifiedEvents, verifiedIndexForEvents, readVerifiedReviewWitnesses } from '../../gate-runtime/timeline/task-verified-event-index';
import { normalizePath } from '../shared/helpers';
import {
    type ReviewReuseTelemetryMatchResult,
    type StrictEventEvidence,
    type StrictReusedReviewEvidenceValidationInput
} from './review-reuse-telemetry-types';
import {
    readRecordedReviewerIdentity,
    validateHistoricalReviewRecordedTelemetryEventMatch,
    validateReviewReuseRecordedEventMatch
} from './review-reuse-telemetry-events';
import {
    validateHistoricalReviewRecordedReceiptSnapshot,
    validateHistoricalReviewRecordedReviewArtifactPath,
    validateHistoricalReviewRecordedSnapshotBindings
} from './review-reuse-telemetry-diagnostics';
import {
    isPlainRecord,
    normalizeEventSequence,
    normalizeEventType,
    normalizeLowerString,
    normalizeTaskSequence,
    optionalTestReviewCodeScopeMatches
} from './review-reuse-telemetry-normalization';
import { validateStrictReviewRecordedDetails } from './review-reuse-telemetry-strict-details';

function strictReviewEventsOfType(input: StrictReusedReviewEvidenceValidationInput, eventType: string, witnessSha256: string) {
    const indexed = verifiedIndexForEvents(input.events);
    // The same index also owns timestamp-sorted views; preserve arbitrary callers' order.
    return indexed?.events === input.events
        ? readVerifiedReviewWitnesses(indexed, eventType, witnessSha256)
            ?? selectVerifiedEvents(indexed, [eventType], { normalized: true })
        : input.events;
}

export function findStrictCurrentReuseRecordedEvent(input: StrictReusedReviewEvidenceValidationInput): StrictEventEvidence {
    let lastReason: string | null = null;
    const events = strictReviewEventsOfType(input, 'REVIEW_RECORDED', normalizeLowerString(input.receiptSha256));
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:review-reuse-telemetry-strict:event:238');
        const event = events[index];
        if (
            normalizeEventType(event.event_type) === 'REVIEW_RECORDED'
            && normalizeLowerString(event.outcome) !== 'pass'
        ) {
            lastReason = 'non_pass_outcome';
            continue;
        }
        const match = validateReviewReuseRecordedEventMatch({
            event,
            reviewType: input.reviewType,
            receiptPath: input.receiptPath,
            receiptSha256: input.receiptSha256,
            reviewContextSha256: input.reviewContextSha256,
            reviewContextReuseSha256: input.reviewContextReuseSha256,
            reviewTreeStateSha256: input.reviewTreeStateSha256,
            reviewScopeSha256: input.reviewScopeSha256,
            codeScopeSha256: input.codeScopeSha256,
            reviewArtifactSha256: input.reviewArtifactSha256,
            reusedFromReceiptPath: input.reusedFromReceiptPath,
            reusedFromReceiptSha256: input.reusedFromReceiptSha256,
            reusedFromReviewContextSha256: input.reusedFromReviewContextSha256,
            reusedFromReviewContextReuseSha256: input.reusedFromReviewContextReuseSha256,
            reusedFromReviewTreeStateSha256: input.reusedFromReviewTreeStateSha256,
            reusedFromReviewScopeSha256: input.reusedFromReviewScopeSha256,
            reusedFromCodeScopeSha256: input.reusedFromCodeScopeSha256,
            minTaskSequenceExclusive: input.latestCompileTaskSequence,
            minEventSequenceExclusive: input.latestCompileEventSequence
        });
        if (!match.matched) {
            if (match.reason === 'before_min_task_sequence' || match.reason === 'before_min_event_sequence') {
                break;
            }
            if (match.reason && match.reason !== 'wrong_event_type') {
                lastReason = match.reason;
            }
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        const snapshotBindingValidation = validateHistoricalReviewRecordedSnapshotBindings(details);
        if (!snapshotBindingValidation.valid) {
            return {
                valid: false,
                reason: `current-cycle REVIEW_RECORDED reuse telemetry has invalid snapshot bindings (${snapshotBindingValidation.reason})`
            };
        }
        const receiptSnapshotValidation = validateHistoricalReviewRecordedReceiptSnapshot(details, input.repoRoot, {
            taskId: input.taskId,
            reviewType: input.reviewType
        });
        if (!receiptSnapshotValidation.valid) {
            return {
                valid: false,
                reason: `current-cycle REVIEW_RECORDED reuse telemetry has invalid receipt snapshot (${receiptSnapshotValidation.reason})`
            };
        }
        const reviewArtifactValidation = validateHistoricalReviewRecordedReviewArtifactPath(details, input.repoRoot, {
            taskId: input.taskId,
            reviewType: input.reviewType
        });
        if (!reviewArtifactValidation.valid) {
            return {
                valid: false,
                reason: `current-cycle REVIEW_RECORDED reuse telemetry has invalid review artifact snapshot (${reviewArtifactValidation.reason})`
            };
        }
        return strictEventEvidenceFromMatch(match, 'current-cycle REVIEW_RECORDED reuse telemetry has invalid integrity');
    }
    return {
        valid: false,
        reason: `current-cycle REVIEW_RECORDED reuse telemetry is missing or does not match reused receipt evidence${lastReason ? ` (${lastReason})` : ''}`
    };
}

export function findStrictHistoricalReviewRecordedSourceEvent(
    input: StrictReusedReviewEvidenceValidationInput
): StrictEventEvidence & ({ valid: true; details: Record<string, unknown> } | { valid: false }) {
    let lastReason: string | null = null;
    const events = strictReviewEventsOfType(input, 'REVIEW_RECORDED', normalizeLowerString(input.reusedFromReceiptSha256));
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:review-reuse-telemetry-strict:event:317');
        const event = events[index];
        if (normalizeEventType(event.event_type) !== 'REVIEW_RECORDED') {
            continue;
        }
        if (normalizeLowerString(event.outcome) !== 'pass') {
            lastReason = 'non_pass_outcome';
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        if (!strictHistoricalRecordedEventCanRepresentSource(details, input)) {
            continue;
        }
        const sourceIsReusedReview = details.reused_existing_review === true;
        const match = validateHistoricalReviewRecordedTelemetryEventMatch({
            event,
            repoRoot: input.repoRoot,
            taskId: input.taskId,
            reviewType: input.reviewType,
            receiptPath: input.reusedFromReceiptPath || '',
            receiptSha256: input.reusedFromReceiptSha256,
            reviewContextSha256: details.review_context_sha256 as string | null,
            reviewContextReuseSha256: details.review_context_reuse_sha256 as string | null,
            reviewTreeStateSha256: details.review_tree_state_sha256 as string | null,
            reviewScopeSha256: details.review_scope_sha256 as string | null,
            codeScopeSha256: details.code_scope_sha256 as string | null,
            reviewArtifactSha256: input.reviewArtifactSha256,
            reusedFromReceiptPath: sourceIsReusedReview ? input.reusedFromReceiptPath : undefined,
            reusedFromReceiptSha256: sourceIsReusedReview ? input.reusedFromReceiptSha256 : undefined,
            reusedFromReviewContextSha256: sourceIsReusedReview ? input.reusedFromReviewContextSha256 : undefined,
            reusedFromReviewContextReuseSha256: sourceIsReusedReview ? input.reusedFromReviewContextReuseSha256 : undefined,
            reusedFromReviewTreeStateSha256: sourceIsReusedReview ? input.reusedFromReviewTreeStateSha256 : undefined,
            reusedFromReviewScopeSha256: sourceIsReusedReview ? input.reusedFromReviewScopeSha256 : undefined,
            reusedFromCodeScopeSha256: sourceIsReusedReview ? input.reusedFromCodeScopeSha256 : undefined,
            reviewerExecutionMode: input.reviewerExecutionMode,
            reviewerIdentity: input.reviewerIdentity,
            reviewerProvenance: input.reviewerProvenance,
            maxTaskSequenceExclusive: input.latestCompileTaskSequence,
            maxEventSequenceExclusive: input.latestCompileEventSequence,
            verifyReceiptSnapshot: true
        });
        if (!match.matched) {
            if (match.reason && match.reason !== 'wrong_event_type') {
                lastReason = match.reason;
            }
            continue;
        }
        const strictDetailsError = validateStrictReviewRecordedDetails(details, input, 'historical REVIEW_RECORDED source telemetry');
        if (strictDetailsError) {
            return { valid: false, reason: strictDetailsError };
        }
        const evidence = strictEventEvidenceFromMatch(match, 'historical REVIEW_RECORDED source telemetry has invalid integrity');
        return evidence.valid
            ? { ...evidence, details }
            : evidence;
    }
    return {
        valid: false,
        reason: `historical REVIEW_RECORDED telemetry source is missing or does not match reused receipt evidence${lastReason ? ` (${lastReason})` : ''}`
    };
}

function strictHistoricalRecordedEventCanRepresentSource(
    details: Record<string, unknown>,
    input: StrictReusedReviewEvidenceValidationInput
): boolean {
    const receiptPath = normalizePath(details.receipt_path ?? details.receiptPath ?? '').toLowerCase();
    const isTestReview = normalizeLowerString(input.reviewType) === 'test';
    if (
        String(details.task_id ?? details.taskId ?? '').trim() !== String(input.taskId || '').trim()
        || normalizeLowerString(details.review_type ?? details.reviewType) !== normalizeLowerString(input.reviewType)
        || receiptPath !== normalizePath(input.reusedFromReceiptPath || '').toLowerCase()
        || normalizeLowerString(details.receipt_sha256 ?? details.receiptSha256) !== normalizeLowerString(input.reusedFromReceiptSha256)
        || normalizeLowerString(details.review_artifact_sha256 ?? details.reviewArtifactSha256) !== normalizeLowerString(input.reviewArtifactSha256)
    ) {
        return false;
    }
    if (details.reused_existing_review === true) {
        return normalizeLowerString(details.reused_from_receipt_path ?? details.reusedFromReceiptPath)
                === normalizeLowerString(input.reusedFromReceiptPath)
            && normalizeLowerString(details.reused_from_receipt_sha256 ?? details.reusedFromReceiptSha256)
                === normalizeLowerString(input.reusedFromReceiptSha256)
            && normalizeLowerString(details.reused_from_review_context_sha256 ?? details.reusedFromReviewContextSha256)
                === normalizeLowerString(input.reusedFromReviewContextSha256)
            && normalizeLowerString(details.reused_from_review_context_reuse_sha256 ?? details.reusedFromReviewContextReuseSha256)
                === normalizeLowerString(input.reusedFromReviewContextReuseSha256)
            && normalizeLowerString(details.reused_from_review_tree_state_sha256 ?? details.reusedFromReviewTreeStateSha256)
                === normalizeLowerString(input.reusedFromReviewTreeStateSha256)
            && normalizeLowerString(details.reused_from_review_scope_sha256 ?? details.reusedFromReviewScopeSha256)
                === normalizeLowerString(input.reusedFromReviewScopeSha256)
            && (
                isTestReview
                    ? optionalTestReviewCodeScopeMatches(
                        details.reused_from_code_scope_sha256 ?? details.reusedFromCodeScopeSha256,
                        input.reusedFromCodeScopeSha256
                    )
                    : normalizeLowerString(details.reused_from_code_scope_sha256 ?? details.reusedFromCodeScopeSha256)
                    === normalizeLowerString(input.reusedFromCodeScopeSha256)
            );
    }
    return normalizeLowerString(details.review_context_sha256 ?? details.reviewContextSha256)
            === normalizeLowerString(input.reusedFromReviewContextSha256)
        && normalizeLowerString(details.review_context_reuse_sha256 ?? details.reviewContextReuseSha256)
            === normalizeLowerString(input.reusedFromReviewContextReuseSha256)
        && normalizeLowerString(details.review_tree_state_sha256 ?? details.reviewTreeStateSha256)
            === normalizeLowerString(input.reusedFromReviewTreeStateSha256)
        && normalizeLowerString(details.review_scope_sha256 ?? details.reviewScopeSha256)
            === normalizeLowerString(input.reusedFromReviewScopeSha256)
        && (
            isTestReview
                ? optionalTestReviewCodeScopeMatches(
                    details.code_scope_sha256 ?? details.codeScopeSha256,
                    input.reusedFromCodeScopeSha256
                )
                : normalizeLowerString(details.code_scope_sha256 ?? details.codeScopeSha256)
                === normalizeLowerString(input.reusedFromCodeScopeSha256)
        );
}

export function findStrictHistoricalReviewerInvocationEvent(input: StrictReusedReviewEvidenceValidationInput): StrictEventEvidence {
    const provenance = isPlainRecord(input.reviewerProvenance) ? input.reviewerProvenance : {};
    const expectedTaskSequence = normalizeEventSequence(provenance.task_sequence);
    const expectedEventSha256 = normalizeLowerString(provenance.event_sha256);
    const expectedPrevEventSha256 = normalizeLowerString(provenance.prev_event_sha256) || null;
    const expectedInvocationContextSha256 = normalizeLowerString(provenance.review_context_sha256);
    const events = strictReviewEventsOfType(input, 'REVIEWER_INVOCATION_ATTESTED', expectedEventSha256);
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:review-reuse-telemetry-strict:event:442');
        const event = events[index];
        if (normalizeEventType(event.event_type) !== 'REVIEWER_INVOCATION_ATTESTED') {
            continue;
        }
        const taskSequence = normalizeTaskSequence(event.integrity);
        const eventSha256 = normalizeLowerString(isPlainRecord(event.integrity) ? event.integrity.event_sha256 : null);
        const prevEventSha256 = normalizeLowerString(isPlainRecord(event.integrity) ? event.integrity.prev_event_sha256 : null) || null;
        if (
            input.latestCompileTaskSequence != null
            && taskSequence != null
            && taskSequence >= input.latestCompileTaskSequence
        ) {
            continue;
        }
        const eventSequence = normalizeEventSequence(event.sequence);
        if (
            input.latestCompileEventSequence != null
            && eventSequence != null
            && eventSequence >= input.latestCompileEventSequence
        ) {
            continue;
        }
        if (
            taskSequence !== expectedTaskSequence
            || eventSha256 !== expectedEventSha256
            || prevEventSha256 !== expectedPrevEventSha256
        ) {
            continue;
        }
        const details = isPlainRecord(event.details) ? event.details : {};
        if (
            String(details.task_id ?? details.taskId ?? '').trim() !== String(input.taskId || '').trim()
            || normalizeLowerString(details.review_type ?? details.reviewType) !== normalizeLowerString(input.reviewType)
            || normalizeLowerString(details.reviewer_execution_mode ?? details.reviewerExecutionMode) !== 'delegated_subagent'
            || readRecordedReviewerIdentity(details) !== String(input.reviewerIdentity || '').trim()
            || normalizeLowerString(details.review_context_sha256 ?? details.reviewContextSha256)
                !== expectedInvocationContextSha256
            || normalizeLowerString(details.review_tree_state_sha256 ?? details.reviewTreeStateSha256)
                !== normalizeLowerString(input.reusedFromReviewTreeStateSha256)
            || normalizeLowerString(details.routing_event_sha256 ?? details.routingEventSha256)
                !== normalizeLowerString(provenance.routing_event_sha256)
        ) {
            continue;
        }
        if (taskSequence == null || !eventSha256) {
            return { valid: false, reason: 'historical REVIEWER_INVOCATION_ATTESTED telemetry has invalid integrity' };
        }
        return { valid: true, taskSequence, eventSha256 };
    }
    return {
        valid: false,
        reason: 'historical REVIEWER_INVOCATION_ATTESTED telemetry is missing or does not match preserved reviewer_provenance'
    };
}

function strictEventEvidenceFromMatch(match: ReviewReuseTelemetryMatchResult, reason: string): StrictEventEvidence {
    if (match.taskSequence == null || !match.eventSha256) {
        return { valid: false, reason };
    }
    return {
        valid: true,
        taskSequence: match.taskSequence,
        eventSha256: match.eventSha256
    };
}
