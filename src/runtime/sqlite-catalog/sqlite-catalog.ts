import * as fs from 'node:fs';
import * as path from 'node:path';

import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import {
    releaseFilesystemLock,
    type LockHandle
} from '../../gate-runtime/timeline/task-events-locking';
import type {
    CatalogTaskActivitySummary,
    DerivedCatalogProjection,
    DerivedSqliteCatalog,
    OpenDerivedSqliteCatalogOptions,
    OpenDerivedSqliteCatalogResult,
    ProjectMemoryIndexInspection,
    ProjectMemoryIndexRefreshOptions,
    ProjectMemoryIndexRefreshResult,
    ProjectMemoryRelationshipResult,
    ProjectMemorySearchOptions,
    ProjectMemorySearchResult,
    SqliteCatalogInspection,
    SqliteCatalogParityInspection,
    SqliteCatalogRebuildOptions,
    SqliteCatalogSourceInspection,
    SqliteCatalogUnavailableReason,
    SqliteCatalogWriteDeferredReason,
    SqliteCatalogWriteResult
} from './sqlite-catalog-contracts';
import {
    type CatalogDatabase,
    loadSqliteDatabaseConstructor,
    probeSqliteCatalogCapability
} from './sqlite-catalog-driver';
import { createSqliteWalFilesystemAssessmentSession } from './sqlite-catalog-filesystem';
import {
    acquireCatalogConnectionLease,
    releaseCatalogConnectionLeaseQuietly,
    withCatalogRegistrationLock
} from './sqlite-catalog-maintenance-lock';
import { SQLITE_CATALOG_SCHEMA_VERSION } from './sqlite-catalog-migration';
import {
    CatalogOpenError,
    contentionReason,
    errorMessage
} from './sqlite-catalog-errors';
import {
    assertCatalogDirectoryInsideWorkspace,
    assertCatalogFilesInsideWorkspace,
    catalogFileIdentityMatches,
    enforceCatalogFilePermissions,
    ensureCatalogDirectory,
    readCatalogFileIdentity,
    resolveDerivedSqliteCatalogPathWithAssessment,
    type CatalogFileIdentity
} from './sqlite-catalog-paths';
import { inspectCatalogProjectionParity } from './sqlite-catalog-parity';
import {
    CatalogProjectionRebuildRequiredError,
    readCatalogCounts,
    reconcileCatalogProjection,
    replaceCatalogProjection
} from './sqlite-catalog-projection';
import { rebuildCatalogProjection } from './sqlite-catalog-projection-rebuild';
import {
    queryCatalogTaskActivitySummaries
} from './sqlite-catalog-query';
import {
    applyConnectionSafetyPragmas,
    closeQuietly,
    enableNormalConnectionPolicy,
    initializeOrValidateCatalog,
    readPragmaNumber,
    readPragmaString,
    validateExistingCatalogReadOnly
} from './sqlite-catalog-schema';
import { CatalogProjectionValidationError } from './sqlite-catalog-validation';
import {
    inspectSqliteProjectMemoryIndex,
    querySqliteProjectMemoryRelationships,
    refreshSqliteProjectMemoryIndex,
    searchSqliteProjectMemoryIndex
} from './sqlite-project-memory-index';

export { resolveDerivedSqliteCatalogPath } from './sqlite-catalog-paths';

const ACTIVE_CATALOG_PATHS = new Set<string>();

function readAppVersion(repoRoot: string, explicitVersion: string | undefined): string {
    const normalizedExplicit = String(explicitVersion || '').trim();
    if (normalizedExplicit) return normalizedExplicit;
    try {
        const versionPath = joinOrchestratorPath(repoRoot, 'VERSION');
        const version = fs.readFileSync(versionPath, 'utf8').trim();
        return version || 'unknown';
    } catch {
        return 'unknown';
    }
}

function classifyWriteFailure(error: unknown): SqliteCatalogWriteDeferredReason {
    return contentionReason(error) || 'write_error';
}

