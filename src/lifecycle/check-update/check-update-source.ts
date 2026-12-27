import * as fs from 'node:fs';
import * as path from 'node:path';
import { PRIMARY_PACKAGE_NAME } from '../../core/constants';
import {
    assertContainedDestination,
    bindContainedDestination,
    ensureContainedDirectory,
    removeBoundContainedPath,
    type ContainedDestination
} from '../../core/contained-filesystem';
import { pathExists, readTextFile } from '../../core/filesystem';
import { spawnStreamed } from '../../core/subprocess';
import { BUNDLE_SYNC_ITEMS, readdirRecursiveFiles } from '../common';
import { createLifecycleDiagnosticError } from '../update/update-diagnostics';
import {
    buildReleaseUpdateProvenance,
    validateNpmSourceTrust,
    validatePathSourceTrust
} from '../update/update-trust';
import type { AcquireUpdateSourceOptions, AcquiredUpdateSource } from './check-update-types';
import { getErrorMessage, toObjectRecord } from './check-update-utils';
import { resolveNpmInvocation, runNpmSync } from './npm-invocation';
import { hasMatchingNativeInstallIntegrity, installUpdatePackage } from './npm-package-install';
import { resolveNpmUpdateSourceSpec } from './npm-update-metadata';

export { resolveNpmUpdateSourceSpec };
export const DEFAULT_PACKAGE_NAME = PRIMARY_PACKAGE_NAME;
export const DEFAULT_UPDATE_TEMP_TTL_MS = 24 * 60 * 60 * 1000;
const ownedUpdateTempRoots = new Map<string, ContainedDestination>();

/** Refuses a downloaded package with a linked file or another unsupported path among the bundle files. */
function assertRegistryPayloadPaths(sourceRoot: string): void {
    for (const item of BUNDLE_SYNC_ITEMS) {
        const itemPath = path.join(sourceRoot, item);
        if (!pathExists(itemPath)) continue;
        const files = fs.lstatSync(itemPath).isDirectory() ? readdirRecursiveFiles(itemPath) : [itemPath];
        for (const file of files) bindContainedDestination(sourceRoot, file);
    }
}

/** Metadata-only counterpart of the existing source resolver; never acquires a package. */
export async function queryNpmUpdateMetadata(request: {
    packageSpec: string; cwd: string; signal: AbortSignal; timeoutMs: number;
}): Promise<{ version: string; integrity: string }> {
    const invocation = resolveNpmInvocation(true);
    const result = await spawnStreamed(invocation.command, [...invocation.prefixArgs,
        'view', request.packageSpec, 'version', 'dist.integrity', '--json', '--fetch-retries=0'], {
        cwd: request.cwd, signal: request.signal, timeoutMs: request.timeoutMs,
        capturePolicy: { mode: 'full-buffer', maxBytes: 16 * 1024 }
    });
    if (result.timedOut || result.cancelled || result.stdoutTruncated) throw new Error('Update metadata check unavailable.');
    const resolved = resolveNpmUpdateSourceSpec(request.packageSpec, {
        viewRunner: () => ({ status: result.exitCode, stdout: result.stdout, stderr: result.stderr })
    });
    if (!resolved.version || !resolved.integrity) throw new Error('Update metadata is incomplete.');
    return { version: resolved.version, integrity: resolved.integrity };
}

function readPackageNameFromDirectory(directoryPath: string, fallbackValue: string | null = null): string | null {
    const packageJsonPath = path.join(directoryPath, 'package.json');
    if (!pathExists(packageJsonPath)) {
        return fallbackValue;
    }

    try {
        const parsed = toObjectRecord(JSON.parse(readTextFile(packageJsonPath)));
        const name = String(parsed && parsed.name ? parsed.name : '').trim();
        return name || fallbackValue;
    } catch (_error) {
        return fallbackValue;
    }
}

export function getUpdateTempRoot(runtimeRoot: string): string {
    return path.join(runtimeRoot, 'update-temp');
}

