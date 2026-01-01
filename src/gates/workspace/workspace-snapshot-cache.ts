import { captureWorkspacePlannedFiles, assertWorkspacePlannedFilesCurrent } from '../../core/workspace-planned-files';
import { RetryableInvocationError } from '../../core/retryable-invocation-error';
import { createInvocationReadMemoKey, memoizeInvocationRead } from '../../core/invocation-read-observation';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizePath } from '../shared/helpers';
import {
    createWorkspaceSnapshotGitGeneration,
    getWorkspaceSnapshot,
    type WorkspaceSnapshotGitGeneration
} from '../compile/compile-gate';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { parseNameStatusZ } from '../../core/git-path-output';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES } from '../../core/git-helpers';
import { authenticateWorkspaceSnapshot, type WorkspaceSnapshot } from './workspace-snapshot-authentication';
import {
    buildWorkspaceIdentitySha256,
    hasValidCacheEntryAuthentication,
    MAX_PERSISTED_CACHE_BYTES,
    readSnapshotCacheEnvelope,
    sealWorkspaceSnapshotCacheEntry,
    writeSnapshotCache,
    type WorkspaceSnapshotCacheEntry
} from './workspace-snapshot-cache-entry';
import { readWorkspaceSnapshotCacheAuthKey } from './workspace-snapshot-cache-key';
import { CACHE_VERSION, computeSnapshotFingerprint, readGitFingerprintStatusEntries } from './workspace-snapshot-fingerprint';
import { hashCanonicalJson, measureBoundedJsonUtf8Bytes } from './workspace-snapshot-json';
import {
    cloneWorkspaceSnapshot,
    findInProcessSnapshot,
    forgetInProcessSnapshots,
    markInProcessSnapshotUsed,
    rememberInProcessSnapshot
} from './workspace-snapshot-memory-cache';
import {
    buildOutputFilterSha256,
    isSnapshotCachePathSafe,
    normalizeCacheParams,
    normalizeRepoCacheKey,
    normalizeSnapshotRequestKey,
    resolveSnapshotCachePath,
    resolveSnapshotCacheRepoRelativePath,
    type WorkspaceSnapshotCacheParams
} from './workspace-snapshot-params';

export type { WorkspaceSnapshot } from './workspace-snapshot-authentication';
export { readSnapshotCache, writeSnapshotCache, type WorkspaceSnapshotCacheEntry } from './workspace-snapshot-cache-entry';
export { computeSnapshotFingerprint, parseGitCachedRawDiffDeletedPaths } from './workspace-snapshot-fingerprint';
export { readHeadSha, statGitIndex } from './workspace-git-head';
export { resolveSnapshotCachePath } from './workspace-snapshot-params';

const workspaceSnapshotRequestRoots = new WeakMap<WorkspaceSnapshotRequest, string>();

export interface WorkspaceSnapshotCacheOptions {
    /** Disable cache entirely; always compute fresh. Default: false. */
    noCache?: boolean;
    /** Skip writing the cache file after a fresh computation. Default: false. */
    readOnly?: boolean;
}

export type ResolvedWorkspaceSnapshot = WorkspaceSnapshot & { cache_hit: boolean };

export interface WorkspaceSnapshotRequest {
    readonly repo_root: string;
    hasUnstagedChanges(relativePaths: readonly string[]): boolean;
    hasHeadChanges(relativePaths: readonly string[]): boolean;
    read(
        detectionSource: string,
        includeUntracked: boolean,
        explicitChangedFiles: string[],
        foreignFiles?: ReadonlySet<string>
    ): ResolvedWorkspaceSnapshot;
}

interface WorkspaceSnapshotRequestEntry {
    snapshot: ResolvedWorkspaceSnapshot | null;
    error: unknown;
}

interface WorkspaceSnapshotCacheGeneration {
    readonly repoKey: string;
    readonly params: WorkspaceSnapshotCacheParams;
    readonly paramsSha256: string;
    readonly fingerprint: ReturnType<typeof computeSnapshotFingerprint>;
    readonly workspaceIdentitySha256: string;
    readonly gitGeneration: WorkspaceSnapshotGitGeneration;
}

