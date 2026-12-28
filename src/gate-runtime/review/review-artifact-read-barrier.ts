import { AsyncLocalStorage } from 'node:async_hooks';
import * as path from 'node:path';
import { isInvocationReadObservationActive, registerInvocationDependency } from '../../core/invocation-read-observation';
import { isPromiseLike, normalizeSnapshotKey } from '../timeline/snapshot-file-identity';
import {
    acquireFilesystemLock,
    filesystemLockRequiresExplicitForeignHostRecovery,
    inspectFilesystemLock,
    isForeignHostFilesystemLockRecoveryAllowed,
    releaseFilesystemLock,
    type LockHandle
} from '../timeline/task-events-locking';
import { isLockFolderWriteDenied } from '../timeline/lock-folder-permission';
import { formatLockDiagnostic } from '../timeline/task-events-locking-inspection';
import { sleepMsSync, toPositiveInteger } from '../timeline/task-events-locking-support';
import {
    captureReviewArtifactGeneration,
    findReviewArtifactReadBarrier,
    invocationReviewArtifactGenerations,
    registerReviewArtifactReadBarrierKeys,
    type ReviewArtifactGenerationCapture,
    reviewArtifactGenerationMatches,
    reviewArtifactReadBarrierKeys,
    type ReviewArtifactReadBarrierState,
    unregisterReviewArtifactReadBarrier
} from './review-artifact-generation';
import {
    buildReviewArtifactLockAcquisition,
    DEFAULT_REVIEW_ARTIFACT_LOCK_RETRY_MS,
    DEFAULT_REVIEW_ARTIFACT_LOCK_STALE_MS,
    DEFAULT_REVIEW_ARTIFACT_LOCK_TIMEOUT_MS,
    type ReviewArtifactLockOptions
} from './review-artifact-lock-options';
import {
    hasReviewArtifactReadSnapshotForRoot,
    hasReviewArtifactReadSnapshotRoute,
    resolveReviewArtifactCanonicalCandidatePath,
    withReviewArtifactReadSnapshot
} from './review-artifact-read-snapshot';
import {
    currentProcessOwnsReviewTransactionLock,
    resolveCanonicalReviewsDirectoryPath,
    resolveReviewTransactionLockPath
} from './reviews-index';

interface ReviewArtifactReadBarrierParticipantAuthority {
    active: boolean;
    barrier: ReviewArtifactReadBarrierState;
    roots: ReadonlySet<string>;
}

const reviewArtifactReadBarrierParticipantAuthorities = new AsyncLocalStorage<
    ReadonlySet<ReviewArtifactReadBarrierParticipantAuthority>
>();

export interface InProcessReviewArtifactTransactionContext {
    lockKey: string;
    settled: boolean;
    succeeded: boolean;
}

export const reviewArtifactTransactionContext = new AsyncLocalStorage<InProcessReviewArtifactTransactionContext>();

export function isReviewArtifactReadBarrierParticipant(filePath: string): boolean {
    const authorities = reviewArtifactReadBarrierParticipantAuthorities.getStore();
    if (!authorities) {
        return false;
    }
    const candidateParentPaths = [...new Set([
        normalizeSnapshotKey(path.dirname(path.resolve(filePath))),
        normalizeSnapshotKey(path.dirname(resolveReviewArtifactCanonicalCandidatePath(filePath)))
    ])];
    const lexicalParentPath = normalizeSnapshotKey(path.dirname(path.resolve(filePath)));
    for (const authority of authorities) {
        if (authority.active && authority.barrier.activeParticipants > 0) {
            for (const rootPath of authority.roots) {
                if (candidateParentPaths.includes(rootPath)) {
                    return true;
                }
            }
            if (hasReviewArtifactReadSnapshotRoute(lexicalParentPath, authority.roots)) {
                return true;
            }
        }
    }
    return false;
}

function releaseReviewArtifactReadBarrierParticipant(barrier: ReviewArtifactReadBarrierState): void {
    barrier.activeParticipants -= 1;
    if (barrier.activeParticipants <= 0) {
        unregisterReviewArtifactReadBarrier(barrier);
    }
}

