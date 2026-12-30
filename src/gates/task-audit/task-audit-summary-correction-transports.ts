import { countNextStepWork } from '../../core/next-step-measurement';
import {
    computeReviewOutputCorrectionProviderCapabilitiesSha256,
    isProviderOwnedReviewOutputCorrectionSessionAttestationSource,
    requiresReviewOutputCorrectionFailClosedAvailabilityEvidence,
    REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
} from '../review/review-output-correction';
import type { ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import {
    validateTerminalCorrectionRejectionArtifact,
    type CorrectionArtifactSource
} from './task-audit-summary-correction-artifacts';
import {
    collectCorrectionTransportEvents,
    correctionAuditEventBinding,
    hasCorrectionSelection,
    isCanonicalCorrectionReviewType,
    isDirectCorrectionResponse,
    isSha256,
    readCorrectionTransportClaim,
    stringValue,
    type CorrectionContinuationTransport,
    type CorrectionTransportClaim,
    type CorrectionTransportEventCollection,
    type CorrectionTransportWorkMetrics,
    type IndexedCorrectionEvent,
    type ReviewOutputCorrectionTransportAudit
} from './task-audit-summary-correction-events';
import {
    validateHistoricalCorrectionTransport,
    validatePersistedCorrectionTransport,
    type ConsumedCorrectionEvidence
} from './task-audit-summary-correction-provenance';
import { isPlainRecord } from './task-audit-summary-review-common';

type SelectionClaim = CorrectionTransportClaim & { transport: CorrectionContinuationTransport };

/** Packages seen so far. A selection may answer each required package once, and only after its rejection. */
interface CorrectionPackageLedger {
    required: Map<string, CorrectionTransportClaim>;
    observedRejections: Set<string>;
    answered: Set<string>;
}

const MISSING_CAPABILITY_VIOLATIONS: Readonly<Partial<Record<CorrectionContinuationTransport, string>>> = {
    live_reviewer_continuation: 'Live continuation was selected without provider capability evidence.',
    api_conversation_continuation: 'API continuation was selected without provider capability evidence.',
    correction_only_invocation: 'Correction-only fallback was selected without provider capability evidence.'
};

function hasTrustedOriginalReviewerInvocation(
    claim: CorrectionTransportClaim,
    taskId: string,
    reviewerInvocationsBySha256: CorrectionTransportEventCollection['reviewerInvocationsBySha256']
): boolean {
    if (
        !claim.reviewerIdentity
        || !claim.reviewerAttemptId
        || !claim.providerId
        || !claim.providerInvocationId
        || !isSha256(claim.reviewerInvocationEventSha256)
    ) {
        return false;
    }
    const candidates = reviewerInvocationsBySha256.get(claim.reviewerInvocationEventSha256) || [];
    if (candidates.length !== 1) {
        return false;
    }
    const candidate = candidates[0];
    const details = candidate.details;
    const originalProviderId = stringValue(
        details.execution_provider
        ?? details.provider
        ?? details.provider_family
        ?? details.reviewer_launch_tool
        ?? details.launch_tool
    );
    const originalAttemptId = Object.prototype.hasOwnProperty.call(details, 'reviewer_launch_attempt_id')
        ? stringValue(details.reviewer_launch_attempt_id)
        : stringValue(details.provider_invocation_id);
    return candidate.eventIndex < claim.eventIndex
        && stringValue(details.task_id) === taskId
        && stringValue(details.review_type) === claim.reviewType
        && stringValue(details.reviewer_execution_mode) === 'delegated_subagent'
        && stringValue(details.reviewer_identity) === claim.reviewerIdentity
        && originalAttemptId === claim.reviewerAttemptId
        && originalProviderId === claim.providerId
        && stringValue(details.provider_invocation_id) === claim.providerInvocationId
        && isSha256(stringValue(details.reviewer_launch_artifact_sha256))
        && isProviderOwnedReviewOutputCorrectionSessionAttestationSource(
            stringValue(details.reviewer_launch_attestation_source) || ''
        );
}

function answersRejection(selection: IndexedCorrectionEvent, taskId: string, rejection: CorrectionTransportClaim): boolean {
    const details = selection.details;
    return selection.eventIndex > rejection.eventIndex
        && stringValue(details.task_id) === taskId
        && stringValue(details.review_type) === rejection.reviewType
        && details.correction_attempt === rejection.correctionAttempt
        && stringValue(details.reviewer_identity) === rejection.reviewerIdentity
        && stringValue(details.reviewer_attempt_id) === rejection.reviewerAttemptId
        && stringValue(details.provider_id) === rejection.providerId
        && stringValue(details.provider_invocation_id) === rejection.providerInvocationId
        && stringValue(details.reviewer_invocation_event_sha256) === rejection.reviewerInvocationEventSha256;
}

/** Registers the rejected package. The rejection must own an intact artifact until a selection answers it. */
function auditValidationRejection(
    claim: CorrectionTransportClaim,
    bound: boolean,
    selectionsByPreviousPackage: CorrectionTransportEventCollection['selectionsByPreviousPackage'],
    ledger: CorrectionPackageLedger,
    source: CorrectionArtifactSource
): string[] {
    const violations: string[] = [];
    if (!claim.reviewerIdentity) {
        violations.push('Correction validation rejection lacks reviewer identity evidence.');
    }
    if (!claim.reviewerAttemptId) {
        violations.push('Correction validation rejection lacks reviewer attempt evidence.');
    }
    if (!isSha256(claim.reviewerInvocationEventSha256)) {
        violations.push('Correction validation rejection lacks reviewer invocation evidence.');
    }
    if (violations.length > 0 || !bound || !isSha256(claim.packageSha256) || !claim.correctionAttempt) {
        return violations;
    }
    if (ledger.observedRejections.has(claim.packageSha256)) {
        return ['Correction validation rejection is duplicate or replayed for the same correction package.'];
    }
    ledger.observedRejections.add(claim.packageSha256);
    const answered = hasCorrectionSelection(
        selectionsByPreviousPackage.get(claim.packageSha256) || [],
        source.cache.workMetrics,
        (selection) => answersRejection(selection, source.taskId, claim)
    );
    if (!answered) {
        violations.push(...validateTerminalCorrectionRejectionArtifact(source, claim));
    }
    if (violations.length === 0) {
        ledger.required.set(claim.packageSha256, claim);
    }
    return violations;
}

function auditSelectionPredecessor(claim: SelectionClaim, authenticated: boolean, ledger: CorrectionPackageLedger, replaced: boolean): string[] {
    const { previousPackageSha256 } = claim;
    if (claim.transport === 'full_reviewer_relaunch') {
        return previousPackageSha256
            ? ['FULL reviewer relaunch must bind directly to its current correction package.'] : [];
    }
    const violations: string[] = [];
    const predecessor = isSha256(previousPackageSha256) ? ledger.required.get(previousPackageSha256) : undefined;
    if (!previousPackageSha256 || !predecessor || predecessor.eventIndex >= claim.eventIndex) {
        violations.push(
            'Correction transport selection is stale or lacks its validation-rejection predecessor.'
        );
    } else if (ledger.answered.has(previousPackageSha256)) {
        violations.push('Correction transport selection is duplicate or raced for the same correction package.');
    } else if (authenticated) {
        if (predecessor.transport === 'api_conversation_continuation' && isDirectCorrectionResponse(claim)) {
            claim.rejectionPackageSha256 = predecessor.previousPackageSha256;
        }
        if (!replaced || !isDirectCorrectionResponse(claim)) ledger.answered.add(previousPackageSha256);
        if (
            predecessor.reviewType !== claim.reviewType
            || predecessor.correctionAttempt !== claim.correctionAttempt
            || predecessor.reviewerIdentity !== claim.reviewerIdentity
            || predecessor.reviewerAttemptId !== claim.reviewerAttemptId
            || predecessor.providerInvocationId !== claim.providerInvocationId
            || predecessor.reviewerInvocationEventSha256 !== claim.reviewerInvocationEventSha256
        ) {
            violations.push('Correction transport selection does not match its delegated reviewer predecessor.');
        }
    }
    if (previousPackageSha256 === claim.packageSha256 && !isDirectCorrectionResponse(claim)) {
        violations.push('Correction transport selection did not freeze a new attested package generation.');
    }
    return violations;
}

function auditSelectionCapabilities(claim: SelectionClaim, followedByResponse: boolean): string[] {
    const declared = claim.details.provider_capabilities;
    if (!isPlainRecord(declared) || !isSha256(claim.providerCapabilitiesSha256)) {
        return ['Correction transport selection lacks provider capability evidence.'];
    }
    const capabilities = {
        live_reviewer_continuation: declared.live_reviewer_continuation === true,
        api_conversation_continuation: declared.api_conversation_continuation === true,
        correction_only_invocation: declared.correction_only_invocation === true
    };
    const violations: string[] = [];
    if (computeReviewOutputCorrectionProviderCapabilitiesSha256({ providerId: claim.providerId, capabilities })
        !== claim.providerCapabilitiesSha256) {
        violations.push('Correction transport provider capability hash is unverifiable.');
    }
    const missingCapability = MISSING_CAPABILITY_VIOLATIONS[claim.transport];
    // Capability hints describe native integration. A verified response from the bound original session is direct evidence.
    if (missingCapability && claim.transport !== 'full_reviewer_relaunch' && !capabilities[claim.transport]
        && !followedByResponse && !isDirectCorrectionResponse(claim)) {
        violations.push(missingCapability);
    }
    return violations;
}

function auditSelectionAvailability(claim: SelectionClaim): string[] {
    const { details, transport, sessionAvailability } = claim;
    const violations: string[] = [];
    const attestationSource = stringValue(details.availability_attestation_source);
    const evidenceType = stringValue(details.availability_evidence_type);
    const providerCapabilities = details.provider_capabilities;
    if (transport === 'live_reviewer_continuation' || isDirectCorrectionResponse(claim)) {
        if (
            sessionAvailability !== (transport === 'live_reviewer_continuation' ? 'available' : 'stateless')
            || evidenceType !== 'provider_native_session_receipt'
            || stringValue(details.availability_provider_invocation_event_sha256) !== claim.reviewerInvocationEventSha256
            || !isSha256(stringValue(details.availability_provider_response_sha256))
            || !isProviderOwnedReviewOutputCorrectionSessionAttestationSource(attestationSource || '')
        ) {
            violations.push(
                (transport === 'live_reviewer_continuation' ? 'Live' : 'API') + ' continuation lacks an authenticated provider-owned session receipt.'
            );
        }
    } else if (
        isPlainRecord(providerCapabilities)
        && requiresReviewOutputCorrectionFailClosedAvailabilityEvidence({
            sessionAvailability: sessionAvailability === 'available'
                || sessionAvailability === 'closed'
                || sessionAvailability === 'stateless'
                ? sessionAvailability
                : 'not_applicable',
            selectedTransport: transport,
            providerCapabilities: {
                live_reviewer_continuation: providerCapabilities.live_reviewer_continuation === true
            }
        })
        && (
            attestationSource !== REVIEW_OUTPUT_CORRECTION_FAIL_CLOSED_ATTESTATION_SOURCE
            || evidenceType !== 'fail_closed_no_provider_session_receipt'
        )
    ) {
        violations.push('Correction transport selection lacks canonical fail-closed availability evidence.');
    }
    const sessionEnded = ['closed', 'stateless'].includes(sessionAvailability || '');
    if (transport === 'correction_only_invocation' && !sessionEnded) {
        violations.push('Correction-only fallback lacks closed or stateless session evidence.');
    }
    if (transport === 'api_conversation_continuation' && !sessionEnded) {
        violations.push('API continuation lacks closed or stateless session evidence.');
    }
    return violations;
}

// A direct response may follow a stateless selection or replace the same reviewer's unaccepted draft.
function hasNextDirectResponse(claim: SelectionClaim, collection: CorrectionTransportEventCollection): boolean {
    const selectingApi = claim.transport === 'api_conversation_continuation'
        && claim.details.availability_evidence_type === 'fail_closed_no_provider_session_receipt';
    if (!selectingApi && !isDirectCorrectionResponse(claim)) return false;
    const index = collection.nextSelectionIndexByEventIndex.get(claim.eventIndex);
    const next = index === undefined ? undefined : collection.selectionEventsByIndex.get(index);
    if (!next || !answersRejection(next, claim.taskId!, claim)) return false;
    const replacement = readCorrectionTransportClaim(next);
    return isDirectCorrectionResponse(replacement) && replacement.transport === claim.transport
        && replacement.packageSha256 === claim.packageSha256 && replacement.eventSha256 !== claim.eventSha256
        && (selectingApi || (replacement.details.provider_response_output_path === claim.details.provider_response_output_path
            && replacement.details.availability_provider_response_sha256 !== claim.details.availability_provider_response_sha256));
}

/** Rebuilds the selected package from its artifacts and the responses recorded before the next selection. */
function reconstructSelection(
    claim: SelectionClaim,
    collection: CorrectionTransportEventCollection,
    consumed: ConsumedCorrectionEvidence,
    source: CorrectionArtifactSource,
    replaced: boolean
): string[] {
    const window = collection.evidenceWindowsBySelectionIndex.get(claim.eventIndex)
        || { acceptedResponses: [], invocationAttestations: [], retryRejections: [] };
    const nextSelectionIndex = collection.nextSelectionIndexByEventIndex.get(claim.eventIndex);
    return nextSelectionIndex === undefined
        ? validatePersistedCorrectionTransport(source, claim, window, consumed)
        : validateHistoricalCorrectionTransport(source, claim, window, consumed, stringValue(
            collection.selectionEventsByIndex.get(nextSelectionIndex)?.details.previous_correction_package_sha256), replaced);
}

function auditCorrectionEvidence(
    event: ReviewReuseTelemetryEventLike,
    evidence: IndexedCorrectionEvent,
    consumed: ReadonlySet<number>,
    taskId: string,
    kind: Pick<ReviewOutputCorrectionTransportAudit, 'event_type' | 'transport'> & { foreignTask: string; unmatched: string }
): ReviewOutputCorrectionTransportAudit {
    const { details } = evidence;
    const taskBound = stringValue(details.task_id) === taskId;
    const evidenceValid = consumed.has(evidence.eventIndex) && taskBound;
    return {
        ...correctionAuditEventBinding(event),
        timestamp_utc: evidence.timestampUtc,
        event_type: kind.event_type,
        review_type: stringValue(details.review_type) || 'unknown',
        transport: kind.transport,
        session_availability: stringValue(details.session_availability),
        correction_attempt: null,
        correction_package_sha256: stringValue(details.correction_package_sha256),
        reviewer_invocation_event_sha256: null,
        provider_capabilities_sha256: stringValue(details.provider_capabilities_sha256),
        evidence_valid: evidenceValid,
        violations: evidenceValid ? [] : [...(taskBound ? [] : [kind.foreignTask]), kind.unmatched]
    };
}

export function collectCorrectionTransports(
    events: readonly ReviewReuseTelemetryEventLike[],
    options: {
        repoRoot: string;
        reviewsRoot: string;
        taskId: string;
        authorizedReviewTypes: ReadonlySet<string>;
        onWorkMetrics?: (metrics: Readonly<CorrectionTransportWorkMetrics>) => void;
    }
): ReviewOutputCorrectionTransportAudit[] {
    const { taskId } = options;
    const workMetrics: CorrectionTransportWorkMetrics = {
        timeline_events_indexed: 0,
        evidence_events_windowed: 0,
        evidence_candidates_examined: 0,
        selection_candidates_examined: 0,
        artifact_reads: 0,
        artifact_read_cache_hits: 0,
        artifact_hash_reads: 0,
        artifact_hash_cache_hits: 0
    };
    const collection = collectCorrectionTransportEvents(events, { ...options, workMetrics });
    const source: CorrectionArtifactSource = { repoRoot: options.repoRoot, reviewsRoot: options.reviewsRoot, taskId,
        cache: { entries: new Map(), workMetrics } };
    const ledger: CorrectionPackageLedger = { required: new Map(), observedRejections: new Set(), answered: new Set() };
    const consumed: ConsumedCorrectionEvidence = { acceptedResponses: new Set(), invocationAttestations: new Set() };
    const results: ReviewOutputCorrectionTransportAudit[] = [];
    for (const transportEvent of collection.transportEvents) {
        countNextStepWork('visit:task-audit-summary-review-findings:event:1765');
        const claim = readCorrectionTransportClaim(transportEvent);
        const violations: string[] = [];
        const reviewType = stringValue(claim.details.review_type);
        const wellFormedReviewType = isCanonicalCorrectionReviewType(reviewType);
        const authorizedReviewType = wellFormedReviewType && options.authorizedReviewTypes.has(reviewType);
        const trustedInvocation = hasTrustedOriginalReviewerInvocation(claim, taskId, collection.reviewerInvocationsBySha256);
        if (claim.taskId !== taskId) {
            violations.push('Correction transport event is not bound to the audited task.');
        }
        if (!wellFormedReviewType) {
            violations.push('Correction transport event lacks a canonical review type.');
        } else if (!authorizedReviewType) {
            violations.push('Correction transport event review type is not authorized for the audited task.');
        }
        if (!isSha256(claim.packageSha256)) {
            violations.push('Correction transport event lacks a valid correction package hash.');
        }
        if (!claim.correctionAttempt) {
            violations.push('Correction transport event lacks a positive correction attempt.');
        }
        if (!trustedInvocation) {
            violations.push(
                'Correction transport event does not match a trusted original reviewer invocation.'
            );
        }
        const authenticated = claim.taskId === taskId && trustedInvocation;
        const bound = authenticated && authorizedReviewType;
        if (claim.transport === 'validation_rejection') {
            violations.push(...auditValidationRejection(claim, bound, collection.selectionsByPreviousPackage, ledger, source));
        } else {
            const selection = claim as SelectionClaim;
            const replaced = hasNextDirectResponse(selection, collection);
            violations.push(...auditSelectionPredecessor(selection, authenticated, ledger, replaced));
            violations.push(...auditSelectionCapabilities(selection, replaced));
            if (!claim.providerInvocationId) {
                violations.push('Correction transport selection lacks the original provider invocation id.');
            }
            if (!isSha256(claim.reviewerInvocationEventSha256)) {
                violations.push('Correction transport selection lacks reviewer invocation evidence.');
            }
            violations.push(...auditSelectionAvailability(selection));
            if (bound) violations.push(...reconstructSelection(selection, collection, consumed, source, replaced));
            if (replaced && !violations.length && !isDirectCorrectionResponse(selection) && selection.packageSha256) {
                ledger.required.set(selection.packageSha256, selection);
            }
        }
        results.push({
            ...correctionAuditEventBinding(events[claim.eventIndex]),
            timestamp_utc: claim.timestampUtc,
            event_type: claim.eventType,
            review_type: claim.reviewType,
            transport: claim.transport,
            session_availability: claim.sessionAvailability,
            correction_attempt: claim.correctionAttempt,
            correction_package_sha256: claim.packageSha256,
            reviewer_invocation_event_sha256: claim.reviewerInvocationEventSha256,
            provider_capabilities_sha256: claim.providerCapabilitiesSha256,
            evidence_valid: violations.length === 0,
            violations
        });
    }
    for (const attestation of collection.correctionInvocationAttestations) {
        results.push(auditCorrectionEvidence(events[attestation.eventIndex], attestation, consumed.invocationAttestations, taskId, {
            event_type: 'REVIEW_OUTPUT_CORRECTION_INVOCATION_ATTESTED',
            transport: 'invocation_attestation',
            foreignTask: 'Correction invocation attestation is not bound to the audited task.',
            unmatched: 'Correction invocation attestation lacks exactly one matching transport acceptance chain.'
        }));
    }
    for (const response of collection.acceptedCorrectionResponses) {
        results.push(auditCorrectionEvidence(events[response.eventIndex], response, consumed.acceptedResponses, taskId, {
            event_type: 'REVIEW_OUTPUT_CORRECTION_ACCEPTED',
            transport: 'acceptance',
            foreignTask: 'Correction acceptance is not bound to the audited task.',
            unmatched: 'Correction acceptance lacks exactly one matching prior transport selection.'
        }));
    }
    options.onWorkMetrics?.({ ...workMetrics });
    return results;
}
