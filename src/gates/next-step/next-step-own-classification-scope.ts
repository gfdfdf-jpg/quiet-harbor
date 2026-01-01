import type { TaskQueueEntry } from '../../core/task-queue-read';
import { selectFilesNamedInTaskRow } from '../task-mode/task-row-files';
import { findFilesOfOtherTasks } from '../workspace/active-implementation-ownership';
import { deriveProtectedDirtyWorkspaceScope } from '../workspace/dirty-worktree-protection';
import { detectTaskBaselineDrift } from '../workspace/task-baseline-drift';
import { readCurrentStagedChangedFiles, readCurrentWorkspaceChangedFiles } from './next-step-command-workspace-files';
import { formatPathList } from './next-step-failed-preflight-scope';
import { resolveAuthenticatedSplitCheckpointCommandScope } from './next-step-lifecycle-command-builders';
import { filterSourceCheckoutGeneratedRuntimeArtifacts } from './next-step-preflight-file-evidence';
import { readOwnScopeBaseline } from './next-step-task-mode-scope-files';

/** The files of a task that entered beside changes which are not its own and named none of its files. */
export interface OwnClassificationScope {
    files: string[];
    /** What the agent still has to put into the command; null when Garda knows the files itself. */
    instruction: string | null;
}

/**
 * Files changed after the entry belong to the task; files that were already changed stay outside unless the task row
 * names them or the agent does. Null when another scope decides: planned files, protected work, a split checkpoint, a
 * clean entry, or files the agent staged after an entry without staged files.
 */
export function readOwnClassificationScope(
    repoRoot: string,
    taskId: string,
    taskMode: Record<string, unknown> | null,
    taskEntry: TaskQueueEntry | null
): OwnClassificationScope | null {
    const baseline = readOwnScopeBaseline(repoRoot, taskMode);
    if (!baseline?.changed_files.length || resolveAuthenticatedSplitCheckpointCommandScope(repoRoot, taskId)) return null;
    const stagedAtEntry = new Set(baseline.staged_files ?? []);
    const staged = readCurrentStagedChangedFiles(repoRoot);
    if (staged.length > 0 && stagedAtEntry.size === 0) return null;
    const current = filterSourceCheckoutGeneratedRuntimeArtifacts(repoRoot, readCurrentWorkspaceChangedFiles(repoRoot).changedFiles);
    const before = new Set(baseline.changed_files);
    const added = current.filter(file => !before.has(file));
    const foreign = new Set(findFilesOfOtherTasks(repoRoot, taskId, added));
    const changed = [...added.filter(file => !foreign.has(file)),
        ...staged.filter(file => before.has(file) && !stagedAtEntry.has(file) && current.includes(file))];
    const named = selectFilesNamedInTaskRow(baseline.changed_files.filter(file => !changed.includes(file)), taskEntry);
    const files = [...changed, ...named].sort();
    const { changed_files: protectedDrift, left_alone_files: leftAlone = {} } =
        detectTaskBaselineDrift(repoRoot, taskId, deriveProtectedDirtyWorkspaceScope(repoRoot, baseline, files));
    // With its own files known the task goes on; classification then names a foreign file that changed again.
    return { files, instruction: changed.length > 0 && named.length === 0 && protectedDrift.length === 0 ? null
        : describeOwnFilesInput(taskId, baseline.changed_files.length, named, [...protectedDrift, ...Object.keys(leftAlone)].sort()) };
}

/** What the agent puts into the classification command. It never asks the operator about the other files. */
export function describeOwnFilesInput(
    taskId: string, foreignFileCount: number, named: readonly string[] = [], drift: readonly string[] = []
): string {
    return `${foreignFileCount} ${foreignFileCount === 1 ? 'file was' : 'files were'} already changed when ${taskId} started. `
        + (named.length > 0 ? `The command already contains what the task row names: ${formatPathList([...named])}. ` : '')
        + (drift.length > 0 ? `Changed again since then: ${formatPathList([...drift])}. Name such a file only if this task changed it. ` : '')
        + 'Replace <task-owned-file> with a file this task changes and repeat --changed-file for every other one'
        + (named.length > 0 || drift.length > 0 ? ', or remove it when the command already names them all. ' : '. ')
        + 'Every file you do not name stays outside the task, untouched and uncommitted. Do not ask the operator about these files.';
}
