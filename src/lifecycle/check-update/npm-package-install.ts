import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { readTransactionBytes } from '../../core/file-transaction-journal';
import { DEFAULT_NPM_TIMEOUT_MS } from '../../core/subprocess';
import { classifyNpmDiagnostic, createLifecycleDiagnosticError } from '../update/update-diagnostics';
import type {
    AcquireUpdateSourceOptions,
    NpmInstallResult,
    ResolvedNpmUpdateSource,
    ResolveInstalledPackageRootOptions
} from './check-update-types';
import { getErrorMessage, toObjectRecord } from './check-update-utils';
import { runNpmStreamed, runNpmSync } from './npm-invocation';

const MAX_NPM_INSTALL_PROOF_BYTES = 8 * 1024 * 1024;

interface InstalledUpdatePackage {
    packageName: string;
    packageRoot: string;
}

function buildNpmInstallFailureDiagnostic(
    installResult: NpmInstallResult,
    effectivePackageSpec: string,
    effectiveDiagnosticSource: string
): Error | null {
    if (installResult.cancelled) {
        return createLifecycleDiagnosticError({
            message: `npm install was cancelled for '${effectivePackageSpec}'.`,
            tool: 'npm',
            code: 'NPM_INSTALL_CANCELLED',
            sourceReference: effectiveDiagnosticSource,
            stderr: installResult.stderr,
            stdout: installResult.stdout
        });
    }

    if (installResult.timedOut) {
        return createLifecycleDiagnosticError({
            message: `npm install timed out after ${DEFAULT_NPM_TIMEOUT_MS} ms for '${effectivePackageSpec}'.`,
            tool: 'npm',
            code: 'NPM_INSTALL_TIMEOUT',
            sourceReference: effectiveDiagnosticSource,
            stderr: installResult.stderr,
            stdout: installResult.stdout
        });
    }

    if (installResult.exitCode !== 0) {
        const diagnosticText = `${String(installResult.stderr || '')}\n${String(installResult.stdout || '')}`;
        return createLifecycleDiagnosticError({
            message: `Failed to install update package '${effectivePackageSpec}'.`,
            tool: 'npm',
            code: classifyNpmDiagnostic(diagnosticText),
            sourceReference: effectiveDiagnosticSource,
            stderr: installResult.stderr,
            stdout: installResult.stdout
        });
    }

    return null;
}

export async function installUpdatePackage(
    request: { tempInstallRoot: string; installPackageSpec: string; packageSpec: string; diagnosticSource: string },
    { signal, onProgress, npmInstallRunner, installedPackageRootResolver }: Pick<AcquireUpdateSourceOptions,
        'signal' | 'onProgress' | 'npmInstallRunner' | 'installedPackageRootResolver'>
): Promise<InstalledUpdatePackage> {
    const installArgs = [
        'install',
        '--prefix',
        request.tempInstallRoot,
        '--no-save',
        '--ignore-scripts',
        // Acquisition reads package payloads; npm's executable shims are never used.
        // POSIX shims are symlinks, which creator-owned contained cleanup rejects.
        '--bin-links=false',
        '--package-lock=false',
        '--fund=false',
        '--audit=false',
        request.installPackageSpec
    ];
    const installOptions = {
        signal: signal ?? undefined,
        onStderr: onProgress ?? undefined
    };
    const installResult = npmInstallRunner
        ? await npmInstallRunner(installArgs, installOptions)
        : await runNpmStreamed(installArgs, installOptions);

    const failedInstallDiagnostic = buildNpmInstallFailureDiagnostic(
        installResult,
        request.packageSpec,
        request.diagnosticSource
    );
    if (failedInstallDiagnostic) {
        throw failedInstallDiagnostic;
    }

    return installedPackageRootResolver
        ? installedPackageRootResolver(request.tempInstallRoot, { sourceReference: request.diagnosticSource })
        : resolveInstalledPackageRoot(request.tempInstallRoot, { sourceReference: request.diagnosticSource });
}

export function hasMatchingNativeInstallIntegrity(tempInstallRoot: string,
    installed: InstalledUpdatePackage, resolved: ResolvedNpmUpdateSource): boolean {
    if (!resolved.version || !resolved.integrity) return false;
    try {
        const bytes = readTransactionBytes(tempInstallRoot,
            path.join(tempInstallRoot, 'node_modules', '.package-lock.json'), MAX_NPM_INSTALL_PROOF_BYTES);
        if (!bytes) return false;
        const proof = toObjectRecord(JSON.parse(bytes.toString('utf8')));
        if (proof?.lockfileVersion !== 3) return false;
        const packageKey = path.relative(tempInstallRoot, installed.packageRoot).replace(/\\/gu, '/');
        if (packageKey !== `node_modules/${installed.packageName}`) return false;
        const packages = toObjectRecord(proof.packages);
        const entry = toObjectRecord(packages?.[packageKey]);
        return entry?.version === resolved.version && entry?.integrity === resolved.integrity;
    } catch {
        return false;
    }
}

function resolveNodeModulesPackageRoot(nodeModulesRoot: string, packageName: string): string {
    return path.join(nodeModulesRoot, ...packageName.split('/'));
}

function resolveInstalledPackageRoot(
    tempInstallRoot: string,
    options: ResolveInstalledPackageRootOptions = {}
): InstalledUpdatePackage {
    const listResult = runNpmSync([
        'ls',
        '--json',
        '--depth=0',
        '--prefix',
        tempInstallRoot
    ]);

    const sourceReference = String(options.sourceReference || tempInstallRoot);
    const detailText = listResult.error ? getErrorMessage(listResult.error) : '';
    if (listResult.error || listResult.status !== 0) {
        throw createLifecycleDiagnosticError({
            message: `Failed to inspect installed update package metadata for '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_UNAVAILABLE',
            sourceReference,
            stderr: listResult.stderr,
            stdout: listResult.stdout,
            detailText
        });
    }

    const stdout = String(listResult.stdout || '').trim();
    if (!stdout) {
        throw createLifecycleDiagnosticError({
            message: `Failed to resolve installed update package metadata for '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_EMPTY',
            sourceReference,
            stderr: listResult.stderr,
            stdout: listResult.stdout
        });
    }

    let parsed: Record<string, unknown> = {};
    try {
        parsed = toObjectRecord(JSON.parse(stdout)) || {};
    } catch (_error) {
        throw createLifecycleDiagnosticError({
            message: `Failed to parse installed update package metadata for '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    const dependencyMap = toObjectRecord(parsed.dependencies) || {};
    const dependencyNames = Object.keys(dependencyMap);
    if (dependencyNames.length === 0) {
        throw createLifecycleDiagnosticError({
            message: `Installed update package metadata did not contain any top-level dependencies for '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            stdout
        });
    }

    const packageName = dependencyNames[0];
    const packageRoot = resolveNodeModulesPackageRoot(path.join(tempInstallRoot, 'node_modules'), packageName);
    if (!pathExists(packageRoot)) {
        throw createLifecycleDiagnosticError({
            message: `Installed update package root not found for '${sourceReference}'.`,
            tool: 'npm',
            code: 'NPM_METADATA_INVALID',
            sourceReference,
            detailText: packageRoot
        });
    }

    return {
        packageName,
        packageRoot
    };
}
