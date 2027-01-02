import { countNextStepWork } from '../../core/next-step-measurement';
import { isProviderOwnedReviewOutputCorrectionSessionAttestationSource } from '../review/review-output-correction';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import { isPlainRecord } from './task-audit-summary-review-common';

export interface ReviewOutputCorrectionTransportAudit {
    task_id?: string | null;
    task_sequence?: number | null;
    event_sha256?: string | null;
    audit_scope?: 'CURRENT' | 'SUPERSEDED_CYCLE';
    superseded_by_compile_event_sha256?: string | null;
    superseded_by_restart_event_sha256?: string | null;
    timestamp_utc: string | null;
    event_type: string;
    review_type: string;
    transport:
        | 'validation_rejection'
        | 'live_reviewer_continuation'
        | 'api_conversation_continuation'
        | 'correction_only_invocation'
        | 'full_reviewer_relaunch'
        | 'invocation_attestation'
        | 'acceptance';
    session_availability: string | null;
    correction_attempt: number | null;
    correction_package_sha256: string | null;
    reviewer_invocation_event_sha256: string | null;
    provider_capabilities_sha256: string | null;
    evidence_valid: boolean;
    violations: string[];
}

export function stringValue(value: unknown): string | null {
    const normalized = String(value || '').trim();
    return normalized || null;
}

export function isSha256(value: string | null): value is string {
    return !!value && /^[0-9a-f]{64}$/u.test(value);
}

export function isCanonicalCorrectionReviewType(value: string | null): value is string {
    return !!value && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value);
}

export function correctionAuditEventBinding(event: ReviewReuseTelemetryEventLike): {
    task_id: string | null;
    task_sequence: number | null;
    event_sha256: string | null;
} {
    const details = isPlainRecord(event.details) ? event.details : {};
    const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
    return {
        task_id: stringValue(details.task_id),
        task_sequence: typeof integrity.task_sequence === 'number'
            && Number.isInteger(integrity.task_sequence) && integrity.task_sequence > 0
            ? integrity.task_sequence : null,
        event_sha256: stringValue(integrity.event_sha256)
    };
}

export interface IndexedCorrectionEvent {
    eventIndex: number;
    timestampUtc: string | null;
    details: Record<string, unknown>;
    nativeInvocationBindingValid?: boolean;
}

export type CorrectionTransportSelection = Exclude<
    ReviewOutputCorrectionTransportAudit['transport'],
    'invocation_attestation' | 'acceptance'
>;

export type CorrectionContinuationTransport = Exclude<
    CorrectionTransportSelection,
    'validation_rejection'
>;

export interface IndexedCorrectionTransportEvent extends IndexedCorrectionEvent {
    eventSha256?: string | null;
    eventType: string;
    transport: CorrectionTransportSelection;
}

export interface CorrectionTransportEventCollection {
    transportEvents: readonly IndexedCorrectionTransportEvent[];
    acceptedCorrectionResponses: readonly IndexedCorrectionEvent[];
    correctionInvocationAttestations: readonly IndexedCorrectionEvent[];
    evidenceWindowsBySelectionIndex: ReadonlyMap<number, CorrectionTransportEvidenceWindow>;
    reviewerInvocationsBySha256: ReadonlyMap<string, readonly IndexedCorrectionEvent[]>;
    selectionsByPreviousPackage: ReadonlyMap<string, readonly IndexedCorrectionEvent[]>;
    selectionEventsByIndex: ReadonlyMap<number, IndexedCorrectionTransportEvent>;
    nextSelectionIndexByEventIndex: ReadonlyMap<number, number>;
}

export interface CorrectionTransportEvidenceWindow {
    acceptedResponses: IndexedCorrectionEvent[];
    invocationAttestations: IndexedCorrectionEvent[];
    retryRejections: IndexedCorrectionEvent[];
}

export interface CorrectionTransportWorkMetrics {
    timeline_events_indexed: number;
    evidence_events_windowed: number;
    evidence_candidates_examined: number;
    selection_candidates_examined: number;
    artifact_reads: number;
    artifact_read_cache_hits: number;
    artifact_hash_reads: number;
    artifact_hash_cache_hits: number;
}

/** One transport event as it describes its own package, reviewer and provider; nothing here is verified yet. */
export interface CorrectionTransportClaim extends IndexedCorrectionTransportEvent {
    taskId: string | null;
    reviewType: string;
    sessionAvailability: string | null;
    correctionAttempt: number | null;
    packageSha256: string | null;
    previousPackageSha256: string | null;
    /** For an API response, the rejection preceded a separate stateless selection. */
    rejectionPackageSha256?: string | null;
    reviewerIdentity: string | null;
    reviewerAttemptId: string | null;
    reviewerInvocationEventSha256: string | null;
    providerId: string | null;
    providerInvocationId: string | null;
    providerCapabilitiesSha256: string | null;
}

