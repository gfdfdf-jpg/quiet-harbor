import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import { withTaskIndexReadSnapshot } from '../../gate-runtime/reviews-index';
import { withTaskTimelineReadSnapshot } from '../../gate-runtime/task-events';
import { isPathRealpathInsideRoot, toPosix } from '../shared/helpers';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { createDeferredWorkspaceSnapshotRequest, resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { createReportProjectionValue } from './task-audit-summary-navigation';
import type { ReportValueReader } from './task-audit-summary-review-snapshot';

export function assertAuditRootContained(name: 'EventsRoot' | 'ReviewsRoot', root: string, repoRoot: string): void {
    if (!isPathRealpathInsideRoot(root, repoRoot, { allowMissing: true })) {
        throw new Error(
            `${name} must resolve inside repo root without symlink or junction escape: ${toPosix(root)}.`
        );
    }
}

/** One consistent view of the task timeline, its review artifacts and its review index. */
export function withAuditReadSnapshot<T>(eventsRoot: string, reviewsRoot: string, taskId: string, action: () => T): T {
    return withTaskTimelineReadSnapshot(eventsRoot, taskId, () => (
        withReviewArtifactReadBarrier(reviewsRoot, () => (
            withTaskIndexReadSnapshot(reviewsRoot, taskId, action)
        ))
    ));
}

export function openAuditWorkspace(repoRoot: string, taskId: string, taskModePath: string, supplied?: WorkspaceSnapshotRequest): WorkspaceSnapshotRequest {
    return supplied
        ? resolveWorkspaceSnapshotRequest(repoRoot, supplied)
        : createDeferredWorkspaceSnapshotRequest(repoRoot, () => {
            // Review coverage reads task mode later. Bind the same planned-source
            // visibility before the first workspace read in a cold audit process.
            getTaskModeEvidence(repoRoot, taskId, taskModePath);
        });
}

/** Navigation may defer its report values within one invocation; an explicit audit reads every value at once. */
export function openReportValues(eventsRoot: string, reviewsRoot: string, taskId: string, deferrable: boolean): {
    lazyReports: boolean; reportValue: ReportValueReader;
} {
    const lazyReports = deferrable && isInvocationReadObservationActive();
    return { lazyReports, reportValue: (name, build) => createReportProjectionValue(name, lazyReports, build,
        action => withAuditReadSnapshot(eventsRoot, reviewsRoot, taskId, action)) };
}
