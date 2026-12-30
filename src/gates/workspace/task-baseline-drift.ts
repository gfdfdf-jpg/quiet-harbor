import { getProtectedControlPlaneRoots } from '../protected-control-plane/protected-control-plane';
import { testPathPrefix } from '../shared/helpers';
import { findOtherActiveImplementationOwners } from './active-implementation-ownership';
import {
    detectProtectedDirtyWorkspaceDrift,
    normalizeDirtyWorkspaceBaseline,
    type ProtectedDirtyWorkspaceDriftResult,
    type ProtectedDirtyWorkspaceScope
} from './dirty-worktree-protection';
import { findFilesOfFinishedTasks } from './finished-task-files';
import { findOwnersOfFiles } from './unfinished-task-files';

/** Whose change a file is that was already modified when this task started and differs now. */
export interface ChangeOfOtherTask {
    task_id: string;
    basis: 'held_by_unfinished_task' | 'left_by_finished_task';
}

export interface TaskBaselineDriftResult extends ProtectedDirtyWorkspaceDriftResult {
    /** Present only when there are such changes; they never become part of this task. */
    changes_of_other_tasks?: Record<string, ChangeOfOtherTask>;
    /** The other files outside this task that changed again, with their present hash (null: deleted). They never stop it. */
    left_alone_files?: Record<string, string | null>;
}

export function excludeControlPlaneFiles(repoRoot: string, files: readonly string[]): string[] {
    if (files.length === 0) return [];
    const protectedRoots = getProtectedControlPlaneRoots(repoRoot);
    return files.filter(file => !testPathPrefix(file, protectedRoots));
}

/** Finds the task behind every changed file. Protected control-plane files are never explained by another task. */
export function findChangesOfOtherTasks(repoRoot: string, taskId: string, changedFiles: readonly string[]): Record<string, ChangeOfOtherTask> {
    const files = taskId ? excludeControlPlaneFiles(repoRoot, changedFiles) : [];
    if (files.length === 0) return {};
    const unfinished = findOwnersOfFiles(repoRoot, taskId, findOtherActiveImplementationOwners(repoRoot, taskId), files);
    const finished = findFilesOfFinishedTasks(repoRoot, taskId, files.filter(file => !unfinished.has(file)));
    return Object.fromEntries([
        ...[...unfinished].map(([file, owner]) => [file, { task_id: owner, basis: 'held_by_unfinished_task' }] as const),
        ...[...finished].map(([file, owner]) => [file, { task_id: owner, basis: 'left_by_finished_task' }] as const)
    ].sort(([left], [right]) => left.localeCompare(right)));
}

/**
 * Of these files, the ones that were already changed when the task started and that it does not name as its own.
 * Protected control-plane files are not among them: they have their own guard.
 */
export function selectForeignBaselineFiles(
    repoRoot: string, baseline: unknown, files: readonly string[], ownFiles: readonly string[]
): string[] {
    const own = new Set(ownFiles);
    const before = new Set(normalizeDirtyWorkspaceBaseline(baseline, repoRoot)?.changed_files);
    return excludeControlPlaneFiles(repoRoot, files.filter(file => before.has(file) && !own.has(file)));
}

/**
 * Compares the entry baseline of a task with the workspace. A change that an unfinished task holds, or that is exactly
 * what a finished task left, is recorded as theirs. Any other file outside the task is left alone; only a protected
 * control-plane file that changed is drift.
 */
export function detectTaskBaselineDrift(
    repoRoot: string, taskId: string, scope: ProtectedDirtyWorkspaceScope | null
): TaskBaselineDriftResult {
    const drift = detectProtectedDirtyWorkspaceDrift(repoRoot, scope);
    if (!scope || drift.status !== 'DRIFT_DETECTED') return drift;
    const changesOfOtherTasks = findChangesOfOtherTasks(repoRoot, taskId, drift.changed_files);
    const leftAlone = excludeControlPlaneFiles(repoRoot, drift.changed_files.filter(file => !Object.hasOwn(changesOfOtherTasks, file)));
    const outside = new Set([...Object.keys(changesOfOtherTasks), ...leftAlone]);
    if (outside.size === 0) return drift;
    // The rest is compared again, so its verdict and message stay those of the protection itself.
    const rest = detectProtectedDirtyWorkspaceDrift(repoRoot, {
        ...scope, protected_files: drift.protected_files.filter(file => !outside.has(file))
    });
    return {
        ...drift,
        status: rest.status === 'DRIFT_DETECTED' ? rest.status : 'PASS',
        assessment: rest.status === 'DRIFT_DETECTED' ? rest.assessment : 'INFO_IGNORED_PROTECTED_LOCAL_BASELINE',
        changed_files: rest.changed_files,
        violations: rest.violations,
        ...(outside.size > leftAlone.length ? { changes_of_other_tasks: changesOfOtherTasks } : {}),
        ...(leftAlone.length > 0
            ? { left_alone_files: Object.fromEntries(leftAlone.map(file => [file, drift.current_file_hashes[file] ?? null])) } : {})
    };
}
