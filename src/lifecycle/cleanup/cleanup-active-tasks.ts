import * as path from 'node:path';
import {
    assertActiveTaskDiscoveryComplete,
    describeIncompleteActiveTaskDiscovery,
    isTaskQueueDoneStatus,
    resolveActiveTaskDiscovery,
    type ResolveActiveTaskIdsOptions
} from '../../core/active-task-state';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { buildExactTaskIdReferencePattern, taskIdsEqualCaseInsensitive } from '../../core/task-ids';
import { parseCanonicalActiveTaskQueue, type CanonicalActiveTaskQueueRow } from '../../core/task-md-table';
import { readTaskQueueContent } from '../../core/task-queue/task-discovery-sources';

interface CleanupActiveTaskDiscovery {
    activeTaskIds: Set<string>;
    queueRows: readonly CanonicalActiveTaskQueueRow[];
    /** Dry-run-only diagnostic explaining why the confirmed operation would be refused. */
    discoveryErrors: Array<{ path: string; message: string }>;
    unqueuedStaleRuntimeTaskIds: readonly string[];
}

/** Dry runs stay readable on unknown discovery but report it; any removal requires complete discovery. */
export function resolveCleanupActiveTaskIds(
    targetRoot: string,
    bundleRoot: string,
    explicitTaskIds: readonly string[] | undefined,
    destructive: boolean,
    operation: string,
    options: ResolveActiveTaskIdsOptions = {}
): CleanupActiveTaskDiscovery {
    const discovery = resolveActiveTaskDiscovery(targetRoot, bundleRoot, explicitTaskIds, options);
    if (destructive) {
        assertActiveTaskDiscoveryComplete(discovery, operation);
    }
    const diagnostic = describeIncompleteActiveTaskDiscovery(discovery, `confirmed ${operation}`);
    // Runtime discovery that is not unknown leaves the queue as the source of the incomplete result.
    const diagnosticPath = discovery.runtimeDiscoveryStatus === 'unknown'
        ? path.join(bundleRoot, 'runtime', 'task-events')
        : path.join(targetRoot, 'TASK.md');
    return {
        activeTaskIds: discovery.activeTaskIds,
        queueRows: discovery.queueRows,
        discoveryErrors: diagnostic ? [{ path: diagnosticPath, message: diagnostic }] : [],
        unqueuedStaleRuntimeTaskIds: diagnostic ? [] : discovery.unqueuedStaleRuntimeTaskIds
    };
}

/**
 * A confirmed run refuses unknown discovery before it opens its mutation journal, so a rejected (for example linked)
 * runtime receives no generation metadata either. The run itself checks discovery again before any deletion.
 */
export function assertDiscoveryCompleteBeforeJournal(
    targetRoot: string,
    bundleRoot: string,
    explicitTaskIds: readonly string[] | undefined,
    operation: string
): void {
    assertActiveTaskDiscoveryComplete(resolveActiveTaskDiscovery(targetRoot, bundleRoot, explicitTaskIds), operation);
}

export function findActiveTaskIdMatch(activeTaskIds: ReadonlySet<string>, taskId: string): string | null {
    for (const activeTaskId of activeTaskIds) {
        if (taskIdsEqualCaseInsensitive(activeTaskId, taskId)) {
            return activeTaskId;
        }
    }
    return null;
}

export function readWipPurgeEligibility(targetRoot: string, activeTaskIds: ReadonlySet<string>) {
    const { content } = readTaskQueueContent(path.join(targetRoot, TASK_QUEUE_FILENAME));
    if (content === null) return undefined;
    const queue = parseCanonicalActiveTaskQueue(content);
    if (!queue.found || queue.diagnostics?.length) return undefined;
    const done = new Set(queue.rows.filter(row => isTaskQueueDoneStatus(row.status)).map(row => row.taskId));
    const queueText = content.toLowerCase();
    return (taskId: string) => !findActiveTaskIdMatch(activeTaskIds, taskId)
        && (done.has(taskId) || !buildExactTaskIdReferencePattern(taskId.toLowerCase()).test(queueText));
}
