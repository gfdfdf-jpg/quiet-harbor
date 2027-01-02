import * as fs from 'node:fs';
import * as path from 'node:path';
import { invocationFileExists } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { readReviewArtifactTextFile } from '../../gate-runtime/review-artifacts';
import { normalizeReviewReceiptReviewerProvenance } from '../../gate-runtime/review-context';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import { getReviewLaneArtifactEvidenceViolations, isCustomReviewLaneInSnapshot } from '../review-context/review-context-lane';
import { validateStrictReusedReviewEvidence, type ReviewReuseTelemetryEventLike } from '../review-reuse/review-reuse-telemetry';
import {
    getCanonicalReviewContextPath,
    isPlainRecord,
    isSafeCanonicalArtifactPath,
    normalizeSha256Text,
    normalizeTrustToken,
    safeReadJson,
    safeReviewArtifactFileSha256
} from './task-audit-summary-review-common';
import { findFreshReviewTelemetryIssue } from './task-audit-summary-review-telemetry';
import { reviewReceiptMatchesCurrentReviewDomain } from './task-audit-summary-review-trust';

export interface LaneIntegrityOptions {
    reviewsRoot: string;
    taskId: string;
    repoRoot?: string | null;
    currentPreflight?: Record<string, unknown> | null;
    expectedPreflightSha256: string;
    timelineEvents?: readonly ReviewReuseTelemetryEventLike[];
    latestCompileTaskSequence: number | null;
    latestReviewGateTaskSequence: number | null;
    /** Required lanes must have evidence; an optional lane is only checked when it left some. */
    strictVerification: boolean;
    reviewedIndexModes: Map<string, string>;
}

/** What one review receipt states about its reviewer and the evidence it binds. */
interface ReviewedLane {
    reviewType: string;
    receiptPath: string;
    receipt: Record<string, unknown>;
    provenance: ReturnType<typeof normalizeReviewReceiptReviewerProvenance>;
    reusedExistingReview: boolean;
    receiptExecutionMode: string;
    receiptReviewerIdentity: string;
    recordedReviewContextHash: string;
    recordedReviewArtifactHash: string;
    receiptReviewTreeStateHash: string;
    reusedFromReviewTreeStateHash: string;
}

function reviewLooksFabricated(content: string): boolean {
    const normalized = String(content || '');
    return /^\s*(?:this\s+is\s+)?(?:a\s+)?(?:fake|fabricated)\s+review[.!]?\s*$/imu.test(normalized) || /^\s*(?:obviously synthetic|placeholder review|todo review)\b/imu.test(normalized) || /\b(?:review output|review artifact)\s*:\s*(?:fake|fabricated|placeholder|todo)\b/iu.test(normalized);
}

function readReviewedLane(reviewType: string, receiptPath: string, receipt: Record<string, unknown>): ReviewedLane {
    return {
        reviewType,
        receiptPath,
        receipt,
        provenance: receipt.reviewer_provenance == null
            ? null
            : normalizeReviewReceiptReviewerProvenance(receipt.reviewer_provenance),
        reusedExistingReview: receipt.reused_existing_review === true,
        receiptExecutionMode: String(receipt.reviewer_execution_mode || '').trim(),
        receiptReviewerIdentity: String(receipt.reviewer_identity || '').trim(),
        recordedReviewContextHash: String(receipt.review_context_sha256 || '').trim().toLowerCase(),
        recordedReviewArtifactHash: String(receipt.review_artifact_sha256 || '').trim().toLowerCase(),
        receiptReviewTreeStateHash: normalizeSha256Text(receipt.review_tree_state_sha256),
        reusedFromReviewTreeStateHash: normalizeSha256Text(receipt.reused_from_review_tree_state_sha256)
    };
}