const workspaceSnapshotCacheGenerations = new WeakSet<WorkspaceSnapshotCacheGeneration>();

function deepFreezeSnapshot<T>(value: T): T {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
        return value;
    }
    for (const nested of Object.values(value as Record<string, unknown>)) {
        deepFreezeSnapshot(nested);
    }
    return Object.freeze(value);
}

/**
 * Build a request-local, parameter-keyed reader for fresh canonical workspace
 * snapshots. Equivalent consumers receive the same authenticated immutable
 * object, including the same cached failure, while a later request starts from
 * a new workspace generation.
 */
const INVOCATION_SNAPSHOT_REQUEST = createInvocationReadMemoKey<WorkspaceSnapshotRequest>('workspace-snapshot-request');

export function createWorkspaceSnapshotRequest(repoRoot: string): WorkspaceSnapshotRequest {
    return memoizeInvocationRead(INVOCATION_SNAPSHOT_REQUEST, path.resolve(repoRoot),
        () => createWorkspaceSnapshotRequestUncached(repoRoot)).value;
}

/** Bind a native workspace generation only if a route actually consumes workspace facts.
 * Once acquired, the ordinary immutable generation and every freshness check apply. */
export function createDeferredWorkspaceSnapshotRequest(repoRoot: string, beforeRead: () => void): WorkspaceSnapshotRequest {
    const resolvedRoot = path.resolve(repoRoot);
    let retained: { request: WorkspaceSnapshotRequest } | { error: unknown } | undefined;
    const current = (): WorkspaceSnapshotRequest => {
        if (!retained) {
            try { beforeRead(); retained = { request: createWorkspaceSnapshotRequest(resolvedRoot) }; }
            catch (error) { retained = { error }; }
        }
        if ('error' in retained) throw retained.error;
        return retained.request;
    };
    const request: WorkspaceSnapshotRequest = Object.freeze({ repo_root: normalizePath(resolvedRoot),
        hasHeadChanges: (files: readonly string[]) => current().hasHeadChanges(files),
        hasUnstagedChanges: (files: readonly string[]) => current().hasUnstagedChanges(files),
        read: (source: string, untracked: boolean, files: string[], foreign?: ReadonlySet<string>) =>
            current().read(source, untracked, files, foreign) });
    workspaceSnapshotRequestRoots.set(request, normalizeRepoCacheKey(resolvedRoot));
    return request;
}

