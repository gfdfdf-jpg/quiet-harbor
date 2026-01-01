import { captureWorkspacePlannedFiles } from '../../core/workspace-planned-files';
import * as path from 'node:path';
import { isPathRealpathInsideRoot, stringSha256, joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { normalizeGitRepoRelativePath } from '../../core/git-change-classification';
import { canonicalPathList } from '../shared/canonical-path-list';
import { readUntrackedBuildOutputRegexes } from '../../core/build-output-paths';
import { hashCanonicalJson } from './workspace-snapshot-json';

const CACHE_RELATIVE_PATH = path.join('runtime', 'cache', 'workspace-snapshot.json');

export interface WorkspaceSnapshotCacheParams {
    repo_root: string;
    detection_source: string;
    include_untracked: boolean;
    explicit_changed_files_hash: string;
    planned_source_visibility_sha256: string;
    untracked_build_output_regexes_sha256: string;
}

/**
 * Resolve the on-disk cache file path.
 */
export function resolveSnapshotCachePath(repoRoot: string): string {
    return joinOrchestratorPath(repoRoot, CACHE_RELATIVE_PATH);
}

export function isSnapshotCachePathSafe(repoRoot: string, cachePath: string): boolean {
    const cacheRoot = path.dirname(resolveSnapshotCachePath(repoRoot));
    return isPathRealpathInsideRoot(cachePath, repoRoot, { allowMissing: true })
        && isPathRealpathInsideRoot(cachePath, cacheRoot, { allowMissing: true });
}

export function resolveSnapshotCacheRepoRelativePath(repoRoot: string): string {
    return normalizePath(path.relative(repoRoot, resolveSnapshotCachePath(repoRoot)));
}

export function isInternalSnapshotCachePath(repoRoot: string, relativePath: string | null | undefined): boolean {
    const normalized = normalizePath(relativePath || '');
    if (!normalized) return false;
    return normalized === resolveSnapshotCacheRepoRelativePath(repoRoot);
}

export function normalizeRepoCacheKey(repoRoot: string): string {
    const resolved = normalizePath(path.resolve(repoRoot));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function normalizeExplicitChangedFiles(explicitChangedFiles: string[]): string[] {
    return canonicalPathList(
        (explicitChangedFiles || [])
            .map((filePath) => normalizeGitRepoRelativePath(filePath))
            .filter((filePath): filePath is string => filePath !== null)
    );
}

export function normalizeExplicitRequestFiles(repoRoot: string, explicitChangedFiles: string[], cacheRelativePath?: () => string): string[] {
    return [...new Set(
        (explicitChangedFiles || [])
            .map((filePath) => normalizePath(filePath))
            .map((filePath) => filePath ? path.posix.normalize(filePath) : '')
            .filter((filePath) => (
                !!filePath
                && filePath !== '.'
                && filePath !== (cacheRelativePath ? cacheRelativePath() : resolveSnapshotCacheRepoRelativePath(repoRoot))
            ))
    )].sort();
}

export function buildOutputFilterSha256(repoRoot: string): string {
    // Matching is an OR over the validated patterns; order and duplicates do not change the filter.
    return hashCanonicalJson([...new Set(readUntrackedBuildOutputRegexes(repoRoot))].sort());
}

export function normalizeCacheParams(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[]
): WorkspaceSnapshotCacheParams {
    const normalizedSource = String(detectionSource || 'git_auto').trim().toLowerCase() || 'git_auto';
    const normalizedExplicit = normalizeExplicitRequestFiles(repoRoot, explicitChangedFiles);
    return {
        repo_root: normalizeRepoCacheKey(repoRoot),
        detection_source: normalizedSource,
        planned_source_visibility_sha256: captureWorkspacePlannedFiles(repoRoot).digest,
        untracked_build_output_regexes_sha256: buildOutputFilterSha256(repoRoot),
        include_untracked: normalizedSource === 'git_staged_only' ? false : !!includeUntracked,
        explicit_changed_files_hash: stringSha256(normalizedExplicit.join('\n')) || ''
    };
}

export function normalizeSnapshotRequestKey(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[],
    cacheRelativePath: () => string
): string {
    const normalizedSource = String(detectionSource || 'git_auto').trim().toLowerCase() || 'git_auto';
    const effectiveIncludeUntracked = normalizedSource === 'git_staged_only' ? false : includeUntracked;
    return JSON.stringify([
        normalizedSource,
        effectiveIncludeUntracked,
        normalizeExplicitRequestFiles(repoRoot, explicitChangedFiles, cacheRelativePath),
        captureWorkspacePlannedFiles(repoRoot).digest
    ]);
}
