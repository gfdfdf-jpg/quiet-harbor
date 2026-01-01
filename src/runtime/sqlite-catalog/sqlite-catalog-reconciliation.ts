import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    openDerivedSqliteCatalog,
    resolveDerivedSqliteCatalogPath
} from './sqlite-catalog';
import { automaticReconciliationBlocker } from './sqlite-catalog-automatic-preflight';
import type { SqliteCatalogCounts } from './sqlite-catalog-contracts';
import { errorMessage } from './sqlite-catalog-errors';
import {
    compareCatalogWithCanonical,
    inspectDerivedCatalogHealth
} from './sqlite-catalog-health';
import {
    tryBuildCanonicalCatalogProjection,
    type CanonicalCatalogBuildOptions
} from './sqlite-catalog-ingestion';
import { withExclusiveDerivedSqliteCatalogMaintenance } from './sqlite-catalog-maintenance-lock';
import {
    rebuildDerivedSqliteCatalog,
    type DerivedCatalogRebuildOptions
} from './sqlite-catalog-rebuild';
import { quarantineCatalog } from './sqlite-catalog-recovery-unit';

export { inspectDerivedCatalogHealth } from './sqlite-catalog-health';
export type {
    CatalogHealthStatus,
    DerivedCatalogHealthReport
} from './sqlite-catalog-health';
export { rebuildDerivedSqliteCatalog } from './sqlite-catalog-rebuild';
export type {
    CatalogRebuildResult,
    DerivedCatalogRebuildOptions
} from './sqlite-catalog-rebuild';

export type CatalogReconciliationStatus =
    | 'applied'
    | 'current'
    | 'rebuild_required'
    | 'deferred'
    | 'unavailable'
    | 'canonical_invalid';

export interface CatalogReconciliationResult {
    readonly status: CatalogReconciliationStatus;
    readonly canonicalReadable: boolean;
    readonly catalogPath: string | null;
    readonly canonicalSnapshotSha256: string | null;
    readonly generation: number | null;
    readonly counts?: SqliteCatalogCounts;
    readonly changedSources: readonly string[];
    readonly diagnostic: string;
}

export interface DerivedCatalogRepairOptions extends DerivedCatalogRebuildOptions {
    readonly apply?: boolean;
}

export interface CatalogRepairResult {
    readonly status: 'dry_run' | 'repaired' | 'healthy' | 'deferred' | 'canonical_invalid';
    readonly canonicalReadable: boolean;
    readonly catalogPath: string | null;
    readonly quarantinePath: string | null;
    readonly diagnostic: string;
}

const scheduledCatalogReconciliations = new Map<
    string,
    Promise<CatalogReconciliationResult | null>
>();

function emitScheduledReconciliationDiagnostic(repoRoot: string, diagnostic: string): void {
    const boundedDiagnostic = diagnostic.replace(/\s+/gu, ' ').trim().slice(0, 512);
    process.stderr.write(
        `WARNING: Derived SQLite catalog reconciliation was deferred for '${repoRoot}': `
        + `${boundedDiagnostic || 'unknown projection error'}\n`
    );
}

function scheduledReconciliationDeferral(
    catalogPath: string,
    diagnostic: string
): CatalogReconciliationResult {
    return {
        status: 'deferred',
        canonicalReadable: false,
        catalogPath,
        canonicalSnapshotSha256: null,
        generation: null,
        changedSources: [],
        diagnostic
    };
}

/**
 * Coalesces production canonical commits into one best-effort projection update
 * per event-loop turn. A missing catalog is intentionally not bootstrapped from
 * a normal canonical writer; repair/rebuild owns first-time materialization.
 */
export function scheduleDerivedSqliteCatalogReconciliation(repoRoot: string): void {
    const resolvedRepoRoot = path.resolve(repoRoot);
    if (scheduledCatalogReconciliations.has(resolvedRepoRoot)) return;

    let catalogPath: string;
    try {
        catalogPath = resolveDerivedSqliteCatalogPath(resolvedRepoRoot);
    } catch (error: unknown) {
        emitScheduledReconciliationDiagnostic(
            resolvedRepoRoot,
            error instanceof Error ? error.message : String(error)
        );
        return;
    }
    if (!fs.existsSync(catalogPath)) return;

    let resolvePending!: (result: CatalogReconciliationResult | null) => void;
    const pending = new Promise<CatalogReconciliationResult | null>((resolve) => {
        resolvePending = resolve;
    });
    scheduledCatalogReconciliations.set(resolvedRepoRoot, pending);
    setImmediate(() => {
        let result: CatalogReconciliationResult | null = null;
        try {
            if (fs.existsSync(catalogPath)) {
                const blocker = automaticReconciliationBlocker(resolvedRepoRoot, catalogPath);
                result = blocker === null
                    ? reconcileDerivedSqliteCatalog(resolvedRepoRoot)
                    : scheduledReconciliationDeferral(catalogPath, blocker);
                if (result.status !== 'applied' && result.status !== 'current') {
                    emitScheduledReconciliationDiagnostic(resolvedRepoRoot, result.diagnostic);
                }
            }
        } catch (error: unknown) {
            emitScheduledReconciliationDiagnostic(
                resolvedRepoRoot,
                error instanceof Error ? error.message : String(error)
            );
        } finally {
            scheduledCatalogReconciliations.delete(resolvedRepoRoot);
            resolvePending(result);
        }
    });
}

export function flushScheduledDerivedSqliteCatalogReconciliation(
    repoRoot: string
): Promise<CatalogReconciliationResult | null> {
    return scheduledCatalogReconciliations.get(path.resolve(repoRoot)) ?? Promise.resolve(null);
}

