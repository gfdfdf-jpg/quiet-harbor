import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isTaskQueueActiveStatus, isTaskQueueDoneStatus } from '../../core/active-task-state';
import { TASK_ARCHIVE_FILENAME } from '../../core/orchestration-constants';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { findChangesOfOtherTasks } from '../workspace/task-baseline-drift';
import { formatNextStepInlineValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

interface TaskWorkspace { repoRoot: string; taskId: string }

/** Only skip the preliminary Git inventory. Capture and restore still check the live workspace. */
export function hasPossibleWorkspaceOwner(
    task: TaskWorkspace & { taskEntries: ReadonlyMap<string, TaskQueueEntry> }, children: readonly string[] = []
): boolean {
    for (const entry of task.taskEntries.values()) {
        if (entry.taskId !== task.taskId && !children.includes(entry.taskId)
            && (isTaskQueueActiveStatus(entry.status) || isTaskQueueDoneStatus(entry.status))) return true;
    }
    // Archived DONE tasks may still own uncommitted changes.
    return existsSync(join(task.repoRoot, TASK_ARCHIVE_FILENAME));
}

export function waitForProjectOwners(task: TaskWorkspace, files?: string[], children: readonly string[] = []) {
    const pending = describeWorkspaceWait(task, files, children);
    return pending && {
        status: 'READY', nextGate: 'await-project-workspace', decision: 'agent',
        title: `Pause the project check for ${task.taskId} until the pending changes from ${pending.tasks} are finished.`,
        reason: pending.reason, commands: [], finalReport: null
    } satisfies NextStepDecisionRoutePayload;
}

export function describeWorkspaceWait({ repoRoot, taskId }: TaskWorkspace, outsideFiles: string[] | undefined, children: readonly string[]) {
    if (!outsideFiles?.length) return null;
    try {
        const owners = findChangesOfOtherTasks(repoRoot, taskId, outsideFiles);
        if (!outsideFiles.every(file => Object.hasOwn(owners, file) && !children.includes(owners[file].task_id))) return null;
        const tasks = [...new Set(outsideFiles.map(file => owners[file].task_id))].join(', ');
        const paths = outsideFiles.slice(0, 5).map(file => formatNextStepInlineValue(file)).join(', ');
        return {
            tasks,
            reason: `Separate work from ${tasks} is still in the workspace (${paths}${outsideFiles.length > 5 ? ', …' : ''}). `
                + 'Leave all files and the index intact. Switch to independent work while the owning agent finishes. '
                + 'For a DONE task, its owner should commit the accepted files when authorized. '
                + 'If both tasks are waiting for each other, report both task IDs and paths to the coordinator for separate workspaces. '
                + `Do not poll or reset. Rerun next-step for ${taskId} once the listed changes are clear.`
        };
    } catch {
        // An unreadable workspace must still go through the ordinary diagnostics.
        return null;
    }
}
