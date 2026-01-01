import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../../core/constants';
import { validateProfilesConfig } from '../../../schemas/config-artifacts';
import { writeTextFileAtomically } from '../../../core/filesystem';
import { normalizePathValue } from '../cli-bundle-helpers';
import { assertProfilesDirectoryBoundary, type ProfileBundleRootOwnership } from './profile-bundle-ownership';
import {
    recoverPendingProfilesClaim,
    resolveReadableProfilesPath,
    resolveRecoverableLinkedProfilesRead
} from './profile-config-claim';
import { writeOwnedProfilesDataAtomically } from './profile-config-commit';
import {
    hashProfilesConfigData,
    openExistingProfilesConfig,
    ProfilesConfigAdditionalLinksError
} from './profile-config-file';
import { acquireProfilesLock, ProfilesConfigLockReleaseError, releaseProfilesLock } from './profile-config-lock';
import { ParsedOptionsRecord, ProfileEntry, ProfilesData } from './profile-types';

export {
    assertProfileBundleRootOwnership,
    assertProfileBundleRootOwnershipCurrent,
    type ProfileBundleRootOwnership
} from './profile-bundle-ownership';
export { fsyncProfilesDirectoryBestEffort } from './profile-config-file';
export { ProfilesConfigLockAcquisitionError, ProfilesConfigLockReleaseError } from './profile-config-lock';
export { profileFileIdentityMatches, type ProfileDirectoryIdentity } from './profile-file-identity';

export function getCompletedProfilesOperationResult<T>(error: unknown): { result: T } | null {
    if (!(error instanceof ProfilesConfigLockReleaseError) || !error.operationCompleted) return null;
    return { result: error.operationResult as T };
}

export function resolveBundleRoot(options: ParsedOptionsRecord): { targetRoot: string; bundleRoot: string } {
    const explicitTargetRoot = typeof options.targetRoot === 'string'
        ? normalizePathValue(options.targetRoot)
        : null;
    const explicitBundleRoot = typeof options.bundleRoot === 'string'
        ? normalizePathValue(options.bundleRoot)
        : null;
    const targetRoot = explicitTargetRoot || (explicitBundleRoot ? path.dirname(explicitBundleRoot) : normalizePathValue('.'));
    const bundleRoot = explicitBundleRoot || path.join(targetRoot, resolveBundleName());
    return { targetRoot, bundleRoot };
}

export function resolveProfilesPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'config', 'profiles.json');
}

export function readProfilesData(profilesPath: string, ownership?: ProfileBundleRootOwnership): ProfilesData {
    for (let attempt = 0; attempt < 3; attempt += 1) {
        let readable = resolveReadableProfilesPath(profilesPath);
        if (!readable) throw new Error(`Profiles config not found: ${profilesPath}`);
        let profilesFd: number;
        try {
            profilesFd = openExistingProfilesConfig(readable.path, ownership);
        } catch (error: unknown) {
            if (error instanceof ProfilesConfigAdditionalLinksError && readable.path === profilesPath) {
                readable = resolveRecoverableLinkedProfilesRead(profilesPath);
                profilesFd = openExistingProfilesConfig(readable.path, ownership, true);
            } else {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT' && attempt < 2) continue;
                throw error;
            }
        }
        try {
            const parsed = validateProfilesConfig(
                JSON.parse(fs.readFileSync(profilesFd, 'utf8'))
            ) as unknown as ProfilesData;
            if (
                readable.expectedConfigSha256
                && hashProfilesConfigData(parsed) !== readable.expectedConfigSha256
            ) {
                throw new Error('Pending profiles config claim does not match its authenticated before hash.');
            }
            return parsed;
        } finally {
            fs.closeSync(profilesFd);
        }
    }
    throw new Error(`Profiles config not found: ${profilesPath}`);
}

export function writeProfilesDataUnlocked(
    profilesPath: string,
    data: ProfilesData,
    ownership?: ProfileBundleRootOwnership,
    expectedCurrentConfigSha256?: string
): void {
    if (ownership && expectedCurrentConfigSha256) {
        writeOwnedProfilesDataAtomically(profilesPath, data, ownership, expectedCurrentConfigSha256);
        return;
    }
    const profilesFd = openExistingProfilesConfig(profilesPath, ownership);
    fs.closeSync(profilesFd);
    const validated = validateProfilesConfig(data) as unknown as ProfilesData;
    writeTextFileAtomically(profilesPath, JSON.stringify(validated, null, 2), {
        trailingNewline: true,
        fsync: true
    });
}

type ProfilesLockRelease = (operationCompleted: boolean) => void;

function failProfilesOperation(error: unknown, release: ProfilesLockRelease): never {
    try {
        release(false);
    } catch (releaseError: unknown) {
        throw new AggregateError(
            [error, releaseError],
            'Profiles operation and config lock release both failed.'
        );
    }
    throw error;
}

function settleProfilesOperation<T>(result: T, release: ProfilesLockRelease): T {
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
        return Promise.resolve(result).then(
            (value) => {
                try {
                    release(true);
                } catch (error: unknown) {
                    if (error instanceof ProfilesConfigLockReleaseError) error.operationResult = value;
                    throw error;
                }
                return value;
            },
            (operationError: unknown) => failProfilesOperation(operationError, release)
        ) as T;
    }
    try {
        release(true);
    } catch (error: unknown) {
        if (error instanceof ProfilesConfigLockReleaseError) error.operationResult = result;
        throw error;
    }
    return result;
}

export function withProfilesDataLock<T>(
    profilesPath: string,
    operation: () => T,
    ownership?: ProfileBundleRootOwnership
): T {
    assertProfilesDirectoryBoundary(profilesPath, ownership);
    const lockPath = `${profilesPath}.garda-write.lock`;
    const lockFd = acquireProfilesLock(lockPath);
    let released = false;
    const release = (operationCompleted: boolean): void => {
        if (released) return;
        released = true;
        releaseProfilesLock(lockPath, lockFd, operationCompleted);
    };
    try {
        recoverPendingProfilesClaim(profilesPath, ownership);
        return settleProfilesOperation(operation(), release);
    } catch (error: unknown) {
        if (released) throw error;
        return failProfilesOperation(error, release);
    }
}

export function isBuiltInProfile(data: ProfilesData, name: string): boolean {
    return Object.hasOwn(data.built_in_profiles, name);
}

export function getAllProfileNames(data: ProfilesData): string[] {
    return [
        ...Object.keys(data.built_in_profiles),
        ...Object.keys(data.user_profiles)
    ];
}

export function getProfileEntry(data: ProfilesData, name: string): ProfileEntry | null {
    if (Object.hasOwn(data.built_in_profiles, name)) return data.built_in_profiles[name];
    if (Object.hasOwn(data.user_profiles, name)) return data.user_profiles[name];
    return null;
}
