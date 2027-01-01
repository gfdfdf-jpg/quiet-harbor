import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPathRealpathInsideRoot, resolvePathInsideRoot } from '../../core/paths';
import {
    acquireFilesystemLock,
    inspectFilesystemLock,
    reclaimStaleFilesystemLock,
    releaseFilesystemLock,
    withFilesystemLock,
    type LockHandle
} from '../../gate-runtime/timeline/task-events-locking';
import { CatalogOpenError, errorMessage } from './sqlite-catalog-errors';

export const SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS = 5_000;
const SQLITE_CATALOG_CONNECTION_LEASE_DIRECTORY = '.connection-leases';
const MAX_INSPECTED_CATALOG_CONNECTION_LEASES = 512;

function resolveCatalogMaintenanceLockPath(catalogPath: string): string {
    return path.join(path.dirname(catalogPath), '.maintenance.lock');
}

function resolveCatalogConnectionLeaseRoot(catalogPath: string): string {
    try {
        return resolvePathInsideRoot(
            path.dirname(catalogPath),
            SQLITE_CATALOG_CONNECTION_LEASE_DIRECTORY
        );
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'unsafe_path',
            `SQLite catalog connection-lease path is unsafe: ${errorMessage(error)}`
        );
    }
}

function assertCatalogConnectionLeaseRootSafe(catalogPath: string, leaseRoot: string): void {
    let leaseRootState: fs.Stats;
    try {
        leaseRootState = fs.lstatSync(leaseRoot);
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'path_unavailable',
            `SQLite catalog connection-lease directory cannot be inspected: ${errorMessage(error)}`
        );
    }
    if (
        leaseRootState.isSymbolicLink()
        || !leaseRootState.isDirectory()
        || !isPathRealpathInsideRoot(path.dirname(catalogPath), leaseRoot)
    ) {
        throw new CatalogOpenError(
            'unsafe_path',
            'SQLite catalog connection-lease directory escapes the catalog through a filesystem link.'
        );
    }
}

function ensureCatalogConnectionLeaseRoot(catalogPath: string): string {
    const leaseRoot = resolveCatalogConnectionLeaseRoot(catalogPath);
    try {
        fs.mkdirSync(leaseRoot, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') fs.chmodSync(leaseRoot, 0o700);
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'path_unavailable',
            `SQLite catalog connection-lease directory is unavailable: ${errorMessage(error)}`
        );
    }
    assertCatalogConnectionLeaseRootSafe(catalogPath, leaseRoot);
    return leaseRoot;
}

export function acquireCatalogConnectionLease(catalogPath: string): LockHandle {
    const leaseRoot = ensureCatalogConnectionLeaseRoot(catalogPath);
    return acquireFilesystemLock(path.join(leaseRoot, `${randomUUID()}.lock`), {
        timeoutMs: SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS,
        retryMs: 25,
        ownerLabel: 'sqlite-catalog-connection'
    }).handle;
}

export function releaseCatalogConnectionLeaseQuietly(connectionLease: LockHandle | null): void {
    if (!connectionLease) return;
    try {
        releaseFilesystemLock(connectionLease);
    } catch {
        // Preserve the primary open failure. A live-process lease fails closed for maintenance.
    }
}

/**
 * Internal metadata-only preflight for automatic reconciliation. It observes
 * peer leases without registering another catalog connection of its own.
 */
export function assertNoActiveDerivedSqliteCatalogConnectionLeases(catalogPath: string): void {
    const leaseRoot = resolveCatalogConnectionLeaseRoot(catalogPath);
    if (!fs.existsSync(leaseRoot)) return;
    assertCatalogConnectionLeaseRootSafe(catalogPath, leaseRoot);
    const blockingLeases: string[] = [];
    const leaseDirectory = fs.opendirSync(leaseRoot);
    let inspectedLeaseCount = 0;
    try {
        let entry = leaseDirectory.readSync();
        while (entry !== null) {
            inspectedLeaseCount += 1;
            if (inspectedLeaseCount > MAX_INSPECTED_CATALOG_CONNECTION_LEASES) {
                blockingLeases.push(`bounded-inspection-limit:${MAX_INSPECTED_CATALOG_CONNECTION_LEASES}`);
                break;
            }
            const leasePath = path.join(leaseRoot, entry.name);
            if (entry.isSymbolicLink() || !entry.isDirectory()) {
                blockingLeases.push(`${entry.name}:invalid`);
                entry = leaseDirectory.readSync();
                continue;
            }
            const inspection = inspectFilesystemLock(leasePath);
            if (inspection.exists) {
                if (inspection.staleReason) {
                    const reclaimed = reclaimStaleFilesystemLock(leasePath);
                    if (reclaimed.removed) {
                        entry = leaseDirectory.readSync();
                        continue;
                    }
                }
                blockingLeases.push(
                    `${entry.name}:owner_pid=${inspection.metadata.pid === null ? 'unknown' : inspection.metadata.pid}`
                );
            }
            entry = leaseDirectory.readSync();
        }
    } finally {
        leaseDirectory.closeSync();
    }
    if (blockingLeases.length > 0) {
        throw new Error(
            'Live SQLite catalog connection lease prevents exclusive maintenance: '
            + blockingLeases.join(', ')
        );
    }
}

export function withExclusiveDerivedSqliteCatalogMaintenance<T>(
    catalogPath: string,
    ownerLabel: string,
    callback: () => T
): T {
    const { result } = withFilesystemLock(resolveCatalogMaintenanceLockPath(catalogPath), {
        timeoutMs: SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS,
        retryMs: 25,
        ownerLabel
    }, () => {
        assertNoActiveDerivedSqliteCatalogConnectionLeases(catalogPath);
        return callback();
    });
    return result;
}

export function withCatalogRegistrationLock(
    catalogPath: string,
    ownerLabel: string,
    callback: () => void
): void {
    let lockCallbackEntered = false;
    try {
        withFilesystemLock(resolveCatalogMaintenanceLockPath(catalogPath), {
            timeoutMs: SQLITE_CATALOG_MAINTENANCE_TIMEOUT_MS,
            retryMs: 25,
            ownerLabel
        }, () => {
            lockCallbackEntered = true;
            callback();
        });
    } catch (error: unknown) {
        if (!lockCallbackEntered) {
            throw new CatalogOpenError(
                'locked',
                `SQLite catalog maintenance lock is unavailable: ${errorMessage(error)}`
            );
        }
        throw error;
    }
}
