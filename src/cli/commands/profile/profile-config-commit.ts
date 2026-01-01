import * as fs from 'node:fs';
import * as path from 'node:path';
import { lstatFileIdentitySync } from '../../../core/file-stat';
import { writeTextFileAtomically } from '../../../core/filesystem';
import { validateProfilesConfig } from '../../../schemas/config-artifacts';
import {
    assertProfileBundleRootOwnershipCurrent,
    assertProfilesDirectoryBoundary,
    type ProfileBundleRootOwnership
} from './profile-bundle-ownership';
import {
    createPendingProfilesClaimPath,
    createProfilesReplacementPath,
    restoreClaimedProfilesConfig
} from './profile-config-claim';
import {
    fsyncProfilesDirectoryBestEffort,
    hashProfilesConfigData,
    openExistingProfilesConfig,
    readProfilesDataFromDescriptor
} from './profile-config-file';
import { profileFileIdentityMatches, unlinkObservedPath, type ProfileDirectoryIdentity } from './profile-file-identity';
import type { ProfilesData } from './profile-types';

function assertCurrentProfilesConfigState(
    profilesPath: string,
    profilesFd: number,
    ownership: ProfileBundleRootOwnership,
    expectedConfigSha256: string
): ProfileDirectoryIdentity {
    assertProfilesDirectoryBoundary(profilesPath, ownership);
    const openedIdentity = fs.fstatSync(profilesFd);
    const pathIdentity = lstatFileIdentitySync(profilesPath);
    if (
        !openedIdentity.isFile()
        || !pathIdentity.isFile()
        || pathIdentity.isSymbolicLink()
        || openedIdentity.nlink !== 1
        || pathIdentity.nlink !== 1
        || !profileFileIdentityMatches(openedIdentity, pathIdentity)
    ) {
        throw new Error('Profiles config changed after profile policy validation.');
    }
    if (hashProfilesConfigData(readProfilesDataFromDescriptor(profilesFd)) !== expectedConfigSha256) {
        throw new Error('Profiles config changed after preview; stale preview cannot be applied.');
    }
    return { dev: openedIdentity.dev, ino: openedIdentity.ino };
}

function assertClaimedProfilesConfigState(
    claimedPath: string,
    expectedIdentity: ProfileDirectoryIdentity,
    ownership: ProfileBundleRootOwnership,
    expectedConfigSha256: string
): void {
    const claimedFd = openExistingProfilesConfig(claimedPath, ownership, true);
    try {
        const claimedIdentity = fs.fstatSync(claimedFd);
        if (!profileFileIdentityMatches(claimedIdentity, expectedIdentity)) {
            throw new Error('Profiles config changed before profile policy commit could claim it.');
        }
        if (hashProfilesConfigData(readProfilesDataFromDescriptor(claimedFd)) !== expectedConfigSha256) {
            throw new Error('Profiles config changed after preview; stale preview cannot be applied.');
        }
    } finally {
        fs.closeSync(claimedFd);
    }
}

function assertCommittedProfilesConfigState(
    profilesPath: string,
    ownership: ProfileBundleRootOwnership,
    committedConfigSha256: string
): void {
    const committedFd = openExistingProfilesConfig(profilesPath, ownership);
    try {
        if (hashProfilesConfigData(readProfilesDataFromDescriptor(committedFd)) !== committedConfigSha256) {
            throw new Error('Profiles config atomic replacement could not be verified.');
        }
    } finally {
        fs.closeSync(committedFd);
    }
}

function restoreClaimAfterFailedReplacement(
    replacementError: unknown,
    claimedPath: string,
    profilesPath: string,
    claimedIdentity: fs.Stats
): void {
    try {
        restoreClaimedProfilesConfig(claimedPath, profilesPath, claimedIdentity);
    } catch (restoreError: unknown) {
        throw new AggregateError(
            [replacementError, restoreError],
            'Profiles config replacement failed and the claimed config could not be restored safely.'
        );
    }
}

function removeUnpublishedReplacement(tempPath: string, ownership: ProfileBundleRootOwnership): void {
    try {
        assertProfileBundleRootOwnershipCurrent(ownership);
        const tempIdentity = fs.lstatSync(tempPath);
        if (tempIdentity.isFile() && !tempIdentity.isSymbolicLink() && tempIdentity.nlink === 1) {
            fs.unlinkSync(tempPath);
        }
    } catch {
        // Never clean up through a changed ownership boundary.
    }
}

export function writeOwnedProfilesDataAtomically(
    profilesPath: string,
    data: ProfilesData,
    ownership: ProfileBundleRootOwnership,
    expectedCurrentConfigSha256: string
): void {
    const validated = validateProfilesConfig(data) as unknown as ProfilesData;
    const committedConfigSha256 = hashProfilesConfigData(validated);
    const directoryPath = path.dirname(profilesPath);
    const tempPath = createProfilesReplacementPath(profilesPath);
    const claimedPath = createPendingProfilesClaimPath(
        profilesPath,
        expectedCurrentConfigSha256,
        committedConfigSha256
    );
    let profilesFd: number | null = openExistingProfilesConfig(profilesPath, ownership);
    let tempPrepared = false;
    let claimedIdentity: fs.Stats | null = null;
    let replacementLinked = false;
    try {
        assertCurrentProfilesConfigState(
            profilesPath,
            profilesFd,
            ownership,
            expectedCurrentConfigSha256
        );
        writeTextFileAtomically(tempPath, JSON.stringify(validated, null, 2), {
            trailingNewline: true,
            fsync: true
        });
        tempPrepared = true;
        const tempIdentity = fs.lstatSync(tempPath);
        if (!tempIdentity.isFile() || tempIdentity.isSymbolicLink() || tempIdentity.nlink !== 1) {
            throw new Error('Prepared profiles config replacement must be a unique regular file.');
        }
        const expectedIdentity = assertCurrentProfilesConfigState(
            profilesPath,
            profilesFd,
            ownership,
            expectedCurrentConfigSha256
        );
        fs.closeSync(profilesFd);
        profilesFd = null;
        fs.renameSync(profilesPath, claimedPath);
        claimedIdentity = lstatFileIdentitySync(claimedPath);
        assertClaimedProfilesConfigState(
            claimedPath,
            expectedIdentity,
            ownership,
            expectedCurrentConfigSha256
        );
        fs.linkSync(tempPath, profilesPath);
        replacementLinked = true;
        fs.unlinkSync(tempPath);
        tempPrepared = false;
        fsyncProfilesDirectoryBestEffort(directoryPath);
        assertProfileBundleRootOwnershipCurrent(ownership);
        assertCommittedProfilesConfigState(profilesPath, ownership, committedConfigSha256);
        if (!unlinkObservedPath(claimedPath, claimedIdentity)) {
            throw new Error('Claimed profiles config path changed before commit cleanup.');
        }
        claimedIdentity = null;
        fsyncProfilesDirectoryBestEffort(directoryPath);
    } catch (error: unknown) {
        if (claimedIdentity && !replacementLinked) {
            restoreClaimAfterFailedReplacement(error, claimedPath, profilesPath, claimedIdentity);
        }
        throw error;
    } finally {
        if (profilesFd !== null) fs.closeSync(profilesFd);
        if (tempPrepared) removeUnpublishedReplacement(tempPath, ownership);
    }
}
