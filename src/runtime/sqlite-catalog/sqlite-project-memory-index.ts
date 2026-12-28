import * as path from 'node:path';

import { PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH } from '../../core/project-memory';
import type {
    ProjectMemoryIndexInspection,
    ProjectMemoryIndexRefreshResult,
    ProjectMemoryRelationshipResult,
    ProjectMemorySearchOptions,
    ProjectMemorySearchResult
} from './sqlite-catalog-contracts';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import { errorMessage } from './sqlite-catalog-errors';
import {
    changedMemorySourcePaths,
    indexProjectionMatches,
    replaceIndexedMemory
} from './sqlite-project-memory-rows';
import {
    buildMemorySnapshot,
    snapshotSourceFingerprintsKey,
    type MemorySnapshot
} from './sqlite-project-memory-snapshot';
import {
    ProjectMemorySourceError,
    currentSourceFingerprintsKey
} from './sqlite-project-memory-source';

const MAX_PROJECT_MEMORY_QUERY_CHARS = 256;
const MAX_PROJECT_MEMORY_QUERY_TOKENS = 12;
const DEFAULT_PROJECT_MEMORY_SEARCH_LIMIT = 20;
const MAX_PROJECT_MEMORY_SEARCH_LIMIT = 50;

interface ReadyIndexCacheEntry {
    readonly repoRoot: string;
    readonly stateKey: string;
    readonly dataVersion: number;
    readonly sourceFingerprintsKey: string;
    readonly inspection: ProjectMemoryIndexInspection;
}

interface IndexStateRow {
    readonly status: 'empty' | 'ready' | 'stale';
    readonly snapshotSha256: string | null;
    readonly indexedAtUtc: string | null;
    readonly sourceCount: number;
    readonly entityCount: number;
    readonly relationshipCount: number;
}

const readyIndexCache = new WeakMap<CatalogDatabase, ReadyIndexCacheEntry>();

function indexStateKey(state: IndexStateRow): string {
    return [
        state.status,
        state.snapshotSha256 || '',
        state.indexedAtUtc || '',
        state.sourceCount,
        state.entityCount,
        state.relationshipCount
    ].join('\0');
}

function readDataVersion(database: CatalogDatabase): number {
    const row = database.prepare('PRAGMA data_version').get() as Record<string, unknown> | undefined;
    const value = Number(row?.data_version);
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error('SQLite data_version is invalid.');
    }
    return value;
}

function readIndexState(database: CatalogDatabase): IndexStateRow {
    const row = database.prepare(`
        SELECT index_status, snapshot_sha256, indexed_at_utc,
               source_count, entity_count, relationship_count
        FROM project_memory_index_state
        WHERE singleton_id = 1
    `).get() as Record<string, unknown> | undefined;
    const status = String(row?.index_status || '');
    if (status !== 'empty' && status !== 'ready' && status !== 'stale') {
        throw new Error('Project-memory index state is invalid.');
    }
    return {
        status,
        snapshotSha256: typeof row?.snapshot_sha256 === 'string' ? row.snapshot_sha256 : null,
        indexedAtUtc: typeof row?.indexed_at_utc === 'string' ? row.indexed_at_utc : null,
        sourceCount: Number(row?.source_count || 0),
        entityCount: Number(row?.entity_count || 0),
        relationshipCount: Number(row?.relationship_count || 0)
    };
}

function readActualIndexCounts(database: CatalogDatabase): {
    readonly sourceCount: number;
    readonly entityCount: number;
    readonly relationshipCount: number;
    readonly ftsCount: number;
} {
    const row = database.prepare(`
        SELECT
            (SELECT count(*) FROM project_memory_documents) AS source_count,
            (SELECT count(*) FROM project_memory_entities) AS entity_count,
            (SELECT count(*) FROM project_memory_relationships) AS relationship_count,
            (SELECT count(*) FROM project_memory_fts) AS fts_count
    `).get() as Record<string, unknown> | undefined;
    return {
        sourceCount: Number(row?.source_count || 0),
        entityCount: Number(row?.entity_count || 0),
        relationshipCount: Number(row?.relationship_count || 0),
        ftsCount: Number(row?.fts_count || 0)
    };
}

