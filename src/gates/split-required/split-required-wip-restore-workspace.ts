import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { formatActiveTaskQueueTable, parseCanonicalActiveTaskQueue, replaceTaskMdTableCell } from '../../core/task-md-table';
import { formatTaskQueueStatusCell } from '../../core/task-queue/task-queue-status';
import { readGitTreeEntriesForPaths } from '../../core/git-helpers';
import type { GitTreeEntry } from '../../core/git-helpers';
import {
    getHeadCommit,
    normalizeGitPath,
    resolveInputPathInsideRepo,
    resolveRepoPath,
    sha256FileRequired
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipManifest,
    SplitRequiredWipPatchEvidence,
    SplitRequiredWipTrackedFileEvidence
} from './split-required-wip-contracts';
import {
    currentIndexPath,
    gitEnvironment,
    gitFailureMessage,
    runGitStatus,
    selectedIndexState
} from './split-required-wip-restore-index';

export function hasPatchContent(patch: SplitRequiredWipPatchEvidence): boolean {
    return patch.bytes > 0 && !patch.empty;
}

export function normalizeSelectedPaths(paths: readonly string[]): Set<string> {
    return new Set(paths.map((entry) => normalizeGitPath(entry)).filter(Boolean));
}

export function selectedFiles<T extends { path: string }>(
    entries: readonly T[],
    selectedPaths: Set<string>
): T[] {
    if (selectedPaths.size === 0) {
        return [...entries];
    }
    return entries.filter((entry) => selectedPaths.has(normalizeGitPath(entry.path)));
}

export function buildGitApplyIncludeArgs(selectedPaths: Set<string>): string[] {
    if (selectedPaths.size === 0) {
        return [];
    }
    return [...selectedPaths]
        .sort()
        .map((entry) => `--include=${entry.replace(/([\\*?\[\]])/gu, '\\$1')}`);
}

function fileStateSha256(filePath: string): string | null {
    let stat: fs.Stats;
    try {
        stat = lstatFileIdentitySync(filePath);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return null;
        }
        throw error;
    }
    if (!stat.isFile()) {
        return `non-file:${stat.mode}`;
    }
    return sha256FileRequired(filePath);
}

export function selectedTargetState(repoRoot: string, selectedPaths: Set<string>): Map<string, string | null> {
    return new Map([...selectedPaths].map((relativePath) => [
        relativePath,
        fileStateSha256(resolveRepoPath(repoRoot, relativePath))
    ]));
}

export function validateTrackedTargetObstructions(
    repoRoot: string,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[]
): string[] {
    try {
        const selectedPaths = selectedTrackedFiles.map((entry) => normalizeGitPath(entry.path));
        const currentIndexState = selectedIndexState(repoRoot, currentIndexPath(repoRoot), selectedPaths);
        return selectedPaths
            .filter((relativePath) => fileStateSha256(resolveRepoPath(repoRoot, relativePath)) !== null)
            .filter((relativePath) => (
                !currentIndexState.entries.has(relativePath)
                && !currentIndexState.unmergedPaths.has(relativePath)
            ))
            .sort()
            .map((relativePath) => `selected tracked restore target has an untracked obstruction: ${relativePath}`);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`failed to inspect selected restore targets in the current index: ${message}`];
    }
}

function trackedDiffPaths(repoRoot: string, cached: boolean): string[] {
    const args = ['diff', '--name-only', '--no-renames', '-z', ...(cached ? ['--cached'] : [])];
    const result = runGitStatus(repoRoot, args);
    if (result.status !== 0) {
        throw new Error(gitFailureMessage(args, result));
    }
    return result.stdout
        .split('\0')
        .map(normalizeGitPath)
        .filter(Boolean);
}

function indexEntriesEqual(
    left: GitTreeEntry | undefined,
    right: GitTreeEntry | undefined
): boolean {
    return JSON.stringify(left || null) === JSON.stringify(right || null);
}

