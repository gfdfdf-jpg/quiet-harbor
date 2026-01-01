import { sha256RedactedJsonPayload } from '../../../../core/redaction';
import {
    type ReviewCoverageContract
} from '../../../../gates/review/review-coverage-ledger';
import {
    buildReviewRemediationBaselineArtifact,
    getReviewRemediationBaselineArtifactPath,
    getReviewRemediationBaselineSnapshotPath,
    type ReviewRemediationBaselineArtifact
} from '../../../../gates/review-remediation/review-remediation-baseline';
import {
    buildReviewRemediationDeltaBase,
    type ReviewRemediationDeltaBase
} from '../../../../gates/review-remediation/review-remediation-delta-contract';
import {
    deltaBaseMatchesReviewedTree,
    readReviewedTreeDeltaBase
} from '../../../../gates/review-remediation/reviewed-tree-delta-base';
import {
    type ReviewFindingsDispositionEvidence,
    type ReviewFindingsValidationEvidence
} from './review-findings-evidence';

export interface ReviewRemediationBaselineEvidence {
    artifactPath: string;
    snapshotPath: string;
    artifactSha256: string;
    payload: ReviewRemediationBaselineArtifact;
}

export function buildReviewRemediationBaselineEvidence(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewTreeStateSha256: string;
    changedFiles: readonly string[];
    reviewArtifactPath: string;
    reviewArtifactSha256: string;
    receipt: Record<string, unknown>;
    receiptSha256: string;
    validationEvidence: ReviewFindingsValidationEvidence;
    dispositionEvidence: ReviewFindingsDispositionEvidence;
    profilePolicySnapshot: unknown;
    originCoverageContract?: ReviewCoverageContract;
    withoutFixNowItems?: boolean;
    /** Reviewed content captured earlier; otherwise the files are read now. */
    deltaBase?: ReviewRemediationDeltaBase;
}): ReviewRemediationBaselineEvidence {
    const artifactPath = getReviewRemediationBaselineArtifactPath(options.reviewArtifactPath);
    const deltaBase = options.deltaBase ?? buildReviewRemediationDeltaBase({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: options.reviewTreeStateSha256,
        changedFiles: options.changedFiles
    });
    const payload = buildReviewRemediationBaselineArtifact({
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewArtifactPath: options.reviewArtifactPath,
        reviewArtifactSha256: options.reviewArtifactSha256,
        receiptPath: options.reviewArtifactPath.replace(/\.md$/u, '-receipt.json'),
        receiptSha256: options.receiptSha256,
        receipt: options.receipt,
        validationArtifactPath: options.validationEvidence.artifactPath,
        validationArtifactSha256: options.validationEvidence.artifactSha256,
        validationArtifact: options.validationEvidence.payload,
        dispositionArtifactPath: options.dispositionEvidence.artifactPath,
        dispositionArtifactSha256: options.dispositionEvidence.artifactSha256,
        dispositionArtifact: options.dispositionEvidence.payload,
        profilePolicySnapshot: options.profilePolicySnapshot,
        originCoverageContract: options.originCoverageContract,
        deltaBase,
        withoutFixNowItems: options.withoutFixNowItems
    });
    const artifactSha256 = sha256RedactedJsonPayload(payload);
    return {
        artifactPath,
        snapshotPath: getReviewRemediationBaselineSnapshotPath(artifactPath, artifactSha256),
        artifactSha256,
        payload
    };
}

/**
 * The baseline of a review without fix-now findings; null when it cannot be bound to the reviewed tree.
 * The reviewer saw the tree its context bound. Recording tolerates a later change (outside the lane, or a
 * historical result), so the files read now are kept only when each has exactly the reviewed content and mode;
 * otherwise the content captured when the context was built is used, under the same check. Without either, a
 * later fix repeats this review in FULL instead of being measured against content nobody reviewed.
 */
export function buildBaselineWithoutFixNowItems(
    options: Parameters<typeof buildReviewRemediationBaselineEvidence>[0] & { reviewContext: Record<string, unknown> }
): ReviewRemediationBaselineEvidence | null {
    if (options.validationEvidence.payload.validation_result.accepted !== true
        || (options.dispositionEvidence.payload.summary.fix_now_count || 0) !== 0) {
        return null;
    }
    try {
        const currentDeltaBase = buildReviewRemediationDeltaBase({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewTreeStateSha256: options.reviewTreeStateSha256,
            changedFiles: options.changedFiles
        });
        const deltaBase = deltaBaseMatchesReviewedTree(currentDeltaBase, options.reviewContext, options.reviewTreeStateSha256)
            ? currentDeltaBase
            : readReviewedTreeDeltaBase({
                repoRoot: options.repoRoot,
                taskId: options.taskId,
                reviewType: options.reviewType,
                changedFiles: options.changedFiles,
                reviewContext: options.reviewContext,
                reviewTreeStateSha256: options.reviewTreeStateSha256
            });
        return deltaBase
            ? buildReviewRemediationBaselineEvidence({ ...options, deltaBase, withoutFixNowItems: true })
            : null;
    } catch {
        return null;
    }
}