function inspectionFromSourceError(error: unknown): ProjectMemoryIndexInspection {
    const sourcePath = error instanceof ProjectMemorySourceError ? error.sourcePath : PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH;
    return {
        status: 'unavailable',
        snapshotSha256: null,
        indexedAtUtc: null,
        sourceCount: 0,
        entityCount: 0,
        relationshipCount: 0,
        changedSources: [sourcePath],
        diagnostic: errorMessage(error, 'unknown project-memory index error')
    };
}

function inspectSqliteProjectMemoryIndexSnapshot(
    database: CatalogDatabase,
    snapshot: MemorySnapshot
): ProjectMemoryIndexInspection {
    const dataVersionBefore = readDataVersion(database);
    const state = readIndexState(database);
    const actualCounts = readActualIndexCounts(database);
    const changedSources = changedMemorySourcePaths(database, snapshot);
    const countsMatch = state.sourceCount === actualCounts.sourceCount
        && state.entityCount === actualCounts.entityCount
        && state.relationshipCount === actualCounts.relationshipCount;
    const projectionMatches = indexProjectionMatches(database, snapshot, state.indexedAtUtc);
    const dataVersionAfter = readDataVersion(database);
    const ready = state.status === 'ready'
        && state.snapshotSha256 === snapshot.snapshotSha256
        && changedSources.length === 0
        && countsMatch
        && projectionMatches
        && dataVersionBefore === dataVersionAfter;
    const empty = state.status === 'empty'
        && state.snapshotSha256 === null
        && actualCounts.sourceCount === 0
        && actualCounts.entityCount === 0
        && actualCounts.relationshipCount === 0
        && actualCounts.ftsCount === 0;
    const inspection: ProjectMemoryIndexInspection = {
        status: ready ? 'ready' : empty ? 'empty' : 'stale',
        snapshotSha256: state.snapshotSha256,
        indexedAtUtc: state.indexedAtUtc,
        sourceCount: actualCounts.sourceCount,
        entityCount: actualCounts.entityCount,
        relationshipCount: actualCounts.relationshipCount,
        changedSources,
        diagnostic: ready
            ? 'Project-memory SQLite index matches every approved canonical source hash.'
            : empty
            ? 'Project-memory SQLite index has not been built.'
            : 'Project-memory SQLite index is stale or internally inconsistent.'
    };
    if (inspection.status === 'ready') {
        readyIndexCache.set(database, {
            repoRoot: snapshot.repoRoot,
            stateKey: indexStateKey(state),
            dataVersion: dataVersionAfter,
            sourceFingerprintsKey: snapshotSourceFingerprintsKey(snapshot),
            inspection: { ...inspection, changedSources: Object.freeze([...inspection.changedSources]) }
        });
    } else {
        readyIndexCache.delete(database);
    }
    return inspection;
}

export function inspectSqliteProjectMemoryIndex(
    database: CatalogDatabase,
    repoRoot: string
): ProjectMemoryIndexInspection {
    try {
        return inspectSqliteProjectMemoryIndexSnapshot(database, buildMemorySnapshot(repoRoot));
    } catch (error: unknown) {
        readyIndexCache.delete(database);
        return inspectionFromSourceError(error);
    }
}

