import { fileSha256 } from '../../../../gate-runtime/hash';
import { assertRequiredUpstreamReviewDependencies } from '../../../../gates/review/review-dependencies';
import { resolveReviewedTreeUpstreamReadiness } from '../../../../gates/review-remediation/reviewed-tree-upstream-reviews';

/**
 * The upstream check of a delegated result. The reviewer saw the tree its context binds, and the result's own
 * tree check (fresh, or historical against that tree) runs separately. An upstream review that is stale only for
 * a workspace changed after that reviewer started still counts when it passed before the reviewer started
 * (reviewed-tree-upstream-reviews.ts, the same condition next-step requires before it routes here); otherwise
 * the ordinary refusal stands.
 */
export function assertUpstreamReviewDependenciesForResult(
    options: Parameters<typeof assertRequiredUpstreamReviewDependencies>[0] & {
        repoRoot: string;
        reviewContext: Record<string, unknown>;
        contextPath: string;
        delegated: boolean;
    }
): void {
    try {
        assertRequiredUpstreamReviewDependencies(options);
        return;
    } catch (error: unknown) {
        if (!options.delegated || options.reviewContext.tree_state == null) {
            throw error;
        }
        if (!resolveReviewedTreeUpstreamReadiness({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            reviewType: options.reviewType,
            reviewContextSha256: fileSha256(options.contextPath) || '',
            preflightPath: options.preflightPath,
            preflightPayload: options.preflightPayload,
            taskModePath: options.taskModePath
        }).ready) {
            throw error;
        }
    }
}
