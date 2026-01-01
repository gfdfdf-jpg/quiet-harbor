import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { validationRelativePath } from './validation-relative-path';
import { RetryableInvocationError } from './retryable-invocation-error';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead, registerInvocationDependency } from './invocation-read-observation';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES, hasGitWorktreeMetadata, hasUnbornGitHead, isGitExitFailure, runGit } from './git-helpers';
import { splitNulRecords } from './git-path-output';

/** Exact visibility hints, never directory grants or task ownership. No filesystem reads. */
export interface WorkspacePlannedFiles {
    readonly digest: string;
    readonly native_epoch: number;
    readonly entry_sha256: string;
    readonly paths: readonly string[];
}
const empty: WorkspacePlannedFiles = Object.freeze({ digest: '', native_epoch: 0, entry_sha256: '', paths: Object.freeze([]) });
const published = new Map<string, WorkspacePlannedFiles>();
const nativeEpochs = new Map<string, number>();
let nextNativeEpoch = 0;
const observations = createInvocationReadMemoKey<{ current: WorkspacePlannedFiles; readerTaskId?: string }>('workspace-planned-files');
const key = (root: string) => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
function state(root: string): { current: WorkspacePlannedFiles; readerTaskId?: string } {
    return memoizeInvocationRead(observations, key(root), () => ({ current: published.get(key(root)) ?? empty })).value;
}

/** Called only after native publication, or by the existing authenticated entry reader. */
function retainWorkspacePlannedFiles(root: string, taskId: string, files: readonly string[], planDigest: string, entrySha256: string, native: boolean): void {
    const paths = validatedPlannedPaths(files);
    if (!taskId || entrySha256 && !/^[a-f0-9]{64}$/u.test(entrySha256))
        throw new Error('Invalid native planned-source entry identity.');
    const digest = workspacePlannedFilesDigest(taskId, paths, planDigest);
    const previous = published.get(key(root));
    if (native) nativeEpochs.set(key(root), ++nextNativeEpoch);
    const nativeEpoch = nativeEpochs.get(key(root)) ?? 0;
    const observation = previous?.digest === digest && previous.native_epoch === nativeEpoch && previous.entry_sha256 === entrySha256 ? previous
        : Object.freeze({ digest, native_epoch: nativeEpoch, entry_sha256: entrySha256, paths: Object.freeze(paths) });
    published.delete(key(root)); published.set(key(root), observation);
    // Bound process retention; invocation generations retain their own immutable facts.
    if (published.size > 64) {
        const oldest = published.keys().next().value!;
        published.delete(oldest); nativeEpochs.delete(oldest);
    }
    state(root).current = observation;
}

export function publishWorkspacePlannedFiles(root: string, taskId: string, files: readonly string[], planDigest = '', entrySha256 = ''): void {
    retainWorkspacePlannedFiles(root, taskId, files, planDigest, entrySha256, true);
}

/** The active task's first entry read anchors visibility; reading a parent cannot replace it. */
export function observeWorkspacePlannedFiles(root: string, taskId: string, files: readonly string[], planDigest = '', entrySha256 = ''): void {
    const owner = state(root);
    if (owner.readerTaskId && owner.readerTaskId !== taskId) return;
    owner.readerTaskId = taskId;
    retainWorkspacePlannedFiles(root, taskId, files, planDigest, entrySha256, false);
}

/**
 * Reads the entry evidence of other tasks without anchoring visibility to them. Within an observation the first reader
 * anchors it already; outside of one every read would replace the files of the task that is being worked on.
 */
export function keepWorkspacePlannedFiles<T>(root: string, read: () => T): T {
    if (isInvocationReadObservationActive()) return read();
    const kept = published.get(key(root));
    const epoch = nativeEpochs.get(key(root));
    try {
        return read();
    } finally {
        published.delete(key(root));
        nativeEpochs.delete(key(root));
        if (kept) published.set(key(root), kept);
        if (epoch !== undefined) nativeEpochs.set(key(root), epoch);
    }
}

