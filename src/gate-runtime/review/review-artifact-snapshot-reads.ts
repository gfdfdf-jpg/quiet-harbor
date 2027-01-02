import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { completePathFileIdentitySync, lstatFileIdentitySync } from '../../core/file-stat';
import { invocationExpectedStatMatches, readInvocationFileContent, readInvocationFileContentWithObservation } from '../../core/invocation-file-observation';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead, registerInvocationDependency } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { fileSha256 } from '../hash';
import { isMissingPathError, isPathInside, normalizeSnapshotKey, sameSnapshotFileIdentity } from '../timeline/snapshot-file-identity';
import { findReviewArtifactReadBarrier } from './review-artifact-generation';
import { cloneFrozenReviewArtifactJson, parseFrozenReviewArtifactJson } from './review-artifact-json-projection';
import {
    type CachedReviewArtifactRead,
    findReviewArtifactReadSnapshot,
    ReviewArtifactReadBudgetError,
    type ReviewArtifactReadSnapshotState,
    resolveReviewArtifactCanonicalCandidatePath
} from './review-artifact-read-snapshot';

export interface ReviewArtifactFileReadSnapshot {
    active: boolean;
    content: Buffer | null;
    exists: boolean;
    sha256: string | null;
    valid: boolean;
}

export interface ReviewArtifactJsonReadSnapshot {
    active: boolean;
    sha256: string | null;
    valid: boolean;
    value: unknown;
}

export interface ReviewArtifactTextReadSnapshot {
    active: boolean;
    sha256: string | null;
    valid: boolean;
    value: string | null;
}

function invalidReviewArtifactRead(active: boolean, exists = false): ReviewArtifactFileReadSnapshot {
    return { active, content: null, exists, sha256: null, valid: false };
}

interface InvocationReviewArtifactObservation {
    filePath: string;
    canonicalPath: string;
    exists: boolean;
    identity: fs.Stats | null;
    initialErrorCode: string | null;
    cached: CachedReviewArtifactRead;
    initiallyValid: boolean;
    invalidated: boolean;
}

const INVOCATION_REVIEW_READS = createInvocationReadMemoKey<Map<string, Map<ReviewArtifactReadSnapshotState, InvocationReviewArtifactObservation>>>('review-artifact-paths');

function reviewObservationErrorCode(error: unknown): string {
    return error && typeof error === 'object' && 'code' in error ? String(error.code) : String(error);
}

function retainInvocationReviewArtifactRead(
    snapshot: ReviewArtifactReadSnapshotState, cached: CachedReviewArtifactRead, canonicalPath: string, filePath: string
): void {
    if (!isInvocationReadObservationActive()) return;
    const observations = memoizeInvocationRead(INVOCATION_REVIEW_READS, '', () => new Map<string, Map<ReviewArtifactReadSnapshotState, InvocationReviewArtifactObservation>>()).value;
    const key = normalizeSnapshotKey(filePath);
    let owners = observations.get(key);
    if (!owners) { owners = new Map(); observations.set(key, owners); }
    const previous = owners.get(snapshot);
    if (previous) {
        if (previous.canonicalPath !== canonicalPath || previous.initiallyValid !== cached.valid
            || previous.exists !== cached.exists || (previous.initiallyValid && previous.cached.sha256 !== cached.sha256)) {
            previous.invalidated = true;
        }
        return;
    }
    let identity = cached.identity || null;
    let initialErrorCode: string | null = null;
    if (!identity) {
        try { identity = lstatFileIdentitySync(filePath); }
        catch (error: unknown) { initialErrorCode = reviewObservationErrorCode(error); }
    }
    const observation: InvocationReviewArtifactObservation = {
        filePath, canonicalPath, exists: cached.exists, identity, initialErrorCode,
        cached, initiallyValid: cached.valid, invalidated: false
    };
    owners.set(snapshot, observation);
    const validate = (): void => {
        if (snapshot.budgetError) throw snapshot.budgetError;
        let changed = observation.invalidated || (observation.initiallyValid && !observation.cached.valid);
        try {
            const current = lstatFileIdentitySync(observation.filePath);
            changed ||= !observation.exists || !observation.identity
                || !sameSnapshotFileIdentity(observation.identity, current)
                || normalizeSnapshotKey(resolveReviewArtifactCanonicalCandidatePath(observation.filePath))
                    !== observation.canonicalPath;
        } catch (error: unknown) {
            changed ||= observation.identity !== null || reviewObservationErrorCode(error) !== observation.initialErrorCode;
        }
        changed ||= normalizeSnapshotKey(resolveReviewArtifactCanonicalCandidatePath(observation.filePath))
            !== observation.canonicalPath;
        if (changed) {
            observation.invalidated = true;
            throw new Error('Review artifact read snapshot was invalidated by a changed input: ' + observation.filePath);
        }
    };
    registerInvocationDependency(observation, validate);

}

