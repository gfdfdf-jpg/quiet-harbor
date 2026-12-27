import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileAtomically } from '../../core/filesystem';
import { isInvocationReadObservationActive } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { assertCanonicalTaskId, isCanonicalTaskId, parseKnownReviewArtifactTaskId } from '../../core/task-ids';
import {
    collectSnapshotBackedReviewTypeIdsFromFileNames,
    parseSnapshotAuthorizedReviewArtifactFromDisk,
    resolveContainedRegularReviewArtifact,
    resolveReviewsRootRealPath
} from './reviews-index-artifact-files';
import { KNOWN_SUFFIXES, taskIdsShareHierarchy } from './reviews-index-file-names';

const INDEX_FILE_NAME = 'reviews-index.json';
const INDEX_VERSION = 4;
const DEFAULT_INDEX_MAX_STALENESS_MS = 60_000;
const SELF_WRITE_MARKER_TOLERANCE_MS = 0.01;
const MAX_REVIEWS_INDEX_BYTES = 64 * 1024 * 1024;

export interface ReviewsIndexEntry {
    fileName: string;
    taskId: string;
    artifactType: string;
    mtimeMs: number;
    sizeBytes: number;
}

export interface ReviewsIndex {
    version: 4;
    directoryMtimeMs: number;
    directoryCtimeMs?: number;
    directoryEntryCount?: number;
    directoryUnindexedEntryCount?: number;
    generatedAtMs: number;
    entries_sha256?: string;
    entries: ReviewsIndexEntry[];
}

export function cloneReviewsIndex(index: ReviewsIndex): ReviewsIndex {
    return {
        version: index.version,
        directoryMtimeMs: index.directoryMtimeMs,
        ...(typeof index.directoryCtimeMs === 'number' ? { directoryCtimeMs: index.directoryCtimeMs } : {}),
        ...(typeof index.directoryEntryCount === 'number' ? { directoryEntryCount: index.directoryEntryCount } : {}),
        ...(typeof index.directoryUnindexedEntryCount === 'number'
            ? { directoryUnindexedEntryCount: index.directoryUnindexedEntryCount }
            : {}),
        generatedAtMs: index.generatedAtMs,
        entries_sha256: index.entries_sha256 ?? computeEntriesSha256(index.entries),
        entries: index.entries.map((entry) => { countNextStepWork('visit:review_index_clone_entry'); return { ...entry }; })
    };
}

export function computeEntriesSha256(entries: readonly ReviewsIndexEntry[]): string {
    return createHash('sha256')
        .update(JSON.stringify(entries), 'utf8')
        .digest('hex');
}

function getDirectoryTimestampSnapshot(dirPath: string): { mtimeMs: number; ctimeMs: number } {
    try {
        const stat = fs.statSync(dirPath);
        return {
            mtimeMs: stat.mtimeMs,
            ctimeMs: stat.ctimeMs
        };
    } catch {
        return {
            mtimeMs: 0,
            ctimeMs: 0
        };
    }
}

function getDirectoryEntryCount(dirPath: string): number {
    try {
        return fs.readdirSync(dirPath).filter((entryName) => (
            entryName !== INDEX_FILE_NAME
            && !entryName.endsWith('.lock')
        )).length;
    } catch {
        return 0;
    }
}

export function refreshIndexDirectoryMetadata(index: ReviewsIndex, reviewsDir: string): void {
    const dirSnapshot = getDirectoryTimestampSnapshot(reviewsDir);
    index.directoryMtimeMs = dirSnapshot.mtimeMs;
    index.directoryCtimeMs = dirSnapshot.ctimeMs;
    index.directoryEntryCount = getDirectoryEntryCount(reviewsDir);
    index.directoryUnindexedEntryCount = Math.max(0, index.directoryEntryCount - index.entries.length);
    index.generatedAtMs = Date.now();
}

function timestampsMatchSelfWriteMarker(leftMs: number, rightMs: number): boolean {
    return Math.abs(leftMs - rightMs) <= SELF_WRITE_MARKER_TOLERANCE_MS;
}

function markIndexFileAsDirectorySelfWrite(indexPath: string, reviewsDir: string): void {
    try {
        const directorySnapshot = getDirectoryTimestampSnapshot(reviewsDir);
        const markerSeconds = directorySnapshot.mtimeMs / 1000;
        fs.utimesSync(indexPath, markerSeconds, markerSeconds);
    } catch {
        // Best-effort marker; a missed marker only causes a rebuild.
    }
}

