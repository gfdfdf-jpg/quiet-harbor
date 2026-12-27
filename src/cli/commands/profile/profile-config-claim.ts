import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lstatFileIdentitySync } from '../../../core/file-stat';
import type { ProfileBundleRootOwnership } from './profile-bundle-ownership';
import {
    fsyncProfilesDirectoryBestEffort,
    hashProfilesConfigData,
    openExistingProfilesConfig,
    readProfilesDataFromDescriptor
} from './profile-config-file';
import { profileFileIdentityMatches, unlinkObservedPath } from './profile-file-identity';

interface PendingProfilesClaim {
    path: string;
    beforeConfigSha256: string;
    afterConfigSha256: string;
}

interface ReadableProfilesConfig {
    path: string;
    expectedConfigSha256: string | null;
}

function profilesClaimPrefix(profilesPath: string): string {
    return `.${path.basename(profilesPath)}.garda-claimed-`;
}

function profilesReplacementPrefix(profilesPath: string): string {
    return `.${path.basename(profilesPath)}.garda-commit-`;
}

/** The claim name carries both config hashes, so recovery can authenticate the claim and its replacement. */
export function createPendingProfilesClaimPath(
    profilesPath: string,
    beforeConfigSha256: string,
    afterConfigSha256: string
): string {
    return path.join(
        path.dirname(profilesPath),
        `${profilesClaimPrefix(profilesPath)}${beforeConfigSha256}-${afterConfigSha256}-${process.pid}-${randomUUID()}`
    );
}

export function createProfilesReplacementPath(profilesPath: string): string {
    return path.join(
        path.dirname(profilesPath),
        `${profilesReplacementPrefix(profilesPath)}${process.pid}-${randomUUID()}`
    );
}

export function restoreClaimedProfilesConfig(
    claimedPath: string,
    profilesPath: string,
    claimedIdentity: fs.Stats
): void {
    const currentClaimedIdentity = lstatFileIdentitySync(claimedPath);
    if (
        !currentClaimedIdentity.isFile()
        || currentClaimedIdentity.isSymbolicLink()
        || !profileFileIdentityMatches(currentClaimedIdentity, claimedIdentity)
    ) {
        throw new Error('Claimed profiles config changed before it could be restored.');
    }
    fs.linkSync(claimedPath, profilesPath);
    const restoredIdentity = lstatFileIdentitySync(profilesPath);
    if (!profileFileIdentityMatches(restoredIdentity, claimedIdentity)) {
        throw new Error('Claimed profiles config could not be restored safely.');
    }
    if (!unlinkObservedPath(claimedPath, claimedIdentity)) {
        throw new Error('Claimed profiles config path changed before restore cleanup.');
    }
    fsyncProfilesDirectoryBestEffort(path.dirname(profilesPath));
}

