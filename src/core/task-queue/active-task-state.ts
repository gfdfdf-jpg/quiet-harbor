import { TASK_QUEUE_FILENAME } from '../orchestration-constants';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { assertValidTaskId } from '../../gate-runtime/task-events-helpers';
import { parseCanonicalActiveTaskQueue, type CanonicalActiveTaskQueueRow } from '../task-md-table';
import { buildExactTaskIdReferencePattern } from '../task-ids';
import {
    describeDiscoveryError,
    isSingleLinkRegularFile,
    listTaskEventsDirectory,
    readTaskQueueContent
} from './task-discovery-sources';
import { isTaskQueueTerminalStatus, readTaskQueueStatusToken } from './task-queue-status';
import { parseTimelineTaskId, readTimelineEvidence } from './task-timeline-evidence';

export * from './task-queue-status';

const ACTIVE_TASK_RUNTIME_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export function isTaskQueueActiveStatus(statusCell: string | null): boolean {
    const statusToken = readTaskQueueStatusToken(statusCell);
    return statusToken === 'IN_PROGRESS'
        || statusToken === 'IN_REVIEW';
}

export function isTaskQueueDoneStatus(statusCell: string | null): boolean {
    return readTaskQueueStatusToken(statusCell) === 'DONE';
}

export function isTaskQueueBlockedStatus(statusCell: string | null): boolean {
    return readTaskQueueStatusToken(statusCell) === 'BLOCKED';
}

export function isTaskQueueSplitRequiredStatus(statusCell: string | null): boolean {
    return readTaskQueueStatusToken(statusCell) === 'SPLIT_REQUIRED';
}

export function isTaskQueueDecomposedStatus(statusCell: string | null): boolean {
    return readTaskQueueStatusToken(statusCell) === 'DECOMPOSED';
}

export { isTaskQueueTerminalStatus };

/** `missing` means the task-events directory is confirmed absent; any other read failure is `unknown`. */
export type RuntimeTaskDiscoveryStatus = 'complete' | 'missing' | 'unknown';

export interface RuntimeTaskState {
    activeTaskIds: Set<string>;
    confirmedActiveTaskIds: Set<string>;
    ambiguousTaskIds: Set<string>;
    terminalTaskIds: Set<string>;
    staleRuntimeActiveTaskIds: Set<string>;
    discoveryStatus: RuntimeTaskDiscoveryStatus;
    discoveryErrors: string[];
}

/**
 * Known IDs stay usable for diagnostics even when discovery is `unknown`;
 * an `unknown` result never proves that no other active task exists.
 */
export interface ActiveTaskDiscovery {
    activeTaskIds: Set<string>;
    queueRows: readonly CanonicalActiveTaskQueueRow[];
    discoveryStatus: 'complete' | 'unknown';
    discoveryErrors: string[];
    runtimeDiscoveryStatus: RuntimeTaskDiscoveryStatus;
    /**
     * Runtime-active tasks without journal activity inside the grace window that TASK.md no longer names anywhere.
     * Empty unless TASK.md was read and every Active Queue row parsed, so the absence proves the task left the queue.
     */
    unqueuedStaleRuntimeTaskIds: readonly string[];
}

export interface ResolveActiveTaskIdsOptions {
    includeAmbiguousRuntimeTasks?: boolean;
    includeStaleRuntimeActiveTasks?: boolean;
    respectTerminalQueueStatus?: boolean;
}

/** `unproven` keeps the task protected without confirming that it is active. */
type TimelineState = 'unproven' | 'active' | 'stale-active' | 'terminal' | 'ambiguous';

