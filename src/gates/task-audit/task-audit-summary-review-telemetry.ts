import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { normalizeReviewReceiptReviewerProvenance } from '../../gate-runtime/review-context';
import { navigationEventAtSequence, navigationEventSequence, navigationLatestEvent, navigationLatestReview,
    navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import {
    validateHistoricalReviewRecordedTelemetryEventMatch,
    type ReviewReuseTelemetryEventLike
} from '../review-reuse/review-reuse-telemetry';
import { isPlainRecord, normalizeSha256Text } from './task-audit-summary-review-common';

function readEventTaskSequence(event: ReviewReuseTelemetryEventLike): number | null {
    const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
    const sequence = typeof integrity?.task_sequence === 'number'
        ? integrity.task_sequence
        : Number(integrity?.task_sequence);
    return Number.isInteger(sequence) ? sequence : null;
}

export function findLatestEventTaskSequenceForTypes(
    events: readonly ReviewReuseTelemetryEventLike[] | undefined,
    eventTypes: readonly string[]
): number | null {
    if (!events) {
        return null;
    }
    const normalizedEventTypes = new Set(eventTypes.map((eventType) => (countNextStepWork('visit:task-audit-summary-review-integrity:86'), eventType.trim().toUpperCase())));
    let latestSequence: number | null = null;
    const query = navigationQueryForEvents(events);
    if (query?.ordered) {
        for (const type of normalizedEventTypes) {
            const event = navigationLatestEvent(query, type, true);
            if (event) latestSequence = Math.max(latestSequence ?? -Infinity, navigationEventSequence(event));
        }
        return latestSequence;
    }
    for (const event of events) {
        countNextStepWork('visit:task-audit-summary-review-integrity:88');
        if (!normalizedEventTypes.has(String(event.event_type || '').trim().toUpperCase())) {
            continue;
        }
        const sequence = readEventTaskSequence(event);
        if (sequence != null) {
            latestSequence = latestSequence == null ? sequence : Math.max(latestSequence, sequence);
        }
    }
    return latestSequence;
}

export function findFreshReviewTelemetryIssue(options: {
    reviewType: string; repoRoot: string | null | undefined; taskId: string; events: readonly ReviewReuseTelemetryEventLike[] | undefined;
    latestCompileTaskSequence: number | null; latestReviewGateTaskSequence: number | null; receiptPath: string; receiptSha256: string; receipt: Record<string, unknown>;
    reviewContextSha256: string; reviewTreeStateSha256: string; reviewArtifactSha256: string; reviewerExecutionMode: string; reviewerIdentity: string; reviewerProvenance: Record<string, unknown> | null;
    allowDomainScopeTelemetryOmission?: boolean;
}): string | null {
    if (!options.repoRoot) {
        return `${options.reviewType}: fresh review evidence cannot be validated without repo root`;
    }
    if (!options.events) {
        return `${options.reviewType}: fresh review evidence cannot be validated without task timeline`;
    }
    if (options.latestCompileTaskSequence == null) {
        return `${options.reviewType}: fresh review evidence cannot locate current compile telemetry`;
    }
    if (options.latestReviewGateTaskSequence == null) {
        return `${options.reviewType}: fresh review evidence cannot locate current required-reviews gate telemetry`;
    }
    if (options.latestReviewGateTaskSequence <= options.latestCompileTaskSequence) {
        return `${options.reviewType}: current required-reviews gate telemetry is not after the current compile telemetry`;
    }
    const repoRoot = options.repoRoot, maxTaskSequenceExclusive = options.latestReviewGateTaskSequence;
    const matchEvent = (event: ReviewReuseTelemetryEventLike) => validateHistoricalReviewRecordedTelemetryEventMatch({
            event,
            repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            receiptPath: options.receiptPath,
            receiptSha256: options.receiptSha256,
            reviewContextSha256: options.reviewContextSha256,
            reviewContextReuseSha256: normalizeSha256Text(options.receipt.review_context_reuse_sha256) || undefined,
            reviewTreeStateSha256: options.reviewTreeStateSha256 || undefined,
            reviewScopeSha256: options.allowDomainScopeTelemetryOmission
                ? undefined
                : normalizeSha256Text(options.receipt.review_scope_sha256) || undefined,
            codeScopeSha256: options.allowDomainScopeTelemetryOmission
                ? undefined
                : normalizeSha256Text(options.receipt.code_scope_sha256) || undefined,
            reviewArtifactSha256: options.reviewArtifactSha256,
            reviewerExecutionMode: options.reviewerExecutionMode,
            reviewerIdentity: options.reviewerIdentity,
            reviewerProvenance: options.reviewerProvenance,
            maxTaskSequenceExclusive,
            verifyReceiptSnapshot: true
        });
    const query = navigationQueryForEvents(options.events);
    if (query?.ordered) {
        // Native rejection is global: ANY lane recorded after the gate invalidates fresh attestation.
        const latestAny = navigationLatestEvent(query, 'REVIEW_RECORDED', true);
        if (latestAny && navigationEventSequence(latestAny) >= options.latestReviewGateTaskSequence)
            return `${options.reviewType}: review recorded after current required-reviews gate`;
        const current = navigationLatestReview(query, options.reviewType, true);
        if (current && navigationEventSequence(current) > options.latestCompileTaskSequence) {
            const match = matchEvent(current);
            if (match.matched) return findFreshReviewerInvocationTelemetryIssue({ ...options,
                events: options.events, latestReviewRecordedTaskSequence: navigationEventSequence(current) });
        }
        // A nonmatching latest record does not prove that an older receipt binding is absent.
        // Keep the exact original scan, validation reads and final diagnostic on this path.
    }
    let lastReason: string | null = null;
    for (const event of countNextStepArrayCopy('visit:task-audit-summary-review-integrity:copy:124', [...options.events]).sort((left, right) =>
        (countNextStepWork('visit:task-audit-summary-review-integrity:122'), (readEventTaskSequence(right) ?? 0) - (readEventTaskSequence(left) ?? 0))
    )) {
        countNextStepWork('visit:task-audit-summary-review-integrity:122');
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEW_RECORDED') {
            continue;
        }
        const taskSequence = readEventTaskSequence(event);
        if (taskSequence != null && taskSequence <= options.latestCompileTaskSequence) {
            continue;
        }
        if (taskSequence != null && taskSequence >= options.latestReviewGateTaskSequence) {
            return `${options.reviewType}: review recorded after current required-reviews gate`;
        }
        const match = matchEvent(event);
        if (match.matched) {
            return findFreshReviewerInvocationTelemetryIssue({
                ...options,
                events: options.events,
                latestReviewRecordedTaskSequence: taskSequence
            });
        }
        if (match.reason && match.reason !== 'wrong_event_type') {
            lastReason = match.reason;
        }
    }
    return `${options.reviewType}: missing current-cycle REVIEW_RECORDED telemetry or snapshot binding` +
        `${lastReason ? ` (${lastReason})` : ''}`;
}