function isDirectoryChangeFromIndexWrite(
    indexPath: string,
    cached: ReviewsIndex,
    currentDirSnapshot: { mtimeMs: number; ctimeMs: number }
): boolean {
    try {
        const indexStat = fs.statSync(indexPath);
        if (!indexStat.isFile()) {
            return false;
        }
        return (
            currentDirSnapshot.mtimeMs >= cached.directoryMtimeMs
            && timestampsMatchSelfWriteMarker(indexStat.mtimeMs, currentDirSnapshot.mtimeMs)
        );
    } catch {
        return false;
    }
}

function isReviewsIndexEntry(value: unknown): value is ReviewsIndexEntry {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const entry = value as Record<string, unknown>;
    if (
        typeof entry.fileName !== 'string'
        || typeof entry.taskId !== 'string'
        || typeof entry.artifactType !== 'string'
        || typeof entry.mtimeMs !== 'number'
        || !Number.isFinite(entry.mtimeMs)
        || typeof entry.sizeBytes !== 'number'
        || !Number.isSafeInteger(entry.sizeBytes)
        || entry.sizeBytes < 0
    ) {
        return false;
    }
    return isCanonicalTaskId(entry.taskId)
        && !entry.fileName.includes('/')
        && !entry.fileName.includes('\\')
        && entry.fileName === `${entry.taskId}-${entry.artifactType}`;
}

function createTaskScopedIndexView(index: ReviewsIndex, taskId: string): ReviewsIndex {
    const entries = index.entries.filter((entry) => { countNextStepWork('visit:review_index_task_entry'); return entry.taskId === taskId; });
    return {
        version: index.version,
        directoryMtimeMs: index.directoryMtimeMs,
        ...(typeof index.directoryCtimeMs === 'number' ? { directoryCtimeMs: index.directoryCtimeMs } : {}),
        directoryEntryCount: entries.length,
        directoryUnindexedEntryCount: 0,
        generatedAtMs: index.generatedAtMs,
        entries_sha256: computeEntriesSha256(entries),
        entries
    };
}

function isReviewsIndexPayload(raw: Record<string, unknown>): raw is Record<string, unknown> & ReviewsIndex {
    return raw?.version === INDEX_VERSION
        && typeof raw.directoryMtimeMs === 'number'
        && Number.isFinite(raw.directoryMtimeMs)
        && raw.directoryMtimeMs >= 0
        && (
            raw.directoryCtimeMs === undefined
            || (
                typeof raw.directoryCtimeMs === 'number'
                && Number.isFinite(raw.directoryCtimeMs)
                && raw.directoryCtimeMs >= 0
            )
        )
        && typeof raw.generatedAtMs === 'number'
        && Number.isSafeInteger(raw.generatedAtMs)
        && raw.generatedAtMs >= 0
        && raw.generatedAtMs <= Date.now()
        && typeof raw.entries_sha256 === 'string'
        && /^[0-9a-f]{64}$/u.test(raw.entries_sha256)
        && Array.isArray(raw.entries)
        && typeof raw.directoryEntryCount === 'number'
        && Number.isSafeInteger(raw.directoryEntryCount)
        && raw.directoryEntryCount >= 0
        && typeof raw.directoryUnindexedEntryCount === 'number'
        && Number.isSafeInteger(raw.directoryUnindexedEntryCount)
        && raw.directoryUnindexedEntryCount >= 0
        && raw.directoryEntryCount === raw.entries.length + raw.directoryUnindexedEntryCount
        && raw.entries.every(isReviewsIndexEntry);
}

/** Custom artifact names need the task's preflight on disk to confirm which task owns them. */
function areEntriesAuthorizedOnDisk(
    reviewsDir: string,
    entriesRequiringDiskAuthorization: readonly ReviewsIndexEntry[],
    authorityEntries: readonly ReviewsIndexEntry[],
    observePreflights: boolean
): boolean {
    const reviewsRootRealPath = resolveReviewsRootRealPath(reviewsDir);
    if (!reviewsRootRealPath) {
        return false;
    }
    const reviewTypeIdsByTask = collectSnapshotBackedReviewTypeIdsFromFileNames(
        reviewsDir,
        authorityEntries.map((entry) => { countNextStepWork('visit:review_index_name_entry'); return entry.fileName; }),
        reviewsRootRealPath,
        observePreflights
    );
    return entriesRequiringDiskAuthorization.every((entry) => {
        if (!resolveContainedRegularReviewArtifact(reviewsDir, entry.fileName, reviewsRootRealPath)) {
            return false;
        }
        const parsed = parseSnapshotAuthorizedReviewArtifactFromDisk(
            entry.fileName,
            reviewTypeIdsByTask,
            reviewsDir,
            reviewsRootRealPath
        );
        return parsed?.taskId === entry.taskId && parsed.artifactType === entry.artifactType;
    });
}

