import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { normalizePath } from '../shared/helpers';
import {
    validateReviewReceiptEvidenceContract,
    type NormalizedReviewReceiptEvidenceFields
} from '../review/review-evidence-contract';
import { evaluateHiddenReviewTimingTrust, stripReviewTimingProvenanceTimestamps } from '../review/review-timing-trust';
import { getMandatoryDelegatedReviewTrustViolation } from '../review/review-trust-policy';
import type { ReviewerRoutingPolicy } from '../review/reviewer-routing';
import { validateStrictReusedReviewEvidence } from '../review-reuse/review-reuse-telemetry';
import { normalizeTimelineDetailString, type TimelineEventEntry } from './completion-evidence';
import type { ReviewContextRouting } from './completion-review-context-routing';
import { findAttestedRoutingEvent, findInvocationAttestationEvent } from './completion-review-receipt-provenance';
import type { ReviewSkillArtifact } from './completion-review-skill-contracts';
import type { RequiredReviewLane, ReviewCycleTimeline } from './completion-review-skill-telemetry';

type ReceiptFields = NormalizedReviewReceiptEvidenceFields;

function receiptFieldViolations(key: string, receipt: ReviewReceipt, fields: ReceiptFields): string[] {
    const violations: string[] = [];
    if (receipt.reviewer_execution_mode && !fields.reviewerExecutionMode) {
        violations.push(
            `Required review '${key}' has invalid receipt reviewer_execution_mode ` +
            `('${String(receipt.reviewer_execution_mode)}').`
        );
    }
    // Enforce receipt field presence, not just consistency.
    if (!fields.reviewerExecutionMode) {
        violations.push(
            `Required review '${key}' receipt is missing reviewer_execution_mode. ` +
            'Every receipt must include reviewer_execution_mode for routing enforcement.'
        );
    }
    if (!fields.reviewerIdentity) {
        violations.push(
            `Required review '${key}' receipt is missing reviewer_identity. ` +
            'Every receipt must include reviewer_identity for routing enforcement.'
        );
    }
    if (fields.reviewerExecutionMode === 'same_agent_fallback') {
        violations.push(
            `Required review '${key}' receipt used deprecated same_agent_fallback execution. ` +
            'Record a fresh delegated_subagent review receipt for the current cycle.'
        );
    }
    if (fields.reviewerFallbackReason) {
        violations.push(
            `Required review '${key}' receipt includes reviewer_fallback_reason, ` +
            'but mandatory reviews now require delegated_subagent only.'
        );
    }
    if (receipt.reviewer_provenance != null && !fields.reviewerProvenance) {
        violations.push(
            `Required review '${key}' receipt has invalid reviewer_provenance.`
        );
    }
    return violations;
}

function receiptTreeStateViolations(
    key: string,
    fields: ReceiptFields,
    contextTreeStateSha256: string | null,
    expectedTreeStateSha256: string | null
): string[] {
    const violations: string[] = [];
    if (contextTreeStateSha256 && !fields.reviewTreeStateSha256) {
        violations.push(
            `Required review '${key}' receipt is missing review_tree_state_sha256.`
        );
    } else if (contextTreeStateSha256 && fields.reviewTreeStateSha256 !== contextTreeStateSha256) {
        violations.push(
            `Required review '${key}' receipt review_tree_state_sha256 does not match review-context tree_state.`
        );
    }
    const provenance = fields.reviewerProvenance;
    if (!expectedTreeStateSha256 || !provenance) return violations;
    const provenanceTreeStateSha256 = provenance.attestation_type === 'reviewer_invocation_attestation'
        ? normalizeTimelineDetailString(provenance.review_tree_state_sha256)
        : null;
    if (!provenanceTreeStateSha256) {
        violations.push(
            `Required review '${key}' receipt reviewer_provenance is missing review_tree_state_sha256.`
        );
    } else if (provenanceTreeStateSha256 !== expectedTreeStateSha256) {
        violations.push(
            `Required review '${key}' receipt reviewer_provenance review_tree_state_sha256 does not match expected review tree-state.`
        );
    }
    return violations;
}

function receiptTrustViolations(key: string, fields: ReceiptFields): string[] {
    const trustViolation = getMandatoryDelegatedReviewTrustViolation({
        reviewKey: key,
        trustLevel: fields.trustLevel,
        provenanceAttestationType: fields.reviewerProvenance?.attestation_type
    });
    return trustViolation
        ? [trustViolation.replace(`Review receipt for '${key}'`, `Required review '${key}' receipt`)]
        : [];
}

