import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    openDerivedSqliteCatalog,
    openDerivedSqliteCatalogDuringMaintenance,
    openDerivedSqliteCatalogReadOnly,
    resolveDerivedSqliteCatalogPath
} from './sqlite-catalog';
import type {
    DerivedCatalogProjection,
    DerivedSqliteCatalog,
    SqliteCatalogCounts,
    SqliteCatalogInspection,
    SqliteCatalogRebuildProgress
} from './sqlite-catalog-contracts';
import { errorMessage } from './sqlite-catalog-errors';
import {
    tryBuildCanonicalCatalogProjection,
    type CanonicalCatalogBuildOptions
} from './sqlite-catalog-ingestion';
import { withExclusiveDerivedSqliteCatalogMaintenance } from './sqlite-catalog-maintenance-lock';
import {
    copyCatalogRecoveryUnit,
    newRecoveryDirectoryPath,
    quarantineCatalog,
    restoreCatalogRecoveryUnit,
    sealCatalogRecoveryUnit
} from './sqlite-catalog-recovery-unit';

export interface DerivedCatalogRebuildOptions extends CanonicalCatalogBuildOptions {
    readonly batchSize?: number;
    readonly onProgress?: (event: SqliteCatalogRebuildProgress) => void;
}

export interface CatalogRebuildResult {
    readonly status: 'rebuilt' | 'deferred' | 'unavailable' | 'canonical_invalid';
    readonly canonicalReadable: boolean;
    readonly catalogPath: string | null;
    readonly canonicalSnapshotSha256: string | null;
    readonly generation: number | null;
    readonly counts?: SqliteCatalogCounts;
    readonly diagnostic: string;
}

function createRebuildStagingRoot(catalogDirectory: string, appVersion: string): string {
    const stagingRoot = path.join(catalogDirectory, `.rebuild-${randomUUID()}`);
    fs.mkdirSync(stagingRoot, { recursive: false });
    fs.writeFileSync(path.join(stagingRoot, 'MANIFEST.md'), '# SQLite catalog rebuild staging\n', 'utf8');
    fs.writeFileSync(path.join(stagingRoot, 'VERSION'), `${appVersion.trim() || '0.0.0'}\n`, 'utf8');
    return stagingRoot;
}

function readWorkspaceAppVersion(catalogPath: string): string {
    const orchestratorRoot = path.dirname(path.dirname(path.dirname(catalogPath)));
    try {
        return fs.readFileSync(path.join(orchestratorRoot, 'VERSION'), 'utf8').trim() || '0.0.0';
    } catch {
        return '0.0.0';
    }
}

function removeSuccessfulStagingRoot(stagingRoot: string, catalogDirectory: string): void {
    if (
        path.dirname(stagingRoot) !== catalogDirectory
        || !path.basename(stagingRoot).startsWith('.rebuild-')
    ) {
        throw new Error(`Refusing to remove unexpected rebuild staging root: ${stagingRoot}`);
    }
    fs.rmSync(stagingRoot, { recursive: true, force: true });
}

function assertCanonicalProjectionCurrent(
    repoRoot: string,
    options: CanonicalCatalogBuildOptions,
    projection: DerivedCatalogProjection,
    phase: string
): void {
    const refreshedCanonical = tryBuildCanonicalCatalogProjection(repoRoot, options);
    if (refreshedCanonical.status === 'invalid') {
        throw new Error(`Canonical sources could not be validated ${phase}: ${refreshedCanonical.diagnostic}`);
    }
    if (
        refreshedCanonical.build.projection.snapshotSha256 !== projection.snapshotSha256
        || refreshedCanonical.build.projection.canonicalGeneration !== projection.canonicalGeneration
    ) {
        throw new Error(`Canonical sources changed ${phase}.`);
    }
}

function assertCatalogMatchesProjection(
    catalog: DerivedSqliteCatalog,
    projection: DerivedCatalogProjection,
    label: 'Staging' | 'Promoted'
): SqliteCatalogInspection {
    const inspection = catalog.inspect();
    const parity = catalog.inspectParity(projection);
    if (
        inspection.projectionStatus !== 'ready'
        || inspection.snapshotSha256 !== projection.snapshotSha256
        || inspection.canonicalGeneration !== (projection.canonicalGeneration ?? null)
        || !parity.parity
    ) {
        throw new Error(
            `${label} catalog parity failed${parity.mismatchedTables.length > 0
                ? `: ${parity.mismatchedTables.join(', ')}`
                : '.'}`
        );
    }
    return inspection;
}

function assertStagingCatalogReadyForPromotion(
    stagingRoot: string,
    projection: DerivedCatalogProjection
): void {
    const opened = openDerivedSqliteCatalogReadOnly(stagingRoot);
    if (opened.status === 'unavailable') {
        throw new Error(`Staging catalog validation failed: ${opened.diagnostic}`);
    }
    try {
        assertCatalogMatchesProjection(opened.catalog, projection, 'Staging');
    } finally {
        opened.catalog.close();
    }
}

function verifyPromotedCatalog(repoRoot: string, projection: DerivedCatalogProjection): SqliteCatalogInspection {
    const verified = openDerivedSqliteCatalogDuringMaintenance(repoRoot);
    if (verified.status === 'unavailable') {
        throw new Error(`Promoted catalog validation failed: ${verified.diagnostic}`);
    }
    try {
        return assertCatalogMatchesProjection(verified.catalog, projection, 'Promoted');
    } finally {
        verified.catalog.close();
    }
}

