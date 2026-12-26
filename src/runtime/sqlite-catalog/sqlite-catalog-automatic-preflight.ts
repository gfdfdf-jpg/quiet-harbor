import * as fs from 'node:fs';
import * as path from 'node:path';

import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { errorMessage } from './sqlite-catalog-errors';
import { assertNoActiveDerivedSqliteCatalogConnectionLeases } from './sqlite-catalog-maintenance-lock';

// Automatic write-through is a preview-stage convenience, not a license to
// put an unbounded canonical scan on every writer's event loop. Larger
// catalogs remain safely stale until an explicit reconciliation or rebuild.
const MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES = 512 * 1024;
const MAX_AUTOMATIC_RECONCILIATION_CANONICAL_ENTRIES = 512;

interface AutomaticCanonicalWorkloadInspection {
    readonly storageBytes: number;
    readonly entryCount: number;
    readonly limitExceeded: boolean;
}

function catalogRecoveryUnitSize(catalogPath: string): number {
    let totalBytes = 0;
    for (const candidatePath of [catalogPath, `${catalogPath}-wal`]) {
        if (!fs.existsSync(candidatePath)) continue;
        const state = fs.lstatSync(candidatePath);
        if (state.isSymbolicLink() || !state.isFile()) {
            throw new Error(`SQLite catalog recovery-unit member must be a real file: ${candidatePath}`);
        }
        totalBytes += state.size;
        if (totalBytes > MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES) break;
    }
    return totalBytes;
}

function inspectAutomaticCanonicalWorkload(repoRoot: string): AutomaticCanonicalWorkloadInspection {
    const orchestratorRoot = joinOrchestratorPath(repoRoot, '');
    const pendingPaths = [
        path.join(repoRoot, 'TASK.md'),
        path.join(orchestratorRoot, 'runtime', 'task-events'),
        path.join(orchestratorRoot, 'runtime', 'task-ledger'),
        path.join(orchestratorRoot, 'runtime', 'metrics.jsonl'),
        path.join(orchestratorRoot, 'runtime', 'reviews')
    ];
    let storageBytes = 0;
    let entryCount = 0;

    while (pendingPaths.length > 0) {
        const candidatePath = pendingPaths.pop() as string;
        if (!fs.existsSync(candidatePath)) continue;
        const state = fs.lstatSync(candidatePath);
        entryCount += 1;
        if (entryCount > MAX_AUTOMATIC_RECONCILIATION_CANONICAL_ENTRIES) {
            return { storageBytes, entryCount, limitExceeded: true };
        }
        if (state.isSymbolicLink()) {
            throw new Error(`Automatic canonical workload member must not be a filesystem link: ${candidatePath}`);
        }
        if (state.isFile()) {
            storageBytes += state.size;
            if (storageBytes > MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES) {
                return { storageBytes, entryCount, limitExceeded: true };
            }
            continue;
        }
        if (!state.isDirectory()) {
            throw new Error(`Automatic canonical workload member must be a real file or directory: ${candidatePath}`);
        }

        const directory = fs.opendirSync(candidatePath);
        try {
            let entry = directory.readSync();
            while (entry !== null) {
                if (
                    entryCount + pendingPaths.length
                    >= MAX_AUTOMATIC_RECONCILIATION_CANONICAL_ENTRIES
                ) {
                    return {
                        storageBytes,
                        entryCount: entryCount + pendingPaths.length + 1,
                        limitExceeded: true
                    };
                }
                pendingPaths.push(path.join(candidatePath, entry.name));
                entry = directory.readSync();
            }
        } finally {
            directory.closeSync();
        }
    }

    return { storageBytes, entryCount, limitExceeded: false };
}

/** Explains why automatic reconciliation must be skipped, or returns null when it may run. */
export function automaticReconciliationBlocker(repoRoot: string, catalogPath: string): string | null {
    try {
        const storageBytes = catalogRecoveryUnitSize(catalogPath);
        if (storageBytes > MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES) {
            return `Automatic reconciliation skipped before canonical scanning because the SQLite catalog recovery unit `
                + `uses ${storageBytes} bytes, above the bounded automatic limit of `
                + `${MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES} bytes. Run explicit catalog reconciliation or rebuild; `
                + `canonical readers remain authoritative.`;
        }
        const canonicalWorkload = inspectAutomaticCanonicalWorkload(repoRoot);
        if (canonicalWorkload.limitExceeded) {
            return `Automatic reconciliation skipped before canonical scanning because the canonical workload `
                + `exceeds the bounded automatic limit of ${MAX_AUTOMATIC_RECONCILIATION_STORAGE_BYTES} bytes `
                + `or ${MAX_AUTOMATIC_RECONCILIATION_CANONICAL_ENTRIES} filesystem entries `
                + `(observed ${canonicalWorkload.storageBytes} bytes across at least `
                + `${canonicalWorkload.entryCount} entries). Run explicit catalog reconciliation or rebuild; `
                + `canonical readers remain authoritative.`;
        }
        assertNoActiveDerivedSqliteCatalogConnectionLeases(catalogPath);
    } catch (error: unknown) {
        return `Automatic reconciliation skipped before canonical scanning: ${errorMessage(error, 'unknown error')}`;
    }
    return null;
}