function validateCapturedUntrackedIndex(repoRoot: string, manifest: SplitRequiredWipManifest): string[] {
    const paths = new Set(manifest.untracked_files.map(entry => normalizeGitPath(entry.path)));
    if (paths.size === 0) return [];
    // Read the whole index rather than pass every path: hundreds of paths exceed the Windows command-line limit.
    const args = ['ls-files', '--stage', '-z'];
    const result = runGitStatus(repoRoot, args);
    if (result.status !== 0) return [gitFailureMessage(args, result)];
    return result.stdout.split('\0').filter(Boolean)
        .map(entry => entry.slice(entry.indexOf('\t') + 1))
        .filter(indexedPath => paths.has(normalizeGitPath(indexedPath)))
        .map(indexedPath => 'captured untracked file has an index entry: ' + indexedPath);
}

// The split gate updates its own row after capture. Keep unrelated queue edits protected.
function isSplitStatusUpdate(repoRoot: string, taskId: string): boolean {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !lstatFileIdentitySync(taskPath).isFile()) return false;
    const index = runGitStatus(repoRoot, ['show', ':' + TASK_QUEUE_FILENAME]);
    if (index.status !== 0) return false;
    const rows = parseCanonicalActiveTaskQueue(index.stdout).rows.filter(row => row.taskId === taskId);
    if (rows.length !== 1) return false;
    const row = rows[0];
    const updated = replaceTaskMdTableCell(row.rawLine, 1, formatTaskQueueStatusCell(row.cells[1].raw, 'SPLIT_REQUIRED'));
    if (!updated) return false;
    const lines = index.stdout.split(/\r?\n/u);
    lines[row.lineIndex] = updated;
    const expected = lines.join('\n');
    const current = fs.readFileSync(taskPath, 'utf8').replace(/\r\n/gu, '\n');
    return current === expected || current === formatActiveTaskQueueTable(expected);
}

