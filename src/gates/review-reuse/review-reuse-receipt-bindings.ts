import { countNextStepWork } from '../../core/next-step-measurement';
import {
    normalizeReviewerExecutionMode,
    normalizeReviewReceiptReviewerProvenance,
    type ReviewReceipt
} from '../../gate-runtime/review-context';
import * as gateHelpers from '../shared/helpers';
import type { ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import { normalizeReceiptSha256 } from './review-reuse-candidate-evidence';

type ReviewerProvenance = NonNullable<ReturnType<typeof normalizeReviewReceiptReviewerProvenance>>;
type ReviewerInvocationProvenance = Extract<ReviewerProvenance, { attestation_type: 'reviewer_invocation_attestation' }>;

export interface ReviewEvidenceHashes {
    reviewContextSha256: string | null;
    reviewContextReuseSha256: string | null;
    reviewTreeStateSha256: string | null;
    reviewScopeSha256: string | null;
    codeScopeSha256: string | null;
}

export interface ReceiptReviewBindings {
    provenance: ReviewerProvenance | null;
    /** What the receipt recorded for the cycle that wrote it. */
    recorded: ReviewEvidenceHashes;
    /** What the performed review saw. It differs from the recorded values only when the receipt reuses an earlier review. */
    reviewed: ReviewEvidenceHashes;
    receiptSha256: string | null;
    reviewedReceiptPath: string;
    reviewedReceiptSha256: string | null;
}

export interface AuthenticatedReviewReceipt {
    receiptSha256: string;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    provenance: ReviewerInvocationProvenance;
}

function readInvocationProvenance(provenance: ReviewerProvenance | null): ReviewerInvocationProvenance | null {
    return provenance?.attestation_type === 'reviewer_invocation_attestation' ? provenance : null;
}

export function resolveReceiptReviewBindings(
    receipt: ReviewReceipt,
    receiptPath: string,
    receiptSha256: string | null,
    previousContextReuseSha256: string | null
): ReceiptReviewBindings {
    const provenance = normalizeReviewReceiptReviewerProvenance(receipt.reviewer_provenance);
    const recorded: ReviewEvidenceHashes = {
        reviewContextSha256: normalizeReceiptSha256(receipt.review_context_sha256),
        reviewContextReuseSha256: normalizeReceiptSha256(receipt.review_context_reuse_sha256) || previousContextReuseSha256,
        reviewTreeStateSha256: normalizeReceiptSha256(receipt.review_tree_state_sha256),
        reviewScopeSha256: normalizeReceiptSha256(receipt.review_scope_sha256),
        codeScopeSha256: normalizeReceiptSha256(receipt.code_scope_sha256)
    };
    if (receipt.reused_existing_review !== true) {
        return {
            provenance, recorded, reviewed: recorded, receiptSha256,
            reviewedReceiptPath: receiptPath, reviewedReceiptSha256: receiptSha256
        };
    }
    return {
        provenance,
        recorded,
        reviewed: {
            reviewContextSha256: normalizeReceiptSha256(receipt.reused_from_review_context_sha256)
                || readInvocationProvenance(provenance)?.review_context_sha256 || null,
            reviewContextReuseSha256: normalizeReceiptSha256(receipt.reused_from_review_context_reuse_sha256)
                || recorded.reviewContextReuseSha256,
            reviewTreeStateSha256: normalizeReceiptSha256(receipt.reused_from_review_tree_state_sha256),
            reviewScopeSha256: normalizeReceiptSha256(receipt.reused_from_review_scope_sha256) || recorded.reviewScopeSha256,
            codeScopeSha256: normalizeReceiptSha256(receipt.reused_from_code_scope_sha256) || recorded.codeScopeSha256
        },
        receiptSha256,
        reviewedReceiptPath: receipt.reused_from_receipt_path
            ? gateHelpers.normalizePath(receipt.reused_from_receipt_path) : receiptPath,
        reviewedReceiptSha256: normalizeReceiptSha256(receipt.reused_from_receipt_sha256) || receiptSha256
    };
}

/** Accept only an independently audited delegated review whose provenance binds to the review tree it saw. */
export function authenticateReviewReceipt(
    receipt: ReviewReceipt,
    bindings: ReceiptReviewBindings,
    taskId: string,
    reviewType: string
): AuthenticatedReviewReceipt | { reason: string } {
    const { recorded, reviewed, receiptSha256 } = bindings;
    const reviewerExecutionMode = normalizeReviewerExecutionMode(receipt.reviewer_execution_mode);
    const reviewerIdentity = String(receipt.reviewer_identity || '').trim();
    if (receipt.task_id !== taskId || receipt.review_type !== reviewType) {
        return { reason: 'prior review receipt task id or review type does not match current request' };
    }
    if (!receiptSha256) {
        return { reason: 'prior review receipt sha256 is unavailable' };
    }
    if (!reviewerExecutionMode || !reviewerIdentity || !recorded.reviewContextSha256 || !reviewed.reviewContextSha256) {
        return { reason: 'prior review receipt is missing reviewer identity or review-context hash' };
    }
    if (!recorded.reviewTreeStateSha256) {
        return { reason: 'prior review receipt is missing review_tree_state_sha256' };
    }
    if (!reviewed.reviewTreeStateSha256) {
        return { reason: 'prior review receipt is missing historical review-tree-state hash' };
    }
    if (reviewerExecutionMode !== 'delegated_subagent' || !reviewerIdentity.startsWith('agent:') || !bindings.provenance) {
        return { reason: 'prior review receipt is not delegated-subagent evidence with historical provenance' };
    }
    const provenance = readInvocationProvenance(bindings.provenance);
    if (!provenance?.review_context_sha256) {
        return { reason: 'prior review provenance is missing the delegated invocation review-context hash' };
    }
    if (provenance.review_tree_state_sha256 !== reviewed.reviewTreeStateSha256) {
        return { reason: 'prior review provenance does not bind to the historical review-tree-state hash' };
    }
    if (
        String(receipt.trust_level || '').trim().toUpperCase() !== 'INDEPENDENT_AUDITED'
        || provenance.task_id !== taskId
        || provenance.review_type !== reviewType
        || provenance.reviewer_execution_mode !== reviewerExecutionMode
        || provenance.reviewer_identity !== reviewerIdentity
    ) {
        return { reason: 'prior review provenance does not bind to the prior delegated reviewer invocation' };
    }
    return { receiptSha256, reviewerExecutionMode, reviewerIdentity, provenance };
}

/** The delegated invocation the receipt names, recorded before the current cycle was compiled. */
export function hasRecordedReviewerInvocation(options: {
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
    taskId: string;
    reviewType: string;
    reviewer: AuthenticatedReviewReceipt;
    reviewTreeStateSha256: string | null;
}): boolean {
    const { provenance, reviewerExecutionMode, reviewerIdentity } = options.reviewer;
    return options.timelineEvents.some((entry) => (countNextStepWork('visit:review-reuse-validation:event:701'), (
        entry.sequence < options.latestCompilePassSequence
        && entry.event_type === 'REVIEWER_INVOCATION_ATTESTED'
        && entry.integrity
        && entry.integrity.task_sequence === provenance.task_sequence
        && String(entry.integrity.event_sha256 || '').trim().toLowerCase() === provenance.event_sha256
        && (entry.integrity.prev_event_sha256 == null
            ? null
            : String(entry.integrity.prev_event_sha256).trim().toLowerCase() || null) === provenance.prev_event_sha256
        && String(entry.details?.task_id || entry.details?.taskId || '').trim() === options.taskId
        && String(entry.details?.review_type || entry.details?.reviewType || '').trim().toLowerCase() === options.reviewType
        && String(entry.details?.reviewer_execution_mode || entry.details?.reviewerExecutionMode || '').trim() === reviewerExecutionMode
        && (
            String(entry.details?.reviewer_identity || entry.details?.reviewerIdentity || '').trim()
            || String(entry.details?.reviewer_session_id || entry.details?.reviewerSessionId || '').trim()
        ) === reviewerIdentity
        && String(entry.details?.review_context_sha256 || entry.details?.reviewContextSha256 || '').trim().toLowerCase() === provenance.review_context_sha256
        && String(entry.details?.review_tree_state_sha256 || entry.details?.reviewTreeStateSha256 || '').trim().toLowerCase() === options.reviewTreeStateSha256
        && String(entry.details?.routing_event_sha256 || entry.details?.routingEventSha256 || '').trim().toLowerCase() === provenance.routing_event_sha256
    )));
}
