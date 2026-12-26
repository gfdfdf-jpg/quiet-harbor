import type {
    CatalogRowProvenance,
    DerivedCatalogProjection,
    SqliteCatalogCounts
} from './sqlite-catalog-contracts';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import { SQLITE_CATALOG_PROJECTION_TABLES_DELETE_ORDER } from './sqlite-catalog-migration';
import { insertProjectionRows } from './sqlite-catalog-projection-rows';
import {
    type CanonicalSourceRow,
    sourceIdForProvenance,
    validateCatalogProjection
} from './sqlite-catalog-validation';

export const SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS = 10_000;

export class CatalogProjectionRebuildRequiredError extends Error {
    readonly minimumRows: number;
    readonly maximumTransactionRows = SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS;

    constructor(minimumRows: number) {
        super(
            `Catalog projection requires at least ${minimumRows} normalized rows; `
            + `the synchronous transaction limit is ${SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS}. `
            + 'Use explicit rebuild orchestration.'
        );
        this.name = 'CatalogProjectionRebuildRequiredError';
        this.minimumRows = minimumRows;
    }
}

function projectionRowLowerBound(projection: DerivedCatalogProjection): number | null {
    if (!projection || typeof projection !== 'object') return null;
    const collections = [
        projection.canonicalSources,
        projection.tasks,
        projection.lifecycleEvents,
        projection.reviewAttempts,
        projection.reviewReceipts,
        projection.artifacts,
        projection.taskLedgers,
        projection.retentionStates,
        projection.metricSamples
    ];
    if (collections.some((collection) => !Array.isArray(collection))) return null;

    let rows = collections.reduce((total, collection) => total + collection.length, 0);
    if (rows > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) return rows;
    for (const sample of projection.metricSamples) {
        const labels = sample && typeof sample === 'object' ? sample.labels : null;
        if (!labels || typeof labels !== 'object' || Array.isArray(labels)) continue;
        for (const label in labels) {
            if (!Object.prototype.hasOwnProperty.call(labels, label)) continue;
            rows += 1;
            if (rows > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) return rows;
        }
    }
    return rows;
}

export function totalProjectionRows(counts: SqliteCatalogCounts): number {
    return Object.values(counts).reduce((total, count) => total + count, 0);
}

export function clearProjectionTables(database: CatalogDatabase): void {
    for (const tableName of SQLITE_CATALOG_PROJECTION_TABLES_DELETE_ORDER) {
        database.exec(`DELETE FROM ${tableName};`);
    }
}

const COUNT_QUERIES = Object.freeze({
    sources: 'SELECT count(*) AS count FROM canonical_sources',
    tasks: 'SELECT count(*) AS count FROM task_queue_rows',
    lifecycleEvents: 'SELECT count(*) AS count FROM lifecycle_events',
    reviewAttempts: 'SELECT count(*) AS count FROM review_attempts',
    reviewReceipts: 'SELECT count(*) AS count FROM review_receipts',
    artifacts: 'SELECT count(*) AS count FROM artifacts',
    taskLedgers: 'SELECT count(*) AS count FROM task_ledgers',
    retentionStates: 'SELECT count(*) AS count FROM retention_state',
    metricSamples: 'SELECT count(*) AS count FROM metric_samples',
    metricLabels: 'SELECT count(*) AS count FROM metric_labels'
});

function readCount(database: CatalogDatabase, sql: string): number {
    const row = database.prepare(sql).get() as Record<string, unknown> | undefined;
    const count = Number(row?.count);
    if (!Number.isSafeInteger(count) || count < 0) {
        throw new Error(`Catalog count query returned invalid value for '${sql}'.`);
    }
    return count;
}

