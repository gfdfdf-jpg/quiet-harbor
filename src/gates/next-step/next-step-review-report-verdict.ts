import { buildReviewVerdictTokenSet, formatReviewVerdictTokenList } from '../../gate-runtime/review-context';
import { readReviewArtifactFileSha256, readReviewArtifactTextFile } from '../../gate-runtime/review-artifacts';
import { resolveReviewCoverageEvidenceSnapshotCommit, type ReviewCoverageContract } from '../review/review-coverage-ledger';
import { resolveReviewFindingsArtifactVerdictToken } from '../review/review-findings-artifact-verdict';
import {
    detectMissingFocusedValidationEvidenceFailureReason,
    detectMissingValidationEvidenceFailureReason,
    detectReviewLaunchPackageFailureReason,
    detectStaleValidationEvidenceFailureReason
} from './next-step-review-artifact-failure-detection';
import type { ReviewArtifactState, ReviewLaneReadRequest } from './next-step-review-artifact-types';
import type { ReviewContextEvidence } from './next-step-review-context-evidence';
import type { NextStepReviewVerdictAuthority } from './next-step-review-verdict-authority';

export type ReviewReportVerdict = Pick<
    ReviewArtifactState, 'verdictToken' | 'failed' | 'failureKind' | 'failureReason' | 'violations'
>;

/**
 * Read the verdict of a present report. A findings-only context derives its verdict from the persisted
 * validation artifact instead, so its report only has to be findings JSON.
 */
export function readReviewReportVerdict(
    lane: ReviewLaneReadRequest,
    { passToken, failToken }: NextStepReviewVerdictAuthority,
    contextExists: boolean,
    { context, contextReviewTreeStateSha256 }: ReviewContextEvidence,
    requiresFindingsOnlyArtifact: boolean
): ReviewReportVerdict {
    const { reviewType } = lane;
    const content = readReviewArtifactTextFile(lane.artifactPath);
    const contextSha256 = contextExists ? readReviewArtifactFileSha256(lane.contextPath) : null;
    const contentLooksLikeJson = String(content || '').trim().startsWith('{');
    if (requiresFindingsOnlyArtifact) {
        return withoutVerdict(contentLooksLikeJson ? [] : [
            `review artifact must be verdict-free findings JSON for current '${reviewType}' review context; ` +
            'legacy PASS/FAIL verdict-token artifacts are readable history only and cannot satisfy current review evidence'
        ]);
    }
    const parsedVerdictToken = contentLooksLikeJson
        ? null
        : resolveReviewFindingsArtifactVerdictToken({
            content,
            passToken: passToken || null,
            failToken: failToken || null,
            reviewType,
            expectedTaskId: lane.taskId,
            expectedReviewContextSha256: contextSha256 || undefined,
            expectedTreeStateSha256: contextReviewTreeStateSha256 || undefined,
            coverageContract: context?.coverage_contract as ReviewCoverageContract | null | undefined,
            repoRoot: lane.repoRoot || undefined,
            evidenceSnapshotCommit: resolveReviewCoverageEvidenceSnapshotCommit(lane.preflightPayload)
        });
    if (failToken && parsedVerdictToken === failToken) {
        return { verdictToken: failToken, failed: true, ...classifyFailedReport(content, reviewType, failToken) };
    }
    if (passToken && parsedVerdictToken === passToken) {
        return { ...withoutVerdict([]), verdictToken: passToken };
    }
    const acceptedTokens = buildReviewVerdictTokenSet(reviewType, passToken || null, failToken || null);
    return withoutVerdict([
        `review artifact does not contain an accepted pass token ` +
        `(${formatReviewVerdictTokenList(acceptedTokens.passTokens)})`
    ]);
}

export function withoutVerdict(violations: string[]): ReviewReportVerdict {
    return { verdictToken: null, failed: false, failureKind: null, failureReason: null, violations };
}

/** Separate a failed launch or missing evidence, which needs no implementation change, from real findings. */
function classifyFailedReport(
    content: string,
    reviewType: string,
    failToken: string
): Pick<ReviewReportVerdict, 'failureKind' | 'failureReason' | 'violations'> {
    const failedWith = `review artifact contains fail token '${failToken}'`;
    const launchPackageReason = detectReviewLaunchPackageFailureReason(content);
    if (launchPackageReason) {
        return {
            failureKind: 'launch-package',
            failureReason: launchPackageReason,
            violations: [`${failedWith} for reviewer launch package failure (${launchPackageReason}); preserve the failed artifact and restart the review cycle without implementation changes`]
        };
    }
    const missingFocusedReason = detectMissingFocusedValidationEvidenceFailureReason(content);
    if (missingFocusedReason) {
        return {
            failureKind: 'missing-focused-validation-evidence',
            failureReason: missingFocusedReason,
            violations: [`${failedWith} for missing focused validation evidence (${missingFocusedReason}); preserve the failed artifact and use current task-owned focused validation evidence without fake implementation changes`]
        };
    }
    const missingReason = detectMissingValidationEvidenceFailureReason(content);
    if (missingReason) {
        return {
            failureKind: 'missing-validation-evidence',
            failureReason: missingReason,
            violations: [`${failedWith} for missing attached validation evidence (${missingReason}); preserve the failed artifact and refresh review evidence without fake implementation changes`]
        };
    }
    const staleReason = detectStaleValidationEvidenceFailureReason(content);
    if (staleReason) {
        return {
            failureKind: 'stale-validation-evidence',
            failureReason: staleReason,
            violations: [`${failedWith} for stale validation evidence (${staleReason}); preserve the failed artifact and refresh compile/task test evidence without fake implementation changes`]
        };
    }
    return {
        failureKind: null,
        failureReason: staleReason,
        violations: [`${failedWith}; fix implementation and rerun compile plus '${reviewType}' review before launching dependent reviews`]
    };
}