export function reconcileDerivedSqliteCatalog(
    repoRoot: string,
    options: CanonicalCatalogBuildOptions = {}
): CatalogReconciliationResult {
    const canonical = tryBuildCanonicalCatalogProjection(repoRoot, options);
    if (canonical.status === 'invalid') {
        return {
            status: 'canonical_invalid',
            canonicalReadable: false,
            catalogPath: null,
            canonicalSnapshotSha256: null,
            generation: null,
            changedSources: [],
            diagnostic: canonical.diagnostic
        };
    }
    const opened = openDerivedSqliteCatalog(repoRoot, options);
    if (opened.status === 'unavailable') {
        return {
            status: opened.reason === 'busy' || opened.reason === 'locked' || opened.reason === 'already_open'
                ? 'deferred'
                : 'unavailable',
            canonicalReadable: true,
            catalogPath: opened.catalogPath,
            canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
            generation: null,
            changedSources: canonical.build.sourcePaths,
            diagnostic: opened.diagnostic
        };
    }
    try {
        const comparison = compareCatalogWithCanonical(opened.catalog, canonical.build);
        const { inspection, mismatchedTables } = comparison;
        if (comparison.parity) {
            return {
                status: 'current',
                canonicalReadable: true,
                catalogPath: inspection.catalogPath,
                canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
                generation: inspection.generation,
                counts: inspection.counts,
                changedSources: [],
                diagnostic: 'Derived SQLite catalog is already current.'
            };
        }
        const changedSources = [
            ...comparison.changedSources,
            ...(comparison.generationParity ? [] : ['runtime-generation']),
            ...mismatchedTables.map((table) => `sqlite:${table}`)
        ];

        const result = mismatchedTables.length > 0 || inspection.projectionStatus === 'stale'
            ? opened.catalog.replaceProjection(canonical.build.projection)
            : opened.catalog.reconcileProjection(canonical.build.projection);
        if (result.status === 'applied') {
            return {
                status: 'applied',
                canonicalReadable: true,
                catalogPath: opened.catalog.catalogPath,
                canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
                generation: result.generation,
                counts: result.counts,
                changedSources,
                diagnostic: 'Canonical snapshot was applied to the derived SQLite catalog.'
            };
        }
        return {
            status: result.status,
            canonicalReadable: true,
            catalogPath: opened.catalog.catalogPath,
            canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
            generation: inspection.generation,
            changedSources,
            diagnostic: result.diagnostic
        };
    } finally {
        opened.catalog.close();
    }
}

export function repairDerivedSqliteCatalog(
    repoRoot: string,
    options: DerivedCatalogRepairOptions = {}
): CatalogRepairResult {
    const health = inspectDerivedCatalogHealth(repoRoot, options);
    if (health.status === 'canonical_invalid') {
        return {
            status: 'canonical_invalid',
            canonicalReadable: false,
            catalogPath: health.catalogPath,
            quarantinePath: null,
            diagnostic: health.diagnostic
        };
    }
    if (health.status === 'healthy') {
        return {
            status: 'healthy',
            canonicalReadable: true,
            catalogPath: health.catalogPath,
            quarantinePath: null,
            diagnostic: 'No catalog repair is required.'
        };
    }
    if (options.apply !== true) {
        return {
            status: 'dry_run',
            canonicalReadable: health.canonicalReadable,
            catalogPath: health.catalogPath,
            quarantinePath: null,
            diagnostic: `Repair preview: ${health.status}; no files were changed.`
        };
    }

    let quarantinePath: string | null = null;
    if (health.status === 'corrupt' && health.catalogPath && fs.existsSync(health.catalogPath)) {
        try {
            quarantinePath = withExclusiveDerivedSqliteCatalogMaintenance(
                health.catalogPath,
                'sqlite-catalog-corruption-quarantine',
                () => quarantineCatalog(health.catalogPath as string)
            );
        } catch (error: unknown) {
            return {
                status: 'deferred',
                canonicalReadable: true,
                catalogPath: health.catalogPath,
                quarantinePath: null,
                diagnostic: `Catalog quarantine failed: ${errorMessage(error, 'unknown error')}`
            };
        }
    }

    let result = reconcileDerivedSqliteCatalog(repoRoot, options);
    if (result.status === 'rebuild_required') {
        const rebuilt = rebuildDerivedSqliteCatalog(repoRoot, options);
        if (rebuilt.status !== 'rebuilt') {
            return {
                status: rebuilt.status === 'canonical_invalid' ? 'canonical_invalid' : 'deferred',
                canonicalReadable: rebuilt.canonicalReadable,
                catalogPath: rebuilt.catalogPath,
                quarantinePath,
                diagnostic: rebuilt.diagnostic
            };
        }
        result = {
            status: 'applied',
            canonicalReadable: true,
            catalogPath: rebuilt.catalogPath,
            canonicalSnapshotSha256: rebuilt.canonicalSnapshotSha256,
            generation: rebuilt.generation,
            counts: rebuilt.counts,
            changedSources: health.changedSources,
            diagnostic: rebuilt.diagnostic
        };
    }
    if (result.status !== 'applied' && result.status !== 'current') {
        return {
            status: result.status === 'canonical_invalid' ? 'canonical_invalid' : 'deferred',
            canonicalReadable: result.canonicalReadable,
            catalogPath: result.catalogPath,
            quarantinePath,
            diagnostic: result.diagnostic
        };
    }
    return {
        status: 'repaired',
        canonicalReadable: true,
        catalogPath: result.catalogPath,
        quarantinePath,
        diagnostic: quarantinePath
            ? 'Corrupt catalog was quarantined and rebuilt from canonical sources.'
            : 'Catalog drift was repaired from canonical sources.'
    };
}
