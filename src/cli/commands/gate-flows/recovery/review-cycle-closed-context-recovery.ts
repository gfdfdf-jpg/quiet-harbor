import * as path from 'node:path';
import { readReviewEvidenceOnlyRestartReadiness } from '../../../../gates/next-step/next-step-review-evidence-only-restart';
import { findReviewContextRecoveryCandidates } from '../../../../gates/review/review-artifact-recovery';
import { collectLostRecordedReviewEvidenceTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import { hasAuthenticatedPassedReceiptForLostContext } from '../../../../gates/review-remediation/reviewed-tree-upstream-reviews';
import { getReviewLifecycleGuard } from '../../../../gates/review/review-lifecycle-guard';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { collectRequiredRestartReviewTypes } from './recovery-flow-restart-evidence';
import type { ReviewRestartApproval } from './recovery-flow-review-restart-approval';

/**
 * Whether an evidence-only restart may reopen a passed review gate because the review context that gate accepted
 * or evidence of its recorded result was lost. Reads current evidence on every call and changes nothing:
 * callers repeat it right before they act.
 */
export function isClosedReviewContextRecoveryVerified(options: {
    repoRoot: string;
    taskId: string;
    reviewEvidenceOnly: boolean;
    reviewType: string;
    reviewRestartApproval: ReviewRestartApproval;
    preflight: Record<string, unknown>;
    preflightPath: string;
    taskMode: Record<string, unknown>;
}): boolean {
    const { repoRoot, taskId, reviewType, reviewRestartApproval, preflight, preflightPath, taskMode } = options;
    if (!options.reviewEvidenceOnly || !reviewType || reviewRestartApproval.required
        || !['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'].includes(reviewRestartApproval.blockingEvent || '')) return false;
    const lifecycle = getReviewLifecycleGuard(repoRoot, taskId, 'restart-review-cycle', 'review_gate');
    if (lifecycle.status !== 'BLOCK' || lifecycle.blocking_event !== reviewRestartApproval.blockingEvent) return false;
    const required = collectRequiredRestartReviewTypes(preflight.required_reviews as Record<string, boolean>);
    if (!required.includes(reviewType)) return false;
    const reviewsRoot = path.dirname(resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`));
    const eventsRoot = gateHelpers.joinOrchestratorPath(repoRoot, 'runtime/task-events');
    const contextPath = path.join(reviewsRoot, `${taskId}-${reviewType}-review-context.json`);
    const candidate = findReviewContextRecoveryCandidates({ repoRoot, eventsRoot, taskId,
        states: [{ reviewType, contextPath }] })[0];
    const contextLost = Boolean(candidate && !candidate.copyAvailable && gateHelpers.fileSha256(contextPath) !== candidate.sha256
        && hasAuthenticatedPassedReceiptForLostContext({ repoRoot, reviewsRoot, taskId, reviewType,
            contextSha256: candidate.sha256 }));
    return Boolean((contextLost || collectLostRecordedReviewEvidenceTypes({ repoRoot, reviewsRoot, taskId }).includes(reviewType))
        && readReviewEvidenceOnlyRestartReadiness({ repoRoot, reviewsRoot, eventsRoot, taskId, reviewType,
            preflight, preflightPath, taskMode }).ready);
}