function runReviewArtifactReadBarrierParticipant<T>(
    reviewsDir: string,
    callback: () => T,
    barrier: ReviewArtifactReadBarrierState,
    callerOptions: ReviewArtifactLockOptions
): T {
    // Nested readers inherit the promise of the read-only command that opened the barrier.
    const options = barrier.readOnly ? { ...callerOptions, readOnly: true } : callerOptions;
    invocationReviewArtifactGenerations(reviewsDir).add(barrier);
    registerInvocationDependency(barrier, () => {
        if (barrier.invalidated) throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
        assertReviewArtifactGenerationUnchanged(reviewsDir, barrier.expectedGeneration, options);
    });
    barrier.activeParticipants += 1;
    const authority: ReviewArtifactReadBarrierParticipantAuthority = {
        active: true,
        barrier,
        roots: new Set(reviewArtifactReadBarrierKeys(reviewsDir))
    };
    const releaseParticipant = (): void => {
        if (!authority.active) {
            return;
        }
        authority.active = false;
        releaseReviewArtifactReadBarrierParticipant(barrier);
    };
    const transactionContext = getCurrentReviewArtifactTransactionContext(reviewsDir);
    let result: T;
    try {
        const authorities = new Set(reviewArtifactReadBarrierParticipantAuthorities.getStore() || []);
        authorities.add(authority);
        result = reviewArtifactReadBarrierParticipantAuthorities.run(
            authorities,
            () => withReviewArtifactReadSnapshot(reviewsDir, callback, options)
        );
    } catch (error: unknown) {
        releaseParticipant();
        throw error;
    }
    let promiseLike: boolean;
    try {
        promiseLike = isPromiseLike(result);
    } catch (error: unknown) {
        releaseParticipant();
        throw error;
    }
    if (promiseLike) {
        return Promise.resolve(result).then((value) => {
            assertReviewArtifactReadBarrierParticipantGeneration(
                reviewsDir,
                barrier,
                transactionContext,
                options
            );
            return value;
        }).finally(releaseParticipant) as T;
    }
    try {
        assertReviewArtifactReadBarrierParticipantGeneration(
            reviewsDir,
            barrier,
            transactionContext,
            options
        );
        return result;
    } finally {
        releaseParticipant();
    }
}

function getCurrentReviewArtifactTransactionContext(
    reviewsDir: string
): InProcessReviewArtifactTransactionContext | null {
    const context = reviewArtifactTransactionContext.getStore() ?? null;
    const lockKey = normalizeSnapshotKey(resolveReviewTransactionLockPath(reviewsDir));
    return context?.lockKey === lockKey ? context : null;
}