function createWorkspaceSnapshotRequestUncached(repoRoot: string): WorkspaceSnapshotRequest {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const plannedFiles = captureWorkspacePlannedFiles(resolvedRepoRoot);
    // The cache location belongs to this read generation, just like the Git observation.
    let cacheRelativePath: string | undefined;
    const entries = new Map<string, WorkspaceSnapshotRequestEntry>();
    const gitGeneration = createWorkspaceSnapshotGitGeneration(resolvedRepoRoot);
    const request = Object.freeze({
        repo_root: normalizePath(resolvedRepoRoot),
        hasHeadChanges(relativePaths: readonly string[]): boolean {
            assertWorkspacePlannedFilesCurrent(resolvedRepoRoot, plannedFiles);
            const keys = new Set(relativePaths.map(normalizePath));
            // Reuse the fingerprint's invocation-memoized status read. A clean
            // scope needs no separate diff; dirty index/worktree layers can
            // cancel each other, so retain the exact HEAD comparison for them.
            if (!readGitFingerprintStatusEntries(resolvedRepoRoot, false).some(entry => !entry.untracked
                && (!keys.size || keys.has(entry.path) || (entry.previousPath !== null && keys.has(entry.previousPath))))) return false;
            // The whole HEAD diff is filtered here, so a long path list never reaches the command line.
            const diff = spawnSyncWithTimeout('git', ['-C', resolvedRepoRoot, 'diff', '--name-status', '-z', 'HEAD'], {
                timeoutMs: DEFAULT_GIT_TIMEOUT_MS, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
                maxBuffer: GIT_PATH_LISTING_MAX_BUFFER_BYTES
            });
            if (diff.error || diff.timedOut || diff.status !== 0 || typeof diff.stdout !== 'string') return true;
            const inScope = createGitPathSelector(relativePaths);
            try {
                return parseNameStatusZ(diff.stdout).some(entry => !relativePaths.length || inScope(entry.path)
                    || (entry.previousPath !== null && inScope(entry.previousPath)));
            } catch {
                return true;
            }
        },
        hasUnstagedChanges(relativePaths: readonly string[]): boolean {
            assertWorkspacePlannedFilesCurrent(resolvedRepoRoot, plannedFiles);
            const keys = new Set(relativePaths.map(normalizePath));
            return gitGeneration.readClassification([]).changes.some(change => change.layer === 'unstaged'
                && (!keys.size || keys.has(change.path) || (change.previousPath !== null && keys.has(change.previousPath))));
        },
        read(
            detectionSource: string,
            includeUntracked: boolean,
            explicitChangedFiles: string[],
            foreignFiles?: ReadonlySet<string>
        ): ResolvedWorkspaceSnapshot {
            assertWorkspacePlannedFilesCurrent(resolvedRepoRoot, plannedFiles);
            const rawKey = normalizeSnapshotRequestKey(
                resolvedRepoRoot,
                detectionSource,
                includeUntracked,
                explicitChangedFiles,
                () => cacheRelativePath ??= resolveSnapshotCacheRepoRelativePath(resolvedRepoRoot)
            );
            const key = foreignFiles?.size ? JSON.stringify([rawKey, [...foreignFiles].sort()]) : rawKey;
            const existing = entries.get(key);
            if (existing) {
                if (existing.snapshot) return existing.snapshot;
                throw existing.error;
            }
            try {
                const freshSnapshot = getWorkspaceSnapshot(
                    resolvedRepoRoot, detectionSource, includeUntracked, explicitChangedFiles, gitGeneration, foreignFiles
                );
                const snapshot: ResolvedWorkspaceSnapshot = {
                    ...freshSnapshot,
                    cache_hit: false
                };
                authenticateWorkspaceSnapshot(snapshot);
                const immutableSnapshot = deepFreezeSnapshot(snapshot);
                entries.set(key, { snapshot: immutableSnapshot, error: null });
                return immutableSnapshot;
            } catch (error: unknown) {
                entries.set(key, { snapshot: null, error });
                throw error;
            }
        }
    });
    workspaceSnapshotRequestRoots.set(request, normalizeRepoCacheKey(resolvedRepoRoot));
    return request;
}

/**
 * Reuse only factory-created requests that are bound to the same repository.
 * This prevents public audit/report injection points from accepting a foreign
 * workspace generation or a structurally compatible forged reader.
 */
export function resolveWorkspaceSnapshotRequest(
    repoRoot: string,
    request?: WorkspaceSnapshotRequest
): WorkspaceSnapshotRequest {
    if (!request) {
        return createWorkspaceSnapshotRequest(repoRoot);
    }
    const expectedRepoRoot = normalizeRepoCacheKey(repoRoot);
    const registeredRepoRoot = typeof request === 'object' && request !== null
        ? workspaceSnapshotRequestRoots.get(request)
        : undefined;
    const declaredRepoRoot = typeof request?.repo_root === 'string'
        ? normalizeRepoCacheKey(request.repo_root)
        : null;
    if (registeredRepoRoot !== expectedRepoRoot || declaredRepoRoot !== expectedRepoRoot) {
        throw new Error('Workspace snapshot request is not factory-authenticated for the requested repository root.');
    }
    return request;
}

function createWorkspaceSnapshotCacheGeneration(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[]
): WorkspaceSnapshotCacheGeneration {
    const params = normalizeCacheParams(repoRoot, detectionSource, includeUntracked, explicitChangedFiles);
    const fingerprint = computeSnapshotFingerprint(
        repoRoot,
        params.detection_source,
        params.include_untracked,
        explicitChangedFiles
    );
    const generation = Object.freeze({
        repoKey: normalizeRepoCacheKey(repoRoot),
        params: Object.freeze(params),
        paramsSha256: hashCanonicalJson(params),
        fingerprint,
        workspaceIdentitySha256: buildWorkspaceIdentitySha256(
            normalizeRepoCacheKey(repoRoot),
            fingerprint.fingerprint
        ),
        gitGeneration: createWorkspaceSnapshotGitGeneration(repoRoot)
    });
    workspaceSnapshotCacheGenerations.add(generation);
    return generation;
}

