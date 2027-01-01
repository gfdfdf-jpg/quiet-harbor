import * as fs from 'node:fs';
import * as path from 'node:path';

import { isTaskQueueDoneStatus } from '../../core/active-task-state';
import { TASK_ARCHIVE_FILENAME } from '../../core/orchestration-constants';
import { isPlainRecord } from '../../core/records';
import { parseTaskQueueEntriesFromContent, readTaskQueueEntries } from '../../core/task-queue-read';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus, readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { isProcessLikelyAlive } from '../../gate-runtime/timeline/task-events-locking-metadata';
import { getDocImpactDeclaredDocsUpdated } from '../scope/docs-only-delta-readiness';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import { findScopeOverlap, readCurrentRun, readTaskFileClaims } from './task-file-claims';
import { readGitFingerprintProbe } from './workspace-git-probe';
import { normalizeWorkspaceRelativePaths, resolveWorkspacePath } from './workspace-relative-paths';

/** Content hash of every file a task finished with; null says the task left the file deleted. */
export type FinishedFileStates = Record<string, string | null>;

const TIMELINE_TAIL_BYTES = 64 * 1024;
const REOPENING_EVENTS = new Set(['TASK_MODE_ENTERED', 'TASK_RESET', 'TASK_DISCARDED', 'COMPLETION_GATE_FAILED']);

const fileKey = (file: string): string => process.platform === 'win32' ? file.toLowerCase() : file;

/** Undefined when the path is neither a readable file nor missing: such a state is never recorded or compared. */
function readFileState(repoRoot: string, file: string): string | null | undefined {
    const absolutePath = resolveWorkspacePath(repoRoot, file);
    if (!absolutePath) return undefined;
    try {
        if (!fs.lstatSync(absolutePath).isFile()) return undefined;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
    }
    return fileSha256(absolutePath) ?? undefined;
}

/** The state of the files a task finishes with, for its completion event. */
export function captureFinishedFileStates(repoRoot: string, taskId: string): FinishedFileStates {
    const files = [
        ...readTaskFileClaims(repoRoot, taskId).claims.filter(claim => claim.proven && !claim.wide).map(claim => claim.path),
        ...getDocImpactDeclaredDocsUpdated(joinOrchestratorPath(repoRoot, `runtime/reviews/${taskId}-doc-impact.json`))
    ];
    const states: FinishedFileStates = {};
    for (const file of normalizeWorkspaceRelativePaths(repoRoot, files)) {
        const state = readFileState(repoRoot, file);
        if (state !== undefined) states[file] = state;
    }
    return states;
}

function readDoneTaskIds(repoRoot: string, taskId: string): string[] {
    const rows = [...readTaskQueueEntries(repoRoot).values()];
    try {
        rows.push(...parseTaskQueueEntriesFromContent(fs.readFileSync(path.join(repoRoot, TASK_ARCHIVE_FILENAME), 'utf8')).values());
    } catch {
        // Most projects have no archive, and an unreadable one attributes nothing.
    }
    return [...new Set(rows.filter(row => row.taskId !== taskId && isTaskQueueDoneStatus(row.status)).map(row => row.taskId))];
}

/** Cheap filter over a long queue: a task whose last event is older than the moment cannot have finished after it. */
function hasEventSince(timelinePath: string, sinceUtc: string): boolean {
    try {
        const { size } = fs.statSync(timelinePath);
        const buffer = Buffer.alloc(Math.min(size, TIMELINE_TAIL_BYTES));
        const descriptor = fs.openSync(timelinePath, 'r');
        try { fs.readSync(descriptor, buffer, 0, buffer.length, size - buffer.length); } finally { fs.closeSync(descriptor); }
        const times = [...buffer.toString('utf8').matchAll(/"timestamp_utc":\s*"([^"]+)"/gu)].map(match => match[1]);
        return times.length === 0 || times.some(time => time >= sinceUtc);
    } catch {
        return false;
    }
}

/** HEAD can advance before the post-commit audit publishes its event. The private index is only a
 * signal to wait for publication, never proof of acceptance. Never wait for our own post-commit audit. */
function waitForPeerPublication(repoRoot: string): boolean {
    const directory = joinOrchestratorPath(repoRoot, 'runtime/tmp');
    try {
        const indexes = fs.readdirSync(directory).filter(name => {
            const match = /^local-commit-(\d+)-(\d+)\.index$/u.exec(name);
            return match && Number(match[1]) !== process.pid && Date.now() - Number(match[2]) < 300_000
                && isProcessLikelyAlive(Number(match[1])) !== false;
        });
        if (!indexes.length) return false;
        const signal = new Int32Array(new SharedArrayBuffer(4));
        for (let i = 0; i < 50 && indexes.some(name => fs.existsSync(path.join(directory, name))); i++) {
            Atomics.wait(signal, 0, 0, 100);
        }
        return true;
    } catch { return false; }
}

