import {
    type CatalogDatabase,
    loadSqliteDatabaseConstructor
} from './sqlite-catalog-driver';
import { SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS } from './sqlite-catalog-maintenance-lock';
import {
    SQLITE_CATALOG_APPLICATION_ID,
    SQLITE_CATALOG_BUSY_TIMEOUT_MS,
    SQLITE_CATALOG_MIGRATIONS,
    SQLITE_CATALOG_REQUIRED_COLUMNS,
    SQLITE_CATALOG_SCHEMA_VERSION,
    type SqliteCatalogMigration
} from './sqlite-catalog-migration';
import {
    CatalogOpenError,
    contentionReason,
    errorMessage
} from './sqlite-catalog-errors';

let expectedCatalogSchemaSignatures: readonly string[] | null = null;

function firstRowValue(row: unknown): unknown {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return undefined;
    }
    return Object.values(row as Record<string, unknown>)[0];
}

export function readPragmaNumber(database: CatalogDatabase, sql: string, label: string): number {
    const value = Number(firstRowValue(database.prepare(sql).get()));
    if (!Number.isSafeInteger(value)) {
        throw new CatalogOpenError('invalid_schema', `${label} returned an invalid integer.`);
    }
    return value;
}

export function readPragmaString(database: CatalogDatabase, sql: string, label: string): string {
    const value = firstRowValue(database.prepare(sql).get());
    if (typeof value !== 'string' || !value.trim()) {
        throw new CatalogOpenError('invalid_schema', `${label} returned an invalid value.`);
    }
    return value;
}

export function closeQuietly(database: CatalogDatabase | null): void {
    if (!database) return;
    try {
        database.close();
    } catch {
        // Preserve the primary open or validation failure.
    }
}

function readUserSchemaObjectNames(database: CatalogDatabase): string[] {
    const rows = database.prepare(`
        SELECT name FROM sqlite_schema
        WHERE type IN ('table', 'index', 'view', 'trigger')
          AND name NOT LIKE 'sqlite_%'
        ORDER BY type, name
    `).all() as Array<Record<string, unknown>>;
    return rows
        .map((row) => String(row.name || '').trim())
        .filter(Boolean);
}

export function applyConnectionSafetyPragmas(database: CatalogDatabase): void {
    database.exec([
        'PRAGMA foreign_keys = ON;',
        'PRAGMA trusted_schema = OFF;',
        `PRAGMA busy_timeout = ${SQLITE_CATALOG_BUSY_TIMEOUT_MS};`
    ].join('\n'));
}

function rollbackQuietly(database: CatalogDatabase): void {
    try {
        database.exec('ROLLBACK;');
    } catch {
        // Preserve the migration failure that caused rollback.
    }
}

function applyMigration(
    database: CatalogDatabase,
    migration: SqliteCatalogMigration,
    appVersion: string,
    appliedAtUtc: string
): void {
    database.exec('PRAGMA synchronous = FULL;');
    database.exec('BEGIN IMMEDIATE;');
    try {
        if (migration.version === 1) {
            database.exec(`PRAGMA application_id = ${SQLITE_CATALOG_APPLICATION_ID};`);
        }
        database.exec(migration.sql);
        database.prepare(`
            INSERT INTO schema_migrations (
                version, name, checksum, applied_at_utc, app_version
            ) VALUES (?, ?, ?, ?, ?)
        `).run(migration.version, migration.name, migration.checksum, appliedAtUtc, appVersion);
        database.exec(`PRAGMA user_version = ${migration.version};`);
        database.exec('COMMIT;');
    } catch (error: unknown) {
        rollbackQuietly(database);
        const contention = contentionReason(error);
        if (contention) {
            throw new CatalogOpenError(
                contention,
                `SQLite catalog migration deferred by contention: ${errorMessage(error)}`
            );
        }
        throw new CatalogOpenError(
            'migration_failed',
            `SQLite catalog migration ${migration.version} failed: ${errorMessage(error)}`
        );
    }
}

function migrateWithMaintenancePolicy(
    database: CatalogDatabase,
    appVersion: string,
    appliedAtUtc: string
): void {
    database.exec(`PRAGMA busy_timeout = ${SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS};`);
    try {
        migrateOrValidateCatalog(database, appVersion, appliedAtUtc);
    } catch (error: unknown) {
        if (error instanceof CatalogOpenError) throw error;
        throw new CatalogOpenError(
            'locked',
            `SQLite catalog maintenance lock is unavailable: ${errorMessage(error)}`
        );
    } finally {
        database.exec(`PRAGMA busy_timeout = ${SQLITE_CATALOG_BUSY_TIMEOUT_MS};`);
    }
}

