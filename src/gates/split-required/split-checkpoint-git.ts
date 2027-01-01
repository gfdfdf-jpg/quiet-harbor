import * as path from 'node:path';

import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { parseNumstatZ, splitNulRecords } from '../../core/git-path-output';
import { isPathRealpathInsideRoot, normalizePath } from '../shared/helpers';

const GIT_DIFF_HARDENING_ARGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

export interface SplitCheckpointRange {
    base_commit: string;
    checkpoint_commit: string;
}

function runGitText(repoRoot: string, args: string[], action: string): string {
    const result = spawnSyncWithTimeout('git', ['-C', path.resolve(repoRoot), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024
    });
    if (result.timedOut || result.error || result.status !== 0) {
        const reason = result.timedOut
            ? `timed out after ${DEFAULT_GIT_TIMEOUT_MS}ms`
            : result.error
                ? String(result.error)
                : String(result.stderr || result.stdout || `exit status ${result.status}`).trim();
        throw new Error(`${action}: git ${args.join(' ')} failed in '${normalizePath(repoRoot)}' (${reason}).`);
    }
    return String(result.stdout || '');
}

function runGitStatus(repoRoot: string, args: string[], action: string): number | null {
    const result = spawnSyncWithTimeout('git', ['-C', path.resolve(repoRoot), ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024
    });
    if (result.timedOut || result.error) {
        const reason = result.timedOut
            ? `timed out after ${DEFAULT_GIT_TIMEOUT_MS}ms`
            : String(result.error);
        throw new Error(`${action}: git ${args.join(' ')} failed in '${normalizePath(repoRoot)}' (${reason}).`);
    }
    return result.status;
}

function resolveRepositoryObjectIdLength(repoRoot: string): number {
    const objectFormat = runGitText(
        repoRoot,
        ['rev-parse', '--show-object-format'],
        'Split checkpoint object-format validation'
    ).trim().toLowerCase();
    if (objectFormat === 'sha1') {
        return 40;
    }
    if (objectFormat === 'sha256') {
        return 64;
    }
    throw new Error(
        'Split checkpoint validation does not support repository object format '
        + (objectFormat || 'unknown') + '.'
    );
}

export function resolveCanonicalCommitObjectId(repoRoot: string, value: string, action: string): string {
    const candidate = String(value || '').trim().toLowerCase();
    const expectedLength = resolveRepositoryObjectIdLength(repoRoot);
    const objectIdPattern = new RegExp('^[0-9a-f]{' + expectedLength + '}$', 'u');
    if (!objectIdPattern.test(candidate)) {
        throw new Error(
            action + ': checkpoint commit must be a full ' + expectedLength + '-character '
            + (expectedLength === 40 ? 'sha1' : 'sha256') + ' object id.'
        );
    }
    const canonical = runGitText(
        repoRoot,
        ['rev-parse', '--verify', candidate + '^{commit}'],
        action
    ).trim().toLowerCase();
    if (!objectIdPattern.test(canonical) || canonical !== candidate) {
        throw new Error(
            action + ': checkpoint commit ' + candidate
            + ' did not resolve to the same canonical commit object id.'
        );
    }
    return canonical;
}

function toLiteralGitPathspecs(changedFiles: string[]): string[] {
    return changedFiles.map((changedFile) => `:(literal)${changedFile}`);
}

function normalizeCheckpointPath(repoRoot: string, value: unknown): string | null {
    const rawPath = String(value || '').trim();
    if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
        return null;
    }
    const portablePath = rawPath;
    if (
        path.isAbsolute(rawPath)
        || path.win32.isAbsolute(rawPath)
        || path.posix.isAbsolute(portablePath)
        || /^[a-z]:/iu.test(portablePath)
        || portablePath.split('/').some((segment) => !segment || segment === '.' || segment === '..')
    ) {
        return null;
    }
    const normalizedPath = normalizePath(portablePath);
    if (!normalizedPath || normalizedPath === '.' || normalizedPath !== portablePath) {
        return null;
    }
    const resolvedPath = path.resolve(repoRoot, normalizedPath);
    const relativeFromRoot = path.relative(path.resolve(repoRoot), resolvedPath);
    if (
        !relativeFromRoot
        || relativeFromRoot.startsWith('..')
        || path.isAbsolute(relativeFromRoot)
        || !isPathRealpathInsideRoot(resolvedPath, repoRoot, { allowMissing: true })
    ) {
        return null;
    }
    return normalizedPath;
}

export function normalizeCheckpointPaths(repoRoot: string, values: readonly unknown[]): string[] {
    const normalized = values.map((value) => normalizeCheckpointPath(repoRoot, value));
    if (normalized.some((value) => value == null)) {
        return [];
    }
    return [...new Set(normalized.filter((value): value is string => !!value))].sort();
}

