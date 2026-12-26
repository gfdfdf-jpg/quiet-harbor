import type {
    DerivedCatalogProjection,
    SqliteCatalogCounts,
    SqliteCatalogRebuildOptions
} from './sqlite-catalog-contracts';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import {
    SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS,
    clearProjectionTables,
    markCatalogStateStale,
    projectedCounts,
    readCurrentGeneration,
    totalProjectionRows,
    updateCatalogState
} from './sqlite-catalog-projection';
import {
    insertArtifacts,
    insertLifecycleEvents,
    insertMetricLabels,
    insertMetricSamples,
    insertRetentionState,
    insertReviewAttempts,
    insertReviewReceipts,
    insertSources,
    insertTaskLedgers,
    insertTasks,
    metricLabelRows
} from './sqlite-catalog-projection-rows';
import { validateCatalogProjection } from './sqlite-catalog-validation';

function normalizeRebuildBatchSize(value: number | undefined): number {
    if (value === undefined) return 1_000;
    if (!Number.isSafeInteger(value) || value < 1 || value > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) {
        throw new Error(
            `Catalog rebuild batchSize must be an integer from 1 through ${SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS}.`
        );
    }
    return value;
}

function runRebuildBatch(
    database: CatalogDatabase,
    callback: () => void
): void {
    database.exec('BEGIN IMMEDIATE;');
    try {
        callback();
        database.exec('COMMIT;');
    } catch (error: unknown) {
        try {
            database.exec('ROLLBACK;');
        } catch {
            // Preserve the original rebuild failure.
        }
        throw error;
    }
}

/**
 * Explicit maintenance rebuild. Unlike the interactive replacement path this
 * accepts large projections, keeps catalog_state stale throughout the rebuild,
 * and commits bounded batches so one synchronous transaction is never
 * unbounded. Callers must provide canonical fallback while it runs.
 */
export function rebuildCatalogProjection(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection,
    options: SqliteCatalogRebuildOptions = {}
): { generation: number; counts: SqliteCatalogCounts } {
    const sources = validateCatalogProjection(projection);
    const counts = projectedCounts(projection, sources.length);
    const totalRows = totalProjectionRows(counts);
    const batchSize = normalizeRebuildBatchSize(options.batchSize);
    const nextGeneration = readCurrentGeneration(database) + 1;
    let completedRows = 0;
    const insertInBatches = <T>(
        phase: string,
        rows: Iterable<T>,
        insert: (database: CatalogDatabase, batch: readonly T[]) => void
    ): void => {
        let batch: T[] = [];
        const flush = (): void => {
            const full = batch;
            batch = [];
            runRebuildBatch(database, () => insert(database, full));
            completedRows += full.length;
            options.onProgress?.({ phase, completedRows, totalRows });
        };
        for (const row of rows) {
            batch.push(row);
            if (batch.length === batchSize) flush();
        }
        if (batch.length > 0) flush();
    };

    runRebuildBatch(database, () => {
        markCatalogStateStale(database);
        clearProjectionTables(database);
    });

    try {
        insertInBatches('canonical_sources', sources, insertSources);
        insertInBatches('task_queue_rows', projection.tasks, insertTasks);
        insertInBatches('lifecycle_events', projection.lifecycleEvents, insertLifecycleEvents);
        insertInBatches('review_attempts', projection.reviewAttempts, insertReviewAttempts);
        insertInBatches('review_receipts', projection.reviewReceipts, insertReviewReceipts);
        insertInBatches('artifacts', projection.artifacts, insertArtifacts);
        insertInBatches('task_ledgers', projection.taskLedgers, insertTaskLedgers);
        insertInBatches('retention_state', projection.retentionStates, insertRetentionState);
        insertInBatches('metric_samples', projection.metricSamples, insertMetricSamples);
        insertInBatches('metric_labels', metricLabelRows(projection.metricSamples), insertMetricLabels);

        runRebuildBatch(database, () => {
            const foreignKeyFailures = database.prepare('PRAGMA foreign_key_check').all();
            if (foreignKeyFailures.length > 0) {
                throw new Error(`Catalog rebuild has ${foreignKeyFailures.length} foreign-key violation(s).`);
            }
            updateCatalogState(database, projection, nextGeneration);
        });
        options.onProgress?.({ phase: 'complete', completedRows: totalRows, totalRows });
        return { generation: nextGeneration, counts };
    } catch (error: unknown) {
        try {
            runRebuildBatch(database, () => markCatalogStateStale(database));
        } catch {
            // The live catalog remains ineligible; preserve the primary failure.
        }
        throw error;
    }
}