/** Recording a response on the original delegation does not reissue the pending package. */
export function isDirectCorrectionResponse(claim: CorrectionTransportClaim): boolean {
    const { details, transport } = claim;
    return (transport === 'live_reviewer_continuation' || transport === 'api_conversation_continuation')
        && isSha256(claim.packageSha256) && claim.packageSha256 === claim.previousPackageSha256
        && isSha256(claim.eventSha256 ?? null) && !!stringValue(details.provider_response_output_path)
        && details.selected_transport === transport
        && details.availability_evidence_type === 'provider_native_session_receipt'
        && details.availability_provider_invocation_event_sha256 === claim.reviewerInvocationEventSha256
        && isSha256(stringValue(details.availability_provider_response_sha256));
}

export function readCorrectionTransportClaim(event: IndexedCorrectionTransportEvent): CorrectionTransportClaim {
    const { details } = event;
    const attempt = details.correction_attempt;
    return {
        ...event,
        taskId: stringValue(details.task_id),
        reviewType: stringValue(details.review_type) || 'unknown',
        sessionAvailability: stringValue(details.session_availability),
        correctionAttempt: typeof attempt === 'number' && Number.isInteger(attempt) && attempt > 0 ? attempt : null,
        packageSha256: stringValue(details.correction_package_sha256),
        previousPackageSha256: stringValue(details.previous_correction_package_sha256),
        reviewerIdentity: stringValue(details.reviewer_identity),
        reviewerAttemptId: stringValue(details.reviewer_attempt_id),
        reviewerInvocationEventSha256: stringValue(details.reviewer_invocation_event_sha256),
        providerId: stringValue(details.provider_id),
        providerInvocationId: stringValue(details.provider_invocation_id),
        providerCapabilitiesSha256: stringValue(details.provider_capabilities_sha256)
    };
}

const CORRECTION_TRANSPORT_BY_EVENT_TYPE = new Map<string, CorrectionTransportSelection>([
    ['REVIEW_OUTPUT_CORRECTION_REQUIRED', 'validation_rejection'],
    ['REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION', 'live_reviewer_continuation'],
    ['REVIEW_OUTPUT_CORRECTION_API_CONTINUATION', 'api_conversation_continuation'],
    ['REVIEW_OUTPUT_CORRECTION_ONLY_INVOCATION', 'correction_only_invocation'],
    ['REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED', 'full_reviewer_relaunch']
]);

const CORRECTION_SELECTION_EVENT_TYPES = new Set([
    'REVIEW_OUTPUT_CORRECTION_LIVE_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_API_CONTINUATION',
    'REVIEW_OUTPUT_CORRECTION_ONLY_INVOCATION',
    'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'
]);

function appendCorrectionEvent(
    index: Map<string, IndexedCorrectionEvent[]>,
    reviewType: string | null,
    event: IndexedCorrectionEvent
): void {
    if (!reviewType) {
        return;
    }
    const indexedEvents = index.get(reviewType);
    if (indexedEvents) {
        indexedEvents.push(event);
        return;
    }
    index.set(reviewType, [event]);
}

export function filterCorrectionEvents(
    events: readonly IndexedCorrectionEvent[],
    workMetrics: CorrectionTransportWorkMetrics,
    predicate: (event: IndexedCorrectionEvent) => boolean
): IndexedCorrectionEvent[] {
    const matches: IndexedCorrectionEvent[] = [];
    for (const event of events) {
        countNextStepWork('visit:findings_event');
        workMetrics.evidence_candidates_examined += 1;
        if (predicate(event)) {
            matches.push(event);
        }
    }
    return matches;
}

export function findCorrectionEvent(
    events: readonly IndexedCorrectionEvent[],
    workMetrics: CorrectionTransportWorkMetrics,
    predicate: (event: IndexedCorrectionEvent) => boolean
): IndexedCorrectionEvent | undefined {
    for (const event of events) {
        countNextStepWork('visit:findings_event');
        workMetrics.evidence_candidates_examined += 1;
        if (predicate(event)) {
            return event;
        }
    }
    return undefined;
}

export function hasCorrectionSelection(
    events: readonly IndexedCorrectionEvent[],
    workMetrics: CorrectionTransportWorkMetrics,
    predicate: (event: IndexedCorrectionEvent) => boolean
): boolean {
    for (const event of events) {
        countNextStepWork('visit:findings_event');
        workMetrics.selection_candidates_examined += 1;
        if (predicate(event)) {
            return true;
        }
    }
    return false;
}