function readTimelineState(timelinePath: string, taskId: string): TimelineState {
    let content: string;
    let timelineMtimeMs = 0;
    try {
        const timelineEntry = fs.lstatSync(timelinePath);
        if (!isSingleLinkRegularFile(timelineEntry)) {
            // A linked, hard-linked or special timeline may carry another task's history; keep the task protected.
            return 'unproven';
        }
        timelineMtimeMs = timelineEntry.mtimeMs;
        content = fs.readFileSync(timelinePath, 'utf8');
    } catch {
        return 'unproven';
    }

    const evidence = readTimelineEvidence(content, taskId);
    if (!evidence) {
        return 'unproven';
    }
    const withinRuntimeGrace = timelineMtimeMs > 0
        && (Date.now() - timelineMtimeMs) <= ACTIVE_TASK_RUNTIME_GRACE_MS;
    if (isTaskQueueActiveStatus(evidence.latestStatus || '')) {
        return withinRuntimeGrace ? 'active' : 'stale-active';
    }
    if (withinRuntimeGrace && evidence.restartedAfterTerminal) {
        return 'active';
    }
    return isTaskQueueTerminalStatus(evidence.latestStatus || '') || evidence.hasCompletionGatePass
        ? 'terminal'
        : 'ambiguous';
}

function recordTimelineState(runtimeState: RuntimeTaskState, taskId: string, timelineState: TimelineState): void {
    if (timelineState === 'terminal') {
        runtimeState.terminalTaskIds.add(taskId);
        return;
    }
    if (timelineState === 'ambiguous') {
        runtimeState.ambiguousTaskIds.add(taskId);
        return;
    }
    runtimeState.activeTaskIds.add(taskId);
    if (timelineState !== 'unproven') {
        runtimeState.confirmedActiveTaskIds.add(taskId);
    }
    if (timelineState === 'stale-active') {
        runtimeState.staleRuntimeActiveTaskIds.add(taskId);
    }
}

/** Conflicting timelines give no stale, terminal or ambiguous authority, so every spelling stays fully active. */
function protectConflictedTimelines(runtimeState: RuntimeTaskState, conflicts: Iterable<ReadonlySet<string>>): void {
    for (const taskIds of conflicts) {
        for (const taskId of taskIds) {
            runtimeState.activeTaskIds.add(taskId);
            runtimeState.confirmedActiveTaskIds.delete(taskId);
            runtimeState.staleRuntimeActiveTaskIds.delete(taskId);
            runtimeState.terminalTaskIds.delete(taskId);
            runtimeState.ambiguousTaskIds.delete(taskId);
        }
    }
}

export function collectRuntimeTaskState(bundleRoot: string): RuntimeTaskState {
    const taskEventsDir = path.join(bundleRoot, 'runtime', 'task-events');
    const listing = listTaskEventsDirectory(bundleRoot, taskEventsDir);
    const runtimeState: RuntimeTaskState = {
        activeTaskIds: new Set<string>(),
        confirmedActiveTaskIds: new Set<string>(),
        ambiguousTaskIds: new Set<string>(),
        terminalTaskIds: new Set<string>(),
        staleRuntimeActiveTaskIds: new Set<string>(),
        discoveryStatus: listing.status,
        discoveryErrors: listing.status === 'unknown' ? [listing.error] : []
    };
    if (listing.status !== 'complete') {
        return runtimeState;
    }

    const firstTimelineTaskIds = new Map<string, string>();
    const conflictedTimelineTaskIds = new Map<string, Set<string>>();
    try {
        for (const entry of listing.entries) {
            const taskId = parseTimelineTaskId(entry);
            if (taskId === null) {
                continue;
            }
            const timelineKey = taskId.toLowerCase();
            const firstTaskId = firstTimelineTaskIds.get(timelineKey);
            if (firstTaskId !== undefined) {
                // Case-equivalent timelines cannot both be authoritative; the conflict is resolved after the scan.
                const conflicted = conflictedTimelineTaskIds.get(timelineKey) ?? new Set([firstTaskId]);
                conflicted.add(taskId);
                conflictedTimelineTaskIds.set(timelineKey, conflicted);
                continue;
            }
            firstTimelineTaskIds.set(timelineKey, taskId);
            // A folded extension or trimmed name is not the timeline that writers own (on a case-sensitive
            // filesystem it is a different file), so it may only keep the task protected, never release it.
            recordTimelineState(runtimeState, taskId, entry === `${taskId}.jsonl`
                ? readTimelineState(path.join(taskEventsDir, entry), taskId)
                : 'unproven');
        }
    } catch (error) {
        // Keep the IDs found so far for diagnostics, but never report a partial scan as complete.
        runtimeState.discoveryStatus = 'unknown';
        runtimeState.discoveryErrors.push(describeDiscoveryError('runtime task-events scan', taskEventsDir, error));
    }
    protectConflictedTimelines(runtimeState, conflictedTimelineTaskIds.values());
    return runtimeState;
}