export function clearWorkspacePlannedFiles(root: string, taskId?: string | null): void {
    const owner = state(root);
    if (owner.readerTaskId && owner.readerTaskId !== taskId) return;
    published.delete(key(root));
    nativeEpochs.delete(key(root));
    owner.current = empty;
}

export function captureWorkspacePlannedFiles(root: string): WorkspacePlannedFiles {
    const owner = state(root);
    const captured = owner.current;
    registerInvocationDependency(owner, () => assertWorkspacePlannedFilesCurrent(root, captured));
    return captured;
}

export function assertWorkspacePlannedFilesCurrent(root: string, captured: WorkspacePlannedFiles): void {
    if (state(root).current.digest !== captured.digest || state(root).current.entry_sha256 !== captured.entry_sha256
        || (nativeEpochs.get(key(root)) ?? 0) !== captured.native_epoch)
        throw new RetryableInvocationError('Workspace planned-source scope changed during the retained generation; retry the invocation.');
}

export function workspacePlannedFilesDigest(taskId: string, files: readonly string[], planDigest = ''): string {
    return createHash('sha256').update(JSON.stringify([taskId, planDigest, validatedPlannedPaths(files)])).digest('hex');
}

/**
 * Drops planned files that were never created: absent from the worktree, the index and HEAD. A planned deletion stays
 * (HEAD records it), and so does any path that cannot be checked. Used only where review scope is built after
 * implementation; the plan, preflight and generated commands keep every planned file.
 */
export function filterMaterializedPlannedFiles(repoRoot: string, plannedFiles: string[], changedFiles: readonly string[]): string[] {
    const absent = plannedFiles.filter(file => {
        if (changedFiles.some(changed => changed === file || changed.startsWith(file + '/'))) return false;
        try { return !fs.lstatSync(path.resolve(repoRoot, validationRelativePath(file)), { throwIfNoEntry: false }); }
        catch { return false; }
    });
    // Outside Git nothing proves a file was never created: keep the plan.
    if (!absent.length || !hasGitWorktreeMetadata(repoRoot)) return plannedFiles;

    const options = { timeoutMs: 10000, maxBuffer: GIT_PATH_LISTING_MAX_BUFFER_BYTES };
    // Whole listings are filtered here, so a long plan never reaches the command line.
    const inScope = createGitPathSelector(absent);
    const listPaths = (args: string[]) => splitNulRecords(runGit(repoRoot, args, options)).filter(inScope);
    const knownPaths = listPaths(['ls-files', '-z', '--cached']);
    try {
        knownPaths.push(...listPaths(['ls-tree', '-r', '-z', '--name-only', 'HEAD']));
    } catch (error) {
        if (!isGitExitFailure(error, 128) || !hasUnbornGitHead(repoRoot, options)) throw error;
    }
    const missing = new Set(absent.filter(file => !knownPaths.some(known => known === file || known.startsWith(file + '/'))));
    return plannedFiles.filter(file => !missing.has(file));
}

function validatedPlannedPaths(files: readonly string[]): string[] {
    const paths = [...new Set(files)].sort();
    if (paths.length > 100_000 || paths.some(file => {
        try { return validationRelativePath(file) !== file; } catch { return true; }
    })) throw new Error('Invalid native planned-source visibility.');
    return paths;
}

/** Entry-only observation of an approved plan before publication; never an ownership grant. */
export function extendWorkspacePlannedFiles(captured: WorkspacePlannedFiles, files: readonly string[]): WorkspacePlannedFiles {
    if (!files.length) return captured;
    const paths = validatedPlannedPaths([...captured.paths, ...files]);
    return Object.freeze({ native_epoch: captured.native_epoch, entry_sha256: captured.entry_sha256, paths: Object.freeze(paths),
        digest: workspacePlannedFilesDigest('entry-capture', paths) });
}