function isNativeCorrectionLaunchBound(
    launch: IndexedCorrectionEvent,
    details: Record<string, unknown>,
    selected: Record<string, unknown>
): boolean {
    const input = launch.details;
    return input.task_id === selected.task_id && input.review_type === selected.review_type
        && input.reviewer_execution_mode === 'delegated_subagent'
        && input.invocation_role === 'review_output_correction'
        && input.reviewer_identity === details.correction_producer_identity
        && input.provider_invocation_id === details.provider_invocation_id
        && input.reviewer_launch_attempt_id === details.provider_invocation_id
        && input.launch_input_mode === 'review_output_correction_artifact'
        && input.launch_input_sha256 === selected.correction_package_sha256
        && input.correction_artifact_sha256 === selected.correction_package_sha256
        && input.original_reviewer_invocation_event_sha256 === selected.reviewer_invocation_event_sha256
        && isSha256(stringValue(input.reviewer_launch_artifact_sha256))
        && input.correction_launch_artifact_sha256 === input.reviewer_launch_artifact_sha256
        && input.reviewer_launch_attestation_source === details.attestation_source
        && isProviderOwnedReviewOutputCorrectionSessionAttestationSource(stringValue(details.attestation_source) || '');
}

function bindNativeCorrectionInvocation(options: {
    event: IndexedCorrectionEvent;
    eventSha256: string | null;
    selection: IndexedCorrectionTransportEvent | undefined;
    reviewerInvocations: ReadonlyMap<string, readonly IndexedCorrectionEvent[]>;
}): Record<string, unknown> | null {
    const { event, eventSha256, selection, reviewerInvocations } = options;
    const details = event.details, selected = selection?.details;
    const launchHash = stringValue(details.provider_invocation_event_sha256);
    const launches = launchHash ? reviewerInvocations.get(launchHash) || [] : [];
    const launch = launches.length === 1 ? launches[0] : null;
    if (!selection || !selected || !launch || !isSha256(eventSha256)
        || selection.transport !== 'correction_only_invocation'
        || launch.eventIndex <= selection.eventIndex || launch.eventIndex >= event.eventIndex
        || details.task_id !== selected.task_id || details.review_type !== selected.review_type
        || details.original_reviewer_identity !== selected.reviewer_identity
        || details.reviewer_identity !== details.correction_producer_identity
        || details.reviewer_attempt_id !== selected.reviewer_attempt_id
        || details.correction_attempt !== selected.correction_attempt
        || details.launch_input_mode !== 'review_output_correction_artifact_path'
        || details.launch_input_sha256 !== selected.correction_package_sha256
        || details.correction_package_sha256 !== selected.correction_package_sha256
        || details.correction_artifact_sha256 !== selected.correction_artifact_sha256
        || details.availability_evidence_type !== 'provider_native_response_receipt'
        || details.availability_attestation_source !== details.attestation_source
        || !isSha256(stringValue(details.availability_provider_response_sha256))
        || !isNativeCorrectionLaunchBound(launch, details, selected)) return null;
    const derived = {
        reviewer_invocation_event_sha256: selected.reviewer_invocation_event_sha256,
        corrected_output_sha256: details.availability_provider_response_sha256,
        provider_response_event_sha256: eventSha256
    };
    if (Object.entries(derived).some(([key, value]) =>
        (countNextStepWork('visit:task-audit-summary-review-findings:event:751'), Object.prototype.hasOwnProperty.call(details, key) && details[key] !== value))) return null;
    return { ...details, ...derived };
}