/** Best-effort diagnostic view; authority consumers must use resolveActiveTaskDiscovery and check its status. */
export function resolveActiveTaskIds(
    targetRoot: string,
    bundleRoot: string,
    explicitTaskIds?: readonly string[],
    options: ResolveActiveTaskIdsOptions = {}
): Set<string> {
    return resolveActiveTaskDiscovery(targetRoot, bundleRoot, explicitTaskIds, options).activeTaskIds;
}

/** Returns null for complete discovery, otherwise the shared refusal diagnostic for `operation`. */
export function describeIncompleteActiveTaskDiscovery(discovery: ActiveTaskDiscovery, operation: string): string | null {
    if (discovery.discoveryStatus === 'complete') {
        return null;
    }
    return `Active task discovery is unknown, so ${operation} is refused: hidden active tasks cannot be excluded. `
        + `Known active tasks: ${[...discovery.activeTaskIds].sort().join(', ') || 'none'}. `
        + `Discovery errors: ${discovery.discoveryErrors.join('; ')}`;
}

export function assertActiveTaskDiscoveryComplete(discovery: ActiveTaskDiscovery, operation: string): void {
    const diagnostic = describeIncompleteActiveTaskDiscovery(discovery, operation);
    if (diagnostic) {
        throw new Error(diagnostic);
    }
}

/** Active rows that TASK.md names, with the reason why the queue may hide another active task, or null. */
function readQueueActiveTaskIds(
    queue: ReturnType<typeof parseCanonicalActiveTaskQueue>,
    taskPath: string,
    respectTerminalQueueStatus: boolean
): { taskIds: Set<string>; queueError: string | null } {
    const taskIds = new Set<string>();
    // A queue whose section cannot be found hides its active rows, so it cannot prove that no task is active.
    // Rows of a second table under Active Queue are unread, so an active task there would be invisible to update; so
    // is a row with a wrong cell count (an unescaped | in its notes, for example).
    const unreadRows = respectTerminalQueueStatus
        ? queue.diagnostics?.find(item => item.kind === 'second_table' || item.kind === 'malformed_row') ?? null
        : null;
    let queueError: string | null = !queue.found
        ? `task queue TASK.md: ${queue.unavailableReason} Restore the "## Active Queue" heading and its canonical table header (${taskPath}).`
        : unreadRows?.kind === 'malformed_row'
            ? `${unreadRows.message} The row is not read, so it may hide an active task. Write a | inside a cell as \\| `
                + `and keep 9 cells in the row (${taskPath}).`
            : unreadRows?.message ?? null;
    for (const row of queue.rows) {
        if (!isTaskQueueActiveStatus(row.status)) {
            continue;
        }
        try {
            taskIds.add(assertValidTaskId(row.taskId));
        } catch {
            if (respectTerminalQueueStatus && row.taskId.startsWith('t-')) {
                queueError ??= `TASK.md line ${row.lineIndex + 1}: invalid active task ID ${JSON.stringify(row.taskId)}. `
                    + `Correct the task ID before retrying (${taskPath})`;
            }
        }
    }
    return { taskIds, queueError };
}

/** A confirmed active task yields to a terminal queue row of the same task; an unproven one stays protected. */
function mergeRuntimeTaskIds(
    activeTaskIds: Set<string>,
    runtimeTaskState: RuntimeTaskState,
    selection: { includeStale: boolean; includeAmbiguous: boolean; terminalQueueIds?: ReadonlySet<string> }
): void {
    for (const taskId of runtimeTaskState.activeTaskIds) {
        if (!selection.includeStale && runtimeTaskState.staleRuntimeActiveTaskIds.has(taskId)) {
            continue;
        }
        if (selection.terminalQueueIds?.has(taskId.toLowerCase()) && runtimeTaskState.confirmedActiveTaskIds.has(taskId)) {
            continue;
        }
        activeTaskIds.add(taskId);
    }
    if (selection.includeAmbiguous) {
        for (const taskId of runtimeTaskState.ambiguousTaskIds) {
            activeTaskIds.add(taskId);
        }
    }
}

