import { inspectCaptureScope } from '../split-required/split-required-wip-capture-inventory';
import { canCaptureSplitRequiredWip } from '../split-required/split-required-wip-contracts';
import { describeWorkspaceWait, hasPossibleWorkspaceOwner } from './next-step-workspace-wait';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

/** Pause only when another task explains the whole conflict. Capture still checks its own fresh inventory. */
export function readSplitWorkspaceWait(task: {
    repoRoot: string; taskId: string; preflightPath: string;
    taskEntries?: ReadonlyMap<string, TaskQueueEntry>;
}) {
    const { repoRoot, taskId, preflightPath, taskEntries } = task;
    if (taskEntries && !hasPossibleWorkspaceOwner({ repoRoot, taskId, taskEntries })) return null;
    if (!canCaptureSplitRequiredWip(repoRoot)) return null;
    try {
        const { outsideFiles } = inspectCaptureScope(repoRoot, taskId, preflightPath);
        return waitForSplitOwners({ repoRoot, taskId }, outsideFiles);
    } catch {
        return null;
    }
}

export function waitForSplitOwners(task: { repoRoot: string; taskId: string }, outsideFiles?: string[]) {
    const pending = describeWorkspaceWait(task, outsideFiles, []);
    return pending && {
        status: 'READY', nextGate: 'await-split-workspace', decision: 'agent',
        title: `Pause the split of ${task.taskId} until the pending changes from ${pending.tasks} are finished.`,
        reason: pending.reason, commands: [], finalReport: null
    } satisfies NextStepDecisionRoutePayload;
}
