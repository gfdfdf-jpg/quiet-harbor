import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256, normalizePath } from '../shared/helpers';
import { parsePorcelainV1Z } from '../../core/git-path-output';
import { normalizeGitRepoRelativePath } from '../../core/git-change-classification';
import { getSafeWorktreePathState } from './worktree-path-state';
import { readHeadSha, statGitIndex } from './workspace-git-head';
import { readGitFingerprintProbe } from './workspace-git-probe';
import { hashCanonicalJson } from './workspace-snapshot-json';
import { isInternalSnapshotCachePath, normalizeCacheParams, normalizeExplicitChangedFiles } from './workspace-snapshot-params';

// Raise when the snapshot contents or the fingerprint inputs change; entries of any other version are ignored.
export const CACHE_VERSION = 13;

/**
 * Compute the parameters component of the cache fingerprint.
 */
function computeParamsHash(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[]
): string {
    return hashCanonicalJson(normalizeCacheParams(
        repoRoot,
        detectionSource,
        includeUntracked,
        explicitChangedFiles
    ));
}

interface GitFingerprintStatusEntry {
    statusCode: string;
    path: string;
    previousPath: string | null;
    untracked: boolean;
    requiresNulPathFingerprint: boolean;
}

function requiresNulPathFingerprint(filePath: string | null): boolean {
    return filePath !== null && /[^\x20-\x7e]|["\\]| => /u.test(filePath);
}

/**
 * Read only the porcelain candidates required for cache invalidation.
 * This intentionally avoids the canonical content classifier: a cache hit
 * must not pay the full snapshot-discovery cost that the cache exists to skip.
 */
export function readGitFingerprintStatusEntries(
    repoRoot: string,
    includeUntracked: boolean
): GitFingerprintStatusEntry[] {
    const args = [
        '-C',
        String(repoRoot),
        '--no-pager',
        'status',
        '--porcelain=v1',
        '-z',
        `--untracked-files=${includeUntracked ? 'all' : 'no'}`,
        '--ignore-submodules=none',
        '--renames'
    ];
    const entries: GitFingerprintStatusEntry[] = [];
    for (const entry of parsePorcelainV1Z(readGitFingerprintProbe(repoRoot, args))) {
        const xStatus = entry.indexStatus;
        const yStatus = entry.worktreeStatus;
        const currentPath = normalizeGitRepoRelativePath(entry.path);
        if (!currentPath) {
            throw new Error('Unable to compute workspace snapshot cache fingerprint: git porcelain path is invalid.');
        }
        const renameOrCopy = /[RC]/u.test(xStatus) || /[RC]/u.test(yStatus);
        const previousPath = renameOrCopy
            ? normalizeGitRepoRelativePath(entry.previousPath || '')
            : null;
        if (renameOrCopy && !previousPath) {
            throw new Error('Unable to compute workspace snapshot cache fingerprint: git porcelain rename source is invalid.');
        }
        entries.push({
            statusCode: `${xStatus}${yStatus}`,
            path: currentPath,
            previousPath,
            untracked: xStatus === '?' && yStatus === '?',
            requiresNulPathFingerprint: requiresNulPathFingerprint(entry.path)
                || requiresNulPathFingerprint(entry.previousPath)
        });
    }
    return entries;
}

function readRepoRealPath(repoRoot: string): string | null {
    try {
        return fs.realpathSync(repoRoot);
    } catch {
        return null;
    }
}

function buildPathStateToken(repoRoot: string, relativePath: string, repoRealPath: string | null): string {
    const normalized = normalizePath(relativePath);
    if (!normalized) return 'missing';
    const state = getSafeWorktreePathState(
        repoRoot,
        normalized,
        {
            ...(repoRealPath ? { repoRealPath } : {}),
            distinguishAccessErrors: true
        }
    );
    if (state.status === 'file') {
        return `file|${state.size ?? 0}|${state.sha256 || ''}`;
    }
    if (state.status === 'symbolic_link') {
        if (state.target_status === 'unreviewable') {
            throw new Error(
                `Unable to compute workspace snapshot cache fingerprint: '${normalized}' changed while hashing.`
            );
        }
        return [
            'symlink',
            state.size ?? 0,
            state.link_sha256 || '',
            state.target_status || 'unknown',
            state.target_path || '',
            state.target_mode ?? 0,
            state.target_size ?? 0,
            state.target_sha256 || ''
        ].join('|');
    }
    if (state.status === 'unreviewable_symlink') {
        if (state.target_status === 'unreviewable') {
            throw new Error(
                `Unable to compute workspace snapshot cache fingerprint: '${normalized}' changed while hashing.`
            );
        }
        return [
            'unreviewable_symlink',
            state.size ?? 0,
            state.link_sha256 || '',
            state.target_status || 'unknown',
            state.target_path || '',
            state.target_mode ?? 0,
            state.target_size ?? 0
        ].join('|');
    }
    if (state.status === 'directory') {
        try {
            const fullPath = path.join(repoRoot, normalized);
            const entries = fs.readdirSync(fullPath, { withFileTypes: true })
                .map((entry) => `${entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : entry.isSymbolicLink() ? 'symlink' : 'other'}:${entry.name}`)
                .sort();
            return `dir|${stringSha256(entries.join('\n')) || ''}`;
        } catch {
            return 'missing';
        }
    }
    if (state.status === 'special') {
        return `other|${state.mode ?? 0}|${state.size ?? 0}`;
    }
    if (state.status === 'unreviewable') {
        throw new Error(
            `Unable to compute workspace snapshot cache fingerprint: '${normalized}' changed while hashing.`
        );
    }
    return state.status;
}

function readGitCachedRawDiff(repoRoot: string): string {
    // Keep the legacy raw fingerprint text; path identities come from porcelain -z.
    return readGitFingerprintProbe(repoRoot, [
        '-C',
        String(repoRoot),
        'diff',
        '--cached',
        '--raw',
        '--find-renames',
        '--abbrev=40',
        '--diff-filter=ACDMRTUXB'
    ]).trimEnd();
}

export function parseGitCachedRawDiffDeletedPaths(repoRoot: string, rawDiff: string): string[] {
    const deletedPaths = new Set<string>();
    for (const rawLine of String(rawDiff || '').split('\n')) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        const tabParts = line.split('\t');
        if (tabParts.length < 2) continue;
        const metadataFields = tabParts[0].trim().split(/\s+/);
        const statusToken = metadataFields[metadataFields.length - 1] || '';
        if (!statusToken.startsWith('D')) continue;
        const deletedPath = normalizePath(tabParts[1]);
        if (!deletedPath || isInternalSnapshotCachePath(repoRoot, deletedPath)) continue;
        deletedPaths.add(deletedPath);
    }
    return [...deletedPaths].sort();
}