function classifyUnexpectedOpenFailure(error: unknown): SqliteCatalogUnavailableReason {
    const message = errorMessage(error).toLowerCase();
    const contention = contentionReason(error);
    if (contention) return contention;
    return /malformed|corrupt|not a database/u.test(message)
        ? 'corrupt_catalog'
        : 'open_failed';
}

function synchronousWriteFailure(error: unknown): SqliteCatalogWriteResult {
    if (error instanceof CatalogProjectionValidationError) throw error;
    if (error instanceof CatalogProjectionRebuildRequiredError) {
        return {
            status: 'rebuild_required',
            reason: 'projection_too_large',
            minimumRows: error.minimumRows,
            maximumTransactionRows: error.maximumTransactionRows,
            diagnostic: error.message
        };
    }
    return {
        status: 'deferred',
        reason: classifyWriteFailure(error),
        diagnostic: errorMessage(error)
    };
}

class OpenCatalog implements DerivedSqliteCatalog {
    readonly catalogPath: string;
    readonly schemaVersion = SQLITE_CATALOG_SCHEMA_VERSION;
    private readonly repoRoot: string;
    private readonly database: CatalogDatabase;
    private readonly readOnly: boolean;
    private readonly expectedFileIdentity: CatalogFileIdentity | null;
    private closed = false;
    private connectionLease: LockHandle | null;

    constructor(
        repoRoot: string,
        catalogPath: string,
        database: CatalogDatabase,
        connectionLease: LockHandle | null,
        readOnly: boolean = false,
        expectedFileIdentity: CatalogFileIdentity | null = null
    ) {
        this.repoRoot = path.resolve(repoRoot);
        this.catalogPath = catalogPath;
        this.database = database;
        this.connectionLease = connectionLease;
        this.readOnly = readOnly;
        this.expectedFileIdentity = expectedFileIdentity;
    }

    private assertOpen(): void {
        if (this.closed) throw new Error('SQLite catalog connection is closed.');
        this.assertFileIdentity();
    }

    private assertFileIdentity(): void {
        if (
            this.expectedFileIdentity
            && !catalogFileIdentityMatches(
                this.expectedFileIdentity,
                readCatalogFileIdentity(this.catalogPath)
            )
        ) {
            throw new Error('SQLite catalog file changed during read-only inspection.');
        }
    }

    private assertWritable(): void {
        if (this.readOnly) throw new Error('SQLite catalog connection is read-only.');
    }

    replaceProjection(projection: DerivedCatalogProjection): SqliteCatalogWriteResult {
        this.assertOpen();
        this.assertWritable();
        try {
            const result = replaceCatalogProjection(this.database, projection);
            return { status: 'applied', generation: result.generation, counts: result.counts };
        } catch (error: unknown) {
            return synchronousWriteFailure(error);
        }
    }

    reconcileProjection(projection: DerivedCatalogProjection): SqliteCatalogWriteResult {
        this.assertOpen();
        this.assertWritable();
        try {
            const result = reconcileCatalogProjection(this.database, projection);
            return { status: 'applied', generation: result.generation, counts: result.counts };
        } catch (error: unknown) {
            return synchronousWriteFailure(error);
        }
    }

    rebuildProjection(
        projection: DerivedCatalogProjection,
        options: SqliteCatalogRebuildOptions = {}
    ): SqliteCatalogWriteResult {
        this.assertOpen();
        this.assertWritable();
        try {
            const result = rebuildCatalogProjection(this.database, projection, options);
            return { status: 'applied', generation: result.generation, counts: result.counts };
        } catch (error: unknown) {
            if (error instanceof CatalogProjectionValidationError) {
                throw error;
            }
            return {
                status: 'deferred',
                reason: classifyWriteFailure(error),
                diagnostic: errorMessage(error)
            };
        }
    }

