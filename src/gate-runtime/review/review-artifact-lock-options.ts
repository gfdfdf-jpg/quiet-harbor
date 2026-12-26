import type { LockOptions } from '../timeline/task-events-locking-types';

export const DEFAULT_REVIEW_ARTIFACT_LOCK_TIMEOUT_MS = 5000;
export const DEFAULT_REVIEW_ARTIFACT_LOCK_RETRY_MS = 25;
export const DEFAULT_REVIEW_ARTIFACT_LOCK_STALE_MS = 30 * 1000;

export interface ReviewArtifactLockOptions {
    lockTimeoutMs?: unknown;
    lockRetryMs?: unknown;
    lockStaleMs?: unknown;
    allowForeignHostStaleRecovery?: unknown;
    requireIndexUpdate?: unknown;
    excludeCompletionFinalizationLocks?: unknown;
    runtimeWritesMode?: unknown;
    lowNoiseRuntimeWrites?: unknown;
    snapshotMaxArtifacts?: unknown;
    snapshotMaxBytes?: unknown;
    /** Read barrier only: wait for a live publication without creating a lock or directory. */
    readOnly?: boolean;
}

export function buildReviewArtifactLockAcquisition(options: ReviewArtifactLockOptions, ownerLabel?: string): LockOptions {
    return {
        timeoutMs: options.lockTimeoutMs ?? DEFAULT_REVIEW_ARTIFACT_LOCK_TIMEOUT_MS,
        retryMs: options.lockRetryMs ?? DEFAULT_REVIEW_ARTIFACT_LOCK_RETRY_MS,
        staleMs: options.lockStaleMs ?? DEFAULT_REVIEW_ARTIFACT_LOCK_STALE_MS,
        allowForeignHostStaleRecovery: options.allowForeignHostStaleRecovery,
        ownerLabel
    };
}