function buildGitStatusFingerprintHash(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    forBuild = false
): string {
    const normalizedSource = (detectionSource || 'git_auto').trim().toLowerCase();
    const stagedOnly = normalizedSource === 'git_staged_only' || normalizedSource === 'git_staged_plus_untracked';
    const repoRealPath = readRepoRealPath(repoRoot);
    const descriptors: string[] = [];
    const stagedDeletedPaths = new Set<string>();
    let hasStagedChanges = false;
    let hasNulPathFingerprint = false;

    for (const entry of readGitFingerprintStatusEntries(repoRoot, includeUntracked)) {
        if (
            isInternalSnapshotCachePath(repoRoot, entry.path)
            || isInternalSnapshotCachePath(repoRoot, entry.previousPath)
        ) {
            continue;
        }

        // Git reports a dirty submodule or embedded repository as a single directory, without its edited bytes.
        if (forBuild && fs.lstatSync(path.join(repoRoot, entry.path), { throwIfNoEntry: false })?.isDirectory()) return '';
        if (entry.untracked) {
            if (includeUntracked) {
                hasNulPathFingerprint ||= entry.requiresNulPathFingerprint;
                descriptors.push(`U|${entry.path}|${buildPathStateToken(repoRoot, entry.path, repoRealPath)}`);
            }
            continue;
        }

        const indexStatus = entry.statusCode.charAt(0) || ' ';
        const worktreeStatus = entry.statusCode.charAt(1) || ' ';
        if (indexStatus !== ' ' && indexStatus !== '?') {
            hasStagedChanges = true;
            hasNulPathFingerprint ||= entry.requiresNulPathFingerprint;
            descriptors.push(`S|${indexStatus}|${entry.previousPath || ''}|${entry.path}`);
            if (entry.statusCode === 'D ') stagedDeletedPaths.add(entry.path);
        }
        if (!stagedOnly && worktreeStatus !== ' ' && worktreeStatus !== '?') {
            hasNulPathFingerprint ||= entry.requiresNulPathFingerprint;
            descriptors.push(
                `W|${worktreeStatus}|${entry.previousPath || ''}|${entry.path}|${buildPathStateToken(repoRoot, entry.path, repoRealPath)}`
            );
        }
    }

    if (stagedOnly || hasStagedChanges) {
        const cachedRawDiff = readGitCachedRawDiff(repoRoot);
        descriptors.unshift(cachedRawDiff);
        for (const deletedPath of [...stagedDeletedPaths].sort()) {
            descriptors.push(`D|${deletedPath}|${buildPathStateToken(repoRoot, deletedPath, repoRealPath)}`);
        }
    }

    // Old authenticated caches can contain miscounted numstat for these paths.
    if (hasNulPathFingerprint) descriptors.unshift('git-path-output-z-v1');
    return stringSha256(descriptors.join('\n')) || '';
}

