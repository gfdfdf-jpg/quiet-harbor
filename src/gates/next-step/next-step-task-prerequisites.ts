import { isTaskQueueDecomposedStatus, isTaskQueueDoneStatus } from '../../core/active-task-state';
import { quoteCommandValue } from '../../core/command-quoting';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NavigatedTask } from './next-step-navigated-task';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    extractExplicitLinkedChildTaskIds,
    extractTaskDependencyIds,
    resolveDecomposedParentCompletionState
} from './next-step-task-queue';

type TaskEntries = Map<string, TaskQueueEntry>;

/** An archived task left the queue, so a prerequisite without a row counts as finished. */
function isUnfinished(taskEntries: TaskEntries, taskId: string): boolean {
    const entry = taskEntries.get(taskId);
    if (!entry || isTaskQueueDoneStatus(entry.status)) return false;
    if (!isTaskQueueDecomposedStatus(entry.status)) return true;
    // Missing child rows leave it unfinished as well: its own next-step names the repair.
    return !resolveDecomposedParentCompletionState(taskEntries, taskId).complete;
}

/** The unfinished tasks that have to end before this one can: its prerequisites and its linked children. */
function readPendingWork(taskEntries: TaskEntries, taskId: string): string[] {
    const notes = taskEntries.get(taskId)?.notes ?? null;
    return [...extractTaskDependencyIds(notes, taskEntries.keys()), ...extractExplicitLinkedChildTaskIds(notes, taskEntries.keys(), taskId)]
        .filter(pending => isUnfinished(taskEntries, pending));
}

function waitsFor(taskEntries: TaskEntries, taskId: string, awaitedTaskId: string): boolean {
    const visited = new Set<string>();
    const queue = [taskId];
    for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
        if (current === awaitedTaskId) return true;
        if (visited.has(current)) continue;
        visited.add(current);
        queue.push(...readPendingWork(taskEntries, current));
    }
    return false;
}

/** A prerequisite that waits for this task itself (a cycle, its parent, its own id) can never end first and is left out. */
export function readUnfinishedPrerequisites(taskEntries: TaskEntries, taskId: string): string[] {
    return extractTaskDependencyIds(taskEntries.get(taskId)?.notes ?? null, taskEntries.keys())
        .filter(prerequisite => isUnfinished(taskEntries, prerequisite) && !waitsFor(taskEntries, prerequisite, taskId));
}

/** Names the prerequisites instead of the start of a TODO task. Advice only: neither `task start` nor the entry gate refuses. */
export function resolveUnfinishedPrerequisitesRoute(
    { taskId, cliPrefix, startRequested }: NextStepResolutionContext,
    { taskEntries, taskEntry }: Pick<NavigatedTask, 'taskEntries' | 'taskEntry'>
): NextStepDecisionRoutePayload | null {
    if (startRequested || readTaskQueueStatusToken(taskEntry?.status ?? null) !== 'TODO') return null;
    const unfinished = readUnfinishedPrerequisites(taskEntries, taskId);
    if (!unfinished.length) return null;
    const named = unfinished.map(prerequisite => `${prerequisite} (${taskEntries.get(prerequisite)?.status ?? 'unknown'})`).join(', ');
    return {
        status: 'BLOCKED',
        nextGate: 'task-prerequisites',
        title: 'Finish the prerequisite tasks first.',
        reason: `TASK.md says that ${taskId} depends on unfinished work: ${named}. Continue with ${unfinished[0]}: run the command below. `
            + `Only if the operator asked for exactly ${taskId} first, start it now with ${cliPrefix} task ${quoteCommandValue(taskId)} start `
            + '--provider "<provider>".',
        commands: [buildCommand('Continue with the first unfinished prerequisite',
            `${cliPrefix} next-step ${quoteCommandValue(unfinished[0])} --repo-root "."`)]
    };
}
