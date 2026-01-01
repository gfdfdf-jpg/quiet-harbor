import * as fs from 'node:fs';

import {
    openDerivedSqliteCatalogReadOnly,
    resolveDerivedSqliteCatalogPath
} from './sqlite-catalog';
import type {
    DerivedSqliteCatalog,
    SqliteCatalogInspection,
    SqliteCatalogSourceInspection
} from './sqlite-catalog-contracts';
import { errorMessage } from './sqlite-catalog-errors';
import {
    tryBuildCanonicalCatalogProjection,
    type CanonicalCatalogBuildOptions,
    type CanonicalCatalogBuildResult,
    type CanonicalCatalogSourceFingerprint
} from './sqlite-catalog-ingestion';

export type CatalogHealthStatus =
    | 'healthy'
    | 'missing'
    | 'drifted'
    | 'stale'
    | 'corrupt'
    | 'unavailable'
    | 'canonical_invalid';

export interface DerivedCatalogHealthReport {
    readonly status: CatalogHealthStatus;
    readonly canonicalReadable: boolean;
    readonly parity: boolean;
    readonly catalogPath: string | null;
    readonly canonicalSnapshotSha256: string | null;
    readonly catalogSnapshotSha256: string | null;
    readonly generation: number | null;
    readonly canonicalGeneration?: number | null;
    readonly changedSources: readonly string[];
    readonly diagnostic: string;
}

export interface CatalogCanonicalComparison {
    readonly inspection: SqliteCatalogInspection;
    readonly changedSources: readonly string[];
    readonly generationParity: boolean;
    readonly mismatchedTables: readonly string[];
    readonly parity: boolean;
}

function sourceKey(sourceKind: string, sourcePath: string): string {
    return `${sourceKind}\0${sourcePath}`;
}

function changedSourcePaths(
    canonical: readonly CanonicalCatalogSourceFingerprint[],
    catalog: readonly SqliteCatalogSourceInspection[]
): string[] {
    const canonicalByKey = new Map(
        canonical.map((entry) => [sourceKey(entry.sourceKind, entry.sourcePath), entry] as const)
    );
    const catalogByKey = new Map(
        catalog.map((entry) => [sourceKey(entry.sourceKind, entry.sourcePath), entry] as const)
    );
    const changed = new Set<string>();
    for (const [key, source] of canonicalByKey) {
        if (catalogByKey.get(key)?.contentSha256 !== source.contentSha256) changed.add(source.sourcePath);
    }
    for (const [key, source] of catalogByKey) {
        if (!canonicalByKey.has(key)) changed.add(source.sourcePath);
    }
    return [...changed].sort((left, right) => left.localeCompare(right));
}

/** Rows are compared only when the stored snapshot already claims to match the canonical one. */
export function compareCatalogWithCanonical(
    catalog: DerivedSqliteCatalog,
    canonical: CanonicalCatalogBuildResult
): CatalogCanonicalComparison {
    const { projection } = canonical;
    const inspection = catalog.inspect();
    const changedSources = changedSourcePaths(canonical.sourceFingerprints, catalog.inspectSources());
    const generationParity = projection.canonicalGeneration === null
        || projection.canonicalGeneration === undefined
        || inspection.canonicalGeneration === projection.canonicalGeneration;
    const snapshotParity = inspection.projectionStatus === 'ready'
        && inspection.snapshotSha256 === projection.snapshotSha256;
    const rowParity = snapshotParity
        ? catalog.inspectParity(projection)
        : { parity: false, mismatchedTables: [] };
    return {
        inspection,
        changedSources,
        generationParity,
        mismatchedTables: rowParity.mismatchedTables,
        parity: snapshotParity && generationParity && rowParity.parity
    };
}

function isCorruptionReason(reason: string): boolean {
    return reason === 'corrupt_catalog' || reason === 'invalid_schema' || reason === 'foreign_database';
}

export function inspectDerivedCatalogHealth(
    repoRoot: string,
    options: CanonicalCatalogBuildOptions = {}
): DerivedCatalogHealthReport {
    const canonical = tryBuildCanonicalCatalogProjection(repoRoot, options);
    let catalogPath: string | null = null;
    try {
        catalogPath = resolveDerivedSqliteCatalogPath(repoRoot);
    } catch (error: unknown) {
        return {
            status: canonical.status === 'valid' ? 'unavailable' : 'canonical_invalid',
            canonicalReadable: canonical.status === 'valid',
            parity: false,
            catalogPath: null,
            canonicalSnapshotSha256: canonical.status === 'valid' ? canonical.build.projection.snapshotSha256 : null,
            catalogSnapshotSha256: null,
            generation: null,
            changedSources: [],
            diagnostic: canonical.status === 'valid' ? errorMessage(error, 'unknown error') : canonical.diagnostic
        };
    }
    if (canonical.status === 'invalid') {
        return {
            status: 'canonical_invalid',
            canonicalReadable: false,
            parity: false,
            catalogPath,
            canonicalSnapshotSha256: null,
            catalogSnapshotSha256: null,
            generation: null,
            changedSources: [],
            diagnostic: canonical.diagnostic
        };
    }
    if (!fs.existsSync(catalogPath)) {
        return {
            status: 'missing',
            canonicalReadable: true,
            parity: false,
            catalogPath,
            canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
            catalogSnapshotSha256: null,
            generation: null,
            changedSources: canonical.build.sourcePaths,
            diagnostic: 'Derived SQLite catalog is missing; canonical readers remain available.'
        };
    }

    const opened = openDerivedSqliteCatalogReadOnly(repoRoot);
    if (opened.status === 'unavailable') {
        return {
            status: isCorruptionReason(opened.reason) ? 'corrupt' : 'unavailable',
            canonicalReadable: true,
            parity: false,
            catalogPath: opened.catalogPath || catalogPath,
            canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
            catalogSnapshotSha256: null,
            generation: null,
            changedSources: canonical.build.sourcePaths,
            diagnostic: opened.diagnostic
        };
    }
    try {
        const { inspection, changedSources, generationParity, mismatchedTables, parity } =
            compareCatalogWithCanonical(opened.catalog, canonical.build);
        return {
            status: parity ? 'healthy' : inspection.projectionStatus === 'stale' ? 'stale' : 'drifted',
            canonicalReadable: true,
            parity,
            catalogPath: inspection.catalogPath,
            canonicalSnapshotSha256: canonical.build.projection.snapshotSha256,
            catalogSnapshotSha256: inspection.snapshotSha256,
            generation: inspection.generation,
            canonicalGeneration: inspection.canonicalGeneration,
            changedSources: mismatchedTables.length > 0
                ? [...changedSources, ...mismatchedTables.map((table) => `sqlite:${table}`)]
                : !generationParity
                ? [...changedSources, 'runtime-generation']
                : changedSources,
            diagnostic: parity
                ? 'Derived SQLite catalog matches the validated canonical snapshot.'
                : !generationParity
                ? 'Derived SQLite catalog canonical mutation generation is stale.'
                : mismatchedTables.length > 0
                ? `Derived SQLite catalog row parity failed for: ${mismatchedTables.join(', ')}.`
                : 'Derived SQLite catalog does not match the validated canonical snapshot.'
        };
    } finally {
        opened.catalog.close();
    }
}