function collectReviewerClaimIssues({ reviewType, receipt, receiptExecutionMode, receiptReviewerIdentity }: ReviewedLane): string[] {
    const issues: string[] = [];
    const receiptFallbackReason = String(receipt.reviewer_fallback_reason || '').trim();
    const receiptTrustLevel = normalizeTrustToken(receipt.trust_level);
    if (receiptExecutionMode === 'same_agent_fallback') {
        issues.push(`${reviewType}: same_agent_fallback review receipt observed`);
    } else if (receiptExecutionMode && receiptExecutionMode !== 'delegated_subagent') {
        issues.push(`${reviewType}: unverifiable reviewer execution mode '${receiptExecutionMode}'`);
    }
    if (!receiptReviewerIdentity) {
        issues.push(`${reviewType}: receipt omits reviewer identity`);
    } else if (receiptReviewerIdentity.startsWith('self:')) {
        issues.push(`${reviewType}: same_agent_fallback/self-scoped reviewer identity observed`);
    } else if (receiptExecutionMode === 'delegated_subagent' && !receiptReviewerIdentity.startsWith('agent:')) {
        issues.push(`${reviewType}: unverifiable reviewer identity '${receiptReviewerIdentity}'`);
    }
    if (receiptFallbackReason) {
        issues.push(`${reviewType}: fallback reason recorded on review receipt`);
    }
    if (receiptTrustLevel === 'LOCAL_ASSERTED' || receiptTrustLevel === 'LOCAL_AUDITED') {
        issues.push(`${reviewType}: legacy or local trust receipt '${receiptTrustLevel}' observed`);
    } else if (receiptTrustLevel !== 'INDEPENDENT_AUDITED') {
        issues.push(`${reviewType}: missing independent trust receipt`);
    }
    return issues;
}

/** Matches the reviewer invocation the receipt names with the receipt itself. */
function collectProvenanceIssues(lane: ReviewedLane, taskId: string): string[] {
    const { reviewType, receipt, provenance, reusedExistingReview, receiptExecutionMode, receiptReviewerIdentity,
        recordedReviewContextHash, receiptReviewTreeStateHash } = lane;
    if (!provenance || provenance.attestation_type !== 'reviewer_invocation_attestation') {
        return [`${reviewType}: missing independent reviewer invocation provenance`];
    }
    const issues: string[] = [];
    const provenanceTaskId = provenance.task_id;
    const provenanceReviewType = provenance.review_type;
    const provenanceExecutionMode = provenance.reviewer_execution_mode;
    const provenanceReviewerIdentity = provenance.reviewer_identity;
    const provenanceReviewContextHash = provenance.review_context_sha256;
    const reusedFromReviewContextHash = normalizeSha256Text(receipt.reused_from_review_context_sha256);
    const expectedProvenanceReviewContextHash = reusedExistingReview
        ? reusedFromReviewContextHash || recordedReviewContextHash
        : recordedReviewContextHash;
    if (reusedExistingReview && !reusedFromReviewContextHash) {
        issues.push(`${reviewType}: reused review receipt omits reused review context hash`);
    }
    if (provenanceTaskId !== taskId) {
        issues.push(`${reviewType}: reviewer provenance task id does not match receipt task`);
    }
    if (provenanceReviewType !== reviewType) {
        issues.push(`${reviewType}: reviewer provenance review type does not match receipt review type`);
    }
    if (provenanceExecutionMode !== receiptExecutionMode) {
        issues.push(`${reviewType}: reviewer provenance execution mode does not match receipt`);
    }
    if (provenanceReviewerIdentity !== receiptReviewerIdentity) {
        issues.push(`${reviewType}: reviewer provenance identity does not match receipt`);
    }
    if (!provenanceReviewerIdentity) {
        issues.push(`${reviewType}: reviewer provenance omits reviewer identity`);
    } else if (provenanceReviewerIdentity.startsWith('self:')) {
        issues.push(`${reviewType}: same_agent_fallback/self-scoped reviewer provenance observed`);
    }
    if (!provenanceReviewContextHash) {
        issues.push(`${reviewType}: reviewer provenance omits review context hash`);
    } else if (
        !reusedExistingReview
        && expectedProvenanceReviewContextHash
        && provenanceReviewContextHash !== expectedProvenanceReviewContextHash
    ) {
        const provenanceReviewTreeStateHash = normalizeSha256Text(provenance.review_tree_state_sha256);
        const invocationTimeContextBinding = receiptReviewTreeStateHash
            && provenanceReviewTreeStateHash
            && receiptReviewTreeStateHash === provenanceReviewTreeStateHash;
        if (!invocationTimeContextBinding) {
            issues.push(`${reviewType}: reviewer provenance review context hash does not match receipt`);
        }
    }
    return issues;
}

