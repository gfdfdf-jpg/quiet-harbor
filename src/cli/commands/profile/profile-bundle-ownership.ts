import * as fs from 'node:fs';
import * as path from 'node:path';
import { lstatFileIdentitySync } from '../../../core/file-stat';
import { profileFileIdentityMatches, type ProfileDirectoryIdentity } from './profile-file-identity';

export interface ProfileBundleRootOwnership {
    repoRoot: string;
    bundleRoot: string;
    repoRootIdentity: ProfileDirectoryIdentity;
    bundleRootIdentity: ProfileDirectoryIdentity;
}

function pathsAreEquivalent(left: string, right: string): boolean {
    return process.platform === 'win32'
        ? left.toLowerCase() === right.toLowerCase()
        : left === right;
}

function readRealDirectoryIdentity(directoryPath: string, label: string): ProfileDirectoryIdentity {
    const identity = lstatFileIdentitySync(directoryPath);
    if (!identity.isDirectory() || identity.isSymbolicLink()) {
        throw new Error(`${label} must be a real directory.`);
    }
    return { dev: identity.dev, ino: identity.ino };
}

function assertDirectoryIdentity(
    directoryPath: string,
    expected: ProfileDirectoryIdentity,
    label: string
): void {
    const current = readRealDirectoryIdentity(directoryPath, label);
    if (!profileFileIdentityMatches(current, expected)) {
        throw new Error(`${label} changed after profile policy ownership validation.`);
    }
}

export function assertProfileBundleRootOwnership(
    repoRoot: string,
    bundleRoot: string
): ProfileBundleRootOwnership {
    const resolvedRepoRoot = fs.realpathSync.native(path.resolve(repoRoot));
    const resolvedBundleRoot = fs.realpathSync.native(path.resolve(bundleRoot));
    const resolvedBundleParent = path.dirname(resolvedBundleRoot);
    if (!pathsAreEquivalent(resolvedRepoRoot, resolvedBundleParent)) {
        throw new Error('Profile policy requires --target-root to be the parent directory of --bundle-root.');
    }
    return {
        repoRoot: resolvedRepoRoot,
        bundleRoot: resolvedBundleRoot,
        repoRootIdentity: readRealDirectoryIdentity(resolvedRepoRoot, 'Profile policy target root'),
        bundleRootIdentity: readRealDirectoryIdentity(resolvedBundleRoot, 'Profile policy bundle root')
    };
}

export function assertProfileBundleRootOwnershipCurrent(ownership: ProfileBundleRootOwnership): void {
    assertDirectoryIdentity(ownership.repoRoot, ownership.repoRootIdentity, 'Profile policy target root');
    assertDirectoryIdentity(ownership.bundleRoot, ownership.bundleRootIdentity, 'Profile policy bundle root');
}

export function assertProfilesDirectoryBoundary(
    profilesPath: string,
    ownership?: ProfileBundleRootOwnership
): void {
    const configDirectory = path.dirname(profilesPath);
    const liveDirectory = path.dirname(configDirectory);
    const bundleRoot = path.dirname(liveDirectory);
    for (const directoryPath of [bundleRoot, liveDirectory, configDirectory]) {
        const identity = fs.lstatSync(directoryPath);
        if (!identity.isDirectory() || identity.isSymbolicLink()) {
            throw new Error('Profiles config directory must be a real directory inside the bundle.');
        }
    }
    if (ownership) {
        if (!pathsAreEquivalent(path.resolve(bundleRoot), path.resolve(ownership.bundleRoot))) {
            throw new Error('Profiles config path does not belong to the validated profile policy bundle.');
        }
        assertProfileBundleRootOwnershipCurrent(ownership);
    }
    const realBundleRoot = fs.realpathSync.native(bundleRoot);
    const expectedConfigDirectory = path.join(realBundleRoot, path.basename(liveDirectory), path.basename(configDirectory));
    if (path.resolve(fs.realpathSync.native(configDirectory)) !== path.resolve(expectedConfigDirectory)) {
        throw new Error('Profiles config directory resolves outside the bundle.');
    }
}
