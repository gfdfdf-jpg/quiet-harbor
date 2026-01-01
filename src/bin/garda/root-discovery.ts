import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    DEPLOYED_BUNDLE_PROVENANCE_PATHS,
    PRIMARY_CLI_ENTRYPOINT,
    RECOGNIZED_PACKAGE_NAMES,
    SOURCE_CHECKOUT_PROVENANCE_PATHS
} from './launcher-constants';

export interface PackageMetadata {
    name: string | null;
    version: string | null;
}

export function isRecognizedPackageName(value: unknown): boolean {
    const normalized = String(value || '').trim().toLowerCase();
    return normalized !== '' && RECOGNIZED_PACKAGE_NAMES.has(normalized);
}

export function rootHasAllPaths(rootPath: string, relativePaths: readonly string[]): boolean {
    return relativePaths.every((relativePath) => fs.existsSync(path.join(rootPath, relativePath)));
}

export function resolvePreferredCliPath(candidateRoot: string): string | null {
    const candidate = path.join(candidateRoot, PRIMARY_CLI_ENTRYPOINT);
    return fs.existsSync(candidate) ? candidate : null;
}

export function findPackageRoot(startDir: string): string {
    let current = path.resolve(startDir);

    while (true) {
        if (
            fs.existsSync(path.join(current, 'package.json'))
            && fs.existsSync(path.join(current, 'VERSION'))
        ) {
            return current;
        }

        const parent = path.dirname(current);
        if (parent === current) {
            throw new Error(`Cannot resolve package root from ${startDir}`);
        }
        current = parent;
    }
}

export function isPackageInstalledUnderNodeModules(packageRoot: string): boolean {
    return path.resolve(packageRoot).split(path.sep).includes('node_modules');
}

export function readPackageMetadata(packageRoot: string): PackageMetadata {
    const packageJsonPath = path.join(packageRoot, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
        return { name: null, version: null };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8')) as { name?: unknown; version?: unknown };
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { name: null, version: null };
        }
        return {
            name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name : null,
            version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version : null
        };
    } catch (_error) {
        return { name: null, version: null };
    }
}

export function looksLikeSourceCheckout(packageRoot: string): boolean {
    return fs.existsSync(path.join(packageRoot, '.git'))
        || rootHasAllPaths(packageRoot, SOURCE_CHECKOUT_PROVENANCE_PATHS);
}

export function looksLikeDeployedBundleRoot(packageRoot: string): boolean {
    const normalizedPackageRoot = path.resolve(packageRoot);
    return !isPackageInstalledUnderNodeModules(normalizedPackageRoot)
        && !looksLikeSourceCheckout(normalizedPackageRoot)
        && rootHasAllPaths(normalizedPackageRoot, DEPLOYED_BUNDLE_PROVENANCE_PATHS);
}