/** Collects the Git modes the reviewer saw in the index, for reviews of exactly the current preflight. */
function recordReviewedIndexModes(reviewType: string, treeState: Record<string, unknown> | null, reviewedIndexModes: Map<string, string>): string[] {
    const issues: string[] = [];
    if (!Array.isArray(treeState?.entries)) return issues;
    for (const entry of treeState.entries) {
        if (!isPlainRecord(entry) || !isPlainRecord(entry.staged) || entry.staged.path !== entry.path
            || typeof entry.path !== 'string' || entry.has_staged_change !== true) continue;
        const mode = entry.staged.mode;
        if (mode !== '100644' && mode !== '100755') continue;
        const previous = reviewedIndexModes.get(entry.path);
        if (previous && previous !== mode) issues.push(`${reviewType}: inconsistent reviewed Git mode for ${entry.path}`);
        reviewedIndexModes.set(entry.path, mode);
    }
    return issues;
}

/** Reused evidence follows its source review; fresh evidence must be recorded between compile and the review gate. */
function collectTelemetryIssues(options: LaneIntegrityOptions, lane: ReviewedLane, allowDomainScopeTelemetryOmission: boolean): string[] {
    const { reviewType, receiptPath, receipt, reusedExistingReview, receiptExecutionMode, receiptReviewerIdentity,
        recordedReviewContextHash, recordedReviewArtifactHash, receiptReviewTreeStateHash, reusedFromReviewTreeStateHash } = lane;
    const issues: string[] = [];
    if (reusedExistingReview) {
        if (!options.repoRoot) {
            issues.push(`${reviewType}: reused review evidence cannot be validated without repo root`);
        } else if (!options.timelineEvents) {
            issues.push(`${reviewType}: reused review evidence cannot be validated without task timeline`);
        } else {
            const strictReuseValidation = validateStrictReusedReviewEvidence({
                repoRoot: options.repoRoot,
                taskId: options.taskId,
                reviewType,
                events: options.timelineEvents,
                receiptPath,
                receiptSha256: safeReviewArtifactFileSha256(receiptPath),
                reviewContextSha256: recordedReviewContextHash,
                reviewContextReuseSha256: normalizeSha256Text(receipt.review_context_reuse_sha256),
                reviewTreeStateSha256: receiptReviewTreeStateHash,
                reviewScopeSha256: normalizeSha256Text(receipt.review_scope_sha256),
                codeScopeSha256: normalizeSha256Text(receipt.code_scope_sha256),
                reviewArtifactSha256: recordedReviewArtifactHash,
                reusedFromReceiptPath: String(receipt.reused_from_receipt_path || '').trim() || null,
                reusedFromReceiptSha256: normalizeSha256Text(receipt.reused_from_receipt_sha256),
                reusedFromReviewContextSha256: normalizeSha256Text(receipt.reused_from_review_context_sha256),
                reusedFromReviewContextReuseSha256: normalizeSha256Text(receipt.reused_from_review_context_reuse_sha256),
                reusedFromReviewTreeStateSha256: reusedFromReviewTreeStateHash,
                reusedFromReviewScopeSha256: normalizeSha256Text(receipt.reused_from_review_scope_sha256),
                reusedFromCodeScopeSha256: normalizeSha256Text(receipt.reused_from_code_scope_sha256),
                reviewerExecutionMode: receiptExecutionMode,
                reviewerIdentity: receiptReviewerIdentity,
                reviewerProvenance: isPlainRecord(receipt.reviewer_provenance) ? receipt.reviewer_provenance : null,
                latestCompileTaskSequence: options.latestCompileTaskSequence
            });
            if (!strictReuseValidation.valid) {
                issues.push(`${reviewType}: strict reused review evidence is invalid: ${strictReuseValidation.reason}`);
            } else if (
                options.latestReviewGateTaskSequence == null
                || strictReuseValidation.currentReuseEventTaskSequence >= options.latestReviewGateTaskSequence
            ) {
                issues.push(`${reviewType}: reused review evidence was recorded after the current required-reviews gate`);
            }
        }
    } else {
        const telemetryIssue = findFreshReviewTelemetryIssue({
            reviewType,
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            events: options.timelineEvents,
            latestCompileTaskSequence: options.latestCompileTaskSequence,
            latestReviewGateTaskSequence: options.latestReviewGateTaskSequence,
            receiptPath,
            receiptSha256: safeReviewArtifactFileSha256(receiptPath) || '',
            receipt,
            reviewContextSha256: recordedReviewContextHash,
            reviewTreeStateSha256: receiptReviewTreeStateHash,
            reviewArtifactSha256: recordedReviewArtifactHash,
            reviewerExecutionMode: receiptExecutionMode,
            reviewerIdentity: receiptReviewerIdentity,
            reviewerProvenance: isPlainRecord(receipt.reviewer_provenance) ? receipt.reviewer_provenance : null,
            allowDomainScopeTelemetryOmission
        });
        if (telemetryIssue) {
            issues.push(telemetryIssue);
        }
    }
    return issues;
}