/** A null backup directory means that no live catalog existed before the promotion. */
function undoCatalogPromotion(catalogPath: string, backupDirectory: string | null): void {
    try {
        if (backupDirectory !== null && fs.existsSync(catalogPath)) {
            copyCatalogRecoveryUnit(catalogPath, newRecoveryDirectoryPath(catalogPath, 'quarantine'));
        }
    } finally {
        if (backupDirectory !== null) restoreCatalogRecoveryUnit(catalogPath, backupDirectory);
        else if (fs.existsSync(catalogPath)) quarantineCatalog(catalogPath);
    }
}

function promoteRebuildCatalog(
    repoRoot: string,
    catalogPath: string,
    stagingCatalogPath: string,
    stagingRoot: string,
    projection: DerivedCatalogProjection,
    options: CanonicalCatalogBuildOptions
): { generation: number; counts: SqliteCatalogCounts } {
    const backupDirectory = newRecoveryDirectoryPath(catalogPath, 'backups');
    return withExclusiveDerivedSqliteCatalogMaintenance(
        catalogPath,
        'sqlite-catalog-rebuild-promotion',
        () => {
            assertCanonicalProjectionCurrent(repoRoot, options, projection, 'before catalog promotion');
            assertStagingCatalogReadyForPromotion(stagingRoot, projection);
            const hadLiveCatalog = fs.existsSync(catalogPath);
            if (hadLiveCatalog) {
                sealCatalogRecoveryUnit(catalogPath, 'Live', false);
                copyCatalogRecoveryUnit(catalogPath, backupDirectory);
            }
            let promotedMainInstalled = false;
            try {
                fs.renameSync(stagingCatalogPath, catalogPath);
                promotedMainInstalled = true;
                const { generation, counts } = verifyPromotedCatalog(repoRoot, projection);
                assertCanonicalProjectionCurrent(repoRoot, options, projection, 'during catalog promotion');
                return { generation, counts };
            } catch (error: unknown) {
                if (promotedMainInstalled) {
                    undoCatalogPromotion(catalogPath, hadLiveCatalog ? backupDirectory : null);
                }
                throw error;
            }
        }
    );
}

function incompleteRebuild(
    status: 'deferred' | 'unavailable',
    catalogPath: string | null,
    projection: DerivedCatalogProjection,
    diagnostic: string,
    generation: number | null = null
): CatalogRebuildResult {
    return {
        status,
        canonicalReadable: true,
        catalogPath,
        canonicalSnapshotSha256: projection.snapshotSha256,
        generation,
        diagnostic
    };
}

export function rebuildDerivedSqliteCatalog(
    repoRoot: string,
    options: DerivedCatalogRebuildOptions = {}
): CatalogRebuildResult {
    const canonical = tryBuildCanonicalCatalogProjection(repoRoot, options);
    if (canonical.status === 'invalid') {
        return {
            status: 'canonical_invalid',
            canonicalReadable: false,
            catalogPath: null,
            canonicalSnapshotSha256: null,
            generation: null,
            diagnostic: canonical.diagnostic
        };
    }
    const projection = canonical.build.projection;
    let catalogPath: string;
    try {
        catalogPath = resolveDerivedSqliteCatalogPath(repoRoot);
    } catch (error: unknown) {
        return incompleteRebuild('unavailable', null, projection, errorMessage(error, 'unknown error'));
    }
    const catalogDirectory = path.dirname(catalogPath);
    fs.mkdirSync(catalogDirectory, { recursive: true });
    if (fs.existsSync(catalogPath)) {
        const live = openDerivedSqliteCatalog(repoRoot, options);
        if (live.status === 'unavailable') {
            const deferred = live.reason === 'busy' || live.reason === 'locked' || live.reason === 'already_open';
            return incompleteRebuild(
                deferred ? 'deferred' : 'unavailable',
                catalogPath,
                projection,
                `Live catalog cannot be safely closed for rebuild: ${live.diagnostic}`
            );
        }
        live.catalog.close();
    }
    const stagingRoot = createRebuildStagingRoot(
        catalogDirectory,
        readWorkspaceAppVersion(catalogPath)
    );
    const displayStagingRoot = stagingRoot.replace(/\\/gu, '/');
    const opened = openDerivedSqliteCatalog(stagingRoot, options);
    if (opened.status === 'unavailable') {
        return incompleteRebuild(
            'unavailable',
            catalogPath,
            projection,
            `Rebuild staging catalog is unavailable at '${displayStagingRoot}': ${opened.diagnostic}`
        );
    }
    const stagingCatalogPath = opened.catalog.catalogPath;
    try {
        const result = opened.catalog.rebuildProjection(projection, {
            batchSize: options.batchSize,
            onProgress: options.onProgress
        });
        if (result.status !== 'applied') {
            return incompleteRebuild(
                'deferred',
                catalogPath,
                projection,
                `${result.diagnostic} Staging retained at '${displayStagingRoot}.'`,
                opened.catalog.inspect().generation
            );
        }
    } finally {
        opened.catalog.close();
    }
    try {
        sealCatalogRecoveryUnit(stagingCatalogPath, 'Rebuild', true);
        const promoted = promoteRebuildCatalog(
            repoRoot,
            catalogPath,
            stagingCatalogPath,
            stagingRoot,
            projection,
            options
        );
        removeSuccessfulStagingRoot(stagingRoot, catalogDirectory);
        return {
            status: 'rebuilt',
            canonicalReadable: true,
            catalogPath,
            canonicalSnapshotSha256: projection.snapshotSha256,
            generation: promoted.generation,
            counts: promoted.counts,
            diagnostic: 'Derived SQLite catalog was rebuilt in staging, sealed, parity-validated, and promoted.'
        };
    } catch (error: unknown) {
        return incompleteRebuild(
            'deferred',
            catalogPath,
            projection,
            `Catalog rebuild promotion failed: ${errorMessage(error, 'unknown error')} Staging retained at '${displayStagingRoot}'.`
        );
    }
}
