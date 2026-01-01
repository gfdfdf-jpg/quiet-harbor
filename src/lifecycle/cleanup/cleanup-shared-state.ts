import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_METRICS_FILE_NAME, LATEST_FULL_SUITE_VALIDATION_POINTER_PATH } from '../../core/constants';
import { bindContainedDestination, removeBoundContainedPath } from '../../core/contained-filesystem';
import { taskIdsEqualCaseInsensitive } from '../../core/task-ids';
import { invalidateIndex as invalidateReviewsIndex } from '../../gate-runtime/reviews-index';
import {
    cleanupStaleTaskEventLocks,
    pruneAggregateLogLocked,
    pruneAggregateTaskRecordsLocked
} from '../../gate-runtime/task-events';
import { removeAggregateTaskRecords } from '../../gate-runtime/timeline/task-events-retention';
import { pruneTimelineSummaryEntries } from '../../gate-runtime/timeline-summary';
import { pruneMetricsFile, withMetricsFileLock } from '../../runtime/toxin-metrics';
import type { CleanupItem, CleanupResult } from './cleanup-types';
import { listRuntimeCleanupSideEffectActionsForRemovedCategories } from './runtime-cleanup-ownership';

export function applyTaskPurgeSharedSideEffects(
    runtimeDir: string,
    removed: CleanupItem[],
    dryRun: boolean,
    taskIdsForSharedPrune?: readonly string[]
): Array<{ path: string; message: string }> {
    const errors: Array<{ path: string; message: string }> = [];
    const taskIdsToPrune = Array.from(new Set(
        taskIdsForSharedPrune ?? removed.map((item) => item.taskId).filter((taskId): taskId is string => Boolean(taskId))
    ));
    if (dryRun || (removed.length === 0 && taskIdsToPrune.length === 0)) {
        return errors;
    }
    const actions = listRuntimeCleanupSideEffectActionsForRemovedCategories(
        new Set(removed.map((item) => item.category))
    );
    const effectiveActions = new Set(actions);
    if (taskIdsForSharedPrune && taskIdsToPrune.length > 0) {
        effectiveActions.add('prune-all-tasks-aggregate');
        effectiveActions.add('prune-timeline-summary');
    }
    if (taskIdsToPrune.length === 0) {
        effectiveActions.delete('prune-all-tasks-aggregate');
    }
    for (const action of effectiveActions) {
        const targetPath = action === 'invalidate-reviews-index'
            ? path.join(runtimeDir, 'reviews')
            : path.join(runtimeDir, 'task-events');
        try {
            if (action === 'invalidate-reviews-index') {
                invalidateReviewsIndex(targetPath);
            } else if (action === 'prune-timeline-summary') {
                pruneTimelineSummaryEntries(targetPath);
            } else if (action === 'prune-all-tasks-aggregate') {
                for (const taskId of taskIdsToPrune) {
                    pruneAggregateTaskRecordsLocked(targetPath, taskId);
                }
            }
        } catch (error: unknown) {
            errors.push({
                path: targetPath,
                message: error instanceof Error ? error.message : String(error)
            });
        }
    }
    return errors;
}

export function buildTaskPurgeSharedIndexOperations(removed: readonly CleanupItem[], explicitTaskIds: readonly string[]): string[] {
    const actions = listRuntimeCleanupSideEffectActionsForRemovedCategories(
        new Set(removed.map((item) => item.category))
    );
    const effectiveActions = new Set(actions);
    if (explicitTaskIds.length > 0) {
        effectiveActions.add('prune-all-tasks-aggregate');
        effectiveActions.add('prune-timeline-summary');
    } else {
        effectiveActions.delete('prune-all-tasks-aggregate');
    }
    return Array.from(effectiveActions).sort();
}

export function trimAggregateLog(
    runtimeDir: string,
    maxLines: number,
    activeTaskIds: ReadonlySet<string>
): CleanupResult['aggregateRetention'] {
    if (maxLines > 0) {
        try {
            return pruneAggregateLogLocked(path.join(runtimeDir, 'task-events'), maxLines, {}, activeTaskIds);
        } catch {
            // Best-effort cleanup.
        }
    }
    return undefined;
}

export function trimMetricsLog(runtimeDir: string, maxLines: number): CleanupResult['metricsRetention'] {
    if (maxLines > 0) {
        try {
            const pruned = pruneMetricsFile(path.join(runtimeDir, 'metrics.jsonl'), maxLines);
            return {
                pruned: pruned.pruned,
                lines_before: pruned.linesBefore,
                lines_after: pruned.linesAfter
            };
        } catch {
            // Best-effort cleanup.
        }
    }
    return undefined;
}

export function pruneSingleTaskMetrics(bundleRoot: string, taskId: string): Array<{ path: string; message: string }> {
    const metricsPath = path.join(bundleRoot, 'runtime', DEFAULT_METRICS_FILE_NAME);
    const pointerPath = path.join(bundleRoot, LATEST_FULL_SUITE_VALIDATION_POINTER_PATH);
    const pointers = [pointerPath, `${pointerPath}.pending`];
    try {
        if (![metricsPath, ...pointers].some(file => fs.existsSync(file))) return [];
        const pruned = withMetricsFileLock(metricsPath, false, () => {
            const metrics = bindContainedDestination(bundleRoot, metricsPath);
            if (!metrics.missingAt) removeAggregateTaskRecords(metrics.path, taskId);
            for (const pointer of pointers) {
                const binding = bindContainedDestination(bundleRoot, pointer);
                if (binding.missingAt) continue;
                const record = JSON.parse(fs.readFileSync(binding.path, 'utf8')) as { task_id?: unknown } | null;
                if (typeof record?.task_id === 'string' && taskIdsEqualCaseInsensitive(record.task_id, taskId)) {
                    removeBoundContainedPath(binding);
                }
            }
            return true;
        });
        if (!pruned) throw new Error(`Could not acquire the metrics lock for '${metricsPath}'.`);
        return [];
    } catch (error: unknown) {
        return [{ path: metricsPath, message: error instanceof Error ? error.message : String(error) }];
    }
}

export function cleanupGcTaskEventLocks(
    bundleRoot: string,
    lockCandidates: readonly CleanupItem[],
    dryRun: boolean
): { items: CleanupItem[]; cleanedCount: number } {
    try {
        const lockResult = cleanupStaleTaskEventLocks(bundleRoot, { dryRun });
        const lockNames = dryRun ? lockResult.removable_stale_locks : lockResult.removed_locks;
        const candidatesByName = new Map(lockCandidates.map((item) => [path.basename(item.path), item]));
        return {
            items: lockNames
                .map((lockName) => candidatesByName.get(lockName))
                .filter((item): item is NonNullable<typeof item> => item != null),
            cleanedCount: lockNames.length
        };
    } catch {
        // Best-effort cleanup.
        return { items: [], cleanedCount: 0 };
    }
}
