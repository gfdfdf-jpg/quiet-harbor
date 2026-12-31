import * as fs from 'node:fs';
import * as path from 'node:path';
import { quoteCommandValue } from '../../core/command-quoting';
import { resolveBundleNameForTarget } from '../../core/constants';
import { buildTaskResetEnablementCommand } from '../../core/task-reset-availability';
import {
    describeIncompleteActiveTaskDiscovery,
    isTaskQueueActiveStatus,
    isTaskQueueSplitRequiredStatus,
    readTaskQueueStatusToken,
    resolveActiveTaskDiscovery
} from '../../core/task-queue/active-task-state';

export function assertNoActiveTasksBeforeUpdateApply(
    targetRoot: string,
    deployedBundleRoot = path.join(targetRoot, resolveBundleNameForTarget(targetRoot))
): void {
    const discovery = resolveActiveTaskDiscovery(targetRoot, deployedBundleRoot, undefined, { respectTerminalQueueStatus: true });
    const incomplete = describeIncompleteActiveTaskDiscovery(discovery, 'update');
    // Discovery treats SPLIT_REQUIRED as closed, but an auto-split guard hold can keep saved work in progress.
    const heldRows = new Map(discovery.queueRows.filter(row => isTaskQueueSplitRequiredStatus(row.status))
        .map(row => [row.taskId.toLowerCase(), row]));
    const activeTaskIds = [...discovery.activeTaskIds].filter(taskId => !heldRows.has(taskId.toLowerCase())).sort();
    if (!incomplete && !activeTaskIds.length && !heldRows.size) return;

    const cliPath = path.resolve(deployedBundleRoot, 'bin', 'garda.js').replace(/\\/gu, '/');
    const cliPrefix = `node ${quoteCommandValue(cliPath)}`;
    const rowsById = new Map(discovery.queueRows.map(row => [row.taskId.toLowerCase(), row]));
    const blockers = activeTaskIds.map(taskId => {
        const row = rowsById.get(taskId.toLowerCase());
        const blocker = row ? `- ${taskId} — ${row.title} (${readTaskQueueStatusToken(row.status) ?? row.status})`
            : `- ${taskId} — runtime active (no TASK.md row available). Restore its row before finishing or resetting it.`;
        // A 0-byte timeline proves nothing, so it keeps the task active; name it when the queue row does not.
        const emptyTimeline = row && isTaskQueueActiveStatus(row.status) ? null : findEmptyTaskTimeline(deployedBundleRoot, taskId);
        return emptyTimeline
            ? `${blocker}${row ? '.' : ''} Its task timeline ${emptyTimeline} is empty (0 bytes), which keeps the task active; `
                + 'if the task never started, remove that empty file.'
            : blocker;
    });
    for (const row of [...heldRows.values()].sort((left, right) => left.taskId.localeCompare(right.taskId))) {
        blockers.push(`- ${row.taskId} — ${row.title} (SPLIT_REQUIRED). It is held in SPLIT_REQUIRED because the review-cycle `
            + 'or scope-budget guard requires a split, and it may hold saved work in progress. '
            + `Run garda next-step "${row.taskId}" to split it into linked child tasks, inspect its saved work with `
            + `${cliPrefix} gate list-split-required-wip --task-id "${row.taskId}" --repo-root "." and restore it in child scope, `
            + `or stop the attempt with ${cliPrefix} gate task-reset --task-id "${row.taskId}" --reopen --confirm --repo-root ".".`);
    }
    const message = incomplete
        ? incomplete.replace(/[.]+$/u, '') + '. Restore readable, project-local task state at the paths identified above.'
        : activeTaskIds.length
            ? 'Update refused because the project has active tasks.'
            : 'Update refused because a task is held in SPLIT_REQUIRED and may hold saved work in progress.';
    const guidance = 'From the project root, open the local UI with garda ui --actions. In the Tasks tab, open Task Detail for each blocker. '
        + 'Use Next lifecycle step to finish the task or Reset task to stop the attempt. '
        + 'From the CLI, use garda next-step "<task-id>" and follow the gates through garda gate completion-gate, or run '
        + `${cliPrefix} gate task-reset --task-id "<task-id>" --reopen --confirm --repo-root ".". `
        + `If CLI reset is disabled, approve and run ${buildTaskResetEnablementCommand(cliPrefix)} with the UTC timestamp of approval.`;
    throw new Error([message, ...blockers, ...(blockers.length ? [guidance] : []), 'Then rerun garda update.'].join('\n'));
}

function findEmptyTaskTimeline(bundleRoot: string, taskId: string): string | null {
    const timelinePath = path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
    try {
        const entry = fs.lstatSync(timelinePath);
        return entry.isFile() && entry.size === 0 ? timelinePath.replace(/\\/gu, '/') : null;
    } catch {
        return null;
    }
}
