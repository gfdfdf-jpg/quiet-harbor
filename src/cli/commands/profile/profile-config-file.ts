import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import { lstatFileIdentitySync } from '../../../core/file-stat';
import { validateProfilesConfig } from '../../../schemas/config-artifacts';
import { assertProfilesDirectoryBoundary, type ProfileBundleRootOwnership } from './profile-bundle-ownership';
import { openPathWithoutFollowing, profileFileIdentityMatches } from './profile-file-identity';
import type { ProfilesData } from './profile-types';

export class ProfilesConfigAdditionalLinksError extends Error {
    constructor() {
        super('Profiles config must not have additional hard links.');
        this.name = 'ProfilesConfigAdditionalLinksError';
    }
}

export function openExistingProfilesConfig(
    profilesPath: string,
    ownership?: ProfileBundleRootOwnership,
    allowRecoveryHardLink = false
): number {
    assertProfilesDirectoryBoundary(profilesPath, ownership);
    const initialIdentity = lstatFileIdentitySync(profilesPath);
    if (!initialIdentity.isFile() || initialIdentity.isSymbolicLink()) {
        throw new Error('Profiles config must be a regular file inside the bundle.');
    }
    if (initialIdentity.nlink !== 1 && !(allowRecoveryHardLink && initialIdentity.nlink === 2)) {
        throw new ProfilesConfigAdditionalLinksError();
    }
    const profilesFd = openPathWithoutFollowing(profilesPath, fs.constants.O_RDONLY);
    try {
        const openedIdentity = fs.fstatSync(profilesFd);
        const pathIdentity = lstatFileIdentitySync(profilesPath);
        if (!openedIdentity.isFile() || !pathIdentity.isFile() || pathIdentity.isSymbolicLink()) {
            throw new Error('Profiles config must be a regular file inside the bundle.');
        }
        if (
            (openedIdentity.nlink !== 1 && !(allowRecoveryHardLink && openedIdentity.nlink === 2))
            || (pathIdentity.nlink !== 1 && !(allowRecoveryHardLink && pathIdentity.nlink === 2))
        ) {
            throw new ProfilesConfigAdditionalLinksError();
        }
        if (
            !profileFileIdentityMatches(openedIdentity, initialIdentity)
            || !profileFileIdentityMatches(openedIdentity, pathIdentity)
        ) {
            throw new Error('Profiles config path changed while it was opened.');
        }
        assertProfilesDirectoryBoundary(profilesPath, ownership);
        return profilesFd;
    } catch (error: unknown) {
        fs.closeSync(profilesFd);
        throw error;
    }
}

export function hashProfilesConfigData(data: ProfilesData): string {
    const normalized = validateProfilesConfig(data) as unknown as ProfilesData;
    return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

export function readProfilesDataFromDescriptor(profilesFd: number): ProfilesData {
    const size = fs.fstatSync(profilesFd).size;
    const raw = Buffer.alloc(size);
    if (size > 0) fs.readSync(profilesFd, raw, 0, size, 0);
    return validateProfilesConfig(JSON.parse(raw.toString('utf8'))) as unknown as ProfilesData;
}

export function fsyncProfilesDirectoryBestEffort(directoryPath: string): void {
    let directoryFd: number | null = null;
    try {
        directoryFd = fs.openSync(directoryPath, 'r');
        fs.fsyncSync(directoryFd);
    } catch {
        // Directory fsync is not portable across every supported filesystem.
    } finally {
        if (directoryFd !== null) {
            try { fs.closeSync(directoryFd); } catch { /* best-effort descriptor cleanup */ }
        }
    }
}