function listPendingProfilesClaims(profilesPath: string): PendingProfilesClaim[] {
    const directoryPath = path.dirname(profilesPath);
    const claimPrefix = profilesClaimPrefix(profilesPath);
    let entries: string[];
    try {
        entries = fs.readdirSync(directoryPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    return entries
        .filter((entry) => entry.startsWith(claimPrefix))
        .map((entry) => {
            const binding = entry.slice(claimPrefix.length).match(/^([a-f0-9]{64})-([a-f0-9]{64})-(.+)$/u);
            if (!binding) throw new Error('Malformed pending profiles config claim requires manual recovery.');
            return {
                path: path.join(directoryPath, entry),
                beforeConfigSha256: binding[1],
                afterConfigSha256: binding[2]
            };
        })
        .sort((left, right) => left.path.localeCompare(right.path));
}

export function resolveReadableProfilesPath(profilesPath: string): ReadableProfilesConfig | null {
    if (fs.existsSync(profilesPath)) return { path: profilesPath, expectedConfigSha256: null };
    const claims = listPendingProfilesClaims(profilesPath);
    if (claims.length > 1) {
        throw new Error('Multiple pending profiles config claims require manual recovery.');
    }
    return claims[0]
        ? { path: claims[0].path, expectedConfigSha256: claims[0].beforeConfigSha256 }
        : null;
}

export function resolveRecoverableLinkedProfilesRead(profilesPath: string): ReadableProfilesConfig {
    const claims = listPendingProfilesClaims(profilesPath);
    if (claims.length !== 1) {
        throw new Error('Linked profiles config requires exactly one authenticated pending claim for recovery.');
    }
    const currentIdentity = lstatFileIdentitySync(profilesPath);
    const claimIdentity = lstatFileIdentitySync(claims[0].path);
    const restorationPending = profileFileIdentityMatches(currentIdentity, claimIdentity);
    return {
        path: profilesPath,
        expectedConfigSha256: restorationPending
            ? claims[0].beforeConfigSha256
            : claims[0].afterConfigSha256
    };
}

function removePublishedProfilesTempLink(profilesPath: string, publishedIdentity: fs.Stats): void {
    const directoryPath = path.dirname(profilesPath);
    const tempPrefix = profilesReplacementPrefix(profilesPath);
    const matchingPaths = fs.readdirSync(directoryPath)
        .filter((entry) => entry.startsWith(tempPrefix))
        .map((entry) => path.join(directoryPath, entry))
        .filter((candidatePath) => {
            try {
                const identity = lstatFileIdentitySync(candidatePath);
                return identity.isFile()
                    && !identity.isSymbolicLink()
                    && profileFileIdentityMatches(identity, publishedIdentity);
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
                throw error;
            }
        });
    if (matchingPaths.length !== 1) {
        throw new Error('Published profiles config hard link could not be authenticated for recovery.');
    }
    if (!unlinkObservedPath(matchingPaths[0], publishedIdentity)) {
        throw new Error('Published profiles config temporary link changed before recovery cleanup.');
    }
    const settledIdentity = lstatFileIdentitySync(profilesPath);
    if (
        !profileFileIdentityMatches(settledIdentity, publishedIdentity)
        || settledIdentity.nlink !== 1
    ) {
        throw new Error('Published profiles config did not settle to one authenticated link.');
    }
    fsyncProfilesDirectoryBestEffort(directoryPath);
}

function readRecoverableProfilesConfig(
    configPath: string,
    ownership?: ProfileBundleRootOwnership
): { identity: fs.Stats; configSha256: string } {
    const configFd = openExistingProfilesConfig(configPath, ownership, true);
    try {
        return {
            identity: fs.fstatSync(configFd),
            configSha256: hashProfilesConfigData(readProfilesDataFromDescriptor(configFd))
        };
    } finally {
        fs.closeSync(configFd);
    }
}

export function recoverPendingProfilesClaim(
    profilesPath: string,
    ownership?: ProfileBundleRootOwnership
): void {
    const claims = listPendingProfilesClaims(profilesPath);
    if (claims.length === 0) return;
    if (claims.length > 1) {
        throw new Error('Multiple pending profiles config claims require manual recovery.');
    }
    const claim = claims[0];
    const claimedPath = claim.path;
    const claimed = readRecoverableProfilesConfig(claimedPath, ownership);
    if (claimed.configSha256 !== claim.beforeConfigSha256) {
        throw new Error('Pending profiles config claim does not match its authenticated before hash.');
    }
    if (!fs.existsSync(profilesPath)) {
        restoreClaimedProfilesConfig(claimedPath, profilesPath, claimed.identity);
        return;
    }
    const current = readRecoverableProfilesConfig(profilesPath, ownership);
    const restorationPending = profileFileIdentityMatches(current.identity, claimed.identity);
    if (restorationPending) {
        if (current.configSha256 !== claim.beforeConfigSha256) {
            throw new Error('Restored profiles config diverges from the pending claim before hash.');
        }
        if (!unlinkObservedPath(claimedPath, claimed.identity)) {
            throw new Error('Restored profiles config claim changed before recovery cleanup.');
        }
        fsyncProfilesDirectoryBestEffort(path.dirname(profilesPath));
        return;
    }
    if (current.configSha256 !== claim.afterConfigSha256) {
        throw new Error('Published profiles config diverges from the pending claim after hash; recovery stopped.');
    }
    if (current.identity.nlink === 2) removePublishedProfilesTempLink(profilesPath, current.identity);
    if (!unlinkObservedPath(claimedPath, claimed.identity)) {
        throw new Error('Pending profiles config claim changed before recovery cleanup.');
    }
    fsyncProfilesDirectoryBestEffort(path.dirname(profilesPath));
}