export function readCatalogCounts(database: CatalogDatabase): SqliteCatalogCounts {
    return {
        sources: readCount(database, COUNT_QUERIES.sources),
        tasks: readCount(database, COUNT_QUERIES.tasks),
        lifecycleEvents: readCount(database, COUNT_QUERIES.lifecycleEvents),
        reviewAttempts: readCount(database, COUNT_QUERIES.reviewAttempts),
        reviewReceipts: readCount(database, COUNT_QUERIES.reviewReceipts),
        artifacts: readCount(database, COUNT_QUERIES.artifacts),
        taskLedgers: readCount(database, COUNT_QUERIES.taskLedgers),
        retentionStates: readCount(database, COUNT_QUERIES.retentionStates),
        metricSamples: readCount(database, COUNT_QUERIES.metricSamples),
        metricLabels: readCount(database, COUNT_QUERIES.metricLabels)
    };
}

export function readCurrentGeneration(database: CatalogDatabase): number {
    const row = database.prepare(
        'SELECT generation FROM catalog_state WHERE singleton_id = 1'
    ).get() as Record<string, unknown> | undefined;
    const generation = Number(row?.generation);
    if (!Number.isSafeInteger(generation) || generation < 0) {
        throw new Error('Catalog state has an invalid generation.');
    }
    return generation;
}

export function updateCatalogState(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection,
    generation: number
): void {
    database.prepare(`
        UPDATE catalog_state
        SET generation = ?, projection_status = 'ready', snapshot_sha256 = ?,
            refreshed_at_utc = ?, stale_reason = NULL, canonical_generation = ?
        WHERE singleton_id = 1
    `).run(
        generation,
        projection.snapshotSha256,
        projection.generatedAtUtc,
        projection.canonicalGeneration ?? null
    );
}

export function projectedCounts(
    projection: DerivedCatalogProjection,
    sourceCount: number
): SqliteCatalogCounts {
    return {
        sources: sourceCount,
        tasks: projection.tasks.length,
        lifecycleEvents: projection.lifecycleEvents.length,
        reviewAttempts: projection.reviewAttempts.length,
        reviewReceipts: projection.reviewReceipts.length,
        artifacts: projection.artifacts.length,
        taskLedgers: projection.taskLedgers.length,
        retentionStates: projection.retentionStates.length,
        metricSamples: projection.metricSamples.length,
        metricLabels: projection.metricSamples.reduce(
            (total, sample) => total + Object.keys(sample.labels).length,
            0
        )
    };
}

function projectionForSourceIds(
    projection: DerivedCatalogProjection,
    sourceIds: ReadonlySet<string>
): DerivedCatalogProjection {
    const includes = (row: { provenance: CatalogRowProvenance }): boolean => (
        sourceIds.has(sourceIdForProvenance(row.provenance))
    );
    return {
        ...projection,
        tasks: projection.tasks.filter(includes),
        lifecycleEvents: projection.lifecycleEvents.filter(includes),
        reviewAttempts: projection.reviewAttempts.filter(includes),
        reviewReceipts: projection.reviewReceipts.filter(includes),
        artifacts: projection.artifacts.filter(includes),
        taskLedgers: projection.taskLedgers.filter(includes),
        retentionStates: projection.retentionStates.filter(includes),
        metricSamples: projection.metricSamples.filter(includes)
    };
}

function readCurrentSourceHashes(database: CatalogDatabase): Map<string, string> {
    const rows = database.prepare(
        'SELECT source_id, content_sha256 FROM canonical_sources'
    ).all() as Record<string, unknown>[];
    return new Map(rows.map((row) => [String(row.source_id), String(row.content_sha256)]));
}

function determineChangedSourceIds(
    database: CatalogDatabase,
    sources: readonly CanonicalSourceRow[]
): Set<string> {
    const current = readCurrentSourceHashes(database);
    const next = new Map(sources.map((source) => [source.sourceId, source.contentSha256] as const));
    const changed = new Set<string>();
    for (const [sourceId, contentSha256] of next) {
        if (current.get(sourceId) !== contentSha256) changed.add(sourceId);
    }
    for (const sourceId of current.keys()) {
        if (!next.has(sourceId)) changed.add(sourceId);
    }
    return changed;
}

