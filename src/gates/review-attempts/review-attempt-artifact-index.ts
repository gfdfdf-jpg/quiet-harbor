import { countNextStepWork } from '../../core/next-step-measurement';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import { assertCanonicalTaskId } from '../../core/task-ids';
import {
    readReviewArtifactFileSha256,
    readReviewArtifactJsonSnapshot,
    readReviewArtifactTextSnapshot,
    withReviewArtifactReadBarrier
} from '../../gate-runtime/review-artifacts';
import {
    entriesForTask,
    loadTaskIndex,
    canReadCurrentReviewArtifactEntries,
    readCurrentReviewArtifactIndexEntry,
    type ReviewsIndexEntry
} from '../../gate-runtime/reviews-index';

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface ReviewAttemptTextSnapshot {
    content: string | null;
    valid: boolean;
    sha256: string | null;
}

export interface ReviewAttemptJsonSnapshot {
    record: Record<string, unknown> | null;
    valid: boolean;
    sha256: string | null;
}

export interface ReviewAttemptSnapshotReader {
    readonly reviews_root: string;
    readonly task_id: string;
    readTextSnapshot(
        candidatePath: unknown,
        expectedFileName: string,
        expectedSha256: unknown
    ): ReviewAttemptTextSnapshot;
    readJsonSnapshot(
        candidatePath: unknown,
        expectedFileName: string,
        expectedSha256: unknown
    ): ReviewAttemptJsonSnapshot;
}

export interface ReviewAttemptArtifactIndex extends ReviewAttemptSnapshotReader {
    listReceiptSnapshotFileNames(reviewType: string): readonly string[];
}

interface CachedSnapshotRead {
    valid: boolean;
    sha256: string | null;
}

interface ResolvedSnapshotRead extends CachedSnapshotRead {
    expectedPath: string | null;
}

function normalizeSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return SHA256_PATTERN.test(normalized) ? normalized : null;
}

function normalizeReviewType(value: string): string {
    return String(value || '').trim().toLowerCase();
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.mode === right.mode
        && left.size === right.size
        && left.mtimeMs === right.mtimeMs
        && left.ctimeMs === right.ctimeMs;
}

function freezeRecord(value: Record<string, unknown>): Record<string, unknown> {
    for (const nested of Object.values(value)) {
        if (nested && typeof nested === 'object' && !Object.isFrozen(nested)) {
            freezeRecord(nested as Record<string, unknown>);
        }
    }
    return Object.freeze(value);
}

/** Null when the candidate does not name exactly the expected file of the review directory. */
function resolveExpectedSnapshotPath(reviewsRoot: string, candidatePath: unknown, expectedFileName: string): string | null {
    const normalizedCandidate = String(candidatePath || '').trim();
    if (!normalizedCandidate || path.basename(expectedFileName) !== expectedFileName) return null;
    const expectedPath = path.resolve(reviewsRoot, expectedFileName);
    const candidateResolvedPath = path.isAbsolute(normalizedCandidate)
        ? path.resolve(normalizedCandidate)
        : path.resolve(reviewsRoot, normalizedCandidate);
    return candidateResolvedPath === expectedPath ? expectedPath : null;
}

function authenticateSnapshotFile(expectedPath: string, expectedSha256: string): CachedSnapshotRead {
    try {
        const beforeRead = fs.lstatSync(expectedPath);
        // Index metadata is only a hint: copying or touching an unchanged snapshot can
        // change it without changing the evidence. Always authenticate the actual bytes.
        if (!beforeRead.isFile() || beforeRead.isSymbolicLink()) return { valid: false, sha256: null };
        const actualSha256 = readReviewArtifactFileSha256(expectedPath);
        if (!actualSha256) return { valid: false, sha256: null };
        const afterRead = fs.lstatSync(expectedPath);
        return { valid: sameFileIdentity(beforeRead, afterRead) && actualSha256 === expectedSha256, sha256: actualSha256 };
    } catch {
        return { valid: false, sha256: null };
    }
}