function assertReviewArtifactReadBarrierParticipantGeneration(
    reviewsDir: string,
    barrier: ReviewArtifactReadBarrierState,
    transactionContext: InProcessReviewArtifactTransactionContext | null,
    options: ReviewArtifactLockOptions
): void {
    if (barrier.invalidated) {
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
    if (currentProcessOwnsReviewTransactionLock(reviewsDir)) {
        if (transactionContext) {
            return;
        }
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
    if (transactionContext && (!transactionContext.settled || !transactionContext.succeeded)) {
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
    // Invocation consumers verify their retained generation at observation exit.
    // Transactions still check the live generation under their write lock, even
    // when an earlier participant has already released its barrier.
    if (!isInvocationReadObservationActive()) {
        assertReviewArtifactGenerationUnchanged(reviewsDir, barrier.expectedGeneration, options);
    }
}

/** Capture a settled generation without a lock. The capture at the end of the read still detects a later publication. */
function captureReviewArtifactGenerationReadOnly(
    reviewsDir: string,
    lockPath: string,
    options: ReviewArtifactLockOptions
): ReviewArtifactGenerationCapture {
    const timeoutMs = toPositiveInteger(options.lockTimeoutMs, DEFAULT_REVIEW_ARTIFACT_LOCK_TIMEOUT_MS);
    const retryMs = toPositiveInteger(options.lockRetryMs, DEFAULT_REVIEW_ARTIFACT_LOCK_RETRY_MS);
    const lockOptions = {
        staleMs: options.lockStaleMs ?? DEFAULT_REVIEW_ARTIFACT_LOCK_STALE_MS,
        allowForeignHostStaleRecovery: options.allowForeignHostStaleRecovery
    };
    // A lock that a writer would reclaim no longer protects a publication. It stays in place for that writer.
    const findLiveLock = () => {
        const inspection = inspectFilesystemLock(lockPath, lockOptions);
        const reclaimable = inspection.staleReason !== null && (!filesystemLockRequiresExplicitForeignHostRecovery(inspection)
            || isForeignHostFilesystemLockRecoveryAllowed(lockOptions));
        return inspection.exists && !reclaimable ? inspection : null;
    };
    const startedAt = Date.now();
    while (true) {
        let liveLock = findLiveLock();
        if (!liveLock) {
            const capture = captureReviewArtifactGeneration(reviewsDir);
            liveLock = findLiveLock();
            if (!liveLock) return capture;
        }
        const waitedMs = Date.now() - startedAt;
        if (waitedMs >= timeoutMs || liveLock.metadata.pid === process.pid || liveLock.ownerHostMatchesCurrent === false) {
            throw new Error(formatLockDiagnostic(lockPath, liveLock, timeoutMs, waitedMs) + '; wait_strategy=read_only');
        }
        sleepMsSync(retryMs);
    }
}

function captureReviewArtifactGenerationUnderLock(
    reviewsDir: string,
    options: ReviewArtifactLockOptions
): ReviewArtifactGenerationCapture {
    const lockPath = resolveReviewTransactionLockPath(reviewsDir);
    if (options.readOnly) return captureReviewArtifactGenerationReadOnly(reviewsDir, lockPath, options);
    let handle: LockHandle;
    try {
        handle = acquireFilesystemLock(
            lockPath,
            buildReviewArtifactLockAcquisition(options, 'review-artifact-read-generation')
        ).handle;
    } catch (error: unknown) {
        if (isLockFolderWriteDenied(error)) return captureReviewArtifactGenerationReadOnly(reviewsDir, lockPath, options);
        throw error;
    }
    try {
        return captureReviewArtifactGeneration(reviewsDir);
    } finally {
        releaseFilesystemLock(handle);
    }
}

function assertReviewArtifactGenerationUnchanged(
    reviewsDir: string,
    capture: ReviewArtifactGenerationCapture,
    options: ReviewArtifactLockOptions
): void {
    const current = captureReviewArtifactGenerationUnderLock(reviewsDir, options);
    if (!reviewArtifactGenerationMatches(capture, current)) {
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
}

export function withReviewArtifactReadBarrier<T>(
    reviewsDir: string,
    callback: () => T,
    options: ReviewArtifactLockOptions = {}
): T {
    const snapshotKey = normalizeSnapshotKey(
        resolveCanonicalReviewsDirectoryPath(reviewsDir)
    );
    const ownsTransactionLock = currentProcessOwnsReviewTransactionLock(reviewsDir);
    const transactionContext = getCurrentReviewArtifactTransactionContext(reviewsDir);
    if (ownsTransactionLock && !transactionContext) {
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
    const activeBarrier = findReviewArtifactReadBarrier(reviewsDir);
    if (activeBarrier) {
        return runReviewArtifactReadBarrierParticipant(reviewsDir, callback, activeBarrier, options);
    }
    if (ownsTransactionLock) {
        return withReviewArtifactReadSnapshot(reviewsDir, callback, options);
    }
    if (hasReviewArtifactReadSnapshotForRoot(snapshotKey)) {
        return withReviewArtifactReadSnapshot(reviewsDir, callback, options);
    }
    // Separate nested/sequential read scopes in one invocation consume the same
    // captured generation. The participant registers its final validator once.
    const barrierState = invocationReviewArtifactGenerations(reviewsDir).values().next().value ?? {
        expectedGeneration: captureReviewArtifactGenerationUnderLock(reviewsDir, options),
        registeredKeys: new Set<string>(),
        activeParticipants: 0,
        invalidated: false,
        readOnly: options.readOnly === true
    };
    if (barrierState.invalidated) {
        throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
    }
    registerReviewArtifactReadBarrierKeys(barrierState, reviewsDir);
    return runReviewArtifactReadBarrierParticipant(reviewsDir, callback, barrierState, options);
}