export function cleanupOldUpdateTempRoots(
    runtimeRoot: string,
    ttlMs: number = DEFAULT_UPDATE_TEMP_TTL_MS,
    nowMs: number = Date.now()
): string[] {
    const updateTempRoot = getUpdateTempRoot(runtimeRoot);
    const ownerRoot = path.dirname(path.resolve(runtimeRoot));
    const updateTempBinding = bindContainedDestination(ownerRoot, updateTempRoot);
    if (updateTempBinding.missingAt) return [];
    assertContainedDestination(updateTempBinding);

    const removed: string[] = [];
    for (const entry of fs.readdirSync(updateTempRoot, { withFileTypes: true })) {
        assertContainedDestination(updateTempBinding);
        if (!entry.name.startsWith('npm-')) continue;

        const candidatePath = path.join(updateTempRoot, entry.name);
        assertContainedDestination(updateTempBinding);
        if (!entry.isDirectory()) continue;
        const candidate = ownedUpdateTempRoots.get(candidatePath);
        if (candidate) assertContainedDestination(candidate);
        const stats = fs.lstatSync(candidatePath);
        if (!stats.isDirectory()) {
            throw new Error(`Update temporary cleanup owner changed before inspection: ${candidatePath}`);
        }
        if (nowMs - stats.mtimeMs <= ttlMs) {
            continue;
        }
        if (!candidate) {
            process.stderr.write(`Preserving ambiguous update temporary root ${candidatePath}: no creator-owned binding; inspect before manual removal.\n`);
            continue;
        }

        removeBoundContainedPath(candidate, true);
        ownedUpdateTempRoots.delete(candidatePath);
        removed.push(candidatePath);
    }

    return removed;
}

function createOwnedUpdateTempRoot(deployedBundleRoot: string): { tempInstallRoot: string; cleanupTempInstall: () => void } {
    const runtimeRoot = path.join(deployedBundleRoot, 'runtime');
    cleanupOldUpdateTempRoots(runtimeRoot);
    const updateTempRoot = getUpdateTempRoot(runtimeRoot);
    ensureContainedDirectory(deployedBundleRoot, updateTempRoot);
    const updateTempBinding = bindContainedDestination(deployedBundleRoot, updateTempRoot);
    assertContainedDestination(updateTempBinding);
    const tempInstallRoot = fs.mkdtempSync(path.join(updateTempRoot, 'npm-'));
    assertContainedDestination(updateTempBinding);
    const tempInstallBinding = bindContainedDestination(deployedBundleRoot, tempInstallRoot);
    ownedUpdateTempRoots.set(tempInstallRoot, tempInstallBinding);
    const cleanupTempInstall = () => {
        removeBoundContainedPath(tempInstallBinding, true);
        ownedUpdateTempRoots.delete(tempInstallRoot);
    };
    return { tempInstallRoot, cleanupTempInstall };
}

function acquirePathUpdateSource(
    sourcePath: string,
    options: Pick<AcquireUpdateSourceOptions,
        'trustOverride' | 'diagnosticSourceReference' | 'diagnosticTool' | 'prevalidatedPathTrustResult'>
): AcquiredUpdateSource {
    const { trustOverride = false, diagnosticSourceReference, diagnosticTool, prevalidatedPathTrustResult } = options;
    const trustResult = prevalidatedPathTrustResult || validatePathSourceTrust(sourcePath, { trustOverride });
    const resolvedSourcePath = path.resolve(String(sourcePath).trim());
    if (!pathExists(resolvedSourcePath)) {
        throw new Error(`Update source path not found: ${resolvedSourcePath}`);
    }

    const stats = fs.lstatSync(resolvedSourcePath);
    if (!stats.isDirectory()) {
        throw new Error(`Update source path must be a directory: ${resolvedSourcePath}`);
    }
    const provenance = buildReleaseUpdateProvenance({
        sourceType: diagnosticTool === 'git' ? 'git' : 'path',
        sourceReference: diagnosticSourceReference || resolvedSourcePath,
        trustPolicy: trustResult.policy,
        trustOverrideUsed: trustResult.overridden,
        requestedPackageSpec: null,
        exactPackageSpec: null,
        resolvedPackageVersion: null,
        resolvedPackageIntegrity: null
    });

    return {
        sourceType: 'path',
        sourceReference: resolvedSourcePath,
        diagnosticSourceReference: diagnosticSourceReference || resolvedSourcePath,
        packageSpec: null,
        requestedPackageSpec: null,
        exactPackageSpec: null,
        resolvedPackageVersion: null,
        resolvedPackageIntegrity: null,
        ...provenance,
        packageName: readPackageNameFromDirectory(resolvedSourcePath),
        sourceRoot: resolvedSourcePath,
        trustPolicy: trustResult.policy,
        trustOverrideUsed: trustResult.overridden,
        trustOverrideSource: trustResult.overrideSource || 'none',
        diagnosticTool: diagnosticTool || 'path',
        cleanup() {}
    };
}

