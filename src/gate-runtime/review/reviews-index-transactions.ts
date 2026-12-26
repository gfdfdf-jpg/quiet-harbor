import * as fs from 'node:fs';
import * as path from 'node:path';
import { fingerprintObservationData, withDerivationIoPermit } from '../../core/derivation-observation-recorder';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead, registerInvocationDependency } from '../../core/invocation-read-observation';
import { readNativeRealpath } from '../../core/paths';
import { isLockFolderWriteDenied } from '../timeline/lock-folder-permission';
import { acquireFilesystemLock, inspectFilesystemLock, releaseFilesystemLock, withFilesystemLock, type LockHandle } from '../timeline/task-events-locking';
import { cloneReviewsIndex, rebuildIndex, type ReviewsIndex } from './reviews-index-storage';

const DEFAULT_INDEX_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_INDEX_LOCK_RETRY_MS = 25;
const DEFAULT_INDEX_LOCK_STALE_MS = 30 * 1000;
const TRANSACTION_OWNERS = createInvocationReadMemoKey<boolean>('review-transaction-owners');
const inProcessReviewTransactionSnapshots = new Map<string, { depth: number; index: ReviewsIndex }>();

export function resolveCanonicalReviewsDirectoryPath(reviewsDir: string): string {
    const resolved = path.resolve(reviewsDir);
    const missingSegments: string[] = [];
    let candidate = resolved;
    while (true) {
        try {
            return path.join(readNativeRealpath(candidate), ...missingSegments);
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException)?.code;
            const parent = path.dirname(candidate);
            if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === candidate) {
                return resolved;
            }
            missingSegments.unshift(path.basename(candidate));
            candidate = parent;
        }
    }
}

export function resolveIndexLockPath(reviewsDir: string): string {
    return path.join(path.dirname(resolveCanonicalReviewsDirectoryPath(reviewsDir)), '.reviews-index.lock');
}

export function resolveReviewTransactionLockPath(reviewsDir: string): string {
    return path.join(path.dirname(resolveCanonicalReviewsDirectoryPath(reviewsDir)), '.reviews-transaction.lock');
}

export function beginInProcessReviewTransactionSnapshot(reviewsDir: string): () => void {
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    const existing = inProcessReviewTransactionSnapshots.get(lockPath);
    if (existing) {
        existing.depth += 1;
    } else {
        inProcessReviewTransactionSnapshots.set(lockPath, {
            depth: 1,
            index: rebuildIndex(reviewsDir)
        });
    }
    return () => {
        const current = inProcessReviewTransactionSnapshots.get(lockPath);
        if (!current) return;
        current.depth -= 1;
        if (current.depth <= 0) {
            inProcessReviewTransactionSnapshots.delete(lockPath);
        }
    };
}

export function hasInProcessReviewTransactionSnapshot(reviewsDir: string): boolean {
    return inProcessReviewTransactionSnapshots.has(resolveReviewTransactionLockPath(reviewsDir));
}

export function getInProcessReviewTransactionSnapshot(reviewsDir: string): ReviewsIndex | null {
    const snapshot = inProcessReviewTransactionSnapshots.get(resolveReviewTransactionLockPath(reviewsDir));
    return snapshot ? cloneReviewsIndex(snapshot.index) : null;
}

function inspectReviewTransactionOwnership(lockPath: string) {
    const inspection = inspectFilesystemLock(lockPath, {
        staleMs: DEFAULT_INDEX_LOCK_STALE_MS
    });
    // Ages do not affect ownership; metadata and liveness do.
    return { exists: inspection.exists, metadata: inspection.metadata,
        ownerHostMatchesCurrent: inspection.ownerHostMatchesCurrent, ownerAlive: inspection.ownerAlive };
}

export function currentProcessOwnsReviewTransactionLock(reviewsDir: string): boolean {
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    const owns = (inspection: ReturnType<typeof inspectReviewTransactionOwnership>) => inspection.exists
        && inspection.metadata.pid === process.pid
        && inspection.ownerHostMatchesCurrent !== false
        && inspection.ownerAlive !== false;
    // Transactions keep fresh authority reads while they publish. Only read
    // observations share an inspection, and never retain it across invocations.
    if (!isInvocationReadObservationActive() || inProcessReviewTransactionSnapshots.has(lockPath)) {
        return owns(inspectReviewTransactionOwnership(lockPath));
    }
    return memoizeInvocationRead(TRANSACTION_OWNERS, lockPath, () => {
        // A foreign lock can settle before the review generation is acquired.
        // Only ownership is consumed here. An owner's heartbeat is allowed to
        // advance while its lock identity and authority stay unchanged.
        const fingerprint = (inspection: ReturnType<typeof inspectReviewTransactionOwnership>) =>
            fingerprintObservationData(owns(inspection) ? {
                lock_id: inspection.metadata.lock_id, pid: inspection.metadata.pid,
                hostname: inspection.metadata.hostname, created_at_utc: inspection.metadata.created_at_utc,
                metadata_status: inspection.metadata.metadata_status,
                ownerHostMatchesCurrent: inspection.ownerHostMatchesCurrent, ownerAlive: inspection.ownerAlive
            } : false);
        const inspection = withDerivationIoPermit(() => inspectReviewTransactionOwnership(lockPath));
        const originalFingerprint = fingerprint(inspection);
        registerInvocationDependency(inspection, () => {
            if (fingerprint(inspectReviewTransactionOwnership(lockPath)) !== originalFingerprint) {
                throw new Error('Review transaction ownership changed: ' + lockPath);
            }
        });
        return owns(inspection);
    }).value;
}

export function withIndexUpdateLock<T>(reviewsDir: string, callback: () => T): T {
    const { result } = withFilesystemLock(resolveIndexLockPath(reviewsDir), {
        timeoutMs: DEFAULT_INDEX_LOCK_TIMEOUT_MS,
        retryMs: DEFAULT_INDEX_LOCK_RETRY_MS,
        staleMs: DEFAULT_INDEX_LOCK_STALE_MS,
        ownerLabel: 'reviews-index'
    }, callback);
    return result;
}

export function withReviewTransactionReadBarrier<T>(
    reviewsDir: string,
    callback: () => T,
    options: { readOnly?: boolean } = {}
): T {
    if (currentProcessOwnsReviewTransactionLock(reviewsDir)) {
        return callback();
    }
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    if (options.readOnly && !fs.existsSync(lockPath)) {
        return callback();
    }
    let handle: LockHandle;
    try {
        handle = acquireFilesystemLock(lockPath, {
            timeoutMs: DEFAULT_INDEX_LOCK_TIMEOUT_MS,
            retryMs: DEFAULT_INDEX_LOCK_RETRY_MS,
            staleMs: DEFAULT_INDEX_LOCK_STALE_MS,
            ownerLabel: 'reviews-index-read-barrier'
        }).handle;
    } catch (error: unknown) {
        // The publication this read waited for has ended, and the lock is only needed to wait for one.
        if (options.readOnly && isLockFolderWriteDenied(error)) return callback();
        throw error;
    }
    try {
        return callback();
    } finally {
        releaseFilesystemLock(handle);
    }
}
