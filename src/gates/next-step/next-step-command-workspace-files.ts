import * as childProcess from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { filterUntrackedBuildOutputPaths } from '../../core/build-output-paths';
import { hasGitWorktreeMetadata, runGit } from '../../core/git-helpers';
import { splitNulRecords } from '../../core/git-path-output';
import { countNextStepWork } from '../../core/next-step-measurement';
import { expandDependencyManifestLockfileScope } from '../scope/dependency-manifest-lockfile-scope';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';
import { resolveWorkspaceSnapshotRequest, type WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';

function readGitPaths(repoRoot: string, args: string[]): string[] | null {
    try {
        const output = childProcess.execFileSync('git', ['-C', repoRoot, ...args], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: 10000
        });
        return splitNulRecords(String(output || '')).map((entry) => (countNextStepWork('visit:next-step-lifecycle-command-builders:event:135'), normalizePath(entry))).filter(Boolean);
    } catch {
        return null;
    }
}

interface CommandWorkspaceReadSnapshot {
    active: boolean;
    repositories: Map<string, { changedFiles: string[]; reliable: boolean }>;
    request?: WorkspaceSnapshotRequest;
}

const commandWorkspaceReadSnapshots = new AsyncLocalStorage<CommandWorkspaceReadSnapshot>();

export function withNextStepCommandWorkspaceReadSnapshot<T>(callback: () => T, request?: WorkspaceSnapshotRequest): T {
    const snapshot: CommandWorkspaceReadSnapshot = { active: true, repositories: new Map(), request };
    return commandWorkspaceReadSnapshots.run(snapshot, () => {
        try {
            return callback();
        } finally {
            snapshot.active = false;
            snapshot.repositories.clear();
        }
    });
}

export function readCurrentWorkspaceChangedFiles(repoRoot: string): { changedFiles: string[]; reliable: boolean } {
    const snapshot = commandWorkspaceReadSnapshots.getStore();
    const resolvedRoot = path.resolve(repoRoot);
    const key = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
    const cached = snapshot?.active ? snapshot.repositories.get(key) : null;
    if (cached) return { changedFiles: [...cached.changedFiles], reliable: cached.reliable };
    let result: { changedFiles: string[]; reliable: boolean };
    try {
        result = snapshot?.active && snapshot.request
            ? { changedFiles: resolveWorkspaceSnapshotRequest(repoRoot, snapshot.request).read('git_auto', true, []).changed_files,
                reliable: true }
            : captureCurrentWorkspaceChangedFiles(repoRoot);
    } catch { result = { changedFiles: [], reliable: false }; }
    if (snapshot?.active) snapshot.repositories.set(key, result);
    return { changedFiles: [...result.changedFiles], reliable: result.reliable };
}

function captureCurrentWorkspaceChangedFiles(repoRoot: string): { changedFiles: string[]; reliable: boolean } {
    const trackedChangedFiles = readGitPaths(repoRoot, ['diff', '--name-only', '-z', '--diff-filter=ACDMRTUXB', 'HEAD', '--']);
    const untrackedChangedFiles = readGitPaths(repoRoot, ['ls-files', '-z', '--others', '--exclude-standard']);
    if (trackedChangedFiles === null || untrackedChangedFiles === null) {
        return { changedFiles: [], reliable: false };
    }
    return {
        changedFiles: [...new Set([
            ...trackedChangedFiles,
            ...filterUntrackedBuildOutputPaths(repoRoot, untrackedChangedFiles)
        ])].sort(),
        reliable: true
    };
}

export function readCurrentStagedChangedFiles(repoRoot: string): string[] {
    if (!hasGitWorktreeMetadata(repoRoot)) return [];
    return splitNulRecords(runGit(repoRoot, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACDMRTUXB', '--'],
        { timeoutMs: 10000 })).map(normalizePath).filter(Boolean);
}

function isSafeRepoRelativePath(relativePath: string): boolean {
    const normalizedPath = normalizePath(relativePath).replace(/\/+$/, '');
    if (!normalizedPath || normalizedPath === '.' || path.isAbsolute(normalizedPath)) {
        return false;
    }
    return !normalizedPath.split('/').includes('..');
}

function isPlainDirectoryPlaceholder(repoRoot: string, relativePath: string): boolean {
    if (!isSafeRepoRelativePath(relativePath)) {
        return false;
    }
    const absolutePath = path.resolve(repoRoot, relativePath);
    if (!fs.existsSync(absolutePath)) {
        return false;
    }
    const fileStatus = fs.lstatSync(absolutePath);
    return fileStatus.isDirectory() && !fileStatus.isSymbolicLink();
}

function isPhysicallyContainedCommandPath(repoRoot: string, relativePath: string): boolean {
    if (!isSafeRepoRelativePath(relativePath)) {
        return false;
    }
    return isPathRealpathInsideRoot(
        path.resolve(repoRoot, relativePath),
        repoRoot,
        { allowMissing: true }
    );
}

// Generated commands keep every planned file: a navigator cannot tell a file not written yet from one never to be
// written, and dropping it mid-implementation reads as plan drift once the file appears. A file outside the scope is
// never added as the lockfile or the manifest of a file in it.
export function expandDirectoryPlaceholdersForCommand(
    repoRoot: string, scopeFiles: string[], outsideScope: readonly string[] = []
): string[] {
    const normalizedScopeFiles = [...new Set(scopeFiles.map((entry) => normalizePath(entry)).filter(Boolean))]
        .filter((entry) => isPhysicallyContainedCommandPath(repoRoot, entry))
        .sort();
    if (normalizedScopeFiles.length === 0) {
        return [];
    }
    const currentWorkspace = readCurrentWorkspaceChangedFiles(repoRoot);
    if (!currentWorkspace.reliable) {
        return normalizedScopeFiles;
    }
    const currentChangedFiles = currentWorkspace.changedFiles;
    if (currentChangedFiles.length === 0) {
        return normalizedScopeFiles.filter((entry) => {
            return !isPlainDirectoryPlaceholder(repoRoot, entry);
        });
    }
    const atomicScopeFiles = expandDependencyManifestLockfileScope(normalizedScopeFiles,
        currentChangedFiles.filter((entry) => !outsideScope.includes(entry)));

    const expanded = new Set<string>();
    for (const scopeFile of atomicScopeFiles) {
        if (
            currentChangedFiles.includes(scopeFile)
            && isPhysicallyContainedCommandPath(repoRoot, scopeFile)
        ) {
            expanded.add(scopeFile);
        }
        const prefix = `${scopeFile.replace(/\/+$/, '')}/`;
        const matchingCurrentFiles = currentChangedFiles.filter((changedFile) => (
            changedFile.startsWith(prefix)
            && isPhysicallyContainedCommandPath(repoRoot, changedFile)
        ));
        if (matchingCurrentFiles.length > 0) {
            for (const matchingFile of matchingCurrentFiles) {
                expanded.add(matchingFile);
            }
            continue;
        }

        if (isPlainDirectoryPlaceholder(repoRoot, scopeFile)) {
            continue;
        }
        if (isPhysicallyContainedCommandPath(repoRoot, scopeFile)) {
            expanded.add(scopeFile);
        }
    }
    return [...expanded].sort();
}