export function validateSequentialRestoreWorkspace(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    options: {
        allowUnrelatedTrackedChanges?: boolean;
        validateSuspendedTrackedFiles?: boolean;
        stagedPatchSnapshot?: Buffer;
    } = {}
): string[] {
    const violations = validateCapturedUntrackedIndex(repoRoot, manifest);
    let unstagedPaths: string[];
    let stagedPaths: string[];
    try {
        unstagedPaths = trackedDiffPaths(repoRoot, false);
        stagedPaths = trackedDiffPaths(repoRoot, true);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`failed to inspect tracked workspace changes: ${message}`];
    }

    const manifestEntries = new Map(manifest.tracked_files.map((entry) => [
        normalizeGitPath(entry.path),
        entry
    ]));
    const unauthorizedUnstaged = unstagedPaths.filter((relativePath) => !manifestEntries.has(relativePath)
        && !(relativePath === TASK_QUEUE_FILENAME && !options.allowUnrelatedTrackedChanges
            && isSplitStatusUpdate(repoRoot, manifest.task_id)));
    const unauthorizedStaged = stagedPaths.filter((relativePath) => !manifestEntries.has(relativePath));
    if (unauthorizedUnstaged.length > 0 && !options.allowUnrelatedTrackedChanges) {
        violations.push(`unstaged tracked changes exist: ${unauthorizedUnstaged.join(', ')}`);
    }
    if (unauthorizedStaged.length > 0 && !options.allowUnrelatedTrackedChanges) {
        violations.push(`staged changes exist: ${unauthorizedStaged.join(', ')}`);
    }

    const restoredPaths = new Set([...unstagedPaths, ...stagedPaths]
        .filter((relativePath) => manifestEntries.has(relativePath)));
    if (options.validateSuspendedTrackedFiles) {
        const suspended = manifest.tracked_files.filter(entry => !restoredPaths.has(normalizeGitPath(entry.path)));
        violations.push(...validateSelectedTargetsClean(repoRoot, new Set(suspended.map(entry => entry.path))));
        violations.push(...validateTrackedTargetObstructions(repoRoot, suspended));
    }
    if (restoredPaths.size === 0) {
        return violations;
    }

    for (const relativePath of [...restoredPaths].sort()) {
        const expected = manifestEntries.get(relativePath);
        const actualSha256 = fileStateSha256(resolveRepoPath(repoRoot, relativePath));
        if (actualSha256 !== expected?.worktree_sha256) {
            violations.push(`previously restored tracked file differs from captured WIP: ${relativePath}`);
        }
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-sequential-restore-'));
    const expectedIndexPath = path.join(tempRoot, 'index');
    try {
        const readTreeArgs = ['read-tree', manifest.base_commit];
        const readTree = runGitStatus(repoRoot, readTreeArgs, gitEnvironment(expectedIndexPath));
        if (readTree.status !== 0) {
            throw new Error(gitFailureMessage(readTreeArgs, readTree));
        }
        if (hasPatchContent(manifest.patches.staged)) {
            const stagedPatchPath = options.stagedPatchSnapshot === undefined
                ? resolveInputPathInsideRepo(repoRoot, manifest.patches.staged.path, 'staged patch')
                : '-';
            const applyArgs = [
                'apply',
                '--cached',
                ...buildGitApplyIncludeArgs(restoredPaths),
                stagedPatchPath
            ];
            const applied = runGitStatus(repoRoot, applyArgs, gitEnvironment(expectedIndexPath), options.stagedPatchSnapshot);
            if (applied.status !== 0) {
                throw new Error(gitFailureMessage(applyArgs, applied));
            }
        }
        const currentState = selectedIndexState(repoRoot, currentIndexPath(repoRoot), restoredPaths);
        const expectedState = selectedIndexState(repoRoot, expectedIndexPath, restoredPaths);
        for (const relativePath of [...restoredPaths].sort()) {
            if (currentState.unmergedPaths.has(relativePath)
                || !indexEntriesEqual(
                    currentState.entries.get(relativePath),
                    expectedState.entries.get(relativePath)
                )) {
                violations.push(`previously restored tracked file index differs from captured WIP: ${relativePath}`);
            }
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to validate previously restored tracked files: ${message}`);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    return violations;
}

export function validateSelectedTargetsClean(repoRoot: string, selectedPaths: Set<string>): string[] {
    if (selectedPaths.size === 0) {
        return [];
    }
    const violations: string[] = [];
    const dirtyPaths = new Set<string>();
    const normalizedPaths = new Set([...selectedPaths].map(normalizeGitPath));
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-selected-index-'));
    const selectedIndexPath = path.join(tempRoot, 'index');
    try {
        const currentIndexState = selectedIndexState(repoRoot, currentIndexPath(repoRoot), normalizedPaths);
        const currentEntries = currentIndexState.entries;
        const headEntries = readGitTreeEntriesForPaths(repoRoot, getHeadCommit(repoRoot), normalizedPaths);
        for (const relativePath of normalizedPaths) {
            if (currentIndexState.unmergedPaths.has(relativePath)
                || JSON.stringify(currentEntries.get(relativePath) || null) !== JSON.stringify(headEntries.get(relativePath) || null)) {
                dirtyPaths.add(relativePath);
            }
        }

        const emptyArgs = ['read-tree', '--empty'];
        const emptyIndex = runGitStatus(repoRoot, emptyArgs, gitEnvironment(selectedIndexPath));
        if (emptyIndex.status !== 0) {
            throw new Error(gitFailureMessage(emptyArgs, emptyIndex));
        }
        if (currentEntries.size > 0) {
            const indexInfo = [...currentEntries]
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([relativePath, entry]) => `${entry.mode} ${entry.objectId}\t${relativePath}\0`)
                .join('');
            const updateArgs = ['update-index', '-z', '--index-info'];
            const updated = runGitStatus(
                repoRoot,
                updateArgs,
                gitEnvironment(selectedIndexPath),
                Buffer.from(indexInfo, 'utf8')
            );
            if (updated.status !== 0) {
                throw new Error(gitFailureMessage(updateArgs, updated));
            }
        }
        const refreshArgs = ['update-index', '--refresh'];
        const refreshed = runGitStatus(repoRoot, refreshArgs, gitEnvironment(selectedIndexPath));
        if (refreshed.status !== 0 && refreshed.status !== 1) {
            throw new Error(gitFailureMessage(refreshArgs, refreshed));
        }
        const diffArgs = ['diff-files', '--name-only', '--no-renames', '-z'];
        const diff = runGitStatus(repoRoot, diffArgs, gitEnvironment(selectedIndexPath));
        if (diff.status !== 0) {
            throw new Error(gitFailureMessage(diffArgs, diff));
        }
        for (const entry of diff.stdout.split('\0')) {
            if (entry) dirtyPaths.add(normalizeGitPath(entry));
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to inspect selected restore targets: ${message}`);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
    for (const relativePath of [...normalizedPaths].sort()) {
        if (dirtyPaths.has(relativePath)) {
            violations.push(`selected restore target is dirty: ${relativePath}`);
        }
    }
    return violations;
}
