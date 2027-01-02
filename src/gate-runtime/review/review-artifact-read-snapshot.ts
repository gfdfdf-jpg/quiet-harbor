import * as fs from 'node:fs';
import * as path from 'node:path';
import { registerInvocationDependency } from '../../core/invocation-read-observation';
import { readObservedNativeRealpath } from '../../core/paths';
import { isMissingPathError, isPathInside, isPromiseLike, normalizeSnapshotKey } from '../timeline/snapshot-file-identity';
import type { ReviewArtifactLockOptions } from './review-artifact-lock-options';

const DEFAULT_REVIEW_ARTIFACT_SNAPSHOT_MAX_ARTIFACTS = 4096;
const DEFAULT_REVIEW_ARTIFACT_SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;

export interface ReviewArtifactReadSnapshotState {
    depth: number;
    rootPath: string;
    realRootPath: string;
    routes: Map<string, ReviewArtifactReadSnapshotRoute>;
    reads: Map<string, CachedReviewArtifactRead>;
    retainedBytes: number;
    maxArtifacts: number;
    maxBytes: number;
    budgetError: ReviewArtifactReadBudgetError | null;
}

interface ReviewArtifactReadSnapshotRoute {
    canonicalRootKey: string;
    canonicalRootPath: string;
    invalid: boolean;
    lexicalRootPath: string;
}

const inProcessReviewArtifactReadSnapshots = new Map<string, ReviewArtifactReadSnapshotState>();

export interface CachedReviewArtifactRead {
    content: Buffer | null;
    exists: boolean;
    identity?: fs.Stats;
    sha256: string | null;
    valid: boolean;
}

export class ReviewArtifactReadBudgetError extends Error {
    readonly code: 'ARTIFACT_COUNT_EXCEEDED' | 'BYTE_LIMIT_EXCEEDED';

    constructor(code: ReviewArtifactReadBudgetError['code'], message: string) {
        super(message);
        this.name = 'ReviewArtifactReadBudgetError';
        this.code = code;
    }
}

export function resolveReviewArtifactCanonicalCandidatePath(
    filePath: string, realpath: (file: string) => string = fs.realpathSync.native
): string {
    const resolvedPath = path.resolve(filePath);
    const missingSegments: string[] = [];
    let existingAncestor = resolvedPath;
    while (true) {
        try {
            return path.resolve(realpath(existingAncestor), ...missingSegments);
        } catch (error: unknown) {
            if (!isMissingPathError(error)) {
                return resolvedPath;
            }
            const parentPath = path.dirname(existingAncestor);
            if (parentPath === existingAncestor) {
                return resolvedPath;
            }
            missingSegments.unshift(path.basename(existingAncestor));
            existingAncestor = parentPath;
        }
    }
}

