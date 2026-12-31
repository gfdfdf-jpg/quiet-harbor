import { isGitExitFailure, runGitBinary } from './git-helpers';
import { uniqueSorted } from './git-change-classification-model';
import { splitNulRecords } from './git-path-output';
import { tryReadSmallInvocationGitBatch } from './invocation-git-observation';
import { isInvocationReadObservationActive } from './invocation-read-observation';
import { countNextStepWork } from './next-step-measurement';
import { parseStageIndexAuthority } from './staged-index-fingerprints';
import { DEFAULT_GIT_TIMEOUT_MS } from './subprocess';

export interface ContentSnapshot {
    kind: 'file' | 'missing' | 'other' | 'symlink' | 'unavailable';
    content: Buffer | null;
}

interface GitBlobReference {
    kind: Extract<ContentSnapshot['kind'], 'file' | 'other' | 'symlink'>;
    objectId: string | null;
}

export interface TrackedSnapshotLookup {
    head: Map<string, ContentSnapshot>;
    index: Map<string, ContentSnapshot>;
    trackedIndexPaths: Set<string>;
    stagedBlobFingerprints: Map<string, string>;
}

interface IndexBlobReferenceSnapshot {
    references: Map<string, GitBlobReference>;
    trackedPaths: Set<string>;
    stagedBlobFingerprints: Map<string, string>;
}

export const MAX_CLASSIFICATION_CONTENT_BYTES = 64 * 1024 * 1024;
const GIT_CONTENT_MAX_BUFFER_BYTES = MAX_CLASSIFICATION_CONTENT_BYTES + 1024;
export const GIT_STATUS_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface GitCommandBudget {
    deadlineMs: number | null;
    configuredTimeoutMs: number | null;
}

export function createGitCommandBudget(options: { timeoutMs?: number }): GitCommandBudget {
    const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
        throw new Error('Git change classification timeoutMs must be a positive integer.');
    }
    return {
        deadlineMs: Date.now() + timeoutMs,
        configuredTimeoutMs: timeoutMs
    };
}

export function remainingGitCommandTimeoutMs(budget: GitCommandBudget): number | undefined {
    if (budget.deadlineMs === null || budget.configuredTimeoutMs === null) {
        return undefined;
    }
    const remainingMs = budget.deadlineMs - Date.now();
    if (remainingMs <= 0) {
        throw new Error(
            `Git change classification exceeded its ${budget.configuredTimeoutMs}ms command budget.`
        );
    }
    return remainingMs;
}

function parseIndexBlobReferences(output: Buffer, wantedPaths: ReadonlySet<string>): IndexBlobReferenceSnapshot {
    const references = new Map<string, GitBlobReference>();
    const trackedPaths = new Set<string>();
    const stagedBlobFingerprints = new Map<string, string>();
    for (const { path: filePath, mode, objectId, stage } of parseStageIndexAuthority(output.toString('utf8'))) {
        trackedPaths.add(filePath);
        if (stage === '0') stagedBlobFingerprints.set(filePath, `staged:${mode}:${objectId}`);
        if (!wantedPaths.has(filePath) || stage !== '0') continue;
        const kind = mode === '120000' ? 'symlink' : mode.startsWith('100') ? 'file' : 'other';
        references.set(filePath, {
            kind,
            objectId: kind === 'other' ? null : objectId
        });
    }
    return { references, trackedPaths, stagedBlobFingerprints };
}

function parseHeadBlobReferences(output: Buffer, wantedPaths: ReadonlySet<string>): Map<string, GitBlobReference> {
    const references = new Map<string, GitBlobReference>();
    for (const record of splitNulRecords(output)) {
        if (!record) continue;
        const tabIndex = record.indexOf('\t');
        if (tabIndex < 0) continue;
        const filePath = record.slice(tabIndex + 1);
        if (!wantedPaths.has(filePath)) continue;
        const [mode, type, objectId] = record.slice(0, tabIndex).split(/\s+/u);
        const kind = type !== 'blob'
            ? 'other'
            : mode === '120000'
                ? 'symlink'
                : 'file';
        references.set(filePath, {
            kind,
            objectId: kind === 'other' ? null : objectId
        });
    }
    return references;
}