function hiddenTimingTrustViolations(
    key: string,
    receipt: ReviewReceipt,
    fields: ReceiptFields,
    timeline: ReviewCycleTimeline,
    strictReusedReviewRecordedDetails: Record<string, unknown> | null
): string[] {
    const hiddenTimingTrust = evaluateHiddenReviewTimingTrust({
        reviewType: key,
        reusedExistingReview: fields.reusedExistingReview,
        reviewerProvenance: stripReviewTimingProvenanceTimestamps(fields.reviewerProvenance),
        reviewResultRecordedAtUtc: typeof receipt.review_result_recorded_at_utc === 'string'
            ? receipt.review_result_recorded_at_utc
            : null,
        recordedAtUtc: receipt.recorded_at_utc,
        reviewOutputSourceMtimeUtc: typeof receipt.review_output_source_mtime_utc === 'string'
            ? receipt.review_output_source_mtime_utc
            : null,
        strictReusedReviewRecordedDetails,
        timelineEvents: timeline.events,
        latestCompileSequence: timeline.compilePassSequence
    });
    return !hiddenTimingTrust.trusted && hiddenTimingTrust.message
        ? [`Required review '${key}' evidence is not sufficiently trustworthy. ${hiddenTimingTrust.message}`]
        : [];
}

function reusedReceiptHashViolations(
    key: string,
    receipt: ReviewReceipt,
    currentArtifactSha256: string | null,
    currentContext: { sha256: string | null } | null
): string[] {
    const violations: string[] = [];
    const recordedArtifactSha256 = normalizeTimelineDetailString(receipt.review_artifact_sha256);
    if (!currentArtifactSha256) {
        violations.push(
            `Required review '${key}' reused receipt cannot validate current review artifact hash.`
        );
    } else if (recordedArtifactSha256 && recordedArtifactSha256 !== currentArtifactSha256) {
        violations.push(
            `Required review '${key}' reused receipt review_artifact_sha256 does not match the current review artifact file.`
        );
    }
    if (!currentContext) return violations;
    const recordedContextSha256 = normalizeTimelineDetailString(receipt.review_context_sha256);
    if (!currentContext.sha256) {
        violations.push(
            `Required review '${key}' reused receipt cannot validate current review-context hash.`
        );
    } else if (recordedContextSha256 && recordedContextSha256 !== currentContext.sha256) {
        violations.push(
            `Required review '${key}' reused receipt review_context_sha256 does not match the current review-context file.`
        );
    }
    return violations;
}

/** A reused review must still match its files, its reuse telemetry and the original review it was taken from. */
function validateReusedReceipt(
    lane: RequiredReviewLane,
    artifactPath: string,
    reviewContextPath: string,
    receipt: ReviewReceipt,
    fields: ReceiptFields,
    timeline: ReviewCycleTimeline,
    repoRoot: string | null
): string[] {
    const { key, recordEvent } = lane;
    const currentArtifactSha256 = readReviewArtifactFileSha256(artifactPath);
    const currentContextSha256 = repoRoot ? readReviewArtifactFileSha256(reviewContextPath) : null;
    const violations = reusedReceiptHashViolations(
        key, receipt, currentArtifactSha256, repoRoot ? { sha256: currentContextSha256 } : null
    );
    if (!recordEvent || recordEvent.details?.reused_existing_review !== true) {
        violations.push(
            `Required review '${key}' reused receipt is missing REVIEW_RECORDED reuse telemetry.`
        );
    }
    let strictReusedReviewRecordedDetails: Record<string, unknown> | null = null;
    if (!repoRoot) {
        violations.push(
            `Required review '${key}' reused receipt cannot validate strict historical evidence because repo root is unavailable.`
        );
    } else {
        const strictReuseValidation = validateStrictReusedReviewEvidence({
            repoRoot,
            taskId: normalizeTimelineDetailString(receipt.task_id) || '',
            reviewType: key,
            events: timeline.events,
            receiptPath: normalizePath(artifactPath.replace(/\.md$/, '-receipt.json')),
            reviewContextSha256: currentContextSha256 || null,
            reviewContextReuseSha256: receipt.review_context_reuse_sha256 || null,
            reviewTreeStateSha256: receipt.review_tree_state_sha256 || null,
            reviewScopeSha256: receipt.review_scope_sha256 || null,
            codeScopeSha256: receipt.code_scope_sha256 || null,
            reviewArtifactSha256: currentArtifactSha256 || null,
            reusedFromReceiptPath: receipt.reused_from_receipt_path || null,
            reusedFromReceiptSha256: receipt.reused_from_receipt_sha256 || null,
            reusedFromReviewContextSha256: receipt.reused_from_review_context_sha256 || null,
            reusedFromReviewContextReuseSha256: receipt.reused_from_review_context_reuse_sha256 || null,
            reusedFromReviewTreeStateSha256: fields.reusedFromReviewTreeStateSha256 || null,
            reusedFromReviewScopeSha256: receipt.reused_from_review_scope_sha256 || null,
            reusedFromCodeScopeSha256: receipt.reused_from_code_scope_sha256 || null,
            reviewerExecutionMode: fields.reviewerExecutionMode,
            reviewerIdentity: fields.reviewerIdentity,
            reviewerProvenance: fields.reviewerProvenance as unknown as Record<string, unknown> | null,
            latestCompileEventSequence: timeline.compilePassSequence
        });
        if (!strictReuseValidation.valid) {
            const strictReuseReason = strictReuseValidation.reason.includes('historical REVIEW_RECORDED telemetry')
                ? `historical REVIEW_RECORDED telemetry validation failed: ${strictReuseValidation.reason}`
                : strictReuseValidation.reason;
            violations.push(
                `Required review '${key}' reused receipt strict evidence is invalid: ${strictReuseReason}.`
            );
        } else {
            strictReusedReviewRecordedDetails = strictReuseValidation.historicalReviewRecordedDetails;
        }
    }
    violations.push(...receiptTrustViolations(key, fields));
    // Reused evidence must always pass hidden timing trust, matching
    // required-reviews-check; do not gate on the completion-level
    // invocation-attestation match, which is stricter than the strict
    // reuse binding and would silently skip the timing check.
    violations.push(...hiddenTimingTrustViolations(key, receipt, fields, timeline, strictReusedReviewRecordedDetails));
    return violations;
}

