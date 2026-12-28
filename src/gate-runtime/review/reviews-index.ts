import * as fs from 'node:fs';
import * as path from 'node:path';
import { observedInvocationValue, readInvocationFileContent, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { createInvocationReadMemoKey, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { assertCanonicalTaskId, isCanonicalTaskId, TASK_ID_MAX_LENGTH } from '../../core/task-ids';
import { isLowNoiseRuntimeWritesEnabled } from '../derived-runtime-writes';
import {
    collectSnapshotBackedReviewTypeIdsByTask,
    collectSnapshotBackedReviewTypeIdsFromFileNames,
    parseSnapshotAuthorizedReviewArtifactFromDisk,
    resolveContainedRegularReviewArtifact,
    resolveReviewsRootRealPath
} from './reviews-index-artifact-files';
import { taskIdsShareHierarchy } from './reviews-index-file-names';
import {
    cloneReviewsIndex,
    computeEntriesSha256,
    readCurrentIndexFile,
    rebuildIndex,
    rebuildTaskIndex,
    refreshIndexDirectoryMetadata,
    resolveIndexPath,
    type ReviewsIndex,
    type ReviewsIndexEntry,
    writeIndex
} from './reviews-index-storage';
import {
    currentProcessOwnsReviewTransactionLock,
    getInProcessReviewTransactionSnapshot,
    hasInProcessReviewTransactionSnapshot,
    withIndexUpdateLock,
    withReviewTransactionReadBarrier
} from './reviews-index-transactions';

export { collectSnapshotBackedReviewTypeIdsByTask } from './reviews-index-artifact-files';
export {
    KNOWN_SUFFIXES,
    parseReviewArtifactFileName,
    parseSnapshotAuthorizedReviewArtifactFileName
} from './reviews-index-file-names';
export {
    isIndexStale,
    rebuildIndex,
    rebuildTaskIndex,
    resolveIndexPath,
    type ReviewsIndex,
    type ReviewsIndexEntry,
    writeIndex
} from './reviews-index-storage';
export {
    beginInProcessReviewTransactionSnapshot,
    currentProcessOwnsReviewTransactionLock,
    resolveCanonicalReviewsDirectoryPath,
    resolveIndexLockPath,
    resolveReviewTransactionLockPath
} from './reviews-index-transactions';

// Bounded metadata cache for runtime/reviews artifacts.
// Avoids full readdirSync scans growing linearly with historical
// handshake/task-mode artifacts; refreshed when the directory mtime
// changes or when the index is stale.

const CURRENT_REVIEW_ENTRIES = createInvocationReadMemoKey<ReviewsIndexEntry | { nativeFallback: true } | null>('current-review-entries');
const inProcessTaskIndexReadSnapshots = new Map<string, {
    depth: number;
    index: ReviewsIndex | null;
}>();

export interface ReviewsIndexLoadResult {
    index: ReviewsIndex;
    source: 'cache' | 'rebuilt';
}

export type ReviewsIndexMutationStatus =
    | 'updated'
    | 'skipped_unparseable_name'
    | 'skipped_missing_artifact'
    | 'skipped_low_noise'
    | 'failed';

export interface ReviewsIndexMutationResult {
    status: ReviewsIndexMutationStatus;
    index_path: string;
    file_name?: string;
    error?: string;
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function resolveTaskIndexReadSnapshotKey(reviewsDir: string, taskId: string): string {
    return `${path.resolve(reviewsDir)}\u0000${taskId}`;
}

function releaseTaskIndexReadSnapshot(snapshotKey: string): void {
    const snapshot = inProcessTaskIndexReadSnapshots.get(snapshotKey);
    if (!snapshot) {
        return;
    }
    snapshot.depth -= 1;
    if (snapshot.depth <= 0) {
        inProcessTaskIndexReadSnapshots.delete(snapshotKey);
    }
}

/**
 * Load the reviews index, rebuilding from disk only when stale.
 *
 * Returns the index and whether it came from cache or was rebuilt.
 * The caller can use `source === 'rebuilt'` to know a full scan was done.
 */
export function loadIndex(
    reviewsDir: string,
    options: { maxStalenessMs?: number; forceRebuild?: boolean; readOnly?: boolean } = {}
): ReviewsIndexLoadResult {
    if (currentProcessOwnsReviewTransactionLock(reviewsDir)) {
        const transactionSnapshot = getInProcessReviewTransactionSnapshot(reviewsDir);
        if (transactionSnapshot) {
            return {
                index: transactionSnapshot,
                source: 'cache'
            };
        }
    }

    return withReviewTransactionReadBarrier(reviewsDir, () => {
        const indexPath = resolveIndexPath(reviewsDir);

        if (!options.forceRebuild) {
            const cached = readCurrentIndexFile(indexPath, reviewsDir, options.maxStalenessMs);
            if (cached) {
                return { index: cached, source: 'cache' };
            }
        }

        if (options.readOnly || isLowNoiseRuntimeWritesEnabled()) {
            return {
                index: rebuildIndex(reviewsDir),
                source: 'rebuilt' as const
            };
        }

        return withIndexUpdateLock(reviewsDir, () => {
            if (!options.forceRebuild) {
                const cached = readCurrentIndexFile(indexPath, reviewsDir, options.maxStalenessMs);
                if (cached) {
                    return { index: cached, source: 'cache' as const };
                }
            }

            const index = rebuildIndex(reviewsDir);
            try {
                writeIndex(indexPath, index);
            } catch {
                // Non-fatal: return the fresh index even if we can't persist it
            }
            return { index, source: 'rebuilt' as const };
        });
    }, { readOnly: options.readOnly === true });
}

/**
 * Load a current task-only view of review artifacts. Task-scoped consumers
 * must not pay the authorization cost of every historical custom review
 * artifact merely to locate snapshots owned by one task.
 */
export function loadTaskIndex(reviewsDir: string, taskId: string): ReviewsIndexLoadResult {
    const safeTaskId = assertCanonicalTaskId(taskId);
    const snapshotKey = resolveTaskIndexReadSnapshotKey(reviewsDir, safeTaskId);
    const activeReadSnapshot = inProcessTaskIndexReadSnapshots.get(snapshotKey);
    if (activeReadSnapshot?.index) {
        return {
            index: cloneReviewsIndex(activeReadSnapshot.index),
            source: 'cache'
        };
    }

    const result = loadTaskIndexUncached(reviewsDir, safeTaskId);
    if (activeReadSnapshot) {
        activeReadSnapshot.index = cloneReviewsIndex(result.index);
    }
    return result;
}

/** This marker deliberately fails native readIndexFile's version check. */
export const EXACT_CURRENT_REVIEW_INDEX_MARKER = '{"version":0,"mode":"exact-current"}\n';

/** A valid/unknown cache must retain its native membership semantics, including omissions. */
export function canReadCurrentReviewArtifactEntries(reviewsDir: string, taskId: string): boolean {
    const safeTaskId = assertCanonicalTaskId(taskId);
    if (currentProcessOwnsReviewTransactionLock(reviewsDir)
        || hasInProcessReviewTransactionSnapshot(reviewsDir)
        || inProcessTaskIndexReadSnapshots.get(resolveTaskIndexReadSnapshotKey(reviewsDir, safeTaskId))?.index) return false;
    const indexPath = resolveIndexPath(reviewsDir);
    const observedPath = readInvocationPathObservation(indexPath);
    if (!observedPath && !fs.existsSync(indexPath)) return true;
    if (observedPath && 'error' in observedPath.targetStat
        && (observedPath.targetStat.error as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
    try {
        const stat = observedPath ? observedInvocationValue(observedPath.targetStat) : fs.statSync(indexPath);
        if (!stat.isFile() || stat.size !== Buffer.byteLength(EXACT_CURRENT_REVIEW_INDEX_MARKER)) return false;
        const observed = readInvocationFileContent(indexPath, Buffer.byteLength(EXACT_CURRENT_REVIEW_INDEX_MARKER));
        const bytes = observed ? observed.copyBytes() : fs.readFileSync(indexPath);
        return bytes.toString('utf8') === EXACT_CURRENT_REVIEW_INDEX_MARKER;
    } catch {
        return false;
    }
}

/** Exact candidate membership in the native rebuilt catalog; never trust the requested task as authority. */
export function readCurrentReviewArtifactIndexEntry(reviewsDir: string, taskId: string, fileName: string): ReviewsIndexEntry | { nativeFallback: true } | null {
    const safeTaskId = assertCanonicalTaskId(taskId);
    if (!fileName.startsWith(`${safeTaskId}-`) || path.basename(fileName) !== fileName) return null;
    const entry = memoizeInvocationRead(CURRENT_REVIEW_ENTRIES, JSON.stringify([path.resolve(reviewsDir), safeTaskId, fileName]), () => withReviewTransactionReadBarrier(reviewsDir, () => {
        if (!canReadCurrentReviewArtifactEntries(reviewsDir, safeTaskId)) return null;
        readInvocationPathObservation(reviewsDir);
        // Native rebuilding requires directory listing access, not merely access to a named child.
        // Read one directory entry to preserve that permission check without enumerating history.
        try {
            const directory = fs.opendirSync(reviewsDir, { bufferSize: 1 });
            try { directory.readSync(); } finally { directory.closeSync(); }
            countNextStepWork('review_index_current_directory_probe');
        } catch {
            // opendir/readSync can have different platform error behavior than native readdir.
            // Defer to the original catalog rather than turn an uncertain probe into rejection.
            return { nativeFallback: true } as const;
        }
        const reviewsRootRealPath = resolveReviewsRootRealPath(reviewsDir, true);
        if (!reviewsRootRealPath) return null;
        const authorityFileNames: string[] = [];
        // Only task prefixes of this exact filename can affect collectMatchingTaskIds.
        // Include parent/child interpretations, not just the caller's desired task.
        let separator = fileName.indexOf('-', 2);
        while (separator > 0 && separator <= TASK_ID_MAX_LENGTH) {
            const candidateTaskId = fileName.slice(0, separator);
            if (isCanonicalTaskId(candidateTaskId) && taskIdsShareHierarchy(safeTaskId, candidateTaskId))
                authorityFileNames.push(`${candidateTaskId}-preflight.json`);
            separator = fileName.indexOf('-', separator + 1);
        }
        const authority = collectSnapshotBackedReviewTypeIdsFromFileNames(
            reviewsDir, authorityFileNames, reviewsRootRealPath, true
        );
        const parsed = parseSnapshotAuthorizedReviewArtifactFromDisk(fileName, authority, reviewsDir, reviewsRootRealPath, true);
        if (!parsed || parsed.taskId !== safeTaskId) return null;
        const artifact = resolveContainedRegularReviewArtifact(reviewsDir, fileName, reviewsRootRealPath, true);
        if (!artifact) return null;
        countNextStepWork('review_index_current_entry');
        return { fileName, taskId: parsed.taskId, artifactType: parsed.artifactType,
            mtimeMs: artifact.stat.mtimeMs, sizeBytes: artifact.stat.size };
    }, { readOnly: true })).value;
    // Public callers may edit their view; the retained entry is invocation-private.
    return entry ? { ...entry } : null;
}

function loadTaskIndexUncached(reviewsDir: string, safeTaskId: string): ReviewsIndexLoadResult {
    if (currentProcessOwnsReviewTransactionLock(reviewsDir)) {
        const transactionSnapshot = getInProcessReviewTransactionSnapshot(reviewsDir);
        if (transactionSnapshot) {
            const entries = entriesForTask(transactionSnapshot, safeTaskId);
            return {
                index: {
                    ...transactionSnapshot,
                    directoryEntryCount: entries.length,
                    directoryUnindexedEntryCount: 0,
                    entries_sha256: computeEntriesSha256(entries),
                    entries
                },
                source: 'cache'
            };
        }
    }

    return withReviewTransactionReadBarrier(reviewsDir, () => {
        const indexPath = resolveIndexPath(reviewsDir);
        const cached = readCurrentIndexFile(indexPath, reviewsDir, Number.POSITIVE_INFINITY, new Set(), safeTaskId);
        if (cached) {
            return { index: cached, source: 'cache' as const };
        }
        return {
            index: rebuildTaskIndex(reviewsDir, safeTaskId),
            source: 'rebuilt' as const
        };
    }, { readOnly: true });
}

/**
 * Reuse one fully validated task-scoped index during a synchronous read-only
 * operation. The snapshot is always released at the invocation boundary.
 */
export function withTaskIndexReadSnapshot<T>(
    reviewsDir: string,
    taskId: string,
    callback: () => T
): T {
    const safeTaskId = assertCanonicalTaskId(taskId);
    const snapshotKey = resolveTaskIndexReadSnapshotKey(reviewsDir, safeTaskId);
    const existing = inProcessTaskIndexReadSnapshots.get(snapshotKey);
    if (existing) {
        existing.depth += 1;
    } else {
        inProcessTaskIndexReadSnapshots.set(snapshotKey, { depth: 1, index: null });
    }
    try {
        return callback();
    } finally {
        releaseTaskIndexReadSnapshot(snapshotKey);
    }
}

export function rebuildAndPersistIndex(reviewsDir: string): ReviewsIndexMutationResult {
    const indexPath = resolveIndexPath(reviewsDir);
    try {
        return withIndexUpdateLock(reviewsDir, () => {
            const index = rebuildIndex(reviewsDir);
            writeIndex(indexPath, index);
            return {
                status: 'updated' as const,
                index_path: indexPath
            };
        });
    } catch (error: unknown) {
        return {
            status: 'failed',
            index_path: indexPath,
            error: getErrorMessage(error)
        };
    }
}

/**
 * Add or update a single entry in the index without a full rebuild.
 * If the index is missing, corrupt or stale, a full rebuild is triggered.
 */
export function upsertEntry(reviewsDir: string, fileName: string): ReviewsIndexMutationResult {
    const indexPath = resolveIndexPath(reviewsDir);
    const reviewsRootRealPath = resolveReviewsRootRealPath(reviewsDir);
    const parsed = parseSnapshotAuthorizedReviewArtifactFromDisk(
        fileName,
        collectSnapshotBackedReviewTypeIdsByTask(reviewsDir, fileName),
        reviewsDir,
        reviewsRootRealPath
    );
    if (!parsed) {
        return {
            status: 'skipped_unparseable_name',
            index_path: indexPath,
            file_name: fileName
        };
    }

    try {
        return withIndexUpdateLock(reviewsDir, () => {
            let stat: fs.Stats;
            try {
                const artifact = resolveContainedRegularReviewArtifact(
                    reviewsDir,
                    fileName,
                    reviewsRootRealPath
                );
                if (!artifact) {
                    return {
                        status: 'skipped_missing_artifact' as const,
                        index_path: indexPath,
                        file_name: fileName
                    };
                }
                stat = artifact.stat;
            } catch {
                return {
                    status: 'skipped_missing_artifact' as const,
                    index_path: indexPath,
                    file_name: fileName
                };
            }

            let index = readCurrentIndexFile(indexPath, reviewsDir);

            if (!index) {
                index = rebuildIndex(reviewsDir);
            } else {
                const existingIdx = index.entries.findIndex(e => e.fileName === fileName);
                const entry: ReviewsIndexEntry = {
                    fileName,
                    taskId: parsed.taskId,
                    artifactType: parsed.artifactType,
                    mtimeMs: stat.mtimeMs,
                    sizeBytes: stat.size
                };

                if (existingIdx >= 0) {
                    index.entries[existingIdx] = entry;
                } else {
                    index.entries.push(entry);
                }

                refreshIndexDirectoryMetadata(index, reviewsDir);
            }

            writeIndex(indexPath, index);
            return {
                status: 'updated' as const,
                index_path: indexPath,
                file_name: fileName
            };
        });
    } catch (error: unknown) {
        return {
            status: 'failed',
            index_path: indexPath,
            file_name: fileName,
            error: getErrorMessage(error)
        };
    }
}

/**
 * Remove entries for the given file names from the index.
 * A current index with none of the names is left unchanged.
 */
export function removeEntries(reviewsDir: string, fileNames: string[]): void {
    if (fileNames.length === 0) return;

    withIndexUpdateLock(reviewsDir, () => {
        const indexPath = resolveIndexPath(reviewsDir);
        const removeSet = new Set(fileNames);
        const cached = readCurrentIndexFile(indexPath, reviewsDir, undefined, removeSet);
        const index = cached ?? rebuildIndex(reviewsDir);
        const stale = !cached;

        const originalLength = index.entries.length;
        index.entries = index.entries.filter(e => !removeSet.has(e.fileName));

        if (!stale && index.entries.length === originalLength) return;

        refreshIndexDirectoryMetadata(index, reviewsDir);

        try {
            writeIndex(indexPath, index);
        } catch {
            // Non-fatal
        }
    });
}

/**
 * Invalidate (delete) the index file, forcing a full rebuild on next load.
 */
export function invalidateIndex(reviewsDir: string): void {
    withIndexUpdateLock(reviewsDir, () => {
        const indexPath = resolveIndexPath(reviewsDir);
        try {
            fs.rmSync(indexPath, { force: true });
        } catch {
            // Non-fatal
        }
    });
}

/**
 * Get all entries for a specific task id.
 */
export function entriesForTask(index: ReviewsIndex, taskId: string): ReviewsIndexEntry[] {
    return index.entries.filter(e => { countNextStepWork('visit:review_index_task_entry'); return e.taskId === taskId; });
}

/**
 * Get all entries matching a specific artifact type suffix (e.g. 'handshake.json').
 */
export function entriesByArtifactSuffix(
    index: ReviewsIndex,
    suffix: string
): ReviewsIndexEntry[] {
    return index.entries.filter(e => e.artifactType.endsWith(suffix));
}

/**
 * Get unique task IDs present in the index.
 */
export function taskIds(index: ReviewsIndex): string[] {
    return [...new Set(index.entries.map(e => e.taskId))];
}

/**
 * Group entries by task id.
 */
export function groupByTask(index: ReviewsIndex): Map<string, ReviewsIndexEntry[]> {
    const groups = new Map<string, ReviewsIndexEntry[]>();
    for (const entry of index.entries) {
        countNextStepWork('visit:review_index_entry');
        const group = groups.get(entry.taskId) || [];
        group.push(entry);
        groups.set(entry.taskId, group);
    }
    return groups;
}