function readIndexBlobReferences(
    repoRoot: string,
    wantedPaths: ReadonlySet<string>,
    budget: GitCommandBudget
): IndexBlobReferenceSnapshot {
    const output = runGitBinary(repoRoot, ['ls-files', '--stage', '-z'], {
        maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
        timeoutMs: remainingGitCommandTimeoutMs(budget)
    });
    return parseIndexBlobReferences(output, wantedPaths);
}

function hasUnbornHead(repoRoot: string, budget: GitCommandBudget): boolean {
    const reference = runGitBinary(repoRoot, ['symbolic-ref', '--quiet', 'HEAD'], {
        allowFailure: true,
        allowedFailureExitCodes: [1],
        maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
        timeoutMs: remainingGitCommandTimeoutMs(budget)
    }).toString('utf8').trim();
    if (!reference.startsWith('refs/heads/')) return false;
    try {
        runGitBinary(repoRoot, ['show-ref', '--verify', '--quiet', reference], {
            maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
            timeoutMs: remainingGitCommandTimeoutMs(budget)
        });
        return false;
    } catch (error: unknown) {
        if (isGitExitFailure(error, 1)) return true;
        throw error;
    }
}

function readHeadBlobReferences(
    repoRoot: string,
    wantedPaths: ReadonlySet<string>,
    budget: GitCommandBudget
): Map<string, GitBlobReference> {
    if (wantedPaths.size === 0) return new Map();
    try {
        const output = runGitBinary(repoRoot, ['ls-tree', '-r', '-z', 'HEAD'], {
            maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
            timeoutMs: remainingGitCommandTimeoutMs(budget)
        });
        return parseHeadBlobReferences(output, wantedPaths);
    } catch (error: unknown) {
        if (isGitExitFailure(error, 128) && hasUnbornHead(repoRoot, budget)) return new Map();
        throw error;
    }
}

function parseBatchObjectSizes(output: Buffer): Map<string, number> {
    const sizes = new Map<string, number>();
    for (const line of output.toString('utf8').split('\n')) {
        const [objectId, type, rawSize] = line.trim().split(/\s+/u);
        const size = Number.parseInt(rawSize, 10);
        if (
            /^[0-9a-f]{40,64}$/iu.test(objectId)
            && type === 'blob'
            && Number.isSafeInteger(size)
            && size >= 0
            && size <= MAX_CLASSIFICATION_CONTENT_BYTES
        ) {
            sizes.set(objectId, size);
        }
    }
    return sizes;
}

