import * as fs from 'node:fs';
import * as path from 'node:path';

import { writeFileAtomically } from '../../../core/filesystem';
import { assertExistingRealDirectoryInsideBundle } from './review-catalog-bundle-files';
import { sha256Text } from './review-catalog-state';
import type { ReviewCatalogManagedFileChange } from './review-catalog-types';

const MANAGED_CONFIG_FILE_NAMES = new Set([
    'review-catalog.json',
    'review-capabilities.json',
    'profiles.json'
]);

export function assertManagedConfigDirectoryCurrent(bundleRoot: string): void {
    assertExistingRealDirectoryInsideBundle(
        bundleRoot,
        path.join(bundleRoot, 'live', 'config'),
        'Review catalog managed config directory'
    );
}

export function assertManagedChanges(bundleRoot: string, changes: readonly ReviewCatalogManagedFileChange[]): void {
    assertManagedConfigDirectoryCurrent(bundleRoot);
    const expectedConfigDir = path.resolve(bundleRoot, 'live', 'config');
    const seen = new Set<string>();
    for (const change of changes) {
        const resolvedPath = path.resolve(change.path);
        if (
            path.dirname(resolvedPath) !== expectedConfigDir
            || !MANAGED_CONFIG_FILE_NAMES.has(path.basename(resolvedPath))
        ) {
            throw new Error(`Review catalog transaction rejected out-of-scope path '${change.path}'.`);
        }
        const foldedPath = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
        if (seen.has(foldedPath)) throw new Error(`Review catalog transaction contains duplicate path '${change.path}'.`);
        seen.add(foldedPath);
        if (change.before_text !== null && sha256Text(change.before_text) === sha256Text(change.after_text)) {
            throw new Error(`Review catalog transaction contains a no-op file replacement for '${change.path}'.`);
        }
    }
}

function assertChangeBaselineCurrent(change: ReviewCatalogManagedFileChange): void {
    if (change.before_text === null) {
        if (fs.existsSync(change.path)) {
            throw new Error(`Managed review config appeared during publish: ${change.path}`);
        }
        return;
    }
    if (!fs.existsSync(change.path)) {
        throw new Error(`Managed review config disappeared during publish: ${change.path}`);
    }
    const identity = fs.lstatSync(change.path);
    if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
        throw new Error(`Managed review config changed to an unsafe file before publish: ${change.path}`);
    }
    if (fs.readFileSync(change.path, 'utf8') !== change.before_text) {
        throw new Error(`Managed review config drifted concurrently before publish: ${change.path}`);
    }
}

export function writeAndVerifyChange(
    bundleRoot: string,
    change: ReviewCatalogManagedFileChange,
    writer: (filePath: string, content: string) => void
): void {
    assertManagedConfigDirectoryCurrent(bundleRoot);
    assertChangeBaselineCurrent(change);
    writer(change.path, change.after_text);
    assertManagedConfigDirectoryCurrent(bundleRoot);
    const identity = fs.lstatSync(change.path);
    if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
        throw new Error(`Managed review config changed to an unsafe file after publish: ${change.path}`);
    }
    const persisted = fs.readFileSync(change.path, 'utf8');
    if (sha256Text(persisted) !== sha256Text(change.after_text)) {
        throw new Error(`Managed review config atomic publish could not be verified: ${change.path}`);
    }
}

export function restoreChanges(bundleRoot: string, changes: readonly ReviewCatalogManagedFileChange[]): void {
    const failures: Error[] = [];
    for (const change of [...changes].reverse()) {
        try {
            assertManagedConfigDirectoryCurrent(bundleRoot);
            if (change.before_text === null) {
                if (!fs.existsSync(change.path)) continue;
                const identity = fs.lstatSync(change.path);
                if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
                    throw new Error(`Rollback refused an unsafe managed review config: ${change.path}`);
                }
                if (fs.readFileSync(change.path, 'utf8') !== change.after_text) {
                    throw new Error(`Rollback preserved an unowned concurrent managed review config: ${change.path}`);
                }
                fs.unlinkSync(change.path);
            } else {
                if (!fs.existsSync(change.path)) {
                    throw new Error(`Rollback preserved a concurrent deletion of managed review config: ${change.path}`);
                }
                const identity = fs.lstatSync(change.path);
                if (!identity.isFile() || identity.isSymbolicLink() || identity.nlink !== 1) {
                    throw new Error(`Rollback refused an unsafe managed review config: ${change.path}`);
                }
                const currentText = fs.readFileSync(change.path, 'utf8');
                if (currentText === change.before_text) continue;
                if (currentText !== change.after_text) {
                    throw new Error(`Rollback preserved an unowned concurrent managed review config: ${change.path}`);
                }
                writeFileAtomically(change.path, change.before_text, { encoding: 'utf8' });
            }
        } catch (error: unknown) {
            failures.push(error instanceof Error ? error : new Error(String(error)));
        }
    }
    if (failures.length > 0) {
        throw new AggregateError(failures, 'Review catalog transaction rollback failed.');
    }
}