function populateChangedSourcesTable(database: CatalogDatabase, sourceIds: ReadonlySet<string>): void {
    database.exec(`
        CREATE TEMP TABLE IF NOT EXISTS catalog_changed_sources (
            source_id TEXT PRIMARY KEY
        ) WITHOUT ROWID;
        DELETE FROM catalog_changed_sources;
    `);
    const insert = database.prepare(
        'INSERT INTO catalog_changed_sources (source_id) VALUES (?)'
    );
    for (const sourceId of sourceIds) insert.run(sourceId);
}

function includeDependentArtifactSourceIds(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection,
    changedSourceIds: Set<string>
): void {
    if (changedSourceIds.size === 0) return;
    populateChangedSourcesTable(database, changedSourceIds);
    const currentDependentSources = database.prepare(`
        SELECT DISTINCT artifact.source_id
        FROM artifacts AS artifact
        INNER JOIN review_attempts AS attempt
            ON attempt.attempt_id = artifact.review_attempt_id
        WHERE attempt.source_id IN (SELECT source_id FROM catalog_changed_sources)
    `).all() as Array<{ source_id: string }>;
    for (const row of currentDependentSources) changedSourceIds.add(row.source_id);

    const nextAttemptSourceIds = new Map(
        projection.reviewAttempts.map((attempt) => [
            attempt.attemptId,
            sourceIdForProvenance(attempt.provenance)
        ] as const)
    );
    for (const artifact of projection.artifacts) {
        if (!artifact.reviewAttemptId) continue;
        const attemptSourceId = nextAttemptSourceIds.get(artifact.reviewAttemptId);
        if (attemptSourceId && changedSourceIds.has(attemptSourceId)) {
            changedSourceIds.add(sourceIdForProvenance(artifact.provenance));
        }
    }
}

function readChangedSourceRowCount(database: CatalogDatabase, sourceIds: ReadonlySet<string>): number {
    if (sourceIds.size === 0) return 0;
    populateChangedSourcesTable(database, sourceIds);
    const sourceTables = [
        'retention_state',
        'review_receipts',
        'artifacts',
        'review_attempts',
        'metric_samples',
        'lifecycle_events',
        'task_ledgers',
        'task_queue_rows'
    ];
    let count = sourceIds.size;
    for (const tableName of sourceTables) {
        const row = database.prepare(`
            SELECT count(*) AS count FROM ${tableName}
            WHERE source_id IN (SELECT source_id FROM catalog_changed_sources)
        `).get() as Record<string, unknown> | undefined;
        count += Number(row?.count || 0);
    }
    const labels = database.prepare(`
        SELECT count(*) AS count FROM metric_labels
        WHERE metric_id IN (
            SELECT metric_id FROM metric_samples
            WHERE source_id IN (SELECT source_id FROM catalog_changed_sources)
        )
    `).get() as Record<string, unknown> | undefined;
    return count + Number(labels?.count || 0);
}

function deleteChangedSourceRows(database: CatalogDatabase): void {
    database.exec(`
        DELETE FROM metric_labels
        WHERE metric_id IN (
            SELECT metric_id FROM metric_samples
            WHERE source_id IN (SELECT source_id FROM catalog_changed_sources)
        );
        DELETE FROM retention_state
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM review_receipts
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM artifacts
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM review_attempts
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM metric_samples
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM lifecycle_events
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM task_ledgers
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM task_queue_rows
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
        DELETE FROM canonical_sources
        WHERE source_id IN (SELECT source_id FROM catalog_changed_sources);
    `);
}

function sameCounts(left: SqliteCatalogCounts, right: SqliteCatalogCounts): boolean {
    return (Object.keys(left) as (keyof SqliteCatalogCounts)[])
        .every((key) => left[key] === right[key]);
}

/**
 * Replace only canonical sources whose content hash changed. The complete next
 * projection is validated before the writer transaction, while unchanged rows
 * stay in place. This is the normal incremental reconciliation path.
 */
