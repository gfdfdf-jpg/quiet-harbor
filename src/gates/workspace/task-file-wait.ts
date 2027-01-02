import * as fs from 'node:fs';

import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { writeFileAtomically } from '../../core/filesystem';
import { isPathRealpathInsideRoot, joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { extractTaskDependencyIds } from '../next-step/next-step-task-queue-child-links';
import { readCurrentRun } from './task-file-claims';
import type { UnfinishedTaskConflict } from './unfinished-task-files';

type Entries = ReadonlyMap<string, TaskQueueEntry>;
type Conflict = UnfinishedTaskConflict;

/** A refused expansion has no new classification. Remember only the request, never a right to edit. */
function waitPath(root: string, id: string): string {
    return joinOrchestratorPath(root, 'runtime/task-file-waits/' + id + '.json');
}

function attempt(root: string, id: string) {
    const run = readCurrentRun(root, id);
    const integrity = run.entry?.integrity;
    return run.authentic && isPlainRecord(integrity) && typeof integrity.event_sha256 === 'string'
        ? { entry: integrity.event_sha256, builds: run.builds } : null;
}

export function rememberFileWait(root: string, id: string, conflicts: readonly Conflict[]): void {
    try {
        const file = waitPath(root, id);
        const current = attempt(root, id);
        if (!current || !isPathRealpathInsideRoot(file, root, { allowMissing: true })) return;
        const owners = conflicts.map(c => ({ ...c, entry: attempt(root, c.taskId)?.entry }));
        writeFileAtomically(file, JSON.stringify({ ...current, owners }), { fsync: false });
    } catch { /* An advisory notice cannot hold up an owner or grant access. */ }
}

export function readFileWait(root: string, id: string, entries: Entries, forRequester = false): Conflict[] {
    try {
        const file = waitPath(root, id);
        if (!isTaskQueueActiveStatus(entries.get(id)?.status ?? null) || !fs.existsSync(file)
            || !isPathRealpathInsideRoot(file, root) || fs.lstatSync(file).size > 65536) return [];
        const data: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        const current = attempt(root, id);
        // A requester that went on to build without the file no longer holds up its owner.
        if (!current || !isPlainRecord(data) || !Array.isArray(data.owners)
            || data.entry !== current.entry || data.builds !== current.builds) return [];
        return data.owners.flatMap(owner => {
            if (!isPlainRecord(owner) || typeof owner.taskId !== 'string' || owner.taskId === id
                || !owner.entry
                || (!forRequester && (!isTaskQueueActiveStatus(entries.get(owner.taskId)?.status ?? null)
                    || owner.entry !== attempt(root, owner.taskId)?.entry))
                || !Array.isArray(owner.files) || !owner.files.length
                || !owner.files.every(f => typeof f === 'string' && f && !/[\r\n\0]/u.test(f))) return [];
            return [{ taskId: owner.taskId, files: owner.files as string[] }];
        });
    } catch { return []; }
}

export interface FileWaitOrder {
    first: string;
    cycle: string[];
    waits: Map<string, readonly Conflict[]>;
}

/** Prefer a prerequisite. For otherwise independent tasks use queue priority, progress, first entry and a stable tie break. */
function chooseFirst(root: string, ids: string[], entries: Entries): string {
    const ranks = new Map(ids.map(id => {
        const row = entries.get(id);
        const run = readCurrentRun(root, id);
        const priority = /^P(\d+)$/iu.exec(row?.priority ?? '');
        return [id, {
            dependencies: extractTaskDependencyIds(row?.notes ?? null, entries.keys()),
            priority: priority ? Number(priority[1]) : Number.MAX_SAFE_INTEGER,
            progress: run.authentic ? run.progress : 0,
            entered: run.authentic && run.enteredAtUtc || '~'
        }];
    }));
    const eligible = ids.filter(id => !ranks.get(id)!.dependencies.some(dep => ranks.has(dep) && dep !== id));
    return (eligible.length ? eligible : ids).slice().sort((a, b) => {
        const left = ranks.get(a)!, right = ranks.get(b)!;
        return left.priority - right.priority || right.progress - left.progress
            || (left.entered < right.entered ? -1 : left.entered > right.entered ? 1 : a.localeCompare(b));
    })[0];
}

/** Follow every outstanding edge. An owner that can finish takes precedence over a circular chain. */
export function orderFileWaits(root: string, id: string, initial: readonly Conflict[], entries: Entries,
    current: (taskId: string) => readonly Conflict[]): FileWaitOrder {
    const edges = (task: string, known: readonly Conflict[]) => {
        const pending = readFileWait(root, task, entries);
        if (!pending.length) return known;
        const paths = new Map<string, Set<string>>();
        for (const c of [...known, ...pending]) {
            const files = paths.get(c.taskId) ?? new Set<string>();
            for (const file of c.files) files.add(file);
            paths.set(c.taskId, files);
        }
        return [...paths].map(([taskId, files]) => ({ taskId, files: [...files].sort() }));
    };
    const waits = new Map<string, readonly Conflict[]>([[id, edges(id, initial)]]);
    for (const [, conflicts] of waits) {
        for (const { taskId } of conflicts) {
            if (!waits.has(taskId)) waits.set(taskId, edges(taskId, current(taskId)));
        }
    }
    const ready = [...waits].filter(([, conflicts]) => !conflicts.length).map(([taskId]) => taskId);
    if (ready.length) return { first: ready.length === 1 ? ready[0] : chooseFirst(root, ready, entries), cycle: [], waits };
    // A sink component cannot be waiting on another group. Exclude callers leading into that cycle.
    const reachable = (from: string) => {
        const seen = new Set([from]);
        for (const task of seen) for (const edge of waits.get(task)!) seen.add(edge.taskId);
        return [...seen].sort();
    };
    const cycle = [...waits.keys()].sort().map(reachable).sort((a, b) => a.length - b.length)[0];
    return { first: chooseFirst(root, cycle, entries), cycle, waits };
}

export function describeFileOrder(order: FileWaitOrder): string {
    const { cycle, first, waits } = order;
    if (!cycle.length) return `Continue with ${first} first: run next-step "${first}". `;
    const pending = cycle.filter(id => id !== first);
    const paths = cycle.flatMap(id => waits.get(id)!.map(c => `${id} needs ${c.files.join(', ')} from ${c.taskId}`));
    return `These tasks wait for each other. ${paths.join('; ')}. Priority: ${first}. `
        + `Coordinator: pause ${pending.join(', ')} and confirm their writers have stopped before handing off any file. `
        + `If the requests are optional, continue ${first} with its own files and defer shared checks until both sides finish. `
        + 'Keep unrelated work and the index intact. Preserve unfinished edits separately before releasing a changed file. '
        + `After ${first} commits, reread the files and run next-step for the paused tasks. Do not reset or poll. `;
}
