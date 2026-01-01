import { normalizeCompatibilityReviewerExecutionMode } from '../../gate-runtime/review-context';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import { type ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import {
    evaluateHiddenReviewTimingTrust,
    stripReviewTimingProvenanceTimestamps
} from '../review/review-timing-trust';
import { validateStrictReusedReviewEvidence } from '../review-reuse/review-reuse-telemetry';
import {
    findLatestRoutingEventForReviewType,
    findLatestTimelineSequence,
    findMatchingInvocationAttestationEvent,
    findMatchingRoutingEventWithDeferredIdentityFallback
} from './required-reviews-check-dependencies';
import { stringOrNull } from './required-reviews-check-evidence';
import type { ReviewReceiptTrustEvidence } from './required-reviews-check-receipt';
import type { ReviewContextRouting } from './required-reviews-check-routing';

export interface DelegatedReviewTelemetryEvidence {
    repoRoot: string | null;
    resolvedTaskId: string | null;
    reviewKey: string;
    artifactPath: string;
    receiptPath: string;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    receiptEvidence: ReviewReceiptTrustEvidence;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    reviewContextTreeStateSha256: string | null;
    contextRouting: Pick<ReviewContextRouting, 'executionMode' | 'reviewerSessionId'>;
    laneDomainPreflightBindingAllowed: boolean;
}

function getReviewTimingTrustViolations(
    evidence: DelegatedReviewTelemetryEvidence,
    latestCompilePassSequence: number | null,
    strictReusedReviewRecordedDetails?: Record<string, unknown>
): string[] {
    const { reviewKey, receiptEvidence } = evidence;
    const { receipt } = receiptEvidence;
    const hiddenTimingTrust = evaluateHiddenReviewTimingTrust({
        reviewType: reviewKey,
        reusedExistingReview: receiptEvidence.reusedExistingReview,
        reviewerProvenance: stripReviewTimingProvenanceTimestamps(receiptEvidence.reviewerProvenance),
        reviewResultRecordedAtUtc: stringOrNull(receipt?.review_result_recorded_at_utc),
        recordedAtUtc: stringOrNull(receipt?.recorded_at_utc),
        reviewOutputSourceMtimeUtc: stringOrNull(receipt?.review_output_source_mtime_utc),
        strictReusedReviewRecordedDetails,
        timelineEvents: evidence.timelineEvents,
        latestCompileSequence: latestCompilePassSequence
    });
    return !hiddenTimingTrust.trusted && hiddenTimingTrust.message
        ? [`Review receipt for '${reviewKey}' is not sufficiently trustworthy. ${hiddenTimingTrust.message}`]
        : [];
}

function getReusedReviewTelemetryViolations(
    evidence: DelegatedReviewTelemetryEvidence,
    latestCompilePassSequence: number | null
): string[] {
    const { repoRoot, reviewKey, receiptEvidence } = evidence;
    const { receipt } = receiptEvidence;
    if (latestCompilePassSequence == null) {
        return [`Review '${reviewKey}' cannot validate reused evidence because COMPILE_GATE_PASSED telemetry is missing.`];
    }
    if (!repoRoot) {
        return [`Review '${reviewKey}' cannot validate reused evidence because repo root is unavailable.`];
    }
    const strictReuseValidation = validateStrictReusedReviewEvidence({
        repoRoot,
        taskId: evidence.resolvedTaskId || '',
        reviewType: reviewKey,
        events: evidence.timelineEvents,
        receiptPath: evidence.receiptPath,
        reviewContextSha256: receiptEvidence.reviewContextSha256,
        reviewContextReuseSha256: receipt?.review_context_reuse_sha256,
        reviewTreeStateSha256: receipt?.review_tree_state_sha256 || null,
        reviewScopeSha256: receipt?.review_scope_sha256,
        codeScopeSha256: receipt?.code_scope_sha256,
        reviewArtifactSha256: readReviewArtifactFileSha256(evidence.artifactPath),
        reusedFromReceiptPath: stringOrNull(receipt?.reused_from_receipt_path),
        reusedFromReceiptSha256: stringOrNull(receipt?.reused_from_receipt_sha256),
        reusedFromReviewContextSha256: stringOrNull(receipt?.reused_from_review_context_sha256),
        reusedFromReviewContextReuseSha256: stringOrNull(receipt?.reused_from_review_context_reuse_sha256),
        reusedFromReviewTreeStateSha256: receiptEvidence.reusedFromReviewTreeStateSha256,
        reusedFromReviewScopeSha256: stringOrNull(receipt?.reused_from_review_scope_sha256),
        reusedFromCodeScopeSha256: stringOrNull(receipt?.reused_from_code_scope_sha256),
        reviewerExecutionMode: evidence.reviewerExecutionMode,
        reviewerIdentity: evidence.reviewerIdentity,
        reviewerProvenance: receiptEvidence.reviewerProvenance as unknown as Record<string, unknown> | null,
        latestCompileEventSequence: latestCompilePassSequence
    });
    if (strictReuseValidation.valid) {
        return getReviewTimingTrustViolations(
            evidence,
            latestCompilePassSequence,
            strictReuseValidation.historicalReviewRecordedDetails
        );
    }
    const { reason } = strictReuseValidation;
    if (reason.includes('current-cycle REVIEW_RECORDED reuse telemetry')) {
        return [`Review '${reviewKey}' is missing current-cycle REVIEW_RECORDED reuse telemetry or it does not match strict reused evidence: ${reason}.`];
    }
    if (reason.includes('historical REVIEW_RECORDED telemetry')) {
        return [`Review receipt for '${reviewKey}' reused evidence is invalid: historical REVIEW_RECORDED telemetry validation failed: ${reason}.`];
    }
    return [`Review receipt for '${reviewKey}' reused evidence is invalid: ${reason}.`];
}

function getReviewerLaunchTelemetryViolations(
    evidence: DelegatedReviewTelemetryEvidence,
    routingEvent: ReviewDependencyTimelineEvent | null,
    latestCompilePassSequence: number | null
): string[] {
    const { reviewKey, reviewerIdentity, receiptEvidence } = evidence;
    const { reviewerProvenance } = receiptEvidence;
    if (!routingEvent) {
        return [`Review '${reviewKey}' is missing matching REVIEWER_DELEGATION_ROUTED telemetry in the current cycle for reviewer '${reviewerIdentity}'.`];
    }
    if (!routingEvent.integrity) {
        return [`Review '${reviewKey}' cannot validate reviewer_provenance because matching REVIEWER_DELEGATION_ROUTED telemetry is missing integrity.`];
    }
    const violations: string[] = [];
    if (receiptEvidence.trustLevel === 'LOCAL_AUDITED') {
        violations.push(
            `Review receipt for '${reviewKey}' cannot claim LOCAL_AUDITED trust for delegated_subagent execution. ` +
            'Current local routing telemetry is asserted-only until a separate launch-attestation contract exists.'
        );
    }
    if (!reviewerProvenance) {
        violations.push(`Review receipt for '${reviewKey}' is missing reviewer_provenance for delegated_subagent execution.`);
        return violations;
    }
    if (
        reviewerProvenance.attestation_type !== 'reviewer_invocation_attestation'
        || !findMatchingInvocationAttestationEvent(evidence.timelineEvents, {
            taskId: evidence.resolvedTaskId || '',
            reviewType: reviewKey,
            reviewerExecutionMode: evidence.reviewerExecutionMode,
            reviewerIdentity,
            reviewContextSha256: receiptEvidence.reviewContextSha256,
            reviewTreeStateSha256: evidence.reviewContextTreeStateSha256,
            routingEventSha256: String(routingEvent.integrity.event_sha256 || '').trim().toLowerCase(),
            reviewerProvenance
        })
    ) {
        violations.push(
            `Review receipt for '${reviewKey}' reviewer_provenance does not match REVIEWER_INVOCATION_ATTESTED launch telemetry.`
        );
        return violations;
    }
    violations.push(...getReviewTimingTrustViolations(evidence, latestCompilePassSequence));
    return violations;
}

function getLatestRoutingConsistencyViolations(
    evidence: DelegatedReviewTelemetryEvidence,
    latestRoutingDetails: Record<string, unknown> | null | undefined
): string[] {
    if (!latestRoutingDetails) {
        return [];
    }
    const { reviewKey, contextRouting } = evidence;
    const { executionMode: contextExecutionMode, reviewerSessionId: contextReviewerSessionId } = contextRouting;
    const violations: string[] = [];
    const latestRoutingExecutionMode = normalizeCompatibilityReviewerExecutionMode(
        latestRoutingDetails.reviewer_execution_mode ?? latestRoutingDetails.reviewerExecutionMode
    );
    const latestRoutingSessionId = String(
        (latestRoutingDetails.reviewer_session_id ?? latestRoutingDetails.reviewerSessionId) || ''
    ).trim();
    if (
        latestRoutingExecutionMode
        && contextExecutionMode
        && latestRoutingExecutionMode !== contextExecutionMode
    ) {
        violations.push(
            `Review '${reviewKey}' has inconsistent execution mode between REVIEWER_DELEGATION_ROUTED telemetry ` +
            `(${latestRoutingExecutionMode}) and review-context (${contextExecutionMode}).`
        );
    }
    if (
        latestRoutingSessionId
        && contextReviewerSessionId
        && !reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: latestRoutingSessionId,
            expectedIdentity: contextReviewerSessionId,
            taskId: evidence.resolvedTaskId || '',
            reviewType: reviewKey
        })
    ) {
        violations.push(
            `Review '${reviewKey}' has inconsistent reviewer identity between REVIEWER_DELEGATION_ROUTED telemetry ` +
            `(${latestRoutingSessionId}) and review-context (${contextReviewerSessionId}).`
        );
    }
    return violations;
}

export function getDelegatedReviewTelemetryViolations(evidence: DelegatedReviewTelemetryEvidence): string[] {
    const { timelineEvents, reviewKey, receiptEvidence } = evidence;
    const latestCompilePassSequence = findLatestTimelineSequence(
        timelineEvents,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
    );
    if (receiptEvidence.reusedExistingReview) {
        return getReusedReviewTelemetryViolations(evidence, latestCompilePassSequence);
    }
    const routingEvent = findMatchingRoutingEventWithDeferredIdentityFallback(
        timelineEvents,
        reviewKey,
        evidence.reviewerExecutionMode,
        evidence.reviewerIdentity,
        receiptEvidence.reviewerFallbackReason,
        receiptEvidence.reviewerProvenance,
        evidence.laneDomainPreflightBindingAllowed,
        evidence.resolvedTaskId
    );
    const latestRoutingEvent = findLatestRoutingEventForReviewType(timelineEvents, reviewKey);
    return [
        ...getReviewerLaunchTelemetryViolations(evidence, routingEvent, latestCompilePassSequence),
        ...getLatestRoutingConsistencyViolations(evidence, latestRoutingEvent?.details)
    ];
}