function readAuthenticatedText(filePath: string, sha256: string): ReviewAttemptTextSnapshot {
    const sharedSnapshot = readReviewArtifactTextSnapshot(filePath);
    if (sharedSnapshot.active) {
        const valid = sharedSnapshot.valid
            && sharedSnapshot.value !== null
            && sharedSnapshot.sha256 === sha256;
        return {
            content: valid ? sharedSnapshot.value : null,
            valid,
            sha256: valid ? sha256 : null
        };
    }
    try {
        const content = fs.readFileSync(filePath);
        const actualSha256 = createHash('sha256').update(content).digest('hex');
        const valid = actualSha256 === sha256;
        return {
            content: valid ? content.toString('utf8') : null,
            valid,
            sha256: valid ? actualSha256 : null
        };
    } catch {
        return { content: null, valid: false, sha256: null };
    }
}

function readAuthenticatedJson(filePath: string, sha256: string): ReviewAttemptJsonSnapshot {
    const sharedSnapshot = readReviewArtifactJsonSnapshot(filePath);
    if (sharedSnapshot.active) {
        const record = sharedSnapshot.valid
            && sharedSnapshot.sha256 === sha256
            && isPlainRecord(sharedSnapshot.value)
            ? sharedSnapshot.value
            : null;
        return {
            record,
            valid: record !== null,
            sha256: record === null ? null : sha256
        };
    }
    try {
        const content = fs.readFileSync(filePath);
        const actualSha256 = createHash('sha256').update(content).digest('hex');
        const parsed = actualSha256 === sha256
            ? JSON.parse(content.toString('utf8')) as unknown
            : null;
        const record = isPlainRecord(parsed) ? freezeRecord(parsed) : null;
        return {
            record,
            valid: record !== null,
            sha256: record === null ? null : actualSha256
        };
    } catch {
        return { record: null, valid: false, sha256: null };
    }
}

/** Reads only snapshots that `findEntry` knows; each file is authenticated once and rehashed on later reads. */
function createSnapshotReader(
    reviewsRoot: string,
    taskId: string,
    findEntry: (fileName: string) => ReviewsIndexEntry | null
): ReviewAttemptSnapshotReader {
    const cachedReads = new Map<string, CachedSnapshotRead>();
    const readSnapshot = (candidatePath: unknown, expectedFileName: string, expectedSha256: unknown): ResolvedSnapshotRead => {
        const normalizedExpectedSha256 = normalizeSha256(expectedSha256);
        const expectedPath = normalizedExpectedSha256 && resolveExpectedSnapshotPath(reviewsRoot, candidatePath, expectedFileName);
        if (!normalizedExpectedSha256 || !expectedPath) {
            return { expectedPath: null, valid: false, sha256: null };
        }
        const cacheKey = `${expectedFileName}|${normalizedExpectedSha256}`;
        const cached = cachedReads.get(cacheKey);
        if (cached && (!cached.valid || readReviewArtifactFileSha256(expectedPath) === cached.sha256)) {
            return { expectedPath, ...cached };
        }
        const result = !cached && findEntry(expectedFileName)
            ? authenticateSnapshotFile(expectedPath, normalizedExpectedSha256)
            : { valid: false, sha256: null };
        cachedReads.set(cacheKey, result);
        return { expectedPath, ...result };
    };
    return {
        reviews_root: reviewsRoot,
        task_id: taskId,
        readTextSnapshot(candidatePath: unknown, expectedFileName: string, expectedSha256: unknown): ReviewAttemptTextSnapshot {
            const result = readSnapshot(candidatePath, expectedFileName, expectedSha256);
            return result.valid && result.expectedPath && result.sha256
                ? readAuthenticatedText(result.expectedPath, result.sha256)
                : { content: null, valid: false, sha256: result.sha256 };
        },
        readJsonSnapshot(candidatePath: unknown, expectedFileName: string, expectedSha256: unknown): ReviewAttemptJsonSnapshot {
            const result = readSnapshot(candidatePath, expectedFileName, expectedSha256);
            return result.valid && result.expectedPath && result.sha256
                ? readAuthenticatedJson(result.expectedPath, result.sha256)
                : { record: null, valid: false, sha256: result.sha256 };
        }
    };
}