export function initializeOrValidateCatalog(
    database: CatalogDatabase,
    appVersion: string,
    appliedAtUtc: string
): void {
    const schemaVersion = readPragmaNumber(database, 'PRAGMA user_version', 'PRAGMA user_version');
    if (schemaVersion < SQLITE_CATALOG_SCHEMA_VERSION) {
        migrateWithMaintenancePolicy(database, appVersion, appliedAtUtc);
        return;
    }
    migrateOrValidateCatalog(database, appVersion, appliedAtUtc);
}

function verifyQuickCheck(database: CatalogDatabase): void {
    const result = readPragmaString(database, 'PRAGMA quick_check', 'PRAGMA quick_check');
    if (result.toLowerCase() !== 'ok') {
        throw new CatalogOpenError('corrupt_catalog', `SQLite quick_check failed: ${result}`);
    }
}

function readMigrationLedgerRows(database: CatalogDatabase): Array<Record<string, unknown>> {
    try {
        return database.prepare(`
            SELECT version, name, checksum FROM schema_migrations ORDER BY version
        `).all() as Array<Record<string, unknown>>;
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'invalid_schema',
            `SQLite migration ledger is unreadable: ${errorMessage(error)}`
        );
    }
}

function verifyMigrationLedger(database: CatalogDatabase, schemaVersion: number): void {
    const rows = readMigrationLedgerRows(database);
    const expected = SQLITE_CATALOG_MIGRATIONS.filter((migration) => migration.version <= schemaVersion);
    if (rows.length !== expected.length) {
        throw new CatalogOpenError('invalid_schema', 'SQLite migration ledger length does not match user_version.');
    }
    for (let index = 0; index < expected.length; index += 1) {
        const row = rows[index];
        const migration = expected[index];
        if (
            Number(row.version) !== migration.version
            || row.name !== migration.name
            || row.checksum !== migration.checksum
        ) {
            throw new CatalogOpenError(
                'invalid_schema',
                `SQLite migration ledger mismatch at version ${migration.version}.`
            );
        }
    }
}

function readTableColumns(database: CatalogDatabase, tableName: string): Set<string> {
    try {
        const rows = database.prepare(`PRAGMA table_info("${tableName}")`).all() as Array<Record<string, unknown>>;
        return new Set(rows.map((row) => String(row.name || '')));
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'invalid_schema',
            `SQLite table '${tableName}' cannot be inspected: ${errorMessage(error)}`
        );
    }
}

function verifyRequiredColumns(database: CatalogDatabase): void {
    for (const [tableName, requiredColumns] of Object.entries(SQLITE_CATALOG_REQUIRED_COLUMNS)) {
        const columns = readTableColumns(database, tableName);
        const missing = requiredColumns.filter((column) => !columns.has(column));
        if (missing.length > 0) {
            throw new CatalogOpenError(
                'invalid_schema',
                `SQLite table '${tableName}' is missing required column(s): ${missing.join(', ')}.`
            );
        }
    }
}

function normalizeSchemaSql(value: unknown): string {
    return String(value || '')
        .replace(/;\s*$/u, '')
        .replace(/\s+/gu, ' ')
        .trim();
}

function readCatalogSchemaSignatures(database: CatalogDatabase): string[] {
    try {
        const rows = database.prepare(`
            SELECT type, name, tbl_name, sql
            FROM sqlite_schema
            WHERE type IN ('table', 'index', 'view', 'trigger')
              AND (name NOT LIKE 'sqlite_%' OR name LIKE 'sqlite_autoindex_%')
            ORDER BY type, name
        `).all() as Array<Record<string, unknown>>;
        return rows.map((row) => [
            String(row.type || ''),
            String(row.name || ''),
            String(row.tbl_name || ''),
            normalizeSchemaSql(row.sql)
        ].join('\u0000'));
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'invalid_schema',
            `SQLite schema objects cannot be inspected: ${errorMessage(error)}`
        );
    }
}

function getExpectedCatalogSchemaSignatures(): readonly string[] {
    if (expectedCatalogSchemaSignatures) return expectedCatalogSchemaSignatures;
    const DatabaseSync = loadSqliteDatabaseConstructor();
    if (!DatabaseSync) {
        throw new CatalogOpenError(
            'open_failed',
            'node:sqlite DatabaseSync became unavailable while validating catalog schema.'
        );
    }
    let referenceDatabase: CatalogDatabase | null = null;
    try {
        referenceDatabase = new DatabaseSync(':memory:');
        for (const migration of SQLITE_CATALOG_MIGRATIONS) {
            referenceDatabase.exec(migration.sql);
        }
        expectedCatalogSchemaSignatures = Object.freeze(
            readCatalogSchemaSignatures(referenceDatabase)
        );
        return expectedCatalogSchemaSignatures;
    } finally {
        closeQuietly(referenceDatabase);
    }
}

function verifyImmutableSchema(database: CatalogDatabase): void {
    const actual = readCatalogSchemaSignatures(database);
    const expected = getExpectedCatalogSchemaSignatures();
    const mismatchIndex = actual.findIndex((signature, index) => signature !== expected[index]);
    if (actual.length !== expected.length || mismatchIndex >= 0) {
        throw new CatalogOpenError(
            'invalid_schema',
            'SQLite schema definitions or indexes do not match the immutable migration contract.'
        );
    }
}