function assertNpmAvailable(sourceReference: string): void {
    const versionResult = runNpmSync(['--version'], { stdio: 'pipe' });
    const versionDetailText = versionResult.error ? getErrorMessage(versionResult.error) : '';
    if (versionResult.error || versionResult.status !== 0) {
        throw createLifecycleDiagnosticError({
            message: 'npm is required for npm-based check-update workflow.',
            tool: 'npm',
            code: 'NPM_NOT_AVAILABLE',
            sourceReference,
            stderr: versionResult.stderr,
            stdout: versionResult.stdout,
            detailText: versionDetailText
        });
    }
}

async function acquireNpmUpdateSource(options: AcquireUpdateSourceOptions): Promise<AcquiredUpdateSource> {
    const {
        deployedBundleRoot,
        packageSpec,
        trustOverride = false,
        diagnosticSourceReference = null,
        diagnosticTool = null,
        npmViewRunner = null,
        npmInstallRunner = null,
        installedPackageRootResolver = null
    } = options;

    assertNpmAvailable(diagnosticSourceReference || 'npm');

    const deployedPackageName = readPackageNameFromDirectory(deployedBundleRoot, DEFAULT_PACKAGE_NAME) || DEFAULT_PACKAGE_NAME;
    const effectivePackageSpec = String(packageSpec || `${deployedPackageName}@latest`).trim();
    const effectiveDiagnosticSource = diagnosticSourceReference || effectivePackageSpec;

    const trustResult = validateNpmSourceTrust(effectivePackageSpec, { trustOverride });
    const resolvedPackageSpec = resolveNpmUpdateSourceSpec(effectivePackageSpec, {
        sourceReference: effectiveDiagnosticSource,
        viewRunner: npmViewRunner
    });
    const installPackageSpec = resolvedPackageSpec.exactSpec || effectivePackageSpec;

    const { tempInstallRoot, cleanupTempInstall } = createOwnedUpdateTempRoot(deployedBundleRoot);

    let acquiredSource: AcquiredUpdateSource | null = null;
    try {
        const installed = await installUpdatePackage({
            tempInstallRoot,
            installPackageSpec,
            packageSpec: effectivePackageSpec,
            diagnosticSource: effectiveDiagnosticSource
        }, options);
        const provenance = buildReleaseUpdateProvenance({
            sourceType: 'npm',
            sourceReference: installPackageSpec,
            trustPolicy: trustResult.policy,
            trustOverrideUsed: trustResult.overridden,
            requestedPackageSpec: resolvedPackageSpec.requestedSpec,
            exactPackageSpec: resolvedPackageSpec.exactSpec,
            resolvedPackageVersion: resolvedPackageSpec.version,
            resolvedPackageIntegrity: resolvedPackageSpec.integrity
        });
        const candidate: AcquiredUpdateSource = {
            sourceType: 'npm',
            sourceReference: installPackageSpec,
            diagnosticSourceReference: effectiveDiagnosticSource,
            packageSpec: installPackageSpec,
            requestedPackageSpec: resolvedPackageSpec.requestedSpec,
            exactPackageSpec: resolvedPackageSpec.exactSpec,
            resolvedPackageVersion: resolvedPackageSpec.version,
            resolvedPackageIntegrity: resolvedPackageSpec.integrity,
            ...provenance,
            packageName: installed.packageName,
            sourceRoot: installed.packageRoot,
            trustPolicy: trustResult.policy,
            trustOverrideUsed: trustResult.overridden,
            trustOverrideSource: trustResult.overrideSource || 'none',
            diagnosticTool: diagnosticTool || 'npm',
            cleanup() {
                cleanupTempInstall();
            }
        };
        if (!npmViewRunner && !npmInstallRunner && !installedPackageRootResolver
            && trustResult.trusted && !trustResult.overridden
            && hasMatchingNativeInstallIntegrity(tempInstallRoot, installed, resolvedPackageSpec)
            && provenance.releaseProvenanceStatus === 'NPM_REGISTRY_INTEGRITY_RECORDED') {
            assertRegistryPayloadPaths(candidate.sourceRoot);
        }
        acquiredSource = candidate;
        return acquiredSource;
    } finally {
        if (!acquiredSource) {
            cleanupTempInstall();
        }
    }
}

export async function acquireUpdateSource(options: AcquireUpdateSourceOptions): Promise<AcquiredUpdateSource> {
    const { packageSpec, sourcePath } = options;
    if (packageSpec && sourcePath) {
        throw new Error('Provide either packageSpec or sourcePath for check-update, not both.');
    }
    return sourcePath ? acquirePathUpdateSource(sourcePath, options) : acquireNpmUpdateSource(options);
}
