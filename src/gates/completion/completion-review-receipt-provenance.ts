import {
    normalizeCompatibilityReviewerExecutionMode,
    normalizeReviewProvenanceUtcTimestamp
} from '../../gate-runtime/review-context';
import type { NormalizedReviewReceiptEvidenceFields } from '../review/review-evidence-contract';
import {
    findLatestTimelineEvent,
    normalizeTimelineDetailString,
    type TimelineEventEntry
} from './completion-evidence';
import { eventNamesReview, type RequiredReviewLane, type ReviewCycleTimeline } from './completion-review-skill-telemetry';

type ReviewerProvenance = NonNullable<NormalizedReviewReceiptEvidenceFields['reviewerProvenance']>;

const PROVENANCE_TIMESTAMPS = [
    ['launch_prepared_at_utc', 'launchPreparedAtUtc'],
    ['launched_at_utc', 'launchedAtUtc'],
    ['launch_completed_at_utc', 'launchCompletedAtUtc'],
    ['invocation_attested_at_utc', 'invocationAttestedAtUtc']
] as const;

function timestampProvenanceMatchesEventDetails(
    details: Record<string, unknown> | null | undefined,
    provenanceValue: string | null | undefined,
    snakeKey: string,
    camelKey: string
): boolean {
    const rawValue = details?.[snakeKey] ?? details?.[camelKey];
    const rawText = String(rawValue || '').trim();
    if (!rawText) {
        return provenanceValue == null;
    }
    const eventValue = normalizeReviewProvenanceUtcTimestamp(rawText);
    return !!eventValue && provenanceValue === eventValue;
}

function eventIntegrityMatchesProvenance(entry: TimelineEventEntry, provenance: ReviewerProvenance): boolean {
    return entry.integrity?.task_sequence === provenance.task_sequence
        && normalizeTimelineDetailString(entry.integrity?.event_sha256) === provenance.event_sha256
        && normalizeTimelineDetailString(entry.integrity?.prev_event_sha256) === provenance.prev_event_sha256;
}

/** The routing event of the current cycle that the receipt's reviewer provenance names. */
export function findAttestedRoutingEvent(
    lane: RequiredReviewLane,
    timeline: ReviewCycleTimeline,
    receiptFields: NormalizedReviewReceiptEvidenceFields
): TimelineEventEntry | null {
    const provenance = receiptFields.reviewerProvenance;
    if (!provenance) return null;
    const { compilePassSequence } = timeline;
    const cycleFloorSequence = compilePassSequence == null || lane.phaseSequence == null
        ? compilePassSequence ?? lane.phaseSequence
        : Math.max(compilePassSequence, lane.phaseSequence);
    return findLatestTimelineEvent(timeline.events, (entry) => (
        (cycleFloorSequence == null || entry.sequence > cycleFloorSequence)
        && entry.event_type === 'REVIEWER_DELEGATION_ROUTED'
        && eventNamesReview(entry, lane.key)
        && normalizeCompatibilityReviewerExecutionMode(entry.details?.reviewer_execution_mode ?? entry.details?.reviewerExecutionMode) === receiptFields.reviewerExecutionMode
        && normalizeTimelineDetailString(entry.details?.reviewer_session_id ?? entry.details?.reviewerSessionId) === receiptFields.reviewerIdentity
        && (receiptFields.reviewerExecutionMode !== 'same_agent_fallback'
            || normalizeTimelineDetailString(entry.details?.reviewer_fallback_reason ?? entry.details?.reviewerFallbackReason) === receiptFields.reviewerFallbackReason)
        && eventIntegrityMatchesProvenance(entry, provenance)
    ));
}

/** The launch attestation event that the receipt's reviewer provenance names, for the reviewed tree state. */
export function findInvocationAttestationEvent(
    key: string,
    events: readonly TimelineEventEntry[],
    receiptFields: NormalizedReviewReceiptEvidenceFields,
    expectedReviewTreeStateSha256: string | null
): TimelineEventEntry | null {
    const provenance = receiptFields.reviewerProvenance;
    if (provenance?.attestation_type !== 'reviewer_invocation_attestation') return null;
    const provenanceTreeStateSha256 = normalizeTimelineDetailString(provenance.review_tree_state_sha256);
    return findLatestTimelineEvent(events, (entry) => {
        const details = entry.details;
        const detailsTaskId = normalizeTimelineDetailString(details?.task_id ?? details?.taskId);
        const detailsReviewerIdentity = normalizeTimelineDetailString(
            details?.reviewer_session_id
                ?? details?.reviewerSessionId
                ?? details?.reviewer_identity
                ?? details?.reviewerIdentity
        );
        return (
            entry.event_type === 'REVIEWER_INVOCATION_ATTESTED'
            && (!detailsTaskId || detailsTaskId === provenance.task_id)
            && normalizeTimelineDetailString(details?.review_type ?? details?.reviewType) === key
            && normalizeCompatibilityReviewerExecutionMode(details?.reviewer_execution_mode ?? details?.reviewerExecutionMode) === receiptFields.reviewerExecutionMode
            && detailsReviewerIdentity === receiptFields.reviewerIdentity
            && normalizeTimelineDetailString(details?.review_context_sha256 ?? details?.reviewContextSha256) === provenance.review_context_sha256
            && (!expectedReviewTreeStateSha256 || (
                provenanceTreeStateSha256 === expectedReviewTreeStateSha256
                && normalizeTimelineDetailString(details?.review_tree_state_sha256 ?? details?.reviewTreeStateSha256) === expectedReviewTreeStateSha256
            ))
            && normalizeTimelineDetailString(details?.routing_event_sha256 ?? details?.routingEventSha256) === provenance.routing_event_sha256
            && eventIntegrityMatchesProvenance(entry, provenance)
            && PROVENANCE_TIMESTAMPS.every(([snakeKey, camelKey]) => (
                timestampProvenanceMatchesEventDetails(details, provenance[snakeKey], snakeKey, camelKey)
            ))
        );
    });
}