export function createReviewAttemptArtifactIndex(
    reviewsRoot: string,
    taskId: string
): ReviewAttemptArtifactIndex {
    const resolvedReviewsRoot = path.resolve(reviewsRoot);
    const safeTaskId = assertCanonicalTaskId(taskId);
    const taskEntries = entriesForTask(loadTaskIndex(resolvedReviewsRoot, safeTaskId).index, safeTaskId);
    // A file name listed twice is ambiguous and is never read.
    const entriesByFileName = new Map<string, ReviewsIndexEntry | null>();
    for (const entry of taskEntries) {
        countNextStepWork('visit:attempt_index_entry');
        entriesByFileName.set(entry.fileName, entriesByFileName.has(entry.fileName) ? null : entry);
    }
    return Object.freeze({
        ...createSnapshotReader(resolvedReviewsRoot, safeTaskId, (fileName) => entriesByFileName.get(fileName) ?? null),
        listReceiptSnapshotFileNames(reviewType: string): readonly string[] {
            const normalizedReviewType = normalizeReviewType(reviewType);
            const prefix = `${safeTaskId}-${normalizedReviewType}-receipt-`;
            return Object.freeze(taskEntries
                .map((entry) => { countNextStepWork('visit:attempt_receipt_query_entry'); return entry.fileName; })
                .filter((fileName) => (
                    fileName.startsWith(prefix)
                    && fileName.endsWith('.json')
                    && SHA256_PATTERN.test(fileName.slice(prefix.length, -'.json'.length))
                ))
                .sort());
        }
    });
}

class CurrentReviewIndexNativeFallback extends Error {}

/** Null means retain the existing complete catalog path. No history enumeration API is exposed. */
export function createCurrentReviewAttemptArtifactIndex(reviewsRoot: string, taskId: string): ReviewAttemptSnapshotReader | null {
    const stillCurrent = () => canReadCurrentReviewArtifactEntries(reviewsRoot, taskId);
    if (!stillCurrent()) return null;
    const resolvedReviewsRoot = path.resolve(reviewsRoot);
    const safeTaskId = assertCanonicalTaskId(taskId);
    const currentReader = createSnapshotReader(resolvedReviewsRoot, safeTaskId, (fileName) => {
        const entry = readCurrentReviewArtifactIndexEntry(resolvedReviewsRoot, safeTaskId, fileName);
        if (!entry || !('nativeFallback' in entry)) return entry;
        countNextStepWork('attempt_current_native_fallback');
        throw new CurrentReviewIndexNativeFallback();
    });
    const readCurrent = <T>(read: (reader: ReviewAttemptSnapshotReader) => T): T => withReviewArtifactReadBarrier(reviewsRoot, () => {
        const native = () => read(createReviewAttemptArtifactIndex(reviewsRoot, taskId));
        if (!stillCurrent()) return native();
        try {
            const result = read(currentReader);
            return stillCurrent() ? result : native();
        } catch (error: unknown) {
            if (error instanceof CurrentReviewIndexNativeFallback) return native();
            throw error;
        }
    });
    return Object.freeze({ reviews_root: resolvedReviewsRoot, task_id: safeTaskId,
        readTextSnapshot(candidatePath: unknown, expectedFileName: string, expectedSha256: unknown): ReviewAttemptTextSnapshot {
            return readCurrent((reader) => reader.readTextSnapshot(candidatePath, expectedFileName, expectedSha256));
        },
        readJsonSnapshot(candidatePath: unknown, expectedFileName: string, expectedSha256: unknown): ReviewAttemptJsonSnapshot {
            return readCurrent((reader) => reader.readJsonSnapshot(candidatePath, expectedFileName, expectedSha256));
        }
    });
}