function collectTreeStateIssues(lane: ReviewedLane, reviewContextTreeStateHash: string): string[] {
    const { reviewType, provenance, reusedExistingReview, receiptReviewTreeStateHash, reusedFromReviewTreeStateHash } = lane;
    const issues: string[] = [];
    if (reviewContextTreeStateHash && !receiptReviewTreeStateHash) {
        issues.push(`${reviewType}: receipt omits review tree-state hash`);
    } else if (reviewContextTreeStateHash && receiptReviewTreeStateHash !== reviewContextTreeStateHash) {
        issues.push(`${reviewType}: receipt review tree-state hash does not match review context`);
    }
    if (reusedExistingReview && !reusedFromReviewTreeStateHash) {
        issues.push(`${reviewType}: reused review receipt omits reused review tree-state hash`);
    }
    if (provenance?.attestation_type === 'reviewer_invocation_attestation') {
        const expectedProvenanceReviewTreeStateHash = reusedExistingReview
            ? reusedFromReviewTreeStateHash || receiptReviewTreeStateHash || reviewContextTreeStateHash
            : receiptReviewTreeStateHash || reviewContextTreeStateHash;
        if (expectedProvenanceReviewTreeStateHash && !provenance.review_tree_state_sha256) {
            issues.push(`${reviewType}: reviewer provenance omits review tree-state hash`);
        } else if (
            expectedProvenanceReviewTreeStateHash
            && provenance.review_tree_state_sha256
            && provenance.review_tree_state_sha256 !== expectedProvenanceReviewTreeStateHash
        ) {
            issues.push(`${reviewType}: reviewer provenance review tree-state hash does not match receipt`);
        }
    }
    return issues;
}

