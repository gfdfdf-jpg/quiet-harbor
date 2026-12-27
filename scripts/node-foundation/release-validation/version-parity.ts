import * as fs from 'node:fs';
import * as path from 'node:path';

import { getRepoRoot } from '../build';
import type { ReleaseVersionParityResult } from './types';
import { getObjectStringValue, readJsonFile, readPackageJsonObject, readTextFileTrimmed } from './shared';

function isJsonObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readVersionFile(versionPath: string, violations: string[]): string | null {
    if (!fs.existsSync(versionPath)) {
        violations.push(`Missing VERSION file: ${versionPath}`);
        return null;
    }
    const version = readTextFileTrimmed(versionPath);
    if (!version) {
        violations.push(`VERSION file is empty: ${versionPath}`);
    }
    return version;
}

function readPackageJsonVersion(repoRoot: string, violations: string[]): string | null {
    const pkg = readPackageJsonObject(repoRoot, violations);
    if (!pkg) {
        return null;
    }
    const version = getObjectStringValue(pkg, 'version');
    if (!version) {
        violations.push(`package.json is missing a non-empty version field: ${path.join(repoRoot, 'package.json')}`);
    }
    return version;
}

function readPackageLockRootPackageVersion(
    lock: Record<string, unknown>,
    packageLockPath: string,
    violations: string[]
): string | null {
    if (!isJsonObject(lock.packages)) {
        violations.push(`package-lock.json is missing packages metadata: ${packageLockPath}`);
        return null;
    }
    const rootPackage = lock.packages[''];
    if (!isJsonObject(rootPackage)) {
        violations.push(`package-lock.json is missing packages[""] metadata: ${packageLockPath}`);
        return null;
    }
    const version = getObjectStringValue(rootPackage, 'version');
    if (!version) {
        violations.push(`package-lock.json packages[""] is missing a non-empty version field: ${packageLockPath}`);
    }
    return version;
}

function readPackageLockVersions(
    packageLockPath: string,
    violations: string[]
): Pick<ReleaseVersionParityResult, 'packageLockVersion' | 'packageLockRootPackageVersion'> {
    if (!fs.existsSync(packageLockPath)) {
        violations.push(`Missing package-lock.json: ${packageLockPath}`);
        return { packageLockVersion: null, packageLockRootPackageVersion: null };
    }
    const lock = readJsonFile(packageLockPath);
    if (!isJsonObject(lock)) {
        violations.push(`package-lock.json must contain an object: ${packageLockPath}`);
        return { packageLockVersion: null, packageLockRootPackageVersion: null };
    }
    const packageLockVersion = getObjectStringValue(lock, 'version');
    if (!packageLockVersion) {
        violations.push(`package-lock.json is missing a non-empty top-level version field: ${packageLockPath}`);
    }
    return {
        packageLockVersion,
        packageLockRootPackageVersion: readPackageLockRootPackageVersion(lock, packageLockPath, violations)
    };
}

function readDeployedLiveVersion(deployedLiveVersionPath: string, violations: string[]): string | null {
    if (!fs.existsSync(deployedLiveVersionPath)) {
        return null;
    }
    try {
        const livePayload = readJsonFile(deployedLiveVersionPath);
        if (!isJsonObject(livePayload)) {
            violations.push(`garda-agent-orchestrator/live/version.json must contain an object: ${deployedLiveVersionPath}`);
            return null;
        }
        const version = getObjectStringValue(livePayload, 'Version');
        if (!version) {
            violations.push(`garda-agent-orchestrator/live/version.json is missing a non-empty Version field: ${deployedLiveVersionPath}`);
        }
        return version;
    } catch (_error) {
        violations.push(`garda-agent-orchestrator/live/version.json must contain valid JSON: ${deployedLiveVersionPath}`);
        return null;
    }
}

export function validateReleaseVersionParity(repoRoot: string): ReleaseVersionParityResult {
    const normalizedRoot = path.resolve(repoRoot);
    const violations: string[] = [];

    const versionFileValue = readVersionFile(path.join(normalizedRoot, 'VERSION'), violations);
    const packageJsonVersion = readPackageJsonVersion(normalizedRoot, violations);
    const { packageLockVersion, packageLockRootPackageVersion } = readPackageLockVersions(
        path.join(normalizedRoot, 'package-lock.json'),
        violations
    );
    const deployedLiveVersion = readDeployedLiveVersion(
        path.join(normalizedRoot, 'garda-agent-orchestrator', 'live', 'version.json'),
        violations
    );

    const comparableVersions = [
        ['VERSION', versionFileValue],
        ['package.json', packageJsonVersion],
        ['package-lock.json', packageLockVersion],
        ['package-lock.json packages[""]', packageLockRootPackageVersion],
        ['garda-agent-orchestrator/live/version.json', deployedLiveVersion]
    ] as const;

    const firstPresent = comparableVersions.find(([, value]) => value !== null)?.[1] ?? null;
    if (firstPresent) {
        for (const [label, value] of comparableVersions) {
            if (value !== null && value !== firstPresent) {
                violations.push(`${label} version '${value}' must match '${firstPresent}'.`);
            }
        }
    }

    return {
        passed: violations.length === 0,
        repoRoot: normalizedRoot,
        versionFileValue,
        packageJsonVersion,
        packageLockVersion,
        packageLockRootPackageVersion,
        deployedLiveVersion,
        violations
    };
}

export function formatReleaseVersionParityResult(result: ReleaseVersionParityResult): string {
    const lines: string[] = [];

    if (!result.passed) {
        lines.push('RELEASE_VERSION_PARITY_FAILED');
        lines.push(`RepoRoot: ${result.repoRoot}`);
        for (const violation of result.violations) {
            lines.push(`- ${violation}`);
        }
        return lines.join('\n');
    }

    lines.push('RELEASE_VERSION_PARITY_OK');
    lines.push(`RepoRoot: ${result.repoRoot}`);
    lines.push(`Version: ${result.versionFileValue || 'n/a'}`);
    return lines.join('\n');
}

export function runReleaseVersionParityValidation(): ReleaseVersionParityResult {
    const result = validateReleaseVersionParity(getRepoRoot());
    console.log(formatReleaseVersionParityResult(result));
    if (!result.passed) {
        process.exit(1);
    }
    return result;
}
