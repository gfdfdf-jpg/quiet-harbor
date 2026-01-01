import type { WorkspaceSnapshot } from './workspace-snapshot-authentication';
import { MAX_PERSISTED_CACHE_BYTES } from './workspace-snapshot-cache-entry';
import { measureBoundedJsonUtf8Bytes } from './workspace-snapshot-json';
import { normalizeRepoCacheKey } from './workspace-snapshot-params';

const MAX_IN_PROCESS_CACHE_ENTRIES = 32;
const MAX_IN_PROCESS_CACHE_BYTES = 16 * 1024 * 1024;

interface InProcessSnapshotCacheEntry {
    repoKey: string;
    snapshot: WorkspaceSnapshot;
    byteSize: number;
}

const inProcessSnapshotCache = new Map<string, InProcessSnapshotCacheEntry>();
let inProcessSnapshotCacheBytes = 0;

function makeInProcessCacheKey(repoRoot: string, fingerprint: string): string {
    return `${normalizeRepoCacheKey(repoRoot)}|${fingerprint}`;
}

export function cloneWorkspaceSnapshot(snapshot: WorkspaceSnapshot): WorkspaceSnapshot {
    return structuredClone(snapshot);
}

export function findInProcessSnapshot(repoRoot: string, fingerprint: string): WorkspaceSnapshot | null {
    return inProcessSnapshotCache.get(makeInProcessCacheKey(repoRoot, fingerprint))?.snapshot ?? null;
}

/** Move the entry to the newest position: eviction takes the least recently used one. */
export function markInProcessSnapshotUsed(repoRoot: string, fingerprint: string): void {
    const cacheKey = makeInProcessCacheKey(repoRoot, fingerprint);
    const entry = inProcessSnapshotCache.get(cacheKey);
    if (!entry) return;
    inProcessSnapshotCache.delete(cacheKey);
    inProcessSnapshotCache.set(cacheKey, entry);
}

export function rememberInProcessSnapshot(
    repoRoot: string,
    fingerprint: string,
    snapshot: WorkspaceSnapshot,
    measuredByteSize?: number
): void {
    const cacheKey = makeInProcessCacheKey(repoRoot, fingerprint);
    const byteSize = measuredByteSize
        ?? measureBoundedJsonUtf8Bytes(snapshot, MAX_PERSISTED_CACHE_BYTES);
    const previous = inProcessSnapshotCache.get(cacheKey);
    inProcessSnapshotCache.delete(cacheKey);
    if (previous) {
        inProcessSnapshotCacheBytes -= previous.byteSize;
    }
    if (byteSize === null || byteSize > MAX_IN_PROCESS_CACHE_BYTES) {
        return;
    }
    inProcessSnapshotCache.set(cacheKey, {
        repoKey: normalizeRepoCacheKey(repoRoot),
        snapshot: cloneWorkspaceSnapshot(snapshot),
        byteSize
    });
    inProcessSnapshotCacheBytes += byteSize;
    while (
        inProcessSnapshotCache.size > MAX_IN_PROCESS_CACHE_ENTRIES
        || inProcessSnapshotCacheBytes > MAX_IN_PROCESS_CACHE_BYTES
    ) {
        const oldestKey = inProcessSnapshotCache.keys().next().value as string | undefined;
        if (!oldestKey) break;
        const oldest = inProcessSnapshotCache.get(oldestKey);
        inProcessSnapshotCache.delete(oldestKey);
        if (oldest) {
            inProcessSnapshotCacheBytes -= oldest.byteSize;
        }
    }
}

export function forgetInProcessSnapshots(repoRoot: string): boolean {
    const repoKey = normalizeRepoCacheKey(repoRoot);
    let removed = false;
    for (const [cacheKey, entry] of inProcessSnapshotCache) {
        if (entry.repoKey === repoKey) {
            inProcessSnapshotCache.delete(cacheKey);
            inProcessSnapshotCacheBytes -= entry.byteSize;
            removed = true;
        }
    }
    return removed;
}
