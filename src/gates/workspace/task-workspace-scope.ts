import type { GitChangeClassificationEvidence } from '../../core/git-change-classification';
import { findFilesOfOtherTasks } from './active-implementation-ownership';
import { excludeControlPlaneFiles } from './task-baseline-drift';
import { readTaskFileClaims } from './task-file-claims';
import { resolveWorkspaceSnapshotRequest, type WorkspaceSnapshotRequest } from './workspace-snapshot-cache';

/** Only proven neighbours can leave a live comparison. Keep unknown changes and both ends of a shared rename visible. */
export function foreignTaskFiles(
    repoRoot: string, taskId: string, declared: readonly string[], changed: readonly string[],
    classification?: GitChangeClassificationEvidence | null
): Set<string> {
    const known = new Set(declared);
    const candidates = changed.filter(file => !known.has(file));
    if (!taskId || !candidates.length) return new Set();
    const renames = classification?.file_classifications.filter(change => change.change_kind === 'renamed') ?? [];
    for (const { previous_path: old } of renames) {
        if (old && !known.has(old)) candidates.push(old);
    }
    const foreign = new Set(findFilesOfOtherTasks(repoRoot, taskId, excludeControlPlaneFiles(repoRoot, candidates)));
    for (const { path, previous_path: old } of renames) {
        if (!old || !foreign.has(old) || !foreign.has(path)) {
            foreign.delete(path);
            if (old) foreign.delete(old);
        }
    }
    return foreign;
}

/** A reverted neighbour is absent from Git status, but its original path still appears in the entry baseline. */
export function foreignBaselineFiles(repoRoot: string, taskId: string, declared: readonly string[]): Set<string> {
    const baseline = readTaskFileClaims(repoRoot, taskId).baseline;
    return foreignTaskFiles(repoRoot, taskId, declared, baseline?.changed_files ?? [], baseline?.git_change_classification);
}

/** Recompute all fingerprints from the same Git observation, without changing the shared index or its cached full snapshot. */
export function readTaskWorkspaceSnapshot(
    repoRoot: string, taskId: string, source: string, includeUntracked: boolean, declared: string[],
    request?: WorkspaceSnapshotRequest
) {
    const reader = resolveWorkspaceSnapshotRequest(repoRoot, request);
    // Task ownership filters the Git observation. Only explicit scopes select paths when reading it.
    const gitScope = ['git_auto', 'git_staged_only', 'git_staged_plus_untracked'].includes(source.trim().toLowerCase() || 'git_auto');
    const paths = gitScope ? [] : declared;
    const all = reader.read(source, includeUntracked, paths);
    if (!all.use_staged && all.detection_source !== 'git_auto') return all;
    const foreign = foreignTaskFiles(repoRoot, taskId, declared, all.changed_files, all.git_change_classification);
    return foreign.size ? reader.read(source, includeUntracked, paths, foreign) : all;
}
