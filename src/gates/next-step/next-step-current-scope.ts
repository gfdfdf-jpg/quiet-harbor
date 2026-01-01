import type { TaskQueueEntry } from '../../core/task-queue-read';
import { readCurrentGitWorkspaceSnapshot } from '../scope/docs-only-delta-readiness';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { resolveCurrentProtectedScopeRestartRoute } from './next-step-preflight-recovery';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';
import { isGardaSelfGuardDenyAgentEntry } from './next-step-workflow-guard-config';
import { buildPreflightRefreshInvocation, type CurrentGitWorkspaceSnapshot } from './next-step-workspace-scope';

/** The workspace as Git reports it now, independent of any classified scope. */
export interface CurrentScopeReader {
    /** Read once. */
    readSnapshot: () => CurrentGitWorkspaceSnapshot | null;
    /** Protected files this task may not change without entering task mode again. */
    resolveProtectedScopeRoute: () => NextStepDecisionRoutePayload | null;
}

export function createCurrentScopeReader(
    { repoRoot, cliPrefix, taskId, taskMode }: NextStepResolutionContext,
    taskEntry: TaskQueueEntry | null,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): CurrentScopeReader {
    const readFreshSnapshot = () => readCurrentGitWorkspaceSnapshot(repoRoot, true, workspaceSnapshotRequest);
    let snapshot: CurrentGitWorkspaceSnapshot | null | undefined;
    const readSnapshot = (): CurrentGitWorkspaceSnapshot | null => {
        if (snapshot === undefined) {
            snapshot = readFreshSnapshot();
        }
        return snapshot;
    };
    return {
        readSnapshot,
        resolveProtectedScopeRoute: () => resolveCurrentProtectedScopeRestartRoute({
            repoRoot,
            cliPrefix,
            taskId,
            taskMode,
            taskEntry,
            defaultExecutionProvider: null,
            readSnapshot,
            readFreshSnapshot,
            isSelfGuardDeny: () => isGardaSelfGuardDenyAgentEntry(repoRoot)
        })
    };
}

/**
 * classify-change for the files read here. Formatting a recovery command may query the Git index, so it waits until a
 * route needs it; the command and its typed arguments share that one result.
 */
export function createPreflightRefresh(
    context: NextStepResolutionContext,
    task: Parameters<typeof buildPreflightRefreshInvocation>[1],
    readChangedFiles: () => string[] | undefined
): ValidationPreflightRefresh {
    let invocation: ReturnType<typeof buildPreflightRefreshInvocation> | null = null;
    return () => invocation ??= buildPreflightRefreshInvocation(context, task, readChangedFiles());
}