    inspect(): SqliteCatalogInspection {
        this.assertOpen();
        const state = this.database.prepare(`
            SELECT generation, canonical_generation, projection_status, snapshot_sha256, refreshed_at_utc
            FROM catalog_state WHERE singleton_id = 1
        `).get() as Record<string, unknown> | undefined;
        const projectionStatus = String(state?.projection_status || '');
        if (!['empty', 'ready', 'stale'].includes(projectionStatus)) {
            throw new Error('SQLite catalog state has an invalid projection status.');
        }
        const generation = Number(state?.generation);
        if (!Number.isSafeInteger(generation) || generation < 0) {
            throw new Error('SQLite catalog state has an invalid generation.');
        }
        const inspection: SqliteCatalogInspection = {
            catalogPath: this.catalogPath,
            applicationId: readPragmaNumber(this.database, 'PRAGMA application_id', 'PRAGMA application_id'),
            schemaVersion: readPragmaNumber(this.database, 'PRAGMA user_version', 'PRAGMA user_version'),
            journalMode: readPragmaString(this.database, 'PRAGMA journal_mode', 'PRAGMA journal_mode'),
            foreignKeysEnabled: readPragmaNumber(this.database, 'PRAGMA foreign_keys', 'PRAGMA foreign_keys') === 1,
            busyTimeoutMs: readPragmaNumber(this.database, 'PRAGMA busy_timeout', 'PRAGMA busy_timeout'),
            generation,
            canonicalGeneration: Number.isSafeInteger(Number(state?.canonical_generation))
                && state?.canonical_generation !== null
                ? Number(state?.canonical_generation)
                : null,
            projectionStatus: projectionStatus as SqliteCatalogInspection['projectionStatus'],
            snapshotSha256: typeof state?.snapshot_sha256 === 'string' ? state.snapshot_sha256 : null,
            refreshedAtUtc: typeof state?.refreshed_at_utc === 'string' ? state.refreshed_at_utc : null,
            counts: readCatalogCounts(this.database)
        };
        this.assertFileIdentity();
        return inspection;
    }

    inspectSources(): readonly SqliteCatalogSourceInspection[] {
        this.assertOpen();
        const rows = this.database.prepare(`
            SELECT source_kind, source_path, content_sha256, observed_at_utc
            FROM canonical_sources
            ORDER BY source_path, source_kind
        `).all() as Record<string, unknown>[];
        const sources = rows.map((row) => ({
            sourceKind: String(row.source_kind || ''),
            sourcePath: String(row.source_path || ''),
            contentSha256: String(row.content_sha256 || ''),
            observedAtUtc: String(row.observed_at_utc || '')
        }));
        this.assertFileIdentity();
        return sources;
    }

    inspectParity(projection: DerivedCatalogProjection): SqliteCatalogParityInspection {
        this.assertOpen();
        const inspection = inspectCatalogProjectionParity(this.database, projection);
        this.assertFileIdentity();
        return inspection;
    }

    queryTaskActivitySummaries(): readonly CatalogTaskActivitySummary[] {
        this.assertOpen();
        const rows = queryCatalogTaskActivitySummaries(this.database);
        this.assertFileIdentity();
        return rows;
    }

    refreshProjectMemoryIndex(
        options: ProjectMemoryIndexRefreshOptions = {}
    ): ProjectMemoryIndexRefreshResult {
        this.assertOpen();
        this.assertWritable();
        return refreshSqliteProjectMemoryIndex(
            this.database,
            this.repoRoot,
            (options.clock || (() => new Date().toISOString()))()
        );
    }

    inspectProjectMemoryIndex(): ProjectMemoryIndexInspection {
        this.assertOpen();
        const inspection = inspectSqliteProjectMemoryIndex(this.database, this.repoRoot);
        this.assertFileIdentity();
        return inspection;
    }

    searchProjectMemory(
        query: string,
        options: ProjectMemorySearchOptions = {}
    ): ProjectMemorySearchResult {
        this.assertOpen();
        const result = searchSqliteProjectMemoryIndex(this.database, this.repoRoot, query, options);
        this.assertFileIdentity();
        return result;
    }

