import { buildBundleRelativePath } from '../../core/constants';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { readGitIgnoredCandidates } from '../review-remediation/ignored-remediation-targets';
import { toPosix } from '../shared/helpers';
import { getTaskOwnedPreflightScopeFromPreflight } from '../workspace/dirty-worktree-protection';
import {
    getWorkspaceSnapshotCached,
    resolveWorkspaceSnapshotRequest,
    type WorkspaceSnapshotRequest
} from '../workspace/workspace-snapshot-cache';
import { getSafeWorktreePathState } from '../workspace/worktree-path-state';

export const INTERNAL_CHANGELOG_PATH = buildBundleRelativePath('live/docs/changes/CHANGELOG.md');
const BUNDLE_RUNTIME_ROOT = buildBundleRelativePath('runtime/');
const BUNDLE_LIVE_ROOT = buildBundleRelativePath('live/');

export function isLocalControlPlaneCommitPath(filePath: string): boolean {
    const normalized = toPosix(String(filePath || '').trim()).replace(/^\.\//, '');
    if (!normalized) {
        return false;
    }
    return normalized === TASK_QUEUE_FILENAME
        || normalized.startsWith(BUNDLE_RUNTIME_ROOT)
        || normalized.startsWith(BUNDLE_LIVE_ROOT)
        || normalized === INTERNAL_CHANGELOG_PATH;
}

// Git status omits ignored additions even when the task explicitly reviewed their contents.
export function ignoredTaskCommitWarning(repoRoot: string, preflight: Record<string, unknown> | null,
    accepted: ReadonlySet<string>, visible: readonly string[]): string | null {
    if (!preflight || !['explicit_changed_files', 'git_auto', 'git_staged_only', 'git_staged_plus_untracked'].includes(
        String(preflight.detection_source))) return null;
    const known = new Set(visible);
    const bundle = buildBundleRelativePath('') + '/';
    const files = getTaskOwnedPreflightScopeFromPreflight(repoRoot, preflight).changed_files;
    const missing = files.filter(file => accepted.has(file) && !known.has(file) && !isLocalControlPlaneCommitPath(file)
        && !file.startsWith(bundle) && getSafeWorktreePathState(repoRoot, file, { includeContentHashes: false }).status === 'file');
    const ignored: string[] = [];
    for (const [file, result] of readGitIgnoredCandidates(repoRoot, missing)) {
        if (result.error) return 'Cannot verify Git ignore rules for ' + JSON.stringify(file) + '. Diagnose with git check-ignore -v and retry before committing.';
        if (result.ignored) ignored.push(file);
    }
    return ignored.length ? 'Git ignores audited task files: ' + JSON.stringify(ignored)
        + '. Check git check-ignore -v. For intended project sources only, stage the exact paths with git --literal-pathspecs add -f -- and rerun next-step before committing.' : null;
}

export function resolveCommittableChangedFiles(
    repoRoot: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest
): string[] | null {
    const authenticatedWorkspaceSnapshotRequest = workspaceSnapshotRequest
        ? resolveWorkspaceSnapshotRequest(repoRoot, workspaceSnapshotRequest)
        : undefined;
    try {
        const currentWorkspaceSnapshot = authenticatedWorkspaceSnapshotRequest
            ? authenticatedWorkspaceSnapshotRequest.read('git_auto', true, [])
            : getWorkspaceSnapshotCached(repoRoot, 'git_auto', true, [], {
                noCache: true,
                readOnly: true
            });
        const changedFiles = Array.isArray(currentWorkspaceSnapshot.changed_files)
            ? currentWorkspaceSnapshot.changed_files
            : [];
        return changedFiles
            .map((changedFile) => toPosix(String(changedFile || '').trim()))
            .filter((changedFile) => changedFile && !isLocalControlPlaneCommitPath(changedFile))
            .sort((left, right) => left.localeCompare(right));
    } catch {
        return null;
    }
}
