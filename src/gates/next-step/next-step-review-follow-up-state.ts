import { isPlainRecord } from '../../core/records';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence } from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import type { ReviewFindingsValidationReceiptCheckResult } from '../review/review-findings-validation-artifact';
import { buildObligations } from '../review/review-follow-up-obligations';
import {
    normalizeSha256,
    publishedFollowUpArtifactMatchesCurrentTaskQueue,
    readTaskQueueFollowUpFingerprintIndex,
    type TaskQueueFollowUpFingerprintIndex
} from '../review/review-follow-up-queue';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { fileExists } from './next-step-review-artifact-files';
import type { ReviewLaneReadRequest } from './next-step-review-artifact-types';
import { resolveCurrentReviewFollowUpMaterializationBinding } from './next-step-review-materialization-binding';
import { readPendingDeltaFollowUps } from './next-step-review-pending-delta-follow-ups';
import type { EvaluatedReviewFindings, RecordedReviewResult } from './next-step-review-recorded-findings';

/** The disposition artifact a receipt pins and the follow-up artifact derived from it. */
export interface ReviewDispositionReference {
    artifactPath: string | null;
    artifactSha256: string | null;
    followUpArtifactPath: string | null;
}

export interface ReviewFollowUpState {
    previouslyBoundGroupedLane: boolean;
    retainedPendingFollowUpCount: number;
    satisfied: boolean;
    violations: string[];
}

export function getReviewDispositionReference(receipt: Record<string, unknown>): ReviewDispositionReference {
    const disposition = isPlainRecord(receipt.review_findings_disposition_artifact)
        ? receipt.review_findings_disposition_artifact
        : null;
    const artifactPath = typeof disposition?.artifact_path === 'string'
        ? disposition.artifact_path.trim() || null
        : null;
    return {
        artifactPath,
        artifactSha256: typeof disposition?.artifact_sha256 === 'string'
            ? disposition.artifact_sha256.trim().toLowerCase() || null
            : null,
        followUpArtifactPath: artifactPath
            ? artifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json')
            : null
    };
}

/** Whether the deferred findings of a passed review are bound to follow-up work in TASK.md. */
export function readReviewFollowUpState(
    lane: ReviewLaneReadRequest,
    recorded: RecordedReviewResult,
    validation: ReviewFindingsValidationReceiptCheckResult,
    { policyResolution, disposition }: EvaluatedReviewFindings,
    reference: ReviewDispositionReference,
    materializationMode: ReviewFollowUpMaterializationMode,
    taskQueueFollowUpFingerprintIndex: TaskQueueFollowUpFingerprintIndex | null | undefined
): ReviewFollowUpState {
    const { repoRoot, taskId, reviewType } = lane;
    const createFollowUpCount = disposition.counts_by_action.create_follow_up;
    const violations: string[] = [];
    let previouslyBoundGroupedLane = false;
    if (repoRoot && materializationMode === 'grouped_by_parent' && createFollowUpCount === 0) {
        const index = taskQueueFollowUpFingerprintIndex ?? readTaskQueueFollowUpFingerprintIndex(repoRoot, taskId);
        previouslyBoundGroupedLane = !!index && [...index.groupedByTask.values()].some(lanes => lanes.has(reviewType));
    }
    let retainedPendingFollowUpCount = 0;
    if (repoRoot && materializationMode === 'grouped_by_parent' && recorded.receipt.review_execution_mode === 'DELTA'
        && validation.artifact && validation.reference && validation.artifact_sha256) {
        const retained = readRetainedDeltaFollowUps(lane, repoRoot, recorded, policyResolution, {
            artifact: validation.artifact, path: validation.reference.artifact_path, sha256: validation.artifact_sha256
        });
        if (!retained) violations.push('Pending DELTA follow-up obligations cannot be authenticated.');
        else retainedPendingFollowUpCount = retained.obligations.length;
    }
    const satisfied = (createFollowUpCount > 0 || retainedPendingFollowUpCount > 0 || previouslyBoundGroupedLane)
        && isFollowUpArtifactCurrent(
            lane, reference, materializationMode, createFollowUpCount, taskQueueFollowUpFingerprintIndex
        );
    return { previouslyBoundGroupedLane, retainedPendingFollowUpCount, satisfied, violations };
}

