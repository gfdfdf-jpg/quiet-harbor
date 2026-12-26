import { extractReviewVerdictToken } from '../../gate-runtime/review-context';
import { REVIEW_CONTRACTS } from '../required-reviews/required-reviews-check';
import type { ReviewAttemptSnapshotReader } from '../review-attempts/review-attempt-artifact-index';
import {
    getReviewCycleValidationArtifactVerdict,
    resolveValidatedReviewCycleArtifactForVerdict
} from '../review-attempts/review-history-integrity';
import type { ReviewCycleArtifactVerdictResult } from './next-step-review-cycle-guard-types';
import { normalizeReviewCycleSha256 } from './next-step-review-cycle-timeline-details';

const REVIEW_VERDICT_PASS_TOKENS: Record<string, string> = Object.freeze(Object.fromEntries(REVIEW_CONTRACTS));
const REVIEW_VERDICT_FAIL_TOKENS: Record<string, string> = Object.freeze(Object.fromEntries(
    REVIEW_CONTRACTS.map(([reviewType, passToken]) => [reviewType, passToken.replace(/\bPASSED\b/g, 'FAILED')])
));

export function getReviewCycleArtifactVerdict(
    artifactIndex: ReviewAttemptSnapshotReader,
    repoRoot: string,
    taskId: string,
    reviewType: string,
    details: Record<string, unknown> | null,
    verdictCache: Map<string, ReviewCycleArtifactVerdictResult>
): ReviewCycleArtifactVerdictResult {
    const passToken = REVIEW_VERDICT_PASS_TOKENS[reviewType] || '';
    const failToken = REVIEW_VERDICT_FAIL_TOKENS[reviewType] || '';
    if (!passToken || !failToken) {
        return { failed: null, invalidSnapshot: false };
    }
    const cacheKey = JSON.stringify([
        reviewType,
        details?.review_artifact_snapshot_path ?? details?.reviewArtifactSnapshotPath ?? null,
        details?.review_artifact_snapshot_sha256 ?? details?.reviewArtifactSnapshotSha256 ?? null,
        details?.receipt_snapshot_path ?? details?.receiptSnapshotPath ?? null,
        details?.receipt_snapshot_sha256 ?? details?.receiptSnapshotSha256 ?? null,
        details?.review_artifact_path ?? details?.reviewArtifactPath ?? null,
        details?.review_context_path ?? details?.reviewContextPath ?? null,
        details?.review_context_sha256 ?? details?.reviewContextSha256 ?? null,
        details?.preflight_sha256 ?? details?.preflightSha256 ?? null,
        details?.scope_sha256 ?? details?.scopeSha256 ?? null,
        details?.review_scope_sha256 ?? details?.reviewScopeSha256 ?? null,
        details?.code_scope_sha256 ?? details?.codeScopeSha256 ?? null,
        details?.review_tree_state_sha256 ?? details?.reviewTreeStateSha256 ?? null
    ]);
    const cached = verdictCache.get(cacheKey);
    if (cached !== undefined) {
        return cached;
    }
    const remember = (result: ReviewCycleArtifactVerdictResult): ReviewCycleArtifactVerdictResult => {
        verdictCache.set(cacheKey, result);
        return result;
    };
    const artifactResolution = resolveValidatedReviewCycleArtifactForVerdict({
        artifactIndex,
        repoRoot,
        taskId,
        reviewType,
        details
    });
    if (artifactResolution.invalidSnapshot) {
        return remember({ failed: null, invalidSnapshot: true });
    }
    const resolvedArtifactPath = artifactResolution.resolvedPath;
    if (!resolvedArtifactPath) {
        return { failed: null, invalidSnapshot: false };
    }
    const snapshotSha256 = normalizeReviewCycleSha256(
        details?.review_artifact_snapshot_sha256 ?? details?.reviewArtifactSnapshotSha256
    );
    if (snapshotSha256) {
        const validationArtifactVerdict = getReviewCycleValidationArtifactVerdict({
            artifactIndex,
            repoRoot,
            taskId,
            reviewType,
            details,
            reviewArtifactSha256: snapshotSha256
        });
        if (validationArtifactVerdict) {
            return remember(validationArtifactVerdict);
        }
    }
    const content = artifactResolution.content || '';
    if (content.trimStart().startsWith('{') || (!content.includes(passToken) && !content.includes(failToken))) {
        return remember({ failed: null, invalidSnapshot: false });
    }
    const verdictToken = extractReviewVerdictToken(content, passToken, failToken, reviewType);
    return remember({
        failed: verdictToken === failToken
            ? true
            : verdictToken === passToken
                ? false
                : null,
        invalidSnapshot: false
    });
}
