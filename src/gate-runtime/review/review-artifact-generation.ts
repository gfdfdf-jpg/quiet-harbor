import * as fs from 'node:fs';
import * as path from 'node:path';
import { lstatFileIdentitySync } from '../../core/file-stat';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead } from '../../core/invocation-read-observation';
import { isMissingPathError, normalizeSnapshotKey, sameSnapshotFileIdentity } from '../timeline/snapshot-file-identity';
import { resolveCanonicalReviewsDirectoryPath, resolveIndexPath } from './reviews-index';

export interface ReviewArtifactGenerationCapture {
    reviewsDirectoryIdentity: fs.Stats | null;
    indexIdentity: fs.Stats | null;
}

export interface ReviewArtifactReadBarrierState {
    expectedGeneration: ReviewArtifactGenerationCapture;
    registeredKeys: Set<string>;
    activeParticipants: number;
    invalidated: boolean;
    readOnly: boolean;
}

const inProcessReviewArtifactReadBarriers = new Map<string, ReviewArtifactReadBarrierState>();
const INVOCATION_REVIEW_GENERATIONS = createInvocationReadMemoKey<Map<string, Set<ReviewArtifactReadBarrierState>>>(
    'review-artifact-generations'
);

function captureOptionalReviewArtifactIdentity(targetPath: string): fs.Stats | null {
    try {
        return lstatFileIdentitySync(targetPath);
    } catch {
        return null;
    }
}

function resolveLiveReviewArtifactGenerationDirectory(reviewsDir: string): string {
    const missing: string[] = [];
    let candidate = path.resolve(reviewsDir);
    while (true) {
        try { return path.join(fs.realpathSync.native(candidate), ...missing); }
        catch (error: unknown) {
            if (!isMissingPathError(error)) throw error;
            const parent = path.dirname(candidate);
            if (parent === candidate) throw error;
            missing.unshift(path.basename(candidate));
            candidate = parent;
        }
    }
}

export function captureReviewArtifactGeneration(reviewsDir: string, livePath = false): ReviewArtifactGenerationCapture {
    const canonicalReviewsDir = livePath
        ? resolveLiveReviewArtifactGenerationDirectory(reviewsDir)
        : resolveCanonicalReviewsDirectoryPath(reviewsDir);
    return {
        reviewsDirectoryIdentity: captureOptionalReviewArtifactIdentity(canonicalReviewsDir),
        indexIdentity: captureOptionalReviewArtifactIdentity(resolveIndexPath(canonicalReviewsDir))
    };
}

export function reviewArtifactGenerationMatches(
    capture: ReviewArtifactGenerationCapture,
    current: ReviewArtifactGenerationCapture
): boolean {
    const directoryUnchanged = capture.reviewsDirectoryIdentity === null
        ? current.reviewsDirectoryIdentity === null
        : current.reviewsDirectoryIdentity !== null
            && sameSnapshotFileIdentity(capture.reviewsDirectoryIdentity, current.reviewsDirectoryIdentity);
    const indexUnchanged = capture.indexIdentity === null
        ? current.indexIdentity === null
        : current.indexIdentity !== null
            && sameSnapshotFileIdentity(capture.indexIdentity, current.indexIdentity);
    return directoryUnchanged && indexUnchanged;
}

export function prepareActiveReviewArtifactReadBarrierMutation(
    reviewsDir: string
): ReviewArtifactReadBarrierState | null {
    const barrier = findReviewArtifactReadBarrier(reviewsDir);
    const retained = invocationReviewArtifactGenerations(reviewsDir);
    const generations = new Set([...retained, ...(barrier ? [barrier] : [])]);
    if (generations.size > 0) {
        // Read-only invocation path observations cannot authorize a write after
        // an alias has moved. Resolve the write target again while holding its lock.
        const current = captureReviewArtifactGeneration(reviewsDir, true);
        for (const generation of generations) {
            if (generation.invalidated || !reviewArtifactGenerationMatches(generation.expectedGeneration, current)) {
                throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
            }
        }
    }
    if (barrier) {
        registerReviewArtifactReadBarrierKeys(barrier, reviewsDir);
    }
    // Only an active barrier may advance on an owned write. A released
    // invocation generation remains bound to its original observation.
    return barrier;
}

export function reviewArtifactReadBarrierKeys(reviewsDir: string): string[] {
    return [...new Set([
        normalizeSnapshotKey(path.resolve(reviewsDir)),
        normalizeSnapshotKey(resolveCanonicalReviewsDirectoryPath(reviewsDir))
    ])];
}

export function findReviewArtifactReadBarrier(reviewsDir: string): ReviewArtifactReadBarrierState | null {
    for (const key of reviewArtifactReadBarrierKeys(reviewsDir)) {
        const barrier = inProcessReviewArtifactReadBarriers.get(key);
        if (barrier) {
            return barrier;
        }
    }
    return null;
}

export function invocationReviewArtifactGenerations(reviewsDir: string): Set<ReviewArtifactReadBarrierState> {
    if (!isInvocationReadObservationActive()) return new Set();
    const registry = memoizeInvocationRead(INVOCATION_REVIEW_GENERATIONS, '',
        () => new Map<string, Set<ReviewArtifactReadBarrierState>>()).value;
    const key = normalizeSnapshotKey(resolveCanonicalReviewsDirectoryPath(reviewsDir));
    let generations = registry.get(key);
    if (!generations) {
        generations = new Set();
        registry.set(key, generations);
    }
    return generations;
}

export function registerReviewArtifactReadBarrierKeys(
    barrier: ReviewArtifactReadBarrierState,
    reviewsDir: string
): void {
    const keys = reviewArtifactReadBarrierKeys(reviewsDir);
    for (const key of keys) {
        const existing = inProcessReviewArtifactReadBarriers.get(key);
        if (existing && existing !== barrier) {
            throw new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
        }
    }
    for (const key of keys) {
        inProcessReviewArtifactReadBarriers.set(key, barrier);
        barrier.registeredKeys.add(key);
    }
}

export function unregisterReviewArtifactReadBarrier(barrier: ReviewArtifactReadBarrierState): void {
    for (const key of barrier.registeredKeys) {
        if (inProcessReviewArtifactReadBarriers.get(key) === barrier) {
            inProcessReviewArtifactReadBarriers.delete(key);
        }
    }
}