export function reconcileCatalogProjection(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection
): { generation: number; counts: SqliteCatalogCounts } {
    const sources = validateCatalogProjection(projection);
    const changedSourceIds = determineChangedSourceIds(database, sources);
    includeDependentArtifactSourceIds(database, projection, changedSourceIds);
    const changedProjection = projectionForSourceIds(projection, changedSourceIds);
    const changedSources = sources.filter((source) => changedSourceIds.has(source.sourceId));
    const changedInsertCounts = projectedCounts(changedProjection, changedSources.length);
    const currentChangedRows = readChangedSourceRowCount(database, changedSourceIds);
    const changedRows = totalProjectionRows(changedInsertCounts) + currentChangedRows;
    if (changedRows > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) {
        throw new CatalogProjectionRebuildRequiredError(changedRows);
    }
    const expectedCounts = projectedCounts(projection, sources.length);

    database.exec('BEGIN IMMEDIATE;');
    try {
        const generation = readCurrentGeneration(database) + 1;
        markCatalogStateStale(database);
        database.exec('SAVEPOINT projection_reconcile;');
        populateChangedSourcesTable(database, changedSourceIds);
        deleteChangedSourceRows(database);
        insertProjectionRows(database, changedProjection, changedSources);
        const actualCounts = readCatalogCounts(database);
        if (!sameCounts(expectedCounts, actualCounts)) {
            throw new Error(
                `Catalog incremental reconciliation count mismatch: expected ${JSON.stringify(expectedCounts)}, `
                + `found ${JSON.stringify(actualCounts)}.`
            );
        }
        updateCatalogState(database, projection, generation);
        const foreignKeyFailures = database.prepare('PRAGMA foreign_key_check').all();
        if (foreignKeyFailures.length > 0) {
            throw new Error(`Catalog projection has ${foreignKeyFailures.length} foreign-key violation(s).`);
        }
        database.exec('RELEASE projection_reconcile;');
        database.exec('COMMIT;');
        return { generation, counts: actualCounts };
    } catch (error: unknown) {
        try {
            database.exec('ROLLBACK TO projection_reconcile;');
            database.exec('RELEASE projection_reconcile;');
            database.exec('COMMIT;');
        } catch {
            try {
                database.exec('ROLLBACK;');
            } catch {
                // Preserve the primary reconciliation failure.
            }
        }
        throw error;
    }
}

export function markCatalogStateStale(database: CatalogDatabase): void {
    database.prepare(`
        UPDATE catalog_state
        SET projection_status = 'stale', stale_reason = 'projection_refresh_failed'
        WHERE singleton_id = 1
    `).run();
}

function commitStaleStateAfterProjectionFailure(database: CatalogDatabase): void {
    try {
        database.exec('ROLLBACK TO projection_refresh;');
        database.exec('RELEASE projection_refresh;');
        database.exec('COMMIT;');
    } catch {
        try {
            database.exec('ROLLBACK;');
        } catch {
            // Preserve the original projection failure.
        }
    }
}

export function replaceCatalogProjection(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection
): { generation: number; counts: SqliteCatalogCounts } {
    const lowerBound = projectionRowLowerBound(projection);
    if (lowerBound !== null && lowerBound > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) {
        throw new CatalogProjectionRebuildRequiredError(lowerBound);
    }
    const sources = validateCatalogProjection(projection);
    const counts = projectedCounts(projection, sources.length);
    const totalRows = totalProjectionRows(counts);
    if (totalRows > SQLITE_CATALOG_MAX_SYNC_PROJECTION_ROWS) {
        throw new CatalogProjectionRebuildRequiredError(totalRows);
    }
    database.exec('BEGIN IMMEDIATE;');
    try {
        const generation = readCurrentGeneration(database) + 1;
        markCatalogStateStale(database);
        database.exec('SAVEPOINT projection_refresh;');
        clearProjectionTables(database);
        insertProjectionRows(database, projection, sources);
        updateCatalogState(database, projection, generation);
        const foreignKeyFailures = database.prepare('PRAGMA foreign_key_check').all();
        if (foreignKeyFailures.length > 0) {
            throw new Error(`Catalog projection has ${foreignKeyFailures.length} foreign-key violation(s).`);
        }
        database.exec('RELEASE projection_refresh;');
        database.exec('COMMIT;');
        return { generation, counts };
    } catch (error: unknown) {
        commitStaleStateAfterProjectionFailure(database);
        throw error;
    }
}