function inspectSqliteProjectMemoryIndexForQuery(
    database: CatalogDatabase,
    repoRoot: string
): ProjectMemoryIndexInspection {
    const cached = readyIndexCache.get(database);
    const resolvedRepoRoot = path.resolve(repoRoot);
    if (cached && cached.repoRoot === resolvedRepoRoot) {
        try {
            const state = readIndexState(database);
            if (
                cached.stateKey === indexStateKey(state)
                && cached.dataVersion === readDataVersion(database)
                && cached.sourceFingerprintsKey === currentSourceFingerprintsKey(resolvedRepoRoot)
            ) {
                return { ...cached.inspection, changedSources: [...cached.inspection.changedSources] };
            }
        } catch {
            // Fall through to the full fail-closed inspection for precise diagnostics.
        }
    }
    readyIndexCache.delete(database);
    return inspectSqliteProjectMemoryIndex(database, resolvedRepoRoot);
}

function verifyRefreshSnapshot(
    database: CatalogDatabase,
    repoRoot: string,
    snapshot: MemorySnapshot,
    outcome: 'applied' | 'current'
): ProjectMemoryIndexRefreshResult {
    const verified = inspectSqliteProjectMemoryIndex(database, repoRoot);
    if (verified.status === 'ready' && verified.snapshotSha256 === snapshot.snapshotSha256) {
        return { ...verified, outcome };
    }
    return {
        ...verified,
        outcome: 'deferred',
        diagnostic: 'Canonical project-memory sources changed while the index refresh was in progress; the persisted index is stale.'
    };
}

export function refreshSqliteProjectMemoryIndex(
    database: CatalogDatabase,
    repoRoot: string,
    indexedAtUtc: string
): ProjectMemoryIndexRefreshResult {
    readyIndexCache.delete(database);
    let snapshot: MemorySnapshot;
    try {
        snapshot = buildMemorySnapshot(repoRoot);
    } catch (error: unknown) {
        return { ...inspectionFromSourceError(error), outcome: 'deferred' };
    }
    const before = inspectSqliteProjectMemoryIndexSnapshot(database, snapshot);
    if (before.status === 'ready' && before.snapshotSha256 === snapshot.snapshotSha256) {
        return verifyRefreshSnapshot(database, repoRoot, snapshot, 'current');
    }
    try {
        database.exec('BEGIN IMMEDIATE;');
        replaceIndexedMemory(database, snapshot, indexedAtUtc);
        database.exec('COMMIT;');
    } catch (error: unknown) {
        try {
            database.exec('ROLLBACK;');
        } catch {
            // Preserve the primary write failure.
        }
        return {
            ...before,
            status: before.status === 'ready' ? 'stale' : before.status,
            outcome: 'deferred',
            diagnostic: `Project-memory SQLite index refresh was deferred: ${errorMessage(error, 'unknown project-memory index error')}`
        };
    }
    const verified = verifyRefreshSnapshot(database, repoRoot, snapshot, 'applied');
    return verified.outcome === 'applied'
        ? {
            ...verified,
            diagnostic: 'Approved project-memory Markdown was indexed without changing canonical sources.'
        }
        : verified;
}

function compileFtsQuery(query: string): string | null {
    const normalized = String(query || '').trim().slice(0, MAX_PROJECT_MEMORY_QUERY_CHARS);
    const tokens = normalized.match(/[\p{L}\p{N}_]+(?:-[\p{L}\p{N}_]+)*/gu)
        ?.slice(0, MAX_PROJECT_MEMORY_QUERY_TOKENS) || [];
    if (tokens.length === 0) return null;
    return tokens.map((token) => `"${token.replace(/"/gu, '""')}"`).join(' AND ');
}