function assertWorkspaceSnapshotCacheGenerationStable(
    repoRoot: string,
    explicitChangedFiles: string[],
    generation: WorkspaceSnapshotCacheGeneration
): void {
    const verifiedFingerprint = computeSnapshotFingerprint(
        repoRoot,
        generation.params.detection_source,
        generation.params.include_untracked,
        explicitChangedFiles
    );
    if (verifiedFingerprint.fingerprint !== generation.fingerprint.fingerprint) {
        throw new RetryableInvocationError(
            'Workspace snapshot cache generation changed during authenticated snapshot resolution; retry the invocation.'
        );
    }
}

function authenticateWorkspaceSnapshotCacheGeneration(
    repoRoot: string,
    generation: WorkspaceSnapshotCacheGeneration
): void {
    if (
        generation.params.planned_source_visibility_sha256 !== captureWorkspacePlannedFiles(repoRoot).digest
        || generation.params.untracked_build_output_regexes_sha256 !== buildOutputFilterSha256(repoRoot)
        || !workspaceSnapshotCacheGenerations.has(generation)
        || generation.repoKey !== normalizeRepoCacheKey(repoRoot)
        || generation.workspaceIdentitySha256 !== buildWorkspaceIdentitySha256(
            generation.repoKey,
            generation.fingerprint.fingerprint
        )
    ) {
        throw new Error('Workspace snapshot cache generation is not factory-authenticated for the requested repository root.');
    }
}

/**
 * Remove the snapshot cache file.
 */
export function invalidateSnapshotCache(repoRoot: string): boolean {
    const removedFromMemory = forgetInProcessSnapshots(repoRoot);
    try {
        const cachePath = resolveSnapshotCachePath(repoRoot);
        if (!isSnapshotCachePathSafe(repoRoot, cachePath)) {
            return removedFromMemory;
        }
        if (fs.existsSync(cachePath)) {
            fs.unlinkSync(cachePath);
            return true;
        }
        return removedFromMemory;
    } catch {
        return removedFromMemory;
    }
}

function cacheEntryMatchesGeneration(
    entry: WorkspaceSnapshotCacheEntry,
    generation: WorkspaceSnapshotCacheGeneration,
    authenticationKey: Buffer
): boolean {
    if (
        !hasValidCacheEntryAuthentication(entry, authenticationKey)
        ||
        entry.fingerprint !== generation.fingerprint.fingerprint
        || entry.integrity.params_sha256 !== generation.paramsSha256
        || entry.integrity.workspace_identity_sha256 !== generation.workspaceIdentitySha256
        || hashCanonicalJson(entry.params) !== generation.paramsSha256
    ) {
        return false;
    }
    try {
        authenticateWorkspaceSnapshot(entry.snapshot, generation.params);
        return true;
    } catch {
        return false;
    }
}

/** Compute from the bound Git generation; the result counts only while the workspace stayed the same. */
function readFreshSnapshot(
    repoRoot: string,
    explicitChangedFiles: string[],
    generation: WorkspaceSnapshotCacheGeneration
): WorkspaceSnapshot {
    const fresh = getWorkspaceSnapshot(
        repoRoot,
        generation.params.detection_source,
        generation.params.include_untracked,
        explicitChangedFiles,
        generation.gitGeneration
    );
    authenticateWorkspaceSnapshot(fresh, generation.params);
    assertWorkspaceSnapshotCacheGenerationStable(repoRoot, explicitChangedFiles, generation);
    return fresh;
}