/** A fresh delegated review must be bound to the launch or routing telemetry of this cycle. */
function validateDelegatedReceipt(
    lane: RequiredReviewLane,
    routingEvent: TimelineEventEntry,
    receipt: ReviewReceipt,
    fields: ReceiptFields,
    timeline: ReviewCycleTimeline,
    expectedTreeStateSha256: string | null
): string[] {
    const { key } = lane;
    const violations: string[] = [];
    const provenance = fields.reviewerProvenance;
    const attestedRoutingEvent = findAttestedRoutingEvent(lane, timeline, fields);
    const provenanceIntegrity = (attestedRoutingEvent || routingEvent).integrity;
    if (!provenanceIntegrity) {
        violations.push(
            `Required review '${key}' cannot validate delegated reviewer provenance because matching REVIEWER_DELEGATION_ROUTED telemetry is missing integrity.`
        );
    }
    if (fields.trustLevel === 'LOCAL_AUDITED') {
        violations.push(
            `Required review '${key}' receipt cannot claim LOCAL_AUDITED trust for delegated_subagent execution. ` +
            'Current local routing telemetry is asserted-only until a separate launch-attestation contract exists.'
        );
    }
    violations.push(...receiptTrustViolations(key, fields));
    if (!provenance) {
        violations.push(
            `Required review '${key}' receipt is missing reviewer_provenance for delegated_subagent execution.`
        );
    } else if (provenance.attestation_type === 'reviewer_invocation_attestation') {
        if (!findInvocationAttestationEvent(key, timeline.events, fields, expectedTreeStateSha256)) {
            violations.push(
                `Required review '${key}' receipt reviewer_provenance does not match REVIEWER_INVOCATION_ATTESTED launch telemetry.`
            );
        } else {
            violations.push(...hiddenTimingTrustViolations(key, receipt, fields, timeline, null));
        }
    } else if (!attestedRoutingEvent) {
        violations.push(
            `Required review '${key}' receipt reviewer_provenance does not match any REVIEWER_DELEGATION_ROUTED telemetry event in the current cycle.`
        );
    } else if (
        provenanceIntegrity
        && (provenance.task_sequence !== provenanceIntegrity.task_sequence
            || provenance.event_sha256 !== normalizeTimelineDetailString(provenanceIntegrity.event_sha256)
            || provenance.prev_event_sha256 !== normalizeTimelineDetailString(provenanceIntegrity.prev_event_sha256))
    ) {
        violations.push(
            `Required review '${key}' receipt reviewer_provenance does not match REVIEWER_DELEGATION_ROUTED telemetry integrity.`
        );
    }
    return violations;
}