function readRetainedDeltaFollowUps(
    lane: ReviewLaneReadRequest,
    repoRoot: string,
    { receipt, fields }: RecordedReviewResult,
    policyResolution: EvaluatedReviewFindings['policyResolution'],
    validation: { artifact: NonNullable<ReviewFindingsValidationReceiptCheckResult['artifact']>; path: string; sha256: string }
) {
    const { reviewsRoot, taskId, reviewType, receiptPath, artifactPath } = lane;
    const reused = fields.reusedExistingReview;
    const disposition = validateReviewFindingsDispositionEvidence({
        repoRoot, receipt, receiptPath, reviewArtifactPath: artifactPath,
        expectedTaskId: taskId, expectedReviewType: reviewType,
        validationArtifact: validation.artifact,
        validationArtifactPath: validation.path,
        validationArtifactSha256: validation.sha256,
        policyResolution: reused
            ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt) : policyResolution,
        authenticatedPreflight: lane.preflightPayload || undefined,
        preferSnapshot: reused, deferGroupedPublication: true
    });
    const built = disposition.valid && disposition.artifact && disposition.artifact_sha256
        ? buildObligations({ taskId, reviewType, disposition: disposition.artifact,
            dispositionArtifactSha256: disposition.artifact_sha256, validation: validation.artifact })
        : null;
    const receiptSha256 = readReviewArtifactFileSha256(receiptPath);
    return built && !built.violations.length && receiptSha256
        ? readPendingDeltaFollowUps({ repoRoot, reviewsRoot, taskId, reviewType,
            receiptSha256, currentObligations: built.obligations })
        : null;
}

/** The published follow-up artifact belongs to the recorded disposition, the current cycle and its TASK.md rows. */
function isFollowUpArtifactCurrent(
    lane: ReviewLaneReadRequest,
    reference: ReviewDispositionReference,
    materializationMode: ReviewFollowUpMaterializationMode,
    expectedFollowUpCount: number,
    taskQueueFollowUpFingerprintIndex: TaskQueueFollowUpFingerprintIndex | null | undefined
): boolean {
    const { repoRoot, reviewsRoot, taskId, reviewType } = lane;
    const { artifactPath, artifactSha256, followUpArtifactPath } = reference;
    if (!artifactPath || !followUpArtifactPath || !artifactSha256 || !fileExists(followUpArtifactPath)) return false;
    const followUpArtifact = safeReadJson(followUpArtifactPath);
    const sourceDisposition = isPlainRecord(followUpArtifact?.source_disposition)
        ? followUpArtifact.source_disposition
        : null;
    const status = typeof followUpArtifact?.status === 'string'
        ? followUpArtifact.status
        : '';
    const sourceDispositionSha256 = typeof sourceDisposition?.artifact_sha256 === 'string'
        ? sourceDisposition.artifact_sha256.trim().toLowerCase()
        : '';
    const dispositionArtifact = fileExists(artifactPath)
        && readReviewArtifactFileSha256(artifactPath) === artifactSha256
        ? safeReadJson(artifactPath)
        : null;
    const groupedBinding = materializationMode === 'grouped_by_parent' && repoRoot
        ? resolveCurrentReviewFollowUpMaterializationBinding(repoRoot, reviewsRoot, taskId)
        : null;
    const materializationPolicy = isPlainRecord(followUpArtifact?.materialization_policy)
        ? followUpArtifact.materialization_policy : null;
    const sourceReceipt = isPlainRecord(followUpArtifact?.source_receipt)
        ? followUpArtifact.source_receipt : null;
    const groupedCycleCurrent = materializationMode !== 'grouped_by_parent'
        || Boolean(groupedBinding
            && normalizeSha256(materializationPolicy?.group_fingerprint) === groupedBinding.groupFingerprint
            && normalizeSha256(materializationPolicy?.snapshot_hash) === groupedBinding.snapshotHash
            && normalizeSha256(materializationPolicy?.cycle_id) === groupedBinding.cycleId
            && normalizeSha256(sourceReceipt?.receipt_sha256) === readReviewArtifactFileSha256(lane.receiptPath));
    return ['MATERIALIZED', 'ALREADY_MATERIALIZED', 'NOT_REQUIRED'].includes(status)
        && groupedCycleCurrent
        && sourceDispositionSha256 === artifactSha256
        && isPlainRecord(followUpArtifact)
        && isPlainRecord(dispositionArtifact)
        && publishedFollowUpArtifactMatchesCurrentTaskQueue({
            artifact: followUpArtifact,
            dispositionArtifact,
            dispositionArtifactSha256: artifactSha256,
            repoRoot,
            taskId,
            reviewType,
            expectedFollowUpCount,
            materializationMode,
            followUpArtifactPath,
            taskQueueFollowUpFingerprintIndex
        });
}
