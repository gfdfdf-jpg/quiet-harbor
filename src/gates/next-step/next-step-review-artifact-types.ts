import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import type { ReviewFindingsDispositionEvaluation } from '../review/review-finding-disposition';
import type { ReviewOutputCorrectionEvidence } from './next-step-review-output-correction-evidence';

/** One review lane of a task, its files and the current preflight its recorded evidence is read against. */
export interface ReviewLaneReadRequest {
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightSha256: string | null;
    preflightPayload: Record<string, unknown> | null;
    repoRoot?: string;
    contextPath: string;
    artifactPath: string;
    receiptPath: string;
}

export interface ReviewArtifactState extends Partial<ReviewOutputCorrectionEvidence> {
    reviewType: string;
    contextPath: string;
    artifactPath: string;
    receiptPath: string;
    contextExists: boolean;
    contextCurrent: boolean;
    artifactExists: boolean;
    receiptExists: boolean;
    /**
     * The report, receipt or findings validation is present, but its bytes are not the ones the recorded result
     * pins (an unreadable receipt, or a report or validation file that changed after recording). Such a file is
     * never trusted: recovery treats the recorded result as lost, exactly like a missing file.
     */
    recordedResultUnauthenticated?: boolean;
    receiptContractCurrent?: boolean;
    passToken: string;
    failToken: string;
    verdictToken: string | null;
    failed: boolean;
    failureKind:
        | 'launch-package'
        | 'missing-focused-validation-evidence'
        | 'missing-validation-evidence'
        | 'stale-validation-evidence'
        | 'review-validation-rejected'
        | 'review-correction-full-review-required'
        | null;
    failureReason: string | null;
    reviewFindingsValidationAccepted: boolean | null;
    frozenReviewFindingsValidationAccepted?: boolean | null;
    reviewFindingsValidationRejected: boolean;
    reviewFindingsValidationArtifactPath: string | null;
    reviewFindingsDisposition: ReviewFindingsDispositionEvaluation | null;
    frozenReviewFindingsDisposition?: ReviewFindingsDispositionEvaluation | null;
    reviewFindingsDispositionArtifactPath: string | null;
    reviewFindingsDispositionArtifactSha256: string | null;
    reviewFindingsFollowUpArtifactPath: string | null;
    reviewFindingsFollowUpSatisfied: boolean;
    retainedPendingFollowUpCount?: number;
    previouslyBoundGroupedLane?: boolean;
    reviewFollowUpMaterializationMode?: ReviewFollowUpMaterializationMode;
    domainScopeCurrent: boolean;
    ready: boolean;
    violations: string[];
    reviewerIdentity: string | null;
    contextReviewerIdentity: string | null;
    reusedExistingReview: boolean;
    reusedFromReceiptPath: string | null;
    reusedFromReceiptSha256: string | null;
    reusedFromReviewContextSha256: string | null;
    reusedFromReviewContextReuseSha256: string | null;
    reusedFromReviewTreeStateSha256: string | null;
    reusedFromReviewScopeSha256: string | null;
    reusedFromCodeScopeSha256: string | null;
    receiptReviewContextSha256: string | null;
    receiptReviewContextReuseSha256: string | null;
    receiptReviewScopeSha256: string | null;
    receiptCodeScopeSha256: string | null;
    contextReviewTreeStateSha256: string | null;
    receiptReviewTreeStateSha256: string | null;
    reviewerProvenance: {
        attestation_type: string;
        controller_event_type: string;
        task_sequence: number | null;
        prev_event_sha256: string | null;
        event_sha256: string | null;
        task_id?: string;
        review_type?: string;
        reviewer_execution_mode?: string;
        reviewer_identity?: string;
        review_context_sha256?: string;
        review_tree_state_sha256?: string | null;
        routing_event_sha256?: string;
        reviewer_launch_artifact_sha256?: string | null;
        launch_prepared_at_utc?: string | null;
        launched_at_utc?: string | null;
        launch_completed_at_utc?: string | null;
        invocation_attested_at_utc?: string | null;
    } | null;
    reviewResultRecordedAtUtc: string | null;
    recordedAtUtc: string | null;
    reviewOutputSourceMtimeUtc: string | null;
}