function positiveReviewArtifactSnapshotLimit(value: unknown, fallback: number): number {
    const parsed = Number(value ?? fallback);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createReviewArtifactReadSnapshotRelease(
    snapshotKey: string,
    snapshot: ReviewArtifactReadSnapshotState
): () => void {
    let released = false;
    return () => {
        if (released) {
            return;
        }
        released = true;
        snapshot.depth -= 1;
        if (snapshot.depth <= 0 && inProcessReviewArtifactReadSnapshots.get(snapshotKey) === snapshot) {
            inProcessReviewArtifactReadSnapshots.delete(snapshotKey);
        }
    };
}

function registerReviewArtifactReadSnapshotRoute(
    snapshot: ReviewArtifactReadSnapshotState,
    lexicalRootPath: string,
    canonicalRootPath: string
): void {
    const lexicalRootKey = normalizeSnapshotKey(lexicalRootPath);
    const canonicalRootKey = normalizeSnapshotKey(canonicalRootPath);
    let invalid = false;
    for (const activeSnapshot of inProcessReviewArtifactReadSnapshots.values()) {
        const activeRoute = activeSnapshot.routes.get(lexicalRootKey);
        if (!activeRoute) {
            continue;
        }
        if (activeRoute.invalid || activeRoute.canonicalRootKey !== canonicalRootKey) {
            activeRoute.invalid = true;
            invalid = true;
        }
    }
    const existingRoute = snapshot.routes.get(lexicalRootKey);
    if (existingRoute) {
        existingRoute.invalid = existingRoute.invalid
            || invalid
            || existingRoute.canonicalRootKey !== canonicalRootKey;
        registerInvocationDependency(existingRoute, () => {
            refreshReviewArtifactReadSnapshotRoute(lexicalRootKey, existingRoute);
            if (existingRoute.invalid) throw new Error('Review artifact read snapshot was invalidated by a changed root.');
        });
        registerInvocationDependency(snapshot, () => { if (snapshot.budgetError) throw snapshot.budgetError; });
        return;
    }
    snapshot.routes.set(lexicalRootKey, {
        canonicalRootKey,
        canonicalRootPath,
        invalid,
        lexicalRootPath: path.resolve(lexicalRootPath)
    });
    const route = snapshot.routes.get(lexicalRootKey)!;
    registerInvocationDependency(route, () => {
        refreshReviewArtifactReadSnapshotRoute(lexicalRootKey, route);
        if (route.invalid) throw new Error('Review artifact read snapshot was invalidated by a changed root.');
    });
    registerInvocationDependency(snapshot, () => { if (snapshot.budgetError) throw snapshot.budgetError; });
}

export function withReviewArtifactReadSnapshot<T>(
    reviewsDir: string,
    callback: () => T,
    options: ReviewArtifactLockOptions = {}
): T {
    const rootPath = path.resolve(reviewsDir);
    const realRootPath = resolveReviewArtifactCanonicalCandidatePath(rootPath, readObservedNativeRealpath);
    const snapshotKey = normalizeSnapshotKey(realRootPath);
    const existing = inProcessReviewArtifactReadSnapshots.get(snapshotKey);
    if (existing) {
        existing.depth += 1;
        registerReviewArtifactReadSnapshotRoute(existing, rootPath, realRootPath);
        const release = createReviewArtifactReadSnapshotRelease(snapshotKey, existing);
        try {
            return settleReviewArtifactReadSnapshot(callback(), existing, release);
        } catch (error: unknown) {
            release();
            throw error;
        }
    }

    const snapshot = {
        depth: 1,
        rootPath,
        realRootPath,
        routes: new Map<string, ReviewArtifactReadSnapshotRoute>(),
        reads: new Map<string, CachedReviewArtifactRead>(),
        retainedBytes: 0,
        maxArtifacts: positiveReviewArtifactSnapshotLimit(
            options.snapshotMaxArtifacts,
            DEFAULT_REVIEW_ARTIFACT_SNAPSHOT_MAX_ARTIFACTS
        ),
        maxBytes: positiveReviewArtifactSnapshotLimit(
            options.snapshotMaxBytes,
            DEFAULT_REVIEW_ARTIFACT_SNAPSHOT_MAX_BYTES
        ),
        budgetError: null
    };
    inProcessReviewArtifactReadSnapshots.set(snapshotKey, snapshot);
    registerReviewArtifactReadSnapshotRoute(snapshot, rootPath, realRootPath);
    const release = createReviewArtifactReadSnapshotRelease(snapshotKey, snapshot);
    try {
        return settleReviewArtifactReadSnapshot(callback(), snapshot, release);
    } catch (error: unknown) {
        release();
        throw error;
    }
}

function settleReviewArtifactReadSnapshot<T>(
    result: T,
    snapshot: ReviewArtifactReadSnapshotState,
    release: () => void
): T {
    if (isPromiseLike(result)) {
        return Promise.resolve(result).then((value) => {
            if (snapshot.budgetError) {
                throw snapshot.budgetError;
            }
            return value;
        }).finally(release) as T;
    }
    try {
        if (snapshot.budgetError) {
            throw snapshot.budgetError;
        }
        return result;
    } finally {
        release();
    }
}

interface ReviewArtifactReadSnapshotMatch {
    cacheKey: string;
    routeInvalid: boolean;
    snapshot: ReviewArtifactReadSnapshotState;
}

function reviewArtifactPathDepth(filePath: string): number {
    return path.resolve(filePath).split(path.sep).filter(Boolean).length;
}

function resolveLexicalRootForCanonicalMatch(
    lexicalCandidatePath: string
): string {
    return path.dirname(path.resolve(lexicalCandidatePath));
}

function invalidateReviewArtifactReadSnapshotRoute(lexicalRootKey: string): void {
    for (const snapshot of inProcessReviewArtifactReadSnapshots.values()) {
        const route = snapshot.routes.get(lexicalRootKey);
        if (route) {
            route.invalid = true;
        }
    }
}

function refreshReviewArtifactReadSnapshotRoute(
    lexicalRootKey: string,
    route: ReviewArtifactReadSnapshotRoute,
    realpath?: (file: string) => string
): void {
    if (route.invalid) {
        return;
    }
    const currentCanonicalRootKey = normalizeSnapshotKey(
        resolveReviewArtifactCanonicalCandidatePath(route.lexicalRootPath, realpath)
    );
    if (currentCanonicalRootKey !== route.canonicalRootKey) {
        route.invalid = true;
        invalidateReviewArtifactReadSnapshotRoute(lexicalRootKey);
    }
}

export function findReviewArtifactReadSnapshot(filePath: string): ReviewArtifactReadSnapshotMatch | null {
    const resolvedPath = path.resolve(filePath);
    const canonicalPath = resolveReviewArtifactCanonicalCandidatePath(resolvedPath, readObservedNativeRealpath);
    const lexicalCandidatePath = normalizeSnapshotKey(resolvedPath);
    const canonicalCandidatePath = normalizeSnapshotKey(canonicalPath);
    let bestCanonicalMatch: ReviewArtifactReadSnapshotState | null = null;
    let bestCanonicalRootPath: string | null = null;
    let bestCanonicalDepth = -1;
    let bestLexicalMatch: ReviewArtifactReadSnapshotMatch | null = null;
    let bestLexicalDepth = -1;
    let bestInvalidRouteMatch: ReviewArtifactReadSnapshotMatch | null = null;
    let bestInvalidRouteDepth = -1;
    for (const snapshot of inProcessReviewArtifactReadSnapshots.values()) {
        for (const [lexicalRootKey, route] of snapshot.routes) {
            if (!isPathInside(lexicalCandidatePath, lexicalRootKey)) {
                continue;
            }
            refreshReviewArtifactReadSnapshotRoute(lexicalRootKey, route, readObservedNativeRealpath);
            const relativePath = path.relative(route.lexicalRootPath, resolvedPath);
            const routeCacheKey = normalizeSnapshotKey(
                path.resolve(route.canonicalRootPath, relativePath)
            );
            const routeDepth = reviewArtifactPathDepth(lexicalRootKey);
            if (route.invalid) {
                if (routeDepth > bestInvalidRouteDepth) {
                    bestInvalidRouteMatch = {
                        cacheKey: routeCacheKey,
                        routeInvalid: true,
                        snapshot
                    };
                    bestInvalidRouteDepth = routeDepth;
                }
            } else if (routeDepth > bestLexicalDepth) {
                bestLexicalMatch = {
                    cacheKey: routeCacheKey,
                    routeInvalid: false,
                    snapshot
                };
                bestLexicalDepth = routeDepth;
            }
        }
        const canonicalRootPath = normalizeSnapshotKey(snapshot.realRootPath);
        if (isPathInside(canonicalCandidatePath, canonicalRootPath)) {
            const canonicalDepth = reviewArtifactPathDepth(canonicalRootPath);
            if (canonicalDepth > bestCanonicalDepth) {
                bestCanonicalMatch = snapshot;
                bestCanonicalRootPath = snapshot.realRootPath;
                bestCanonicalDepth = canonicalDepth;
            }
        }
    }
    if (bestInvalidRouteMatch) {
        return bestInvalidRouteMatch;
    }
    if (!bestCanonicalMatch || !bestCanonicalRootPath) {
        return bestLexicalMatch;
    }
    const lexicalRootPath = resolveLexicalRootForCanonicalMatch(resolvedPath);
    const canonicalLexicalRootPath = resolveReviewArtifactCanonicalCandidatePath(lexicalRootPath, readObservedNativeRealpath);
    registerReviewArtifactReadSnapshotRoute(
        bestCanonicalMatch,
        lexicalRootPath,
        canonicalLexicalRootPath
    );
    const registeredRoute = bestCanonicalMatch.routes.get(
        normalizeSnapshotKey(lexicalRootPath)
    );
    return {
        cacheKey: normalizeSnapshotKey(canonicalPath),
        routeInvalid: registeredRoute?.invalid === true,
        snapshot: bestCanonicalMatch
    };
}

export function hasReviewArtifactReadSnapshotForRoot(snapshotKey: string): boolean {
    for (const snapshot of inProcessReviewArtifactReadSnapshots.values()) {
        if (normalizeSnapshotKey(snapshot.realRootPath) === snapshotKey) {
            return true;
        }
    }
    return false;
}

/** Whether one of the roots has a snapshot that routes the lexical directory to one of those roots. */
export function hasReviewArtifactReadSnapshotRoute(lexicalRootKey: string, roots: ReadonlySet<string>): boolean {
    for (const snapshot of inProcessReviewArtifactReadSnapshots.values()) {
        const snapshotRootKey = normalizeSnapshotKey(snapshot.realRootPath);
        const route = snapshot.routes.get(lexicalRootKey);
        if (roots.has(snapshotRootKey) && route && roots.has(route.canonicalRootKey)) {
            return true;
        }
    }
    return false;
}