export function searchSqliteProjectMemoryIndex(
    database: CatalogDatabase,
    repoRoot: string,
    query: string,
    options: ProjectMemorySearchOptions = {}
): ProjectMemorySearchResult {
    const inspection = inspectSqliteProjectMemoryIndexForQuery(database, repoRoot);
    if (inspection.status !== 'ready') {
        return {
            status: inspection.status,
            snapshotSha256: inspection.snapshotSha256,
            hits: [],
            changedSources: inspection.changedSources,
            diagnostic: inspection.diagnostic
        };
    }
    const ftsQuery = compileFtsQuery(query);
    if (!ftsQuery) {
        return {
            status: 'invalid_query',
            snapshotSha256: inspection.snapshotSha256,
            hits: [],
            changedSources: [],
            diagnostic: 'Project-memory search query contains no searchable tokens.'
        };
    }
    const requestedLimit = Number(options.limit ?? DEFAULT_PROJECT_MEMORY_SEARCH_LIMIT);
    const limit = Number.isSafeInteger(requestedLimit)
        ? Math.max(1, Math.min(MAX_PROJECT_MEMORY_SEARCH_LIMIT, requestedLimit))
        : DEFAULT_PROJECT_MEMORY_SEARCH_LIMIT;
    const rows = database.prepare(`
        SELECT
            entity_id,
            source_path,
            CAST(source_line AS INTEGER) AS source_line,
            title,
            heading,
            snippet(project_memory_fts, 6, '[', ']', ' … ', 18) AS snippet,
            bm25(project_memory_fts, 0.0, 0.0, 0.0, 0.0, 5.0, 3.0, 1.0) AS rank
        FROM project_memory_fts
        WHERE project_memory_fts MATCH ?
        ORDER BY rank ASC, source_path COLLATE BINARY ASC,
                 CAST(source_line AS INTEGER) ASC, entity_id COLLATE BINARY ASC
        LIMIT ?
    `).all(ftsQuery, limit) as Record<string, unknown>[];
    return {
        status: 'ready',
        snapshotSha256: inspection.snapshotSha256,
        hits: rows.map((row) => ({
            entityId: String(row.entity_id),
            sourcePath: String(row.source_path),
            sourceLine: Number(row.source_line),
            title: String(row.title),
            heading: String(row.heading),
            snippet: String(row.snippet || ''),
            rank: Number(row.rank)
        })),
        changedSources: [],
        diagnostic: `Project-memory search returned ${rows.length} deterministic result(s).`
    };
}

export function querySqliteProjectMemoryRelationships(
    database: CatalogDatabase,
    repoRoot: string,
    sourcePath?: string
): ProjectMemoryRelationshipResult {
    const inspection = inspectSqliteProjectMemoryIndexForQuery(database, repoRoot);
    if (inspection.status !== 'ready') {
        return {
            status: inspection.status,
            snapshotSha256: inspection.snapshotSha256,
            relationships: [],
            changedSources: inspection.changedSources,
            diagnostic: inspection.diagnostic
        };
    }
    const rows = database.prepare(`
        SELECT
            relationship.relationship_id,
            relationship.source_entity_id,
            relationship.target_entity_id,
            relationship.relationship_kind,
            relationship.source_path,
            target.source_path AS target_source_path,
            relationship.source_line
        FROM project_memory_relationships AS relationship
        INNER JOIN project_memory_entities AS target
            ON target.entity_id = relationship.target_entity_id
        WHERE (? IS NULL OR relationship.source_path = ?)
        ORDER BY relationship.source_path COLLATE BINARY ASC,
                 relationship.source_line ASC,
                 relationship.relationship_kind COLLATE BINARY ASC,
                 target.source_path COLLATE BINARY ASC,
                 relationship.relationship_id COLLATE BINARY ASC
    `).all(sourcePath || null, sourcePath || null) as Record<string, unknown>[];
    return {
        status: 'ready',
        snapshotSha256: inspection.snapshotSha256,
        relationships: rows.map((row) => ({
            relationshipId: String(row.relationship_id),
            sourceEntityId: String(row.source_entity_id),
            targetEntityId: String(row.target_entity_id),
            kind: String(row.relationship_kind) as 'contains' | 'links_to',
            sourcePath: String(row.source_path),
            targetSourcePath: String(row.target_source_path),
            sourceLine: Number(row.source_line)
        })),
        changedSources: [],
        diagnostic: `Project-memory relationship query returned ${rows.length} deterministic row(s).`
    };
}