    queryProjectMemoryRelationships(sourcePath?: string): ProjectMemoryRelationshipResult {
        this.assertOpen();
        const result = querySqliteProjectMemoryRelationships(
            this.database,
            this.repoRoot,
            sourcePath
        );
        this.assertFileIdentity();
        return result;
    }

    close(): void {
        if (!this.closed) {
            this.database.close();
            this.closed = true;
            ACTIVE_CATALOG_PATHS.delete(this.catalogPath);
        }
        if (this.connectionLease) {
            releaseFilesystemLock(this.connectionLease);
            this.connectionLease = null;
        }
    }
}

function unavailableResult(
    reason: SqliteCatalogUnavailableReason,
    diagnostic: string,
    catalogPath: string | null
): OpenDerivedSqliteCatalogResult {
    return { status: 'unavailable', catalogPath, reason, diagnostic };
}

function openFailureResult(error: unknown, catalogPath: string | null): OpenDerivedSqliteCatalogResult {
    if (error instanceof CatalogOpenError) {
        return unavailableResult(error.reason, error.message, catalogPath);
    }
    return unavailableResult(classifyUnexpectedOpenFailure(error), errorMessage(error), catalogPath);
}

function openDerivedSqliteCatalogInternal(
    repoRoot: string,
    options: OpenDerivedSqliteCatalogOptions,
    maintenanceLockHeld: boolean
): OpenDerivedSqliteCatalogResult {
    let catalogPath: string | null = null;
    let database: CatalogDatabase | null = null;
    let connectionLease: LockHandle | null = null;
    const assessFilesystem = createSqliteWalFilesystemAssessmentSession();
    try {
        catalogPath = resolveDerivedSqliteCatalogPathWithAssessment(repoRoot, assessFilesystem);
        const capability = probeSqliteCatalogCapability();
        if (!capability.available) {
            return unavailableResult('capability_unavailable', capability.diagnostic, catalogPath);
        }
        if (ACTIVE_CATALOG_PATHS.has(catalogPath)) {
            return unavailableResult('already_open', 'This process already owns the workspace catalog connection.', catalogPath);
        }
        const DatabaseSync = loadSqliteDatabaseConstructor();
        if (!DatabaseSync) {
            return unavailableResult('capability_unavailable', 'node:sqlite DatabaseSync became unavailable.', catalogPath);
        }
        ensureCatalogDirectory(catalogPath);
        catalogPath = resolveDerivedSqliteCatalogPathWithAssessment(repoRoot, assessFilesystem);
        assertCatalogDirectoryInsideWorkspace(repoRoot, catalogPath);
        assertCatalogFilesInsideWorkspace(repoRoot, catalogPath);
        const openConnection = (): void => {
            if (!catalogPath) throw new CatalogOpenError('open_failed', 'SQLite catalog path is unavailable.');
            database = new DatabaseSync(catalogPath);
            applyConnectionSafetyPragmas(database);
            const appliedAtUtc = (options.clock || (() => new Date().toISOString()))();
            initializeOrValidateCatalog(
                database,
                readAppVersion(repoRoot, options.appVersion),
                appliedAtUtc
            );
            enforceCatalogFilePermissions(catalogPath);
            enableNormalConnectionPolicy(database);
            enforceCatalogFilePermissions(catalogPath);
            if (!maintenanceLockHeld) connectionLease = acquireCatalogConnectionLease(catalogPath);
        };
        const finalizeConnection = (): OpenDerivedSqliteCatalogResult => {
            if (!catalogPath || !database) {
                throw new CatalogOpenError('open_failed', 'SQLite catalog connection initialization was incomplete.');
            }
            ACTIVE_CATALOG_PATHS.add(catalogPath);
            const catalog = new OpenCatalog(repoRoot, catalogPath, database, connectionLease);
            database = null;
            connectionLease = null;
            return { status: 'available', catalog };
        };
        if (maintenanceLockHeld) openConnection();
        else withCatalogRegistrationLock(catalogPath, 'sqlite-catalog-open-registration', openConnection);
        return finalizeConnection();
    } catch (error: unknown) {
        closeQuietly(database);
        releaseCatalogConnectionLeaseQuietly(connectionLease);
        return openFailureResult(error, catalogPath);
    }
}