function findCachedSnapshot(
    repoRoot: string,
    cachePath: string,
    explicitChangedFiles: string[],
    generation: WorkspaceSnapshotCacheGeneration
): WorkspaceSnapshot | null {
    const { fingerprint } = generation.fingerprint;
    const remembered = findInProcessSnapshot(repoRoot, fingerprint);
    if (remembered) {
        authenticateWorkspaceSnapshot(remembered, generation.params);
        assertWorkspaceSnapshotCacheGenerationStable(repoRoot, explicitChangedFiles, generation);
        markInProcessSnapshotUsed(repoRoot, fingerprint);
        return remembered;
    }
    const persisted = readSnapshotCacheEnvelope(cachePath);
    const authenticationKey = persisted
        ? readWorkspaceSnapshotCacheAuthKey(repoRoot, false)
        : null;
    if (!persisted || !authenticationKey || !cacheEntryMatchesGeneration(persisted, generation, authenticationKey)) {
        return null;
    }
    assertWorkspaceSnapshotCacheGenerationStable(repoRoot, explicitChangedFiles, generation);
    rememberInProcessSnapshot(repoRoot, fingerprint, persisted.snapshot);
    return persisted.snapshot;
}

function storeFreshSnapshot(
    repoRoot: string,
    cachePath: string,
    snapshot: WorkspaceSnapshot,
    generation: WorkspaceSnapshotCacheGeneration,
    readOnly: boolean
): void {
    const byteSize = measureBoundedJsonUtf8Bytes(snapshot, MAX_PERSISTED_CACHE_BYTES);
    if (byteSize === null) return;
    rememberInProcessSnapshot(repoRoot, generation.fingerprint.fingerprint, snapshot, byteSize);
    if (readOnly) return;
    const authenticationKey = readWorkspaceSnapshotCacheAuthKey(repoRoot, true);
    if (!authenticationKey) return;
    const entry = sealWorkspaceSnapshotCacheEntry({
        cache_version: CACHE_VERSION,
        fingerprint: generation.fingerprint.fingerprint,
        snapshot,
        timestamp_utc: new Date().toISOString(),
        params: generation.params,
        git_state: {
            head_sha: generation.fingerprint.headSha,
            index_mtime_ms: generation.fingerprint.indexMtimeMs,
            index_size: generation.fingerprint.indexSize
        }
    }, authenticationKey);
    try {
        writeSnapshotCache(cachePath, entry);
    } catch {
        // Best-effort write; cache failure must not break the gate
    }
}

/**
 * Get a workspace snapshot, returning a cached result when the relevant
 * workspace state and call parameters have not changed.
 *
 * On cache miss the full snapshot is computed via `getWorkspaceSnapshot`
 * and persisted for subsequent calls. Correctness is preserved because the
 * fingerprint covers:
 *   - HEAD changes
 *   - staged/index changes for staged-only snapshots and for the explicit files
 *   - worktree file metadata for the relevant tracked/untracked paths
 *   - different parameters / explicit file lists
 *
 * Callers in hot paths (compile-gate, required-reviews-check) benefit
 * when the workspace is stable between sequential gate invocations.
 */
export function getWorkspaceSnapshotCached(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[],
    options: WorkspaceSnapshotCacheOptions = {}
): ResolvedWorkspaceSnapshot {
    const generation = createWorkspaceSnapshotCacheGeneration(
        repoRoot,
        detectionSource,
        includeUntracked,
        explicitChangedFiles
    );
    authenticateWorkspaceSnapshotCacheGeneration(repoRoot, generation);
    if (options.noCache) {
        return { ...readFreshSnapshot(repoRoot, explicitChangedFiles, generation), cache_hit: false };
    }
    const cachePath = resolveSnapshotCachePath(repoRoot);
    const cachePathSafe = isSnapshotCachePathSafe(repoRoot, cachePath);
    const cached = cachePathSafe
        ? findCachedSnapshot(repoRoot, cachePath, explicitChangedFiles, generation)
        : null;
    if (cached) return { ...cloneWorkspaceSnapshot(cached), cache_hit: true };

    const fresh = readFreshSnapshot(repoRoot, explicitChangedFiles, generation);
    if (cachePathSafe) storeFreshSnapshot(repoRoot, cachePath, fresh, generation, !!options.readOnly);
    return { ...fresh, cache_hit: false };
}