function splitBlobObjectBatches(objectIds: string[], sizes: ReadonlyMap<string, number>): string[][] {
    const batches: string[][] = [];
    let current: string[] = [];
    let currentBytes = 0;
    for (const objectId of objectIds) {
        const size = sizes.get(objectId);
        if (size === undefined) continue;
        const responseBytes = size + objectId.length + 32;
        if (current.length > 0 && currentBytes + responseBytes > GIT_CONTENT_MAX_BUFFER_BYTES) {
            batches.push(current);
            current = [];
            currentBytes = 0;
        }
        current.push(objectId);
        currentBytes += responseBytes;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

function parseBatchBlobContents(output: Buffer, expectedObjectIds: readonly string[], exact = false): Map<string, Buffer> {
    const contents = new Map<string, Buffer>();
    let offset = 0;
    for (const expectedObjectId of expectedObjectIds) {
        const headerEnd = output.indexOf(0x0a, offset);
        if (headerEnd < 0) {
            throw new Error('git cat-file --batch returned a truncated object header.');
        }
        const header = output.subarray(offset, headerEnd).toString('utf8');
        const [objectId, type, rawSize] = header.split(/\s+/u);
        const size = Number.parseInt(rawSize, 10);
        if (objectId !== expectedObjectId || type !== 'blob' || !Number.isSafeInteger(size) || size < 0
            || (exact && (!/^[0-9a-f]{40,64} blob (?:0|[1-9][0-9]*)$/u.test(header)
                || size > MAX_CLASSIFICATION_CONTENT_BYTES))) {
            throw new Error('git cat-file --batch returned an unexpected object header.');
        }
        const contentStart = headerEnd + 1;
        const contentEnd = contentStart + size;
        if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
            throw new Error('git cat-file --batch returned truncated object content.');
        }
        contents.set(objectId, Buffer.from(output.subarray(contentStart, contentEnd)));
        offset = contentEnd + 1;
    }
    if (exact && offset !== output.length) throw new Error('git cat-file --batch returned trailing content.');
    return contents;
}

/** Small checked navigation reads need no separate size process: headers and bytes arrive together.
 * Overflow or unsupported object records retain the original size-first, bounded batch reader. */
function readSmallBlobBatch(repoRoot: string, objectIds: string[], budget: GitCommandBudget): Map<string, Buffer> | null {
    countNextStepWork('git_small_blob_batch');
    const output = tryReadSmallInvocationGitBatch(repoRoot, objectIds, remainingGitCommandTimeoutMs(budget), bytes => {
        try { parseBatchBlobContents(bytes, objectIds, true); return true; } catch { return false; }
    });
    if (output) return parseBatchBlobContents(output, objectIds, true);
    countNextStepWork('git_small_blob_batch_fallback');
    return null;
}

function readBlobContents(
    repoRoot: string,
    objectIds: Iterable<string>,
    budget: GitCommandBudget
): Map<string, Buffer> {
    const uniqueObjectIds = uniqueSorted(
        [...objectIds].filter((objectId) => /^[0-9a-f]{40,64}$/iu.test(objectId))
    );
    if (uniqueObjectIds.length === 0) return new Map();

    if (isInvocationReadObservationActive()) {
        const small = readSmallBlobBatch(repoRoot, uniqueObjectIds, budget);
        if (small) return small;
    }

    const batchInput = `${uniqueObjectIds.join('\n')}\n`;
    const sizes = parseBatchObjectSizes(runGitBinary(repoRoot, ['cat-file', '--batch-check'], {
        input: batchInput,
        maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
        timeoutMs: remainingGitCommandTimeoutMs(budget)
    }));
    const contents = new Map<string, Buffer>();
    for (const batch of splitBlobObjectBatches(uniqueObjectIds, sizes)) {
        const output = runGitBinary(repoRoot, ['cat-file', '--batch'], {
            input: `${batch.join('\n')}\n`,
            maxBuffer: GIT_CONTENT_MAX_BUFFER_BYTES,
            timeoutMs: remainingGitCommandTimeoutMs(budget)
        });
        for (const [objectId, content] of parseBatchBlobContents(output, batch)) {
            contents.set(objectId, content);
        }
    }
    return contents;
}

function materializeTrackedSnapshots(
    wantedPaths: ReadonlySet<string>,
    references: ReadonlyMap<string, GitBlobReference>,
    blobContents: ReadonlyMap<string, Buffer>
): Map<string, ContentSnapshot> {
    const snapshots = new Map<string, ContentSnapshot>();
    for (const filePath of wantedPaths) {
        const reference = references.get(filePath);
        if (!reference) {
            snapshots.set(filePath, { kind: 'missing', content: null });
        } else if (reference.kind === 'other') {
            snapshots.set(filePath, { kind: 'other', content: null });
        } else if (!reference.objectId || !blobContents.has(reference.objectId)) {
            snapshots.set(filePath, { kind: 'unavailable', content: null });
        } else {
            snapshots.set(filePath, {
                kind: reference.kind,
                content: blobContents.get(reference.objectId) || null
            });
        }
    }
    return snapshots;
}

/** Blob contents of the wanted HEAD and index paths, read under one command budget. */
export function readTrackedSnapshots(
    repoRoot: string,
    headPaths: ReadonlySet<string>,
    indexPaths: ReadonlySet<string>,
    budget: GitCommandBudget
): TrackedSnapshotLookup {
    const headReferences = readHeadBlobReferences(repoRoot, headPaths, budget);
    const indexSnapshot = readIndexBlobReferences(repoRoot, indexPaths, budget);
    const objectIds = [...headReferences.values(), ...indexSnapshot.references.values()]
        .map((reference) => reference.objectId)
        .filter((objectId): objectId is string => objectId !== null);
    const blobContents = readBlobContents(repoRoot, objectIds, budget);
    return {
        head: materializeTrackedSnapshots(headPaths, headReferences, blobContents),
        index: materializeTrackedSnapshots(indexPaths, indexSnapshot.references, blobContents),
        trackedIndexPaths: indexSnapshot.trackedPaths,
        stagedBlobFingerprints: indexSnapshot.stagedBlobFingerprints
    };
}