/** Provider policy enforcement against receipt fields. */
function receiptRoutingPolicyViolations(
    key: string,
    executionMode: string | null,
    routingPolicy: ReviewerRoutingPolicy
): string[] {
    if (!executionMode) return [];
    const violations: string[] = [];
    const policyProvider = routingPolicy.source_of_truth || 'unknown';
    if (routingPolicy.delegation_required && executionMode !== 'delegated_subagent') {
        violations.push(
            `Required review '${key}' receipt must use delegated_subagent for provider '${policyProvider}'. ` +
            'Same-agent self-review is invalid for the mandatory review workflow.'
        );
    }
    if (routingPolicy.expected_execution_mode !== 'delegated_subagent' || !routingPolicy.delegation_required) {
        violations.push(
            `Required review '${key}' receipt resolved non-delegated reviewer policy metadata for provider '${policyProvider}'. ` +
            'Mandatory reviews require delegated_subagent routing.'
        );
    }
    if (routingPolicy.fallback_allowed || routingPolicy.fallback_reason_required) {
        violations.push(
            `Required review '${key}' receipt resolved stale fallback-capable reviewer policy metadata for provider '${policyProvider}'.`
        );
    }
    return violations;
}

function receiptContextMismatchViolations(
    key: string,
    receiptTaskId: unknown,
    fields: ReceiptFields,
    contextRouting: ReviewContextRouting
): string[] {
    const violations: string[] = [];
    const { reusedExistingReview, reviewerExecutionMode, reviewerIdentity, reviewerFallbackReason } = fields;
    const { executionMode, reviewerSessionId, fallbackReason } = contextRouting;
    if (!reusedExistingReview && reviewerExecutionMode && executionMode && reviewerExecutionMode !== executionMode) {
        violations.push(
            `Required review '${key}' has inconsistent execution mode between receipt (${reviewerExecutionMode}) ` +
            `and review-context (${executionMode}).`
        );
    }
    if (
        !reusedExistingReview
        && reviewerIdentity
        && reviewerSessionId
        && !reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: reviewerSessionId,
            expectedIdentity: reviewerIdentity,
            taskId: normalizeTimelineDetailString(receiptTaskId) || '',
            reviewType: key
        })
    ) {
        violations.push(
            `Required review '${key}' has inconsistent reviewer identity between receipt (${reviewerIdentity}) ` +
            `and review-context (${reviewerSessionId}).`
        );
    }
    if (reviewerFallbackReason && fallbackReason && reviewerFallbackReason !== fallbackReason) {
        violations.push(
            `Required review '${key}' has inconsistent fallback reason between receipt and review-context.`
        );
    }
    return violations;
}

/** Check one review receipt against its files, its review context and the telemetry of the current cycle. */
export function validateRequiredReviewReceipt(input: {
    lane: RequiredReviewLane;
    artifact: ReviewSkillArtifact;
    receipt: ReviewReceipt;
    reviewContext: Record<string, unknown>;
    contextRouting: ReviewContextRouting;
    routingPolicy: ReviewerRoutingPolicy;
    timeline: ReviewCycleTimeline;
    taskId: string;
    repoRoot: string | null;
}): string[] {
    const { lane, artifact, receipt, contextRouting, timeline } = input;
    const { key, routingEvent } = lane;
    const reviewContextPath = normalizePath(
        artifact.reviewContextPath || artifact.path.replace(/\.md$/, '-review-context.json')
    );
    const { fields, violations: contractViolations } = validateReviewReceiptEvidenceContract({
        taskId: input.taskId,
        reviewType: key,
        receipt: receipt as unknown as Record<string, unknown>,
        artifactSha256: readReviewArtifactFileSha256(artifact.path),
        contextSha256: readReviewArtifactFileSha256(reviewContextPath),
        contextReviewTreeStateSha256: contextRouting.treeStateSha256,
        contextExecutionMode: contextRouting.executionMode,
        contextReviewerIdentity: contextRouting.reviewerSessionId,
        reviewContext: input.reviewContext
    });
    const expectedTreeStateSha256 = fields.reusedExistingReview
        ? fields.reusedFromReviewTreeStateSha256
        : contextRouting.treeStateSha256;
    const violations = [
        ...contractViolations.map((violation) => (
            `Required review '${key}' receipt evidence contract violation: ${violation}.`
        )),
        ...receiptFieldViolations(key, receipt, fields),
        ...receiptTreeStateViolations(key, fields, contextRouting.treeStateSha256, expectedTreeStateSha256)
    ];
    if (fields.reusedExistingReview) {
        violations.push(...validateReusedReceipt(
            lane, artifact.path, reviewContextPath, receipt, fields, timeline, input.repoRoot
        ));
    } else if (fields.reviewerExecutionMode === 'delegated_subagent' && routingEvent) {
        violations.push(...validateDelegatedReceipt(
            lane, routingEvent, receipt, fields, timeline, expectedTreeStateSha256
        ));
    }
    violations.push(...receiptRoutingPolicyViolations(key, fields.reviewerExecutionMode, input.routingPolicy));
    violations.push(...receiptContextMismatchViolations(key, receipt.task_id, fields, contextRouting));
    return violations;
}