export function openDerivedSqliteCatalog(
    repoRoot: string,
    options: OpenDerivedSqliteCatalogOptions = {}
): OpenDerivedSqliteCatalogResult {
    return openDerivedSqliteCatalogInternal(repoRoot, options, false);
}

export function openDerivedSqliteCatalogReadOnly(repoRoot: string): OpenDerivedSqliteCatalogResult {
    let catalogPath: string | null = null;
    let database: CatalogDatabase | null = null;
    let connectionLease: LockHandle | null = null;
    const assessFilesystem = createSqliteWalFilesystemAssessmentSession();
    try {
        catalogPath = resolveDerivedSqliteCatalogPathWithAssessment(repoRoot, assessFilesystem);
        const capability = probeSqliteCatalogCapability();
        if (!capability.available) {
            return unavailableResult('capability_unavailable', capability.diagnostic, catalogPath);
        }
        if (!fs.existsSync(catalogPath)) {
            return unavailableResult('path_unavailable', 'Derived SQLite catalog does not exist.', catalogPath);
        }
        if (ACTIVE_CATALOG_PATHS.has(catalogPath)) {
            return unavailableResult('already_open', 'This process already owns the workspace catalog connection.', catalogPath);
        }
        const DatabaseSync = loadSqliteDatabaseConstructor();
        if (!DatabaseSync) {
            return unavailableResult('capability_unavailable', 'node:sqlite DatabaseSync became unavailable.', catalogPath);
        }
        assertCatalogDirectoryInsideWorkspace(repoRoot, catalogPath);
        assertCatalogFilesInsideWorkspace(repoRoot, catalogPath);
        let expectedFileIdentity: CatalogFileIdentity | null = null;
        withCatalogRegistrationLock(catalogPath, 'sqlite-catalog-read-only-open-registration', () => {
            if (!catalogPath) {
                throw new CatalogOpenError('open_failed', 'SQLite catalog path is unavailable.');
            }
            expectedFileIdentity = readCatalogFileIdentity(catalogPath);
            database = new DatabaseSync(catalogPath, { readOnly: true });
            applyConnectionSafetyPragmas(database);
            validateExistingCatalogReadOnly(database);
            if (!catalogFileIdentityMatches(expectedFileIdentity, readCatalogFileIdentity(catalogPath))) {
                throw new CatalogOpenError(
                    'locked',
                    'SQLite catalog file changed while the read-only connection was opening.'
                );
            }
            connectionLease = acquireCatalogConnectionLease(catalogPath);
        });
        if (!database || !expectedFileIdentity) {
            throw new CatalogOpenError('open_failed', 'Read-only catalog initialization was incomplete.');
        }
        ACTIVE_CATALOG_PATHS.add(catalogPath);
        const catalog = new OpenCatalog(
            repoRoot,
            catalogPath,
            database,
            connectionLease,
            true,
            expectedFileIdentity
        );
        database = null;
        connectionLease = null;
        return { status: 'available', catalog };
    } catch (error: unknown) {
        closeQuietly(database);
        releaseCatalogConnectionLeaseQuietly(connectionLease);
        return openFailureResult(error, catalogPath);
    }
}

/** Internal verification open. The caller must already hold exclusive catalog maintenance. */
export function openDerivedSqliteCatalogDuringMaintenance(
    repoRoot: string,
    options: OpenDerivedSqliteCatalogOptions = {}
): OpenDerivedSqliteCatalogResult {
    return openDerivedSqliteCatalogInternal(repoRoot, options, true);
}
