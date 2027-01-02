import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../review-reuse/review-reuse';
import {
    normalizeReviewEvidenceSha256,
    validateReviewReceiptEvidenceContract,
    type NormalizedReviewReceiptEvidenceFields
} from '../review/review-evidence-contract';
import type { TaskQueueFollowUpFingerprintIndex } from '../review/review-follow-up-queue';
import { reviewContextLaneScopeMatchesCurrentPreflight } from '../scope/domain-scope-fingerprints';
import type { ReviewArtifactState, ReviewLaneReadRequest } from './next-step-review-artifact-types';
import type { ReviewContextEvidence } from './next-step-review-context-evidence';
import {
    getReviewDispositionReference,
    readReviewFollowUpState,
    type ReviewDispositionReference,
    type ReviewFollowUpState
} from './next-step-review-follow-up-state';
import {
    getPreflightScopeSha256,
    readRecordedReviewFindings,
    type RecordedReviewFindings,
    type RecordedReviewResult,
    type ReviewedScopeHashes
} from './next-step-review-recorded-findings';
import { resolveVerifiedFindingsVerdict, type NextStepReviewVerdictAuthority } from './next-step-review-verdict-authority';

export interface ReviewReceiptState {
    recorded: RecordedReviewResult;
    reviewedScope: ReviewedScopeHashes;
    violations: string[];
    unauthenticated: boolean;
    domainScopeCurrent: boolean;
}

/** The findings a receipt recorded, the verdict they give and the follow-up work they created. */
export interface ReviewFindingsState {
    findings: RecordedReviewFindings;
    dispositionReference: ReviewDispositionReference;
    unauthenticated: boolean;
    /** Set only when the findings are valid for the current scope. */
    verdict: ReturnType<typeof resolveVerifiedFindingsVerdict> | null;
    followUps: ReviewFollowUpState | null;
    frozenRetainedCount?: number;
    violations: string[];
}

/** Bind the receipt to the present report and context and to the scope a fresh review must cover now. */
export function readRecordedReviewResult(
    lane: ReviewLaneReadRequest,
    context: Record<string, unknown>,
    receipt: Record<string, unknown>,
    { contextReviewTreeStateSha256, contextReviewerIdentity }: ReviewContextEvidence,
    retained: boolean
): ReviewReceiptState {
    const { taskId, reviewType, preflightPayload, repoRoot } = lane;
    const artifactSha256 = readReviewArtifactFileSha256(lane.artifactPath) || null;
    const contextSha256 = readReviewArtifactFileSha256(lane.contextPath) || null;
    // A completed review covers the files pinned by its receipt, even after subsequent tasks edit them.
    const reviewScopeFingerprint = retained ? null : computeReviewRelevantScopeFingerprint(preflightPayload || {}, repoRoot || '.');
    const codeScopeFingerprint = retained ? null : computeReviewReuseCodeScopeFingerprint(reviewType, preflightPayload || {}, repoRoot || '.');
    const reviewerRouting = isPlainRecord(context.reviewer_routing)
        ? context.reviewer_routing
        : null;
    const { fields, violations } = validateReviewReceiptEvidenceContract({
        taskId,
        reviewType,
        receipt,
        artifactSha256,
        contextSha256,
        contextReviewTreeStateSha256,
        contextExecutionMode: typeof reviewerRouting?.actual_execution_mode === 'string'
            ? reviewerRouting.actual_execution_mode.trim() || null
            : null,
        contextReviewerIdentity,
        reviewContext: context
    });
    return {
        recorded: { receipt, fields, artifactSha256, context, contextSha256, contextReviewTreeStateSha256 },
        reviewedScope: {
            scopeSha256: getPreflightScopeSha256(preflightPayload),
            reviewScopeSha256: preflightPayload && reviewScopeFingerprint
                ? String(reviewScopeFingerprint.review_scope_sha256 || '').trim().toLowerCase() || null
                : null,
            codeScopeSha256: preflightPayload && codeScopeFingerprint && isNonTestReviewScope(reviewType)
                ? String(codeScopeFingerprint.code_scope_sha256 || '').trim().toLowerCase() || null
                : null
        },
        violations,
        // The receipt pins the recorded report bytes; a present report with other bytes is not that result.
        unauthenticated: !artifactSha256 || fields.reviewArtifactSha256 !== artifactSha256,
        domainScopeCurrent: reviewReceiptDomainScopeMatchesCurrentPreflight(receipt, context, preflightPayload)
    };
}

/** Validate the findings the receipt recorded, derive the verdict from them and check the follow-up work of a pass. */
export function readReviewFindingsState(
    lane: ReviewLaneReadRequest,
    { recorded, reviewedScope }: ReviewReceiptState,
    { passToken, failToken }: NextStepReviewVerdictAuthority,
    materializationMode: ReviewFollowUpMaterializationMode,
    taskQueueFollowUpFingerprintIndex: TaskQueueFollowUpFingerprintIndex | null | undefined
): ReviewFindingsState {
    const dispositionReference = getReviewDispositionReference(recorded.receipt);
    const findings = readRecordedReviewFindings(lane, recorded, reviewedScope);
    const { validation, evaluated } = findings;
    const verdict = evaluated && resolveVerifiedFindingsVerdict(
        lane.reviewType, evaluated.disposition.blocking_count, passToken, failToken
    );
    const followUps = evaluated && !verdict?.violation
        ? readReviewFollowUpState(
            lane, recorded, validation, evaluated, dispositionReference, materializationMode, taskQueueFollowUpFingerprintIndex
        )
        : null;
    // A later edit invalidates the current verdict, but cannot erase obligations left outside a prior DELTA.
    const frozen = findings.frozen;
    const prior = frozen?.evaluated.policyResolution.policy.try_follow_up_delta
        && recorded.receipt.review_execution_mode === 'DELTA' && materializationMode === 'grouped_by_parent'
        ? readReviewFollowUpState(lane, recorded, frozen.validation, frozen.evaluated, dispositionReference,
            materializationMode, taskQueueFollowUpFingerprintIndex)
        : null;
    // Keep an already published child authoritative without giving its stale receipt a current verdict.
    const frozenRetainedCount = prior && !prior.satisfied && !prior.previouslyBoundGroupedLane
        ? prior.retainedPendingFollowUpCount : 0;
    return {
        findings,
        ...(frozenRetainedCount ? { frozenRetainedCount } : {}),
        dispositionReference,
        // The receipt pins the findings validation it accepted; a missing or changed file is not that validation.
        unauthenticated: Boolean(
            validation.reference && validation.artifact_sha256 !== validation.reference.artifact_sha256
        ),
        verdict,
        followUps,
        violations: [
            ...validation.violations,
            ...(verdict?.violation ? [verdict.violation] : []),
            ...(followUps?.violations ?? [])
        ]
    };
}

