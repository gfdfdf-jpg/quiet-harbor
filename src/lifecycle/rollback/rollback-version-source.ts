import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { toPosix } from '../../core/orchestrator-paths';
import { compareVersionStrings } from '../common';
import { acquireUpdateSource, DEFAULT_PACKAGE_NAME } from '../check-update';
import { validatePathSourceTrust } from '../update/update-trust';

export interface VersionRollbackSource {
    type: string;
    reference: string;
    root: string;
    version: string;
    cleanup: () => void;
}

interface VersionRollbackSourceRequest {
    targetVersion: string;
    sourcePath: string | null;
    /** An existing rollback snapshot of the requested version, used when no source path is given. */
    matchingSnapshot: string | null;
    packageSpec: string | null;
    trustOverride: boolean;
}

export function readVersionOrFallback(versionPath: string, fallbackValue: string = 'unknown'): string {
    if (!pathExists(versionPath)) {
        return fallbackValue;
    }

    const value = readTextFile(versionPath).trim();
    return value || fallbackValue;
}

function resolvePathSource(sourcePath: string, trustOverride: boolean): VersionRollbackSource {
    const root = path.resolve(String(sourcePath).trim());
    validatePathSourceTrust(root, { trustOverride });
    if (!pathExists(root)) {
        throw new Error(`Rollback source path not found: ${root}`);
    }
    if (!fs.lstatSync(root).isDirectory()) {
        throw new Error(`Rollback source path is not a directory: ${root}`);
    }
    return { type: 'path', reference: root, root, version: readVersionOrFallback(path.join(root, 'VERSION')), cleanup: () => {} };
}

function resolveSnapshotSource(targetRoot: string, snapshotPath: string): VersionRollbackSource {
    const root = path.join(snapshotPath, resolveBundleName());
    return {
        type: 'snapshot',
        reference: toPosix(path.relative(targetRoot, snapshotPath)),
        root,
        version: readVersionOrFallback(path.join(root, 'VERSION')),
        cleanup: () => {}
    };
}

function readDeployedPackageName(deployedBundleRoot: string): string {
    const deployedPkgPath = path.join(deployedBundleRoot, 'package.json');
    if (pathExists(deployedPkgPath)) {
        try {
            const pkgJson = JSON.parse(readTextFile(deployedPkgPath));
            if (pkgJson && typeof pkgJson === 'object' && !Array.isArray(pkgJson) && 'name' in pkgJson) {
                return String(pkgJson.name).trim() || DEFAULT_PACKAGE_NAME;
            }
        } catch (_e) { /* use default */ }
    }
    return DEFAULT_PACKAGE_NAME;
}

async function acquirePackageSource(
    deployedBundleRoot: string, packageSpec: string, trustOverride: boolean
): Promise<VersionRollbackSource> {
    const source = await acquireUpdateSource({ deployedBundleRoot, packageSpec, trustOverride });
    return {
        type: source.sourceType,
        reference: source.sourceReference,
        root: source.sourceRoot,
        version: readVersionOrFallback(path.join(source.sourceRoot, 'VERSION')),
        cleanup: source.cleanup
    };
}

function describeUnusableVersion(sourceVersion: string, currentVersion: string, targetVersion: string): string | null {
    if (sourceVersion === 'unknown') {
        return 'Cannot determine version of the rollback source. VERSION file is missing or empty.';
    }
    if (compareVersionStrings(sourceVersion, targetVersion) !== 0) {
        return `Source version '${sourceVersion}' does not match requested target version '${targetVersion}'.`;
    }
    if (compareVersionStrings(currentVersion, targetVersion) === 0) {
        return `Current version '${currentVersion}' is already at the requested target version '${targetVersion}'.`;
    }
    return null;
}

/** Selects the bundle to roll back to: the given path, then a matching snapshot, then the package registry. */
export async function resolveVersionRollbackSource(
    targetRoot: string, deployedBundleRoot: string, currentVersion: string, request: VersionRollbackSourceRequest
): Promise<VersionRollbackSource> {
    const { targetVersion, sourcePath, matchingSnapshot, packageSpec, trustOverride } = request;
    let source: VersionRollbackSource;
    if (sourcePath) {
        source = resolvePathSource(sourcePath, trustOverride);
    } else if (matchingSnapshot) {
        source = resolveSnapshotSource(targetRoot, matchingSnapshot);
    } else {
        source = await acquirePackageSource(
            deployedBundleRoot,
            packageSpec || `${readDeployedPackageName(deployedBundleRoot)}@${targetVersion}`,
            trustOverride
        );
    }

    const unusableReason = describeUnusableVersion(source.version, currentVersion, targetVersion);
    if (unusableReason) {
        source.cleanup();
        throw new Error(unusableReason);
    }
    return source;
}