function readIndexFile(
    indexPath: string,
    entriesPendingRemoval: ReadonlySet<string> = new Set(),
    taskId: string | null = null
): ReviewsIndex | null {
    try {
        if (!fs.existsSync(indexPath)) return null;
        const indexStat = fs.statSync(indexPath);
        if (!indexStat.isFile() || indexStat.size > MAX_REVIEWS_INDEX_BYTES) {
            return null;
        }
        const index = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as Record<string, unknown>;
        if (!isReviewsIndexPayload(index)) {
            return null;
        }
        const entries = index.entries;
        if (index.entries_sha256 !== computeEntriesSha256(entries)) {
            return null;
        }
        const fileNames = new Set(entries.map((entry) => { countNextStepWork('visit:review_index_name_entry'); return entry.fileName; }));
        if (fileNames.size !== entries.length) {
            return null;
        }
        const scopedEntries = taskId === null
            ? entries
            : entries.filter((entry) => { countNextStepWork('visit:review_index_task_entry'); return entry.taskId === taskId; });
        const entriesRequiringDiskAuthorization = scopedEntries.filter((entry) => (
            !entriesPendingRemoval.has(entry.fileName)
            && parseKnownReviewArtifactTaskId(entry.fileName, KNOWN_SUFFIXES) !== entry.taskId
        ));
        if (entriesRequiringDiskAuthorization.length > 0) {
            const authorityEntries = entries.filter((entry) => (
                !entriesPendingRemoval.has(entry.fileName)
                && (
                    taskId === null
                    || (entry.artifactType === 'preflight.json' && taskIdsShareHierarchy(taskId, entry.taskId))
                )
            ));
            if (!areEntriesAuthorizedOnDisk(path.dirname(indexPath), entriesRequiringDiskAuthorization, authorityEntries,
                taskId !== null && isInvocationReadObservationActive())) {
                return null;
            }
        }
        return taskId === null ? index : createTaskScopedIndexView(index, taskId);
    } catch {
        return null;
    }
}

/**
 * Determine whether the cached index is still valid.
 *
 * The index is stale when:
 * - it doesn't exist or is unreadable
 * - the reviews directory mtime changed for a reason other than our own index rewrite
 * - the index is older than `maxStalenessMs` (guard against mtime quirks)
 */
export function isIndexStale(
    indexPath: string,
    reviewsDir: string,
    maxStalenessMs: number = DEFAULT_INDEX_MAX_STALENESS_MS
): boolean {
    return readCurrentIndexFile(indexPath, reviewsDir, maxStalenessMs) === null;
}

/** The cached index, or null when it is missing, invalid or stale. */
export function readCurrentIndexFile(
    indexPath: string,
    reviewsDir: string,
    maxStalenessMs: number = DEFAULT_INDEX_MAX_STALENESS_MS,
    entriesPendingRemoval: ReadonlySet<string> = new Set(),
    taskId: string | null = null
): ReviewsIndex | null {
    const cached = readIndexFile(indexPath, entriesPendingRemoval, taskId);
    return cached && !isLoadedIndexStale(indexPath, reviewsDir, cached, maxStalenessMs) ? cached : null;
}

function isLoadedIndexStale(
    indexPath: string,
    reviewsDir: string,
    cached: ReviewsIndex,
    maxStalenessMs: number
): boolean {

    const currentDirSnapshot = getDirectoryTimestampSnapshot(reviewsDir);
    const directoryMetadataChanged = currentDirSnapshot.mtimeMs !== cached.directoryMtimeMs
        || (
            typeof cached.directoryCtimeMs === 'number'
            && currentDirSnapshot.ctimeMs !== cached.directoryCtimeMs
        );
    if (
        directoryMetadataChanged
        && !isDirectoryChangeFromIndexWrite(indexPath, cached, currentDirSnapshot)
    ) {
        return true;
    }

    return Date.now() - cached.generatedAtMs > maxStalenessMs;
}