function verifyCatalogSchema(database: CatalogDatabase): void {
    const applicationId = readPragmaNumber(database, 'PRAGMA application_id', 'PRAGMA application_id');
    const schemaVersion = readPragmaNumber(database, 'PRAGMA user_version', 'PRAGMA user_version');
    if (applicationId !== SQLITE_CATALOG_APPLICATION_ID || schemaVersion !== SQLITE_CATALOG_SCHEMA_VERSION) {
        throw new CatalogOpenError('invalid_schema', 'SQLite catalog identity or schema version changed during open.');
    }
    verifyMigrationLedger(database, schemaVersion);
    verifyRequiredColumns(database);
    verifyImmutableSchema(database);
}

/** Rejects a database that belongs to something else or to a newer Garda before any schema work. */
function readOwnedCatalogIdentity(database: CatalogDatabase): {
    readonly applicationId: number;
    readonly schemaVersion: number;
    readonly userSchemaObjects: readonly string[];
} {
    const applicationId = readPragmaNumber(database, 'PRAGMA application_id', 'PRAGMA application_id');
    const schemaVersion = readPragmaNumber(database, 'PRAGMA user_version', 'PRAGMA user_version');
    const userSchemaObjects = readUserSchemaObjectNames(database);
    if (applicationId !== 0 && applicationId !== SQLITE_CATALOG_APPLICATION_ID) {
        throw new CatalogOpenError('foreign_database', 'Database application_id does not belong to Garda.');
    }
    if (applicationId === 0 && userSchemaObjects.length > 0) {
        throw new CatalogOpenError('foreign_database', 'Non-empty database has no Garda application identity.');
    }
    if (schemaVersion > SQLITE_CATALOG_SCHEMA_VERSION) {
        throw new CatalogOpenError(
            'newer_schema',
            `Catalog schema ${schemaVersion} is newer than supported schema ${SQLITE_CATALOG_SCHEMA_VERSION}.`
        );
    }
    return { applicationId, schemaVersion, userSchemaObjects };
}

function migrateOrValidateCatalog(
    database: CatalogDatabase,
    appVersion: string,
    appliedAtUtc: string
): void {
    const { schemaVersion, userSchemaObjects } = readOwnedCatalogIdentity(database);
    if (schemaVersion === 0 && userSchemaObjects.length > 0) {
        throw new CatalogOpenError('invalid_schema', 'Schema version 0 database must be empty.');
    }
    if (schemaVersion > 0) {
        verifyMigrationLedger(database, schemaVersion);
    }
    let migrated = false;
    for (const migration of SQLITE_CATALOG_MIGRATIONS) {
        if (migration.version > schemaVersion) {
            applyMigration(database, migration, appVersion, appliedAtUtc);
            migrated = true;
        }
    }
    verifyCatalogSchema(database);
    if (migrated) verifyQuickCheck(database);
}

export function validateExistingCatalogReadOnly(database: CatalogDatabase): void {
    const { applicationId, schemaVersion } = readOwnedCatalogIdentity(database);
    if (
        applicationId !== SQLITE_CATALOG_APPLICATION_ID
        || schemaVersion < SQLITE_CATALOG_SCHEMA_VERSION
    ) {
        throw new CatalogOpenError(
            'migration_failed',
            `Catalog schema ${schemaVersion} requires writable migration before read-only inspection.`
        );
    }
    verifyCatalogSchema(database);
    const journalMode = readPragmaString(database, 'PRAGMA journal_mode', 'PRAGMA journal_mode');
    if (journalMode.toLowerCase() !== 'wal') {
        throw new CatalogOpenError('wal_unavailable', `SQLite returned journal_mode '${journalMode}', not WAL.`);
    }
}

export function enableNormalConnectionPolicy(database: CatalogDatabase): void {
    const journalMode = readPragmaString(database, 'PRAGMA journal_mode = WAL', 'PRAGMA journal_mode');
    if (journalMode.toLowerCase() !== 'wal') {
        throw new CatalogOpenError('wal_unavailable', `SQLite returned journal_mode '${journalMode}', not WAL.`);
    }
    database.exec([
        'PRAGMA synchronous = NORMAL;',
        'PRAGMA wal_autocheckpoint = 1000;'
    ].join('\n'));
    const foreignKeys = readPragmaNumber(database, 'PRAGMA foreign_keys', 'PRAGMA foreign_keys');
    const busyTimeout = readPragmaNumber(database, 'PRAGMA busy_timeout', 'PRAGMA busy_timeout');
    if (foreignKeys !== 1 || busyTimeout !== SQLITE_CATALOG_BUSY_TIMEOUT_MS) {
        throw new CatalogOpenError('open_failed', 'SQLite connection policy verification failed.');
    }
}