/** Follow only native commits of other tasks. Check the actual paths, including both sides of renames. */
export function onlyFinishedPeersAdvancedHead(repoRoot: string, taskId: string, sinceUtc: string,
    from: string, head: string | null, protectedFiles: readonly string[]): boolean {
    if (!head || !sinceUtc || !protectedFiles.length || !/^[a-f0-9]{40,64}$/u.test(from)) return false;
    if (waitForPeerPublication(repoRoot)
        && readGitFingerprintProbe(repoRoot, ['-C', repoRoot, 'rev-parse', 'HEAD']).trim() !== head) return false;
    const parents = new Map<string, string>();
    for (const id of readDoneTaskIds(repoRoot, taskId)) {
        const timeline = joinOrchestratorPath(repoRoot, `runtime/task-events/${id}.jsonl`);
        if (!hasEventSince(timeline, sinceUtc)) continue;
        const commits = new Map<string, string>();
        const inspection = inspectTaskEventFile(timeline, id, { onIntegrityEvent(record) {
            if (record.event_type !== 'TASK_SOURCE_COMMIT_ACCEPTED' || record.actor !== 'gate' || record.outcome !== 'PASS'
                || String(record.timestamp_utc) < sinceUtc || !isPlainRecord(record.details)) return;
            const { commit_sha, parent_commit_sha } = record.details;
            if (typeof commit_sha === 'string' && typeof parent_commit_sha === 'string') commits.set(commit_sha, parent_commit_sha);
        } });
        if (isAuthenticatedTaskHistoryStatus(inspection.status)) commits.forEach((parent, commit) => parents.set(commit, parent));
    }
    for (let cursor = head; cursor !== from;) {
        const parent = parents.get(cursor);
        if (!parent) return false;
        parents.delete(cursor);
        cursor = parent;
    }
    const changed = readGitFingerprintProbe(repoRoot, ['-C', repoRoot, 'diff', '--name-only', '--no-renames', '-z', from, head, '--']);
    return findScopeOverlap(repoRoot, protectedFiles, changed.split('\0').filter(Boolean)).length === 0;
}

/** The recorded states of a task that finished at or after the moment and was not opened again; its history has to be intact. */
function readFinishedFileStates(repoRoot: string, taskId: string, sinceUtc: string): FinishedFileStates | null {
    const timelinePath = joinOrchestratorPath(repoRoot, `runtime/task-events/${taskId}.jsonl`);
    if (!hasEventSince(timelinePath, sinceUtc)
        || !isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath, taskId).status)) return null;
    let finished: FinishedFileStates | null = null;
    for (const { record } of readTaskTimelineJsonlEntries(timelinePath)) {
        if (!record) return null;
        if (REOPENING_EVENTS.has(String(record.event_type))) finished = null;
        if (record.event_type !== 'COMPLETION_GATE_PASSED' || record.actor !== 'gate' || record.outcome !== 'PASS') continue;
        const files = isPlainRecord(record.details) ? record.details.finished_files : null;
        finished = String(record.timestamp_utc ?? '') >= sinceUtc && isPlainRecord(files)
            ? Object.fromEntries(Object.entries(files).filter((entry): entry is [string, string | null] =>
                entry[1] === null || typeof entry[1] === 'string'))
            : null;
    }
    return finished;
}

/**
 * Files that are exactly as another task left them when it finished after this one had started. It does not matter whether
 * that state is committed; a file somebody changed afterwards is not among them.
 */
export function findFilesOfFinishedTasks(repoRoot: string, taskId: string, files: readonly string[]): Map<string, string> {
    const found = new Map<string, string>();
    const candidates = files.length > 0 ? readDoneTaskIds(repoRoot, taskId) : [];
    const { enteredAtUtc } = candidates.length > 0 ? readCurrentRun(repoRoot, taskId) : { enteredAtUtc: '' };
    if (!enteredAtUtc) return found;
    const states = new Map(files.map(file => [file, readFileState(repoRoot, file)]));
    for (const candidate of candidates) {
        if (files.every(file => found.has(file))) break;
        const finished = readFinishedFileStates(repoRoot, candidate, enteredAtUtc);
        if (!finished) continue;
        const left = new Map(Object.entries(finished).map(([file, state]) => [fileKey(file), state]));
        for (const file of files) {
            if (!found.has(file) && left.has(fileKey(file)) && left.get(fileKey(file)) === states.get(file)) found.set(file, candidate);
        }
    }
    return found;
}