export function collectCorrectionTransportEvents(
    events: readonly ReviewReuseTelemetryEventLike[],
    options: {
        taskId: string;
        authorizedReviewTypes: ReadonlySet<string>;
        workMetrics: CorrectionTransportWorkMetrics;
    }
): CorrectionTransportEventCollection {
    const transportEvents: IndexedCorrectionTransportEvent[] = [];
    const acceptedCorrectionResponses: IndexedCorrectionEvent[] = [];
    const correctionInvocationAttestations: IndexedCorrectionEvent[] = [];
    const evidenceWindowsBySelectionIndex = new Map<number, CorrectionTransportEvidenceWindow>();
    const reviewerInvocationsBySha256 = new Map<string, IndexedCorrectionEvent[]>();
    const selectionsByPreviousPackage = new Map<string, IndexedCorrectionEvent[]>();
    const selectionEventsByIndex = new Map<number, IndexedCorrectionTransportEvent>();
    const nextSelectionIndexByEventIndex = new Map<number, number>();
    const latestSelectionIndexByReviewType = new Map<string, number>();

    for (const [eventIndex, event] of events.entries()) {
        countNextStepWork('visit:findings_event');
        options.workMetrics.timeline_events_indexed += 1;
        const eventType = String(event.event_type || '').trim().toUpperCase();
        const details = isPlainRecord(event.details) ? event.details : {};
        const eventRecord = event as unknown as Record<string, unknown>;
        const indexedEvent: IndexedCorrectionEvent = {
            eventIndex,
            timestampUtc: stringValue(eventRecord.timestamp_utc),
            details
        };
        const transport = CORRECTION_TRANSPORT_BY_EVENT_TYPE.get(eventType);
        if (transport) {
            transportEvents.push({ ...indexedEvent, eventType, transport, eventSha256: correctionAuditEventBinding(event).event_sha256 });
        }
        const indexedReviewTypeValue = stringValue(details.review_type);
        const indexedReviewType = isCanonicalCorrectionReviewType(indexedReviewTypeValue)
            && options.authorizedReviewTypes.has(indexedReviewTypeValue)
            ? indexedReviewTypeValue
            : null;
        const integrity = isPlainRecord(event.integrity) ? event.integrity : {};
        const reviewerInvocationEventSha256 = stringValue(integrity.event_sha256);
        const activeSelectionIndex = indexedReviewType
            ? latestSelectionIndexByReviewType.get(indexedReviewType)
            : undefined;
        const activeEvidenceWindow = activeSelectionIndex === undefined
            ? undefined
            : evidenceWindowsBySelectionIndex.get(activeSelectionIndex);
        const recordInActiveWindow = (kind: keyof CorrectionTransportEvidenceWindow, evidence: IndexedCorrectionEvent): void => {
            if (!activeEvidenceWindow) return;
            activeEvidenceWindow[kind].push(evidence);
            options.workMetrics.evidence_events_windowed += 1;
        };
        if (
            eventType === 'REVIEWER_INVOCATION_ATTESTED'
            && isSha256(reviewerInvocationEventSha256)
        ) {
            appendCorrectionEvent(
                reviewerInvocationsBySha256,
                reviewerInvocationEventSha256,
                indexedEvent
            );
        } else if (eventType === 'REVIEW_OUTPUT_CORRECTION_ACCEPTED') {
            acceptedCorrectionResponses.push(indexedEvent);
            recordInActiveWindow('acceptedResponses', indexedEvent);
        } else if (eventType === 'REVIEW_OUTPUT_CORRECTION_INVOCATION_ATTESTED') {
            const nativeDetails = details.state === eventType
                ? bindNativeCorrectionInvocation({ event: indexedEvent,
                    eventSha256: reviewerInvocationEventSha256,
                    selection: activeSelectionIndex === undefined ? undefined : selectionEventsByIndex.get(activeSelectionIndex),
                    reviewerInvocations: reviewerInvocationsBySha256 })
                : null;
            const attestationEvent = details.state === eventType
                ? { ...indexedEvent, details: nativeDetails || details, nativeInvocationBindingValid: nativeDetails !== null }
                : indexedEvent;
            correctionInvocationAttestations.push(attestationEvent);
            recordInActiveWindow('invocationAttestations', attestationEvent);
        } else if (eventType === 'REVIEW_OUTPUT_CORRECTION_REQUIRED') {
            recordInActiveWindow('retryRejections', indexedEvent);
        }
        if (
            !CORRECTION_SELECTION_EVENT_TYPES.has(eventType)
            || stringValue(details.task_id) !== options.taskId
            || !indexedReviewType
            || !transport
        ) {
            continue;
        }
        const selectionEvent = { ...indexedEvent, eventType, transport, eventSha256: reviewerInvocationEventSha256 };
        selectionEventsByIndex.set(eventIndex, selectionEvent);
        evidenceWindowsBySelectionIndex.set(eventIndex, {
            acceptedResponses: [],
            invocationAttestations: [],
            retryRejections: []
        });
        const previousPackageSha256 = stringValue(details.previous_correction_package_sha256);
        if (isSha256(previousPackageSha256)) {
            appendCorrectionEvent(
                selectionsByPreviousPackage,
                previousPackageSha256,
                indexedEvent
            );
        }
        const previousSelectionIndex = latestSelectionIndexByReviewType.get(indexedReviewType);
        if (previousSelectionIndex !== undefined) {
            nextSelectionIndexByEventIndex.set(previousSelectionIndex, eventIndex);
        }
        latestSelectionIndexByReviewType.set(indexedReviewType, eventIndex);
    }

    return {
        transportEvents,
        acceptedCorrectionResponses,
        correctionInvocationAttestations,
        evidenceWindowsBySelectionIndex,
        reviewerInvocationsBySha256,
        selectionsByPreviousPackage,
        selectionEventsByIndex,
        nextSelectionIndexByEventIndex
    };
}