/**
 * Perform a full directory scan and build a fresh index.
 */
function rebuildIndexScope(reviewsDir: string, taskId: string | null): ReviewsIndex {
    const entries: ReviewsIndexEntry[] = [];
    const dirSnapshot = getDirectoryTimestampSnapshot(reviewsDir);

    let fileNames: string[];
    try {
        fileNames = fs.readdirSync(reviewsDir);
    } catch {
        return {
            version: INDEX_VERSION,
            directoryMtimeMs: dirSnapshot.mtimeMs,
            directoryCtimeMs: dirSnapshot.ctimeMs,
            directoryEntryCount: 0,
            directoryUnindexedEntryCount: 0,
            generatedAtMs: Date.now(),
            entries_sha256: computeEntriesSha256(entries),
            entries
        };
    }

    const indexedCandidates = fileNames.filter((fileName) => (
        fileName !== INDEX_FILE_NAME && !fileName.endsWith('.lock')
    ));
    const scopedCandidates = taskId === null
        ? indexedCandidates
        : indexedCandidates.filter((fileName) => fileName.startsWith(`${taskId}-`));
    const snapshotAuthorityFileNames = taskId === null
        ? fileNames
        : fileNames.filter((fileName) => {
            const snapshotTaskId = parseKnownReviewArtifactTaskId(fileName, ['-preflight.json']);
            return snapshotTaskId !== null && taskIdsShareHierarchy(taskId, snapshotTaskId);
        });
    const reviewsRootRealPath = resolveReviewsRootRealPath(reviewsDir);
    const reviewTypeIdsByTask = collectSnapshotBackedReviewTypeIdsFromFileNames(
        reviewsDir,
        snapshotAuthorityFileNames,
        reviewsRootRealPath,
        // A stale task view and its rebuild use the same exit-validated authority.
        taskId !== null && isInvocationReadObservationActive()
    );
    for (const fileName of scopedCandidates) {
        countNextStepWork('visit:review_index_candidate');
        const parsed = parseSnapshotAuthorizedReviewArtifactFromDisk(
            fileName,
            reviewTypeIdsByTask,
            reviewsDir,
            reviewsRootRealPath
        );
        if (!parsed || (taskId !== null && parsed.taskId !== taskId)) continue;

        try {
            const artifact = resolveContainedRegularReviewArtifact(
                reviewsDir,
                fileName,
                reviewsRootRealPath
            );
            if (!artifact) continue;
            entries.push({
                fileName,
                taskId: parsed.taskId,
                artifactType: parsed.artifactType,
                mtimeMs: artifact.stat.mtimeMs,
                sizeBytes: artifact.stat.size
            });
        } catch {
            // Skip unreadable files
        }
    }

    return {
        version: INDEX_VERSION,
        directoryMtimeMs: dirSnapshot.mtimeMs,
        directoryCtimeMs: dirSnapshot.ctimeMs,
        directoryEntryCount: scopedCandidates.length,
        directoryUnindexedEntryCount: Math.max(0, scopedCandidates.length - entries.length),
        generatedAtMs: Date.now(),
        entries_sha256: computeEntriesSha256(entries),
        entries
    };
}

/**
 * Perform a full directory scan and build a fresh global index.
 */
export function rebuildIndex(reviewsDir: string): ReviewsIndex {
    return rebuildIndexScope(reviewsDir, null);
}

/**
 * Build a current index view for one task without authorizing or statting
 * unrelated historical review artifacts.
 */
export function rebuildTaskIndex(reviewsDir: string, taskId: string): ReviewsIndex {
    return rebuildIndexScope(reviewsDir, assertCanonicalTaskId(taskId));
}

/**
 * Write the index atomically to avoid partial reads.
 */
export function writeIndex(indexPath: string, index: ReviewsIndex): void {
    const dir = path.dirname(indexPath);
    index.entries_sha256 = computeEntriesSha256(index.entries);
    writeFileAtomically(indexPath, JSON.stringify(index, null, 2) + '\n', { encoding: 'utf8', fsync: false });
    markIndexFileAsDirectorySelfWrite(indexPath, dir);
}

export function resolveIndexPath(reviewsDir: string): string {
    return path.join(reviewsDir, INDEX_FILE_NAME);
}
