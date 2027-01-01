import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import type { QualityValidationObligation } from '../quality-checklist/quality-checklist-validation-phases';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import { getSafeWorktreePathState } from '../workspace/worktree-path-state';

function reviewedFilesChanged(repoRoot: string, treeState: Record<string, unknown>): boolean {
    return Array.isArray(treeState.entries) && treeState.entries.some((entry) => {
        if (!isPlainRecord(entry) || !isPlainRecord(entry.worktree)) return false;
        const current = getSafeWorktreePathState(repoRoot, String(entry.path || ''));
        return current.sha256 !== entry.worktree.sha256 || current.status !== entry.worktree.status;
    });
}

/**
 * The validation evidence of the reviewed tree cannot be derived again once a reviewed file has changed. The signed
 * invocation of a finished reviewer binds the exact context, so that context keeps the obligations it was reviewed with.
 */
export function readFinishedReviewObligations(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    contextPath: string;
    reviewContext: Record<string, unknown>;
}): QualityValidationObligation[] | null {
    const { repoRoot, taskId, reviewType, reviewContext } = options;
    const treeState = isPlainRecord(reviewContext.tree_state) ? reviewContext.tree_state : null;
    const coverage = isPlainRecord(reviewContext.coverage_contract) ? reviewContext.coverage_contract : null;
    const contextSha256 = fileSha256(path.resolve(repoRoot, options.contextPath));
    if (!contextSha256 || !treeState || !Array.isArray(coverage?.obligations) || !reviewedFilesChanged(repoRoot, treeState)) return null;
    let finished = false;
    const history = inspectTaskEventFile(joinOrchestratorPath(repoRoot, `runtime/task-events/${taskId}.jsonl`), taskId, {
        onIntegrityEvent: ({ event_type: type, actor, details }) => {
            if (type !== 'REVIEWER_INVOCATION_ATTESTED' || !isPlainRecord(details) || details.review_type !== reviewType) return;
            finished = actor === 'orchestrator' && details.review_context_sha256 === contextSha256
                && details.review_tree_state_sha256 === treeState.tree_state_sha256;
        }
    });
    return finished && isAuthenticatedTaskHistoryStatus(history.status)
        ? coverage.obligations.flatMap((obligation) => isPlainRecord(obligation) && isPlainRecord(obligation.validation_binding)
            ? [obligation.validation_binding as unknown as QualityValidationObligation] : [])
        : null;
}
