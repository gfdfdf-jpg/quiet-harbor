import { inspectCaptureScope } from '../split-required/split-required-wip-capture-inventory';
import { canCaptureSplitRequiredWip } from '../split-required/split-required-wip-contracts';
import { describeWorkspaceWait } from './next-step-workspace-wait';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

/** Pause only when another task explains the whole conflict. Capture still checks its own fresh inventory. */
export function readSplitWorkspaceWait({ repoRoot, taskId, preflightPath }: {
    repoRoot: string; taskId: string; preflightPath: string;
}) {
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
