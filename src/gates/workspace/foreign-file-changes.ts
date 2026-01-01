import * as path from 'node:path';

import { buildForeignFilesChangedAgainNote } from '../../core/onboarding-contract';
import { isPlainRecord } from '../../core/records';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { joinOrchestratorPath } from '../shared/helpers';
import { getProtectedDirtyWorkspaceScopeFromPreflight } from './dirty-worktree-protection';
import { detectTaskBaselineDrift, type TaskBaselineDriftResult } from './task-baseline-drift';

/** The gates that name such a change to the user, and record its state in the event, once they have passed. */
const REPORTING_EVENTS = new Set([
    'PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_PASSED', 'REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE'
]);

/** The files outside the task whose present state no gate has named to the user yet. Read before the gate records its event. */
export function findNewForeignChanges(
    repoRoot: string, taskId: string | null, { left_alone_files: leftAlone }: TaskBaselineDriftResult
): string[] {
    if (!leftAlone || !taskId) return [];
    const reported = new Map<string, unknown>();
    for (const { record } of readTaskTimelineJsonlEntries(joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`)))) {
        const details = record && REPORTING_EVENTS.has(String(record.event_type)) ? record.details : null;
        const protection = isPlainRecord(details) ? details.dirty_workspace_protection : null;
        const files = isPlainRecord(protection) && isPlainRecord(protection.left_alone_files) ? protection.left_alone_files : {};
        for (const [file, hash] of Object.entries(files)) reported.set(file, hash);
    }
    return Object.keys(leftAlone).filter(file => reported.get(file) !== leftAlone[file]);
}

/** The line for the user about such files; empty when there is nothing new to say. */
export function describeNewForeignChanges(repoRoot: string, taskId: string | null, drift: TaskBaselineDriftResult): string[] {
    const files = findNewForeignChanges(repoRoot, taskId, drift);
    return files.length > 0 ? [buildForeignFilesChangedAgainNote(files)] : [];
}

/** Adds the same line to a passed command that repeats gates of its own and shows none of their output. */
export async function withNewForeignChanges<T extends { outputLines: string[]; exitCode: number }>(
    repoRoot: string, taskId: string, preflight: unknown, run: () => Promise<T>
): Promise<T> {
    const lines = describeNewForeignChanges(repoRoot, taskId,
        detectTaskBaselineDrift(repoRoot, taskId, getProtectedDirtyWorkspaceScopeFromPreflight(preflight)));
    const result = await run();
    return result.exitCode === 0 && lines.length > 0 ? { ...result, outputLines: [...result.outputLines, ...lines] } : result;
}