function cacheInvalidReviewArtifactRead(
    snapshot: ReviewArtifactReadSnapshotState,
    cacheKey: string,
    exists: boolean,
    filePath: string
): ReviewArtifactFileReadSnapshot {
    const invalid = invalidReviewArtifactRead(true, exists);
    snapshot.reads.set(cacheKey, {
        content: null,
        exists,
        sha256: null,
        valid: false
    });
    retainInvocationReviewArtifactRead(snapshot, snapshot.reads.get(cacheKey)!, cacheKey, filePath);
    return invalid;
}

function invalidateCachedReviewArtifactRead(
    snapshot: ReviewArtifactReadSnapshotState,
    cached: CachedReviewArtifactRead,
    exists: boolean
): void {
    if (cached.content) {
        snapshot.retainedBytes -= cached.content.length;
    }
    cached.content = null;
    cached.exists = cached.exists || exists;
    cached.sha256 = null;
    cached.valid = false;
    const barrier = findReviewArtifactReadBarrier(snapshot.realRootPath);
    if (barrier) {
        barrier.invalidated = true;
    }
}

function reviewArtifactReadPathExists(error: unknown): boolean {
    return !isMissingPathError(error);
}

function failReviewArtifactReadBudget(
    snapshot: ReviewArtifactReadSnapshotState,
    code: ReviewArtifactReadBudgetError['code'],
    message: string
): never {
    const error = snapshot.budgetError || new ReviewArtifactReadBudgetError(code, message);
    snapshot.budgetError = error;
    throw error;
}

function assertReviewArtifactCountBudget(snapshot: ReviewArtifactReadSnapshotState): void {
    if (snapshot.reads.size >= snapshot.maxArtifacts) {
        failReviewArtifactReadBudget(
            snapshot,
            'ARTIFACT_COUNT_EXCEEDED',
            `Review artifact read snapshot exceeds the ${snapshot.maxArtifacts}-artifact limit.`
        );
    }
}

function assertReviewArtifactByteBudget(snapshot: ReviewArtifactReadSnapshotState, nextBytes: number): void {
    if (
        !Number.isSafeInteger(nextBytes)
        || nextBytes < 0
        || nextBytes > snapshot.maxBytes - snapshot.retainedBytes
    ) {
        failReviewArtifactReadBudget(
            snapshot,
            'BYTE_LIMIT_EXCEEDED',
            `Review artifact read snapshot exceeds the ${snapshot.maxBytes}-byte aggregate limit.`
        );
    }
}

function readReviewArtifactBytesBounded(filePath: string, identity: fs.Stats): Buffer | null {
    countNextStepWork('artifact_bytes:' + filePath);
    const observed = readInvocationFileContentWithObservation(filePath, identity.size);
    if (observed) {
        // Snapshot admission still checks live identity, containment, byte/count bounds and ACLs.
        // Share bytes with other readers only when they describe that exact admitted file.
        return invocationExpectedStatMatches(observed.alias, identity) ? observed.content.copyBytes() : null;
    }
    const handle = fs.openSync(filePath, 'r');
    try {
        const openedIdentity = fs.fstatSync(handle);
        if (!sameSnapshotFileIdentity(identity, openedIdentity)) {
            return null;
        }
        const content = Buffer.allocUnsafe(identity.size);
        let offset = 0;
        while (offset < content.length) {
            const bytesRead = fs.readSync(handle, content, offset, content.length - offset, offset);
            if (bytesRead === 0) {
                return null;
            }
            offset += bytesRead;
        }
        const afterReadIdentity = fs.fstatSync(handle);
        return sameSnapshotFileIdentity(openedIdentity, afterReadIdentity) ? content : null;
    } finally {
        fs.closeSync(handle);
    }
}