function collectRoutingIssues(lane: ReviewedLane, reviewContext: Record<string, unknown> | null, taskId: string): string[] {
    const { reviewType, provenance, receiptExecutionMode, receiptReviewerIdentity } = lane;
    const reviewerRouting = isPlainRecord(reviewContext?.reviewer_routing)
        ? reviewContext?.reviewer_routing as Record<string, unknown>
        : null;
    if (!reviewerRouting) {
        return [`${reviewType}: missing review context reviewer routing metadata`];
    }
    // Reused reviews intentionally bind trust through historical receipt/provenance/reuse fields.
    // The current review-context can leave fresh launch routing fields empty for reuse evidence.
    if (lane.reusedExistingReview) return [];
    const issues: string[] = [];
    const contextExecutionMode = String(reviewerRouting.actual_execution_mode || '').trim();
    const contextReviewerSessionId = String(reviewerRouting.reviewer_session_id || '').trim();
    const contextFallbackReason = String(reviewerRouting.fallback_reason || '').trim();
    const contextDelegationRequired = reviewerRouting.delegation_required === true;
    const contextExpectedExecutionMode = String(reviewerRouting.expected_execution_mode || '').trim();
    const contextFallbackAllowed = reviewerRouting.fallback_allowed;
    const contextFallbackReasonRequired = reviewerRouting.fallback_reason_required;
    if (!contextExecutionMode) {
        issues.push(`${reviewType}: review context omits reviewer routing execution mode`);
    }
    if (!contextReviewerSessionId) {
        issues.push(`${reviewType}: review context omits reviewer routing identity`);
    }
    if (contextDelegationRequired !== true) {
        issues.push(`${reviewType}: review context does not require delegated reviewer routing`);
    }
    if (contextExpectedExecutionMode !== 'delegated_subagent') {
        issues.push(`${reviewType}: review context expected execution mode is not delegated_subagent`);
    }
    if (contextFallbackAllowed !== false || contextFallbackReasonRequired !== false) {
        issues.push(`${reviewType}: fallback-capable review context routing observed`);
    }
    if (contextExecutionMode === 'same_agent_fallback') {
        issues.push(`${reviewType}: same_agent_fallback review context routing observed`);
    } else if (contextExecutionMode && contextExecutionMode !== 'delegated_subagent') {
        issues.push(`${reviewType}: unverifiable review context execution mode '${contextExecutionMode}'`);
    }
    if (receiptExecutionMode && contextExecutionMode && receiptExecutionMode !== contextExecutionMode) {
        issues.push(`${reviewType}: review context execution mode does not match receipt`);
    }
    const launchBoundReviewerIdentity = provenance?.attestation_type === 'reviewer_invocation_attestation'
        ? provenance.reviewer_identity
        : '';
    const contextReviewerIdentityMatchesReceipt = contextReviewerSessionId === receiptReviewerIdentity || (
        !!launchBoundReviewerIdentity
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: contextReviewerSessionId,
            expectedIdentity: receiptReviewerIdentity,
            taskId,
            reviewType,
            artifactResolvedReviewerIdentity: launchBoundReviewerIdentity
        })
    );
    if (
        contextReviewerSessionId
        && receiptReviewerIdentity
        && !contextReviewerIdentityMatchesReceipt
    ) {
        issues.push(`${reviewType}: review context reviewer identity does not match receipt`);
    }
    if (contextExecutionMode === 'delegated_subagent' && contextReviewerSessionId.startsWith('self:')) {
        issues.push(`${reviewType}: same_agent_fallback/self-scoped review context routing observed`);
    } else if (contextExecutionMode === 'delegated_subagent' && contextReviewerSessionId && !contextReviewerSessionId.startsWith('agent:')) {
        issues.push(`${reviewType}: unverifiable review context reviewer identity '${contextReviewerSessionId}'`);
    }
    if (reviewerRouting.fallback_allowed === true || reviewerRouting.fallback_reason_required === true || contextFallbackReason) {
        issues.push(`${reviewType}: fallback-capable review context routing observed`);
    }
    return issues;
}