export function resolveActiveTaskDiscovery(
    targetRoot: string,
    bundleRoot: string,
    explicitTaskIds?: readonly string[],
    options: ResolveActiveTaskIdsOptions = {}
): ActiveTaskDiscovery {
    const activeTaskIds = new Set<string>();
    const includeAmbiguous = options.includeAmbiguousRuntimeTasks ?? true;
    const includeStale = options.includeStaleRuntimeActiveTasks ?? true;
    for (const explicitTaskId of explicitTaskIds || []) {
        try {
            activeTaskIds.add(assertValidTaskId(explicitTaskId));
        } catch {
            // ignore invalid explicit values in best-effort active-task discovery
        }
    }

    const runtimeTaskState = collectRuntimeTaskState(bundleRoot);
    // A missing TASK.md has no queue to read; one that exists but cannot be read hides queue-only active tasks.
    const buildDiscovery = (
        queueError: string | null = null,
        queueRows: readonly CanonicalActiveTaskQueueRow[] = [],
        unqueuedStaleRuntimeTaskIds: readonly string[] = []
    ): ActiveTaskDiscovery => ({
        activeTaskIds,
        queueRows,
        discoveryStatus: runtimeTaskState.discoveryStatus === 'unknown' || queueError ? 'unknown' : 'complete',
        discoveryErrors: queueError ? [...runtimeTaskState.discoveryErrors, queueError] : [...runtimeTaskState.discoveryErrors],
        runtimeDiscoveryStatus: runtimeTaskState.discoveryStatus,
        unqueuedStaleRuntimeTaskIds: queueError ? [] : unqueuedStaleRuntimeTaskIds
    });

    if (!options.respectTerminalQueueStatus) {
        mergeRuntimeTaskIds(activeTaskIds, runtimeTaskState, { includeStale, includeAmbiguous: false });
    }

    const taskPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    const { content, error: readError } = readTaskQueueContent(taskPath);
    if (content === null) {
        // Known runtime and explicit IDs stay usable for diagnostics; an unknown status refuses destructive use.
        mergeRuntimeTaskIds(activeTaskIds, runtimeTaskState, { includeStale, includeAmbiguous });
        return buildDiscovery(readError);
    }

    const queue = parseCanonicalActiveTaskQueue(content);
    const terminalQueueIds = options.respectTerminalQueueStatus && runtimeTaskState.discoveryStatus !== 'unknown'
        && !queue.diagnostics?.length
        ? new Set(queue.rows.filter(row => isTaskQueueTerminalStatus(row.status)).map(row => row.taskId.toLowerCase()))
        : undefined;
    const { taskIds: taskMdActiveTaskIds, queueError } = readQueueActiveTaskIds(
        queue, taskPath, Boolean(options.respectTerminalQueueStatus)
    );

    for (const taskId of taskMdActiveTaskIds) {
        if (!options.respectTerminalQueueStatus
            && runtimeTaskState.terminalTaskIds.has(taskId) && !runtimeTaskState.activeTaskIds.has(taskId)) {
            continue;
        }
        activeTaskIds.add(taskId);
    }

    mergeRuntimeTaskIds(activeTaskIds, runtimeTaskState, { includeStale, includeAmbiguous, terminalQueueIds });
    const queueContent = content.toLowerCase();
    const unqueuedStaleRuntimeTaskIds = queue.diagnostics?.length ? [] : [...runtimeTaskState.staleRuntimeActiveTaskIds]
        .filter(taskId => !buildExactTaskIdReferencePattern(taskId.toLowerCase()).test(queueContent)).sort();
    return buildDiscovery(queueError, queue.rows, unqueuedStaleRuntimeTaskIds);
}