function readReviewArtifactCanonicalSnapshot(filePath: string): ReviewArtifactFileReadSnapshot {
    const resolvedPath = path.resolve(filePath);
    const match = findReviewArtifactReadSnapshot(resolvedPath);
    if (!match) {
        return invalidReviewArtifactRead(false);
    }
    const { cacheKey, routeInvalid, snapshot } = match;
    if (routeInvalid) {
        return invalidReviewArtifactRead(true, true);
    }
    const cached = snapshot.reads.get(cacheKey);
    if (cached) {
        if (cached.valid) {
            try {
                const currentIdentity = lstatFileIdentitySync(resolvedPath);
                if (!cached.identity || !sameSnapshotFileIdentity(cached.identity, currentIdentity)) {
                    invalidateCachedReviewArtifactRead(snapshot, cached, true);
                }
            } catch (error: unknown) {
                invalidateCachedReviewArtifactRead(snapshot, cached, reviewArtifactReadPathExists(error));
            }
        } else if (!cached.exists) {
            try {
                lstatFileIdentitySync(resolvedPath);
                cached.exists = true;
            } catch (error: unknown) {
                if (reviewArtifactReadPathExists(error)) {
                    cached.exists = true;
                }
            }
        }
        retainInvocationReviewArtifactRead(snapshot, cached, cacheKey, resolvedPath);
        return {
            active: true,
            content: cached.content,
            exists: cached.exists,
            sha256: cached.sha256,
            valid: cached.valid
        };
    }

    assertReviewArtifactCountBudget(snapshot);
    try {
        const beforeRead = fs.lstatSync(resolvedPath);
        if (!beforeRead.isFile() || beforeRead.isSymbolicLink()) {
            return cacheInvalidReviewArtifactRead(snapshot, cacheKey, true, resolvedPath);
        }
        const realPath = fs.realpathSync.native(resolvedPath);
        if (!isPathInside(realPath, snapshot.realRootPath)) {
            return cacheInvalidReviewArtifactRead(snapshot, cacheKey, true, resolvedPath);
        }
        assertReviewArtifactByteBudget(snapshot, beforeRead.size);
        const completeIdentity = completePathFileIdentitySync(resolvedPath, beforeRead);
        const content = readReviewArtifactBytesBounded(resolvedPath, completeIdentity);
        if (!content) {
            return cacheInvalidReviewArtifactRead(snapshot, cacheKey, true, resolvedPath);
        }
        const afterRead = lstatFileIdentitySync(resolvedPath);
        if (!sameSnapshotFileIdentity(completeIdentity, afterRead)) {
            return cacheInvalidReviewArtifactRead(snapshot, cacheKey, true, resolvedPath);
        }
        const sha256 = readInvocationFileContent(resolvedPath)?.sha256
            ?? createHash('sha256').update(content).digest('hex').toLowerCase();
        snapshot.reads.set(cacheKey, {
            content,
            exists: true,
            identity: afterRead,
            sha256,
            valid: true
        });
        snapshot.retainedBytes += content.length;
        retainInvocationReviewArtifactRead(snapshot, snapshot.reads.get(cacheKey)!, cacheKey, resolvedPath);
        return { active: true, content, exists: true, sha256, valid: true };
    } catch (error: unknown) {
        if (error instanceof ReviewArtifactReadBudgetError) {
            throw error;
        }
        return cacheInvalidReviewArtifactRead(snapshot, cacheKey, reviewArtifactReadPathExists(error), resolvedPath);
    }
}

export function readReviewArtifactFileSnapshot(filePath: string): ReviewArtifactFileReadSnapshot {
    const snapshot = readReviewArtifactCanonicalSnapshot(filePath);
    return {
        ...snapshot,
        content: snapshot.content ? Buffer.from(snapshot.content) : null
    };
}

export function readReviewArtifactTextFile(filePath: string): string {
    const snapshot = readReviewArtifactTextSnapshot(filePath);
    if (snapshot.active) {
        if (!snapshot.valid || snapshot.value === null) {
            throw new Error(`Review artifact text snapshot is unavailable: ${path.resolve(filePath)}`);
        }
        return snapshot.value;
    }
    return fs.readFileSync(filePath, 'utf8');
}

export function readReviewArtifactTextSnapshot(filePath: string): ReviewArtifactTextReadSnapshot {
    const fileSnapshot = readReviewArtifactCanonicalSnapshot(filePath);
    return {
        active: fileSnapshot.active,
        sha256: fileSnapshot.sha256,
        valid: fileSnapshot.valid && fileSnapshot.content !== null,
        value: fileSnapshot.valid && fileSnapshot.content !== null
            ? fileSnapshot.content.toString('utf8')
            : null
    };
}

export function readReviewArtifactFileSha256(filePath: string): string | null {
    const snapshot = readReviewArtifactCanonicalSnapshot(filePath);
    if (snapshot.active) {
        return snapshot.valid ? snapshot.sha256 : null;
    }
    return fileSha256(filePath);
}

export function readReviewArtifactJsonSnapshot(filePath: string): ReviewArtifactJsonReadSnapshot {
    const snapshot = readReviewArtifactParsedSnapshot(filePath);
    return { ...snapshot, value: snapshot.valid ? cloneFrozenReviewArtifactJson(snapshot.value) : null };
}

/** Internal navigation readers can share the immutable projection of already checked bytes. */
export function readObservedReviewArtifactJsonSnapshot(filePath: string): ReviewArtifactJsonReadSnapshot {
    return isInvocationReadObservationActive()
        ? readReviewArtifactParsedSnapshot(filePath)
        : readReviewArtifactJsonSnapshot(filePath);
}

function readReviewArtifactParsedSnapshot(filePath: string): ReviewArtifactJsonReadSnapshot {
    const fileSnapshot = readReviewArtifactCanonicalSnapshot(filePath);
    if (!fileSnapshot.active || !fileSnapshot.valid || !fileSnapshot.content) {
        return {
            active: fileSnapshot.active,
            sha256: fileSnapshot.sha256,
            valid: false,
            value: null
        };
    }
    const parsed = parseFrozenReviewArtifactJson(fileSnapshot.content, filePath);
    return { active: true, sha256: fileSnapshot.sha256, valid: parsed.valid,
        value: parsed.value };
}

export function readReviewArtifactJsonFile(filePath: string): unknown {
    const snapshot = readReviewArtifactJsonSnapshot(filePath);
    if (snapshot.active) {
        if (!snapshot.valid) {
            throw new Error(`Review artifact JSON snapshot is unavailable: ${path.resolve(filePath)}`);
        }
        return snapshot.value;
    }
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
}