export function getCommitParents(repoRoot: string, checkpointCommit: string): string[] {
    const canonicalCheckpointCommit = resolveCanonicalCommitObjectId(
        repoRoot,
        checkpointCommit,
        'Split checkpoint validation'
    );
    const output = runGitText(
        repoRoot,
        ['rev-list', '--parents', '-n', '1', canonicalCheckpointCommit],
        'Split checkpoint validation'
    );
    const parts = output.trim().split(/\s+/u).filter(Boolean);
    if (String(parts[0] || '').toLowerCase() !== canonicalCheckpointCommit) {
        throw new Error(
            'Split checkpoint validation: canonical checkpoint commit '
            + canonicalCheckpointCommit + ' was not returned by git rev-list.'
        );
    }
    return parts.slice(1).map((entry) => entry.toLowerCase());
}

export function getCommitSubject(repoRoot: string, checkpointCommit: string): string {
    return runGitText(
        repoRoot,
        ['show', '-s', '--format=%s', checkpointCommit],
        'Split checkpoint validation'
    ).trim();
}

export function assertCheckpointRange(repoRoot: string, range: SplitCheckpointRange): void {
    const canonicalBaseCommit = resolveCanonicalCommitObjectId(
        repoRoot,
        range.base_commit,
        'Split checkpoint validation'
    );
    const canonicalCheckpointCommit = resolveCanonicalCommitObjectId(
        repoRoot,
        range.checkpoint_commit,
        'Split checkpoint validation'
    );
    const parents = getCommitParents(repoRoot, canonicalCheckpointCommit);
    if (parents.length !== 1 || parents[0] !== canonicalBaseCommit) {
        throw new Error(
            `Split checkpoint '${range.checkpoint_commit}' must have exactly one direct parent '${range.base_commit}'.`
        );
    }
    const ancestorStatus = runGitStatus(
        repoRoot,
        ['merge-base', '--is-ancestor', range.checkpoint_commit, 'HEAD'],
        'Split checkpoint validation'
    );
    if (ancestorStatus !== 0) {
        throw new Error(
            `Split checkpoint '${range.checkpoint_commit}' is not reachable from current HEAD; restore the recorded checkpoint branch before child execution.`
        );
    }
}

function getCheckpointChangedFiles(repoRoot: string, range: SplitCheckpointRange): string[] {
    const output = runGitText(
        repoRoot,
        [
            'diff',
            ...GIT_DIFF_HARDENING_ARGS,
            '--name-only',
            '-z',
            '--no-renames',
            '--diff-filter=ACDMRTUXB',
            range.base_commit,
            range.checkpoint_commit,
            '--'
        ],
        'Split checkpoint validation'
    );
    return [...new Set(
        splitNulRecords(output)
            .map((entry) => normalizeCheckpointPath(repoRoot, entry))
            .filter((entry): entry is string => !!entry)
    )].sort();
}

export function findFilesOutsideCheckpoint(
    repoRoot: string,
    range: SplitCheckpointRange,
    changedFiles: readonly string[]
): string[] {
    const checkpointChangedFiles = new Set(getCheckpointChangedFiles(repoRoot, range));
    return changedFiles.filter((changedFile) => !checkpointChangedFiles.has(changedFile));
}

export function getCheckpointRawDiff(repoRoot: string, range: SplitCheckpointRange, changedFiles: string[]): string {
    return runGitText(
        repoRoot,
        [
            'diff',
            ...GIT_DIFF_HARDENING_ARGS,
            '--raw',
            '--no-renames',
            '--diff-filter=ACDMRTUXB',
            range.base_commit,
            range.checkpoint_commit,
            '--',
            ...toLiteralGitPathspecs(changedFiles)
        ],
        'Split checkpoint snapshot'
    );
}

export function getCheckpointWorktreeRawDiff(repoRoot: string, range: SplitCheckpointRange, changedFiles: string[]): string {
    return runGitText(
        repoRoot,
        [
            'diff',
            ...GIT_DIFF_HARDENING_ARGS,
            '--raw',
            '--no-renames',
            range.checkpoint_commit,
            '--',
            ...toLiteralGitPathspecs(changedFiles)
        ],
        'Split checkpoint worktree validation'
    );
}

export function getCheckpointNumstat(
    repoRoot: string,
    range: SplitCheckpointRange,
    changedFiles: string[]
): Record<string, { additions: number; deletions: number; changed_lines: number }> {
    const output = runGitText(
        repoRoot,
        [
            'diff',
            ...GIT_DIFF_HARDENING_ARGS,
            '--numstat',
            '-z',
            '--no-renames',
            '--diff-filter=ACDMRTUXB',
            range.base_commit,
            range.checkpoint_commit,
            '--',
            ...toLiteralGitPathspecs(changedFiles)
        ],
        'Split checkpoint snapshot'
    );
    const stats: Record<string, { additions: number; deletions: number; changed_lines: number }> = {};
    for (const entry of parseNumstatZ(output)) {
        const changedFile = normalizeCheckpointPath(repoRoot, entry.path);
        if (!changedFile || !changedFiles.includes(changedFile)) {
            continue;
        }
        const additions = entry.additions ?? 0;
        const deletions = entry.deletions ?? 0;
        stats[changedFile] = {
            additions,
            deletions,
            changed_lines: additions + deletions
        };
    }
    return stats;
}
