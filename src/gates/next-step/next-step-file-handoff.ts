import * as fs from 'node:fs';
import * as path from 'node:path';

import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { findFilesOfOtherTasks, findRequestedFileConflicts, readImplementationTaskMode, resolveFileOrder } from '../workspace/active-implementation-ownership';
import { captureDirtyWorkspaceBaseline } from '../workspace/dirty-worktree-protection';
import { findScopeOverlap, readCurrentRun } from '../workspace/task-file-claims';
import { describeFileOrder, orderFileWaits, readFileWait } from '../workspace/task-file-wait';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildEnterTaskModeCommand } from './next-step-task-mode-entry-commands';

/** Only the holder can run this after its writer stops. Re-entry validates the entire remainder under the ownership lock. */
function releaseCommand(context: NextStepResolutionContext, row: TaskQueueEntry, files: string[]): string | null {
    const { repoRoot, taskId, taskMode, cliPrefix } = context;
    const mode = readImplementationTaskMode(repoRoot, taskId);
    if (!taskMode || mode.evidence_status !== 'PASS' || mode.orchestrator_work || mode.workflow_config_work
        || mode.plan?.scope_files?.length || !mode.dirty_workspace_baseline || readCurrentRun(repoRoot, taskId).progress >= 3)
        return null;
    const remaining = mode.planned_changed_files.filter(file => !files.includes(file));
    if (!remaining.length || files.some(file => !mode.planned_changed_files.includes(file))
        || findScopeOverlap(repoRoot, remaining, files).length) return null;
    const current = captureDirtyWorkspaceBaseline(repoRoot, mode.planned_changed_files);
    const outside = current.changed_files.filter(file => !remaining.includes(file) && !mode.dirty_workspace_baseline!.changed_files.includes(file));
    if (findFilesOfOtherTasks(repoRoot, taskId, outside).length !== outside.length) return null;
    for (const snapshot of [mode.dirty_workspace_baseline, current]) {
        const renamed = snapshot.git_change_classification?.file_classifications.flatMap(c => c.previous_path ? [c.previous_path] : []) ?? [];
        if (findScopeOverlap(repoRoot, files, [...snapshot.changed_files, ...snapshot.staged_files ?? [], ...renamed]).length) return null;
    }
    for (const file of files) {
        const target = path.resolve(repoRoot, file);
        if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) return null;
    }
    return buildEnterTaskModeCommand(repoRoot, cliPrefix, taskId, row, mode.provider ?? null, taskMode,
        { files: remaining, completeScope: true });
}

/** Requests are hints only. Recheck the conflict from live evidence and never replace the owner's next gate. */
export function fileHandoffNotices(context: NextStepResolutionContext, entries: ReadonlyMap<string, TaskQueueEntry>): string[] {
    const { repoRoot, taskId } = context;
    const row = entries.get(taskId);
    if (!row || !context.taskMode || !isTaskQueueActiveStatus(row.status)) return [];
    const notices: string[] = [];
    try {
        if (!fs.existsSync(joinOrchestratorPath(repoRoot, 'runtime/task-file-waits'))) return [];
        const files = readFileWait(repoRoot, taskId, entries, true).flatMap(c => c.files);
        if (files.length) {
            const live = findRequestedFileConflicts(repoRoot, taskId, files, entries);
            notices.push(`Pending request for ${files.join(', ')}. ` + (live.length
                ? `Still held by ${live.map(c => c.taskId).join(', ')}. If needed, wait for release before editing or building.`
                : 'No current conflict. If still needed, retry the scope expansion before editing or building.'));
        }
        for (const id of entries.keys()) {
            if (id === taskId) continue;
            const requested = readFileWait(repoRoot, id, entries);
            if (!requested.some(c => c.taskId === taskId)) continue;
            const live = findRequestedFileConflicts(repoRoot, id, requested.flatMap(c => c.files), entries);
            const held = live.find(c => c.taskId === taskId);
            if (!held) continue;
            const order = resolveFileOrder(repoRoot, id, live, entries);
            const cycle = order.cycle.length ? describeFileOrder(order) : '';
            const notice = `${cycle}${id} needs ${held.files.join(', ')} from ${taskId}. `;
            if (!order.cycle.length) {
                // Follow this holder's own chain, not an independent sibling of the requester.
                const own = order.waits.get(taskId) ?? [];
                const first = own.length
                    ? orderFileWaits(repoRoot, taskId, own, entries, next => order.waits.get(next) ?? []).first : taskId;
                notices.push(notice + `Continue with ${first} first. No automatic release. Keep ownership and notify ${id} after commit.`);
                continue;
            }
            if (order.first === taskId) {
                notices.push(notice + 'Keep your own files. If the requested changes are optional, continue your next step now. '
                    + 'If you need the other files, wait for their writers to release them before editing.');
                continue;
            }
            if (order.first !== id) {
                notices.push(notice + 'Keep your files until the coordinator arranges the handoff.');
                continue;
            }
            const release = releaseCommand(context, row, held.files);
            notices.push(notice + (release
                ? `Stop editing these paths. After your writer stops, release the unchanged files with the command below. `
                    + `Notify ${id} to retry the request. After its commit, run next-step "${taskId}" and request the paths again if needed.\n${release}`
                : 'No automatic release. Keep all edits and the index intact. Coordinate the handoff before another writer starts.'));
        }
    } catch { /* Missing or stale notices do not affect the actual ownership checks. */ }
    return notices;
}