function findFreshReviewerInvocationTelemetryIssue(options: {
    reviewType: string; taskId: string; events: readonly ReviewReuseTelemetryEventLike[]; latestCompileTaskSequence: number | null; latestReviewRecordedTaskSequence: number | null;
    reviewerExecutionMode: string; reviewerIdentity: string; reviewContextSha256: string; reviewTreeStateSha256: string; reviewerProvenance: Record<string, unknown> | null;
}): string | null {
    const provenance = normalizeReviewReceiptReviewerProvenance(options.reviewerProvenance);
    if (!provenance || provenance.attestation_type !== 'reviewer_invocation_attestation') {
        return `${options.reviewType}: missing matching REVIEWER_INVOCATION_ATTESTED telemetry`;
    }
    const provenanceReviewContextSha256 = String(provenance.review_context_sha256 || '').trim().toLowerCase();
    if (
        provenance.task_id !== options.taskId
        || provenance.review_type !== options.reviewType
        || provenance.reviewer_execution_mode !== options.reviewerExecutionMode
        || provenance.reviewer_identity !== options.reviewerIdentity
        || !provenanceReviewContextSha256
        || (options.reviewTreeStateSha256 && provenance.review_tree_state_sha256 !== options.reviewTreeStateSha256)
    ) {
        return `${options.reviewType}: reviewer invocation provenance does not match receipt`;
    }
    const query = navigationQueryForEvents(options.events);
    const selected = query?.ordered ? navigationEventAtSequence(query, Number(provenance.task_sequence)) : null;
    const candidates = query?.ordered ? (selected ? [selected] : []) : options.events;
    for (const event of candidates) {
        countNextStepWork('visit:task-audit-summary-review-integrity:192');
        if (String(event.event_type || '').trim().toUpperCase() !== 'REVIEWER_INVOCATION_ATTESTED') { continue; }
        const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
        const taskSequence = readEventTaskSequence(event);
        if (taskSequence == null || taskSequence <= (options.latestCompileTaskSequence ?? 0) || (options.latestReviewRecordedTaskSequence != null && taskSequence >= options.latestReviewRecordedTaskSequence)) { continue; }
        const details = isPlainRecord(event.details) ? event.details : {};
        const eventReviewTreeStateSha256 = normalizeSha256Text(details.review_tree_state_sha256 ?? details.reviewTreeStateSha256);
        if (taskSequence === provenance.task_sequence && normalizeSha256Text(integrity.event_sha256) === provenance.event_sha256 && (integrity.prev_event_sha256 == null ? null : normalizeSha256Text(integrity.prev_event_sha256)) === provenance.prev_event_sha256 && String(details.task_id ?? details.taskId ?? '').trim() === options.taskId && String(details.review_type ?? details.reviewType ?? '').trim().toLowerCase() === options.reviewType && String(details.reviewer_execution_mode ?? details.reviewerExecutionMode ?? '').trim() === options.reviewerExecutionMode && String(details.reviewer_identity ?? details.reviewerIdentity ?? details.reviewer_session_id ?? details.reviewerSessionId ?? '').trim() === options.reviewerIdentity && normalizeSha256Text(details.review_context_sha256 ?? details.reviewContextSha256) === provenanceReviewContextSha256 && (!options.reviewTreeStateSha256 || eventReviewTreeStateSha256 === options.reviewTreeStateSha256) && normalizeSha256Text(details.routing_event_sha256 ?? details.routingEventSha256) === provenance.routing_event_sha256) { return null; }
    }
    return `${options.reviewType}: missing matching REVIEWER_INVOCATION_ATTESTED telemetry`;
}
