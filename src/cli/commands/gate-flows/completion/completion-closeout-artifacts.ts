import * as fs from 'node:fs';
import * as path from 'node:path';
import { retrySnapshotRead } from '../../../../gate-runtime/review/concurrent-review-publication-error';
import { buildCloseoutFailure } from '../../../../gates/completion/completion-linkage-recovery';
import {
    buildTaskAuditSummary,
    synchronizeFinalCloseoutArtifacts
} from '../../../../gates/task-audit/task-audit-summary';
import type { CloseoutTarget } from './completion-closeout-state';

export function materializeFinalCloseoutArtifactsForCompletionGate(
    target: Pick<CloseoutTarget, 'repoRoot' | 'taskId' | 'taskEventsRoot' | 'reviewsRoot'>,
    options: { assertRecoveryBindings?: () => void; deferHistoryLedger?: boolean }
) {
    // Only the read can be repeated. Publish the closeout exactly once.
    const summary = retrySnapshotRead(() => buildTaskAuditSummary({
        taskId: target.taskId,
        repoRoot: target.repoRoot,
        eventsRoot: target.taskEventsRoot,
        reviewsRoot: target.reviewsRoot,
        ignoreActiveCompletionFinalizationLock: true
    }));
    options.assertRecoveryBindings?.();
    synchronizeFinalCloseoutArtifacts(summary, { deferTerminalCleanup: true, deferHistoryLedger: options.deferHistoryLedger });
    const finalCloseout = summary.final_closeout;
    const requiredArtifactPaths = [
        finalCloseout.artifact_paths.json,
        finalCloseout.artifact_paths.markdown,
        finalCloseout.artifact_paths.final_user_report
    ].filter(Boolean) as string[];
    const missingArtifacts = requiredArtifactPaths.filter((artifactPath) => (
        !fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()
    ));
    if (
        summary.status !== 'PASS'
        || finalCloseout.status !== 'READY'
        || finalCloseout.artifact_state !== 'MATERIALIZED'
        || missingArtifacts.length > 0
    ) {
        throw buildCloseoutFailure(
            `final closeout materialization did not produce a READY report: `
            + `audit_status=${summary.status}, closeout_status=${finalCloseout.status}, `
            + `artifact_state=${finalCloseout.artifact_state}, `
            + `missing_artifacts=${missingArtifacts.map((entry) => path.basename(entry)).join(', ') || '<none>'}`,
            summary
        );
    }
    return finalCloseout;
}