export function collectLaneIntegrityIssues(options: LaneIntegrityOptions, reviewType: string): string[] {
    const issues: string[] = [];
    const receiptPath = path.join(options.reviewsRoot, `${options.taskId}-${reviewType}-receipt.json`);
    const reviewPath = path.join(options.reviewsRoot, `${options.taskId}-${reviewType}.md`);
    const reviewContextPath = getCanonicalReviewContextPath(options.reviewsRoot, options.taskId, reviewType);
    const reviewContextPathSafe = isSafeCanonicalArtifactPath(reviewContextPath, options.reviewsRoot);
    const receipt = safeReadJson(receiptPath);
    const reviewExists = invocationFileExists(reviewPath);
    let reviewContent = '';
    if (reviewExists) {
        try {
            reviewContent = readReviewArtifactTextFile(reviewPath);
        } catch {
            issues.push(`${reviewType}: review artifact changed or became unreadable during verification`);
        }
    }

    if (reviewExists && reviewLooksFabricated(reviewContent)) {
        issues.push(`${reviewType}: fabricated-looking review artifact content observed`);
    }
    if (!receipt || receipt.task_id !== options.taskId || receipt.review_type !== reviewType) {
        if (options.strictVerification || reviewExists
            || (fs.existsSync(receiptPath) && fs.statSync(receiptPath).isFile())
            || (fs.existsSync(reviewContextPath) && fs.statSync(reviewContextPath).isFile())) {
            issues.push(`${reviewType}: missing or invalid review receipt`);
        }
        return issues;
    }
    if (options.currentPreflight && isCustomReviewLaneInSnapshot(options.currentPreflight, reviewType)) {
        try {
            const laneEvidenceViolations = getReviewLaneArtifactEvidenceViolations({
                artifact: receipt,
                preflight: options.currentPreflight,
                reviewType,
                label: `Review receipt for '${reviewType}'`
            });
            issues.push(...laneEvidenceViolations.map((violation) => (countNextStepWork('visit:task-audit-summary-review-integrity:265'), `${reviewType}: ${violation}`)));
        } catch (error) {
            issues.push(
                `${reviewType}: custom review lane binding cannot be validated: `
                + (error instanceof Error ? error.message : String(error))
            );
        }
    }
    if (!reviewExists) {
        issues.push(`${reviewType}: missing review artifact`);
    }
    const lane = readReviewedLane(reviewType, receiptPath, receipt);
    const { reusedExistingReview, recordedReviewContextHash, recordedReviewArtifactHash, receiptReviewTreeStateHash } = lane;
    issues.push(...collectReviewerClaimIssues(lane));
    issues.push(...collectProvenanceIssues(lane, options.taskId));
    if (reviewExists && recordedReviewArtifactHash && safeReviewArtifactFileSha256(reviewPath) !== recordedReviewArtifactHash) {
        issues.push(`${reviewType}: review artifact hash does not match receipt`);
    }
    if (reviewExists && !recordedReviewArtifactHash) {
        issues.push(`${reviewType}: receipt omits review artifact hash`);
    }
    const recordedPreflightHash = String(receipt.preflight_sha256 || '').trim().toLowerCase();
    const preflightMismatchAcceptedByReviewDomain = !!options.expectedPreflightSha256
        && recordedPreflightHash !== options.expectedPreflightSha256
        && reviewReceiptMatchesCurrentReviewDomain(receipt, options.currentPreflight, options.repoRoot);
    if (
        options.expectedPreflightSha256
        && recordedPreflightHash !== options.expectedPreflightSha256
        && !preflightMismatchAcceptedByReviewDomain
    ) {
        issues.push(`${reviewType}: receipt preflight hash does not match current preflight`);
    }
    if (!recordedReviewContextHash) {
        issues.push(`${reviewType}: receipt omits review context hash`);
    } else if (!reviewContextPathSafe || !fs.existsSync(reviewContextPath) || safeReviewArtifactFileSha256(reviewContextPath) !== recordedReviewContextHash) {
        issues.push(`${reviewType}: review context hash is missing or does not match receipt`);
    }
    const reviewContext = reviewContextPathSafe ? safeReadJson(reviewContextPath) : null;
    const reviewContextTreeState = isPlainRecord(reviewContext?.tree_state)
        ? reviewContext?.tree_state as Record<string, unknown>
        : null;
    const reviewContextTreeStateHash = normalizeSha256Text(
        reviewContextTreeState?.tree_state_sha256 ?? reviewContextTreeState?.treeStateSha256
    );
    // The signed receipt binds the index state even when validation used working-tree bytes.
    if (!reusedExistingReview && options.expectedPreflightSha256 && recordedPreflightHash === options.expectedPreflightSha256
        && reviewContextTreeStateHash && reviewContextTreeStateHash === receiptReviewTreeStateHash) {
        issues.push(...recordReviewedIndexModes(reviewType, reviewContextTreeState, options.reviewedIndexModes));
    }
    issues.push(...collectTelemetryIssues(options, lane, preflightMismatchAcceptedByReviewDomain));
    issues.push(...collectTreeStateIssues(lane, reviewContextTreeStateHash));
    issues.push(...collectRoutingIssues(lane, reviewContext, options.taskId));
    return issues;
}