/** Source bytes only. The snapshot cache also keys on the plan, which changes during a scope-only upgrade. */
export function gitBuildInputFingerprint(repoRoot: string): string | undefined {
    const head = readHeadSha(repoRoot);
    if (!head) return;
    const state = buildGitStatusFingerprintHash(repoRoot, 'git_auto', true, true);
    return state ? hashCanonicalJson([CACHE_VERSION, head, state]) : undefined;
}

/**
 * The index state behind the explicit paths. Staging a new file changes its layer and line count while its text stays the
 * same. A plain worktree edit needs nothing here: the hash of the file text already covers it.
 */
function readExplicitIndexDescriptors(repoRoot: string, explicitPaths: readonly string[]): string[] {
    if (explicitPaths.length === 0) return [];
    const entries = readGitFingerprintStatusEntries(repoRoot, false).filter((entry) => entry.statusCode !== ' M');
    const inScope = new Set(explicitPaths);
    if (!entries.some((entry) => inScope.has(entry.path) || (entry.previousPath !== null && inScope.has(entry.previousPath)))) {
        return [];
    }
    // Git pairs a rename across the whole repository, so the other side counts even when it is outside the scope.
    return [
        ...entries.map((entry) => `S|${entry.statusCode}|${entry.previousPath || ''}|${entry.path}`),
        readGitCachedRawDiff(repoRoot)
    ];
}

function buildExplicitPathFingerprintHash(repoRoot: string, explicitChangedFiles: string[]): string {
    const repoRealPath = readRepoRealPath(repoRoot);
    const normalizedExplicit = normalizeExplicitChangedFiles(explicitChangedFiles)
        .filter((relativePath: string) => !isInternalSnapshotCachePath(repoRoot, relativePath))
        .sort();

    const descriptors = normalizedExplicit.map((relativePath: string) => (
        `${relativePath}|${buildPathStateToken(repoRoot, relativePath, repoRealPath)}`
    ));
    descriptors.push(...readExplicitIndexDescriptors(repoRoot, normalizedExplicit));

    if (normalizedExplicit.some(requiresNulPathFingerprint)) descriptors.unshift('git-path-output-z-v1');
    return stringSha256(descriptors.join('\n')) || '';
}

/**
 * Compute a cheap fingerprint representing the current workspace state
 * combined with the call parameters. The fingerprint changes when:
 *   - HEAD moves (commit, reset, checkout)
 *   - staged/index changes move staged-only snapshots or touch the explicit files
 *   - relevant tracked or untracked worktree content changes
 *   - call parameters differ (detection source, untracked flag, explicit files)
 */
export function computeSnapshotFingerprint(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[]
): { fingerprint: string; headSha: string | null; indexMtimeMs: number; indexSize: number } {
    const params = normalizeCacheParams(repoRoot, detectionSource, includeUntracked, explicitChangedFiles);
    const normalizedSource = params.detection_source;
    const headSha = readHeadSha(repoRoot);
    const indexStat = statGitIndex(repoRoot);
    const paramsHash = computeParamsHash(
        repoRoot,
        normalizedSource,
        params.include_untracked,
        explicitChangedFiles
    );
    const stateHash = normalizedSource === 'explicit_changed_files'
        ? buildExplicitPathFingerprintHash(repoRoot, explicitChangedFiles)
        : buildGitStatusFingerprintHash(repoRoot, normalizedSource, params.include_untracked);
    const raw = [
        `v${CACHE_VERSION}`,
        normalizedSource,
        headSha || 'null',
        stateHash,
        '0',
        '0',
        paramsHash
    ].join('|');
    const fingerprint = stringSha256(raw) || '';

    return {
        fingerprint,
        headSha,
        indexMtimeMs: indexStat.mtime_ms,
        indexSize: indexStat.size
    };
}