/** The part of the public lane state that comes from the receipt alone. */
export function getReceiptStateFields(fields: NormalizedReviewReceiptEvidenceFields | null) {
    return {
        reviewerIdentity: fields?.reviewerIdentity ?? null,
        reusedExistingReview: fields?.reusedExistingReview ?? false,
        reusedFromReceiptPath: fields?.reusedFromReceiptPath ?? null,
        reusedFromReceiptSha256: fields?.reusedFromReceiptSha256 ?? null,
        reusedFromReviewContextSha256: fields?.reusedFromReviewContextSha256 ?? null,
        reusedFromReviewContextReuseSha256: fields?.reusedFromReviewContextReuseSha256 ?? null,
        reusedFromReviewTreeStateSha256: fields?.reusedFromReviewTreeStateSha256 ?? null,
        reusedFromReviewScopeSha256: fields?.reusedFromReviewScopeSha256 ?? null,
        reusedFromCodeScopeSha256: fields?.reusedFromCodeScopeSha256 ?? null,
        receiptReviewContextSha256: fields?.reviewContextSha256 ?? null,
        receiptReviewContextReuseSha256: fields?.reviewContextReuseSha256 ?? null,
        receiptReviewScopeSha256: fields?.reviewScopeSha256 ?? null,
        receiptCodeScopeSha256: fields?.codeScopeSha256 ?? null,
        receiptReviewTreeStateSha256: fields?.reviewTreeStateSha256 ?? null,
        reviewerProvenance: getReviewerProvenanceState(fields?.reviewerProvenance ?? null),
        reviewResultRecordedAtUtc: fields?.reviewResultRecordedAtUtc ?? null,
        recordedAtUtc: fields?.recordedAtUtc ?? null,
        reviewOutputSourceMtimeUtc: fields?.reviewOutputSourceMtimeUtc ?? null
    };
}

function getReviewerProvenanceState(
    provenance: NormalizedReviewReceiptEvidenceFields['reviewerProvenance']
): ReviewArtifactState['reviewerProvenance'] {
    if (!provenance) return null;
    return {
        attestation_type: provenance.attestation_type,
        controller_event_type: provenance.controller_event_type,
        task_sequence: provenance.task_sequence,
        prev_event_sha256: provenance.prev_event_sha256 == null
            ? null
            : String(provenance.prev_event_sha256 || '').trim().toLowerCase() || null,
        event_sha256: normalizeReviewEvidenceSha256(provenance.event_sha256),
        task_id: 'task_id' in provenance ? provenance.task_id : undefined,
        review_type: 'review_type' in provenance ? provenance.review_type : undefined,
        reviewer_execution_mode: 'reviewer_execution_mode' in provenance ? provenance.reviewer_execution_mode : undefined,
        reviewer_identity: 'reviewer_identity' in provenance ? provenance.reviewer_identity : undefined,
        review_context_sha256: 'review_context_sha256' in provenance ? provenance.review_context_sha256 : undefined,
        review_tree_state_sha256: 'review_tree_state_sha256' in provenance ? provenance.review_tree_state_sha256 : undefined,
        routing_event_sha256: 'routing_event_sha256' in provenance ? provenance.routing_event_sha256 : undefined,
        reviewer_launch_artifact_sha256: 'reviewer_launch_artifact_sha256' in provenance ? provenance.reviewer_launch_artifact_sha256 : undefined,
        launch_prepared_at_utc: 'launch_prepared_at_utc' in provenance ? provenance.launch_prepared_at_utc : undefined,
        launched_at_utc: 'launched_at_utc' in provenance ? provenance.launched_at_utc : undefined,
        launch_completed_at_utc: 'launch_completed_at_utc' in provenance ? provenance.launch_completed_at_utc : undefined,
        invocation_attested_at_utc: 'invocation_attested_at_utc' in provenance ? provenance.invocation_attested_at_utc : undefined
    };
}

export function reviewReceiptDomainScopeMatchesCurrentPreflight(
    receipt: Record<string, unknown>,
    reviewContext: Record<string, unknown> | null,
    currentPreflight: Record<string, unknown> | null
): boolean {
    if (!reviewContext || !currentPreflight) {
        return false;
    }
    const reviewType = String(receipt.review_type || '').trim().toLowerCase();
    if (reviewType !== String(reviewContext.review_type || '').trim().toLowerCase()) {
        return false;
    }
    return reviewContextLaneScopeMatchesCurrentPreflight(reviewType, reviewContext, currentPreflight);
}
