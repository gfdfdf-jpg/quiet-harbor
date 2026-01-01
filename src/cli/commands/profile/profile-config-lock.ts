import * as fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstatFileIdentitySync } from '../../../core/file-stat';
import { openPathWithoutFollowing, profileFileIdentityMatches, unlinkObservedPath } from './profile-file-identity';

const PROFILE_LOCK_MAX_ATTEMPTS = 26;
const PROFILE_LOCK_RETRY_DELAY_MS = 8;
const MALFORMED_LOCK_MIN_AGE_MS = 1_000;

export class ProfilesConfigLockAcquisitionError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ProfilesConfigLockAcquisitionError';
    }
}

export class ProfilesConfigLockReleaseError extends Error {
    operationResult: unknown = undefined;

    constructor(message: string, readonly operationCompleted: boolean, options?: ErrorOptions) {
        super(message, options);
        this.name = 'ProfilesConfigLockReleaseError';
    }
}

export function acquireProfilesLock(lockPath: string): number {
    let lockFd: number | null = null;
    for (let attempt = 0; attempt < PROFILE_LOCK_MAX_ATTEMPTS && lockFd === null; attempt += 1) {
        try {
            lockFd = createProfilesLock(lockPath);
        } catch (error: unknown) {
            if (removeDeadProfilesLock(lockPath)) continue;
            const errorCode = String((error as NodeJS.ErrnoException).code || '').toUpperCase();
            if (errorCode === 'EEXIST' && attempt + 1 < PROFILE_LOCK_MAX_ATTEMPTS) {
                waitForProfilesLockRetry();
                continue;
            }
            const message = error instanceof Error ? error.message : String(error);
            throw new ProfilesConfigLockAcquisitionError(`Could not acquire profiles config lock: ${message}`, {
                cause: error
            });
        }
    }
    if (lockFd === null) throw new ProfilesConfigLockAcquisitionError('Could not acquire profiles config lock.');
    return lockFd;
}

export function releaseProfilesLock(lockPath: string, lockFd: number, operationCompleted: boolean): void {
    const cleanupPath = `${lockPath}.dead-owner-cleanup`;
    const cleanupFd = acquireProfilesCleanupLock(cleanupPath);
    let lockClosed = false;
    let releaseFailure: unknown = null;
    try {
        if (cleanupFd === null) {
            markProfilesLockReleased(lockFd);
        } else {
            releaseFailure = releaseOwnedProfilesLockPath(
                lockPath,
                lockFd,
                'Profiles config lock path changed before release.'
            );
            lockClosed = true;
        }
    } catch (error: unknown) {
        releaseFailure = error;
    } finally {
        if (!lockClosed) {
            try { fs.closeSync(lockFd); } catch (error: unknown) { releaseFailure ||= error; }
        }
        if (cleanupFd !== null) {
            const cleanupFailure = releaseOwnedCleanupGuard(cleanupPath, cleanupFd);
            releaseFailure ||= cleanupFailure;
        }
    }
    if (releaseFailure !== null) {
        const message = releaseFailure instanceof Error ? releaseFailure.message : String(releaseFailure);
        throw new ProfilesConfigLockReleaseError(
            `Could not release profiles config lock: ${message}`,
            operationCompleted,
            { cause: releaseFailure }
        );
    }
}

function releaseOwnedCleanupGuard(cleanupPath: string, cleanupFd: number): unknown | null {
    return releaseOwnedProfilesLockPath(
        cleanupPath,
        cleanupFd,
        'Profiles cleanup lock path changed before release.'
    );
}

function releaseOwnedProfilesLockPath(
    lockPath: string,
    lockFd: number,
    changedPathMessage: string
): unknown | null {
    let identity: fs.Stats | null = null;
    let lockId: string | null = null;
    let failure: unknown | null = null;
    try {
        lockId = markProfilesLockReleased(lockFd);
        identity = fs.fstatSync(lockFd);
    } catch (error: unknown) {
        failure = error;
    }
    try { fs.closeSync(lockFd); } catch (error: unknown) { failure ||= error; }
    if (identity && lockId && failure === null) {
        try {
            if (!claimAndUnlinkOwnedProfilesLockPath(lockPath, identity, lockId)) {
                failure = new Error(changedPathMessage);
            }
        } catch (error: unknown) {
            failure = error;
        }
    }
    return failure;
}

function markProfilesLockReleased(lockFd: number): string {
    const owner = readProfilesLockOwner(lockFd);
    const lockId = typeof owner.lock_id === 'string' ? owner.lock_id.trim() : '';
    if (!lockId) {
        throw new Error('Profiles config lock owner id is missing before release.');
    }
    fs.ftruncateSync(lockFd, 0);
    fs.writeSync(lockFd, JSON.stringify({
        ...owner,
        released: true,
        released_at_utc: new Date().toISOString()
    }), 0, 'utf8');
    fs.fsyncSync(lockFd);
    return lockId;
}

function waitForProfilesLockRetry(): void {
    const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    Atomics.wait(signal, 0, 0, PROFILE_LOCK_RETRY_DELAY_MS);
}

function assertOpenedPathIdentity(filePath: string, fd: number, expectedIdentity?: fs.Stats): fs.Stats {
    const openedIdentity = fs.fstatSync(fd);
    const pathIdentity = lstatFileIdentitySync(filePath);
    if (!openedIdentity.isFile() || !pathIdentity.isFile() || pathIdentity.isSymbolicLink()) {
        throw new Error('Profiles config lock must be a regular file.');
    }
    if (!profileFileIdentityMatches(openedIdentity, pathIdentity)) {
        throw new Error('Profiles config lock path changed while it was opened.');
    }
    if (expectedIdentity && !profileFileIdentityMatches(openedIdentity, expectedIdentity)) {
        throw new Error('Profiles config lock does not match the prepared owner file.');
    }
    return openedIdentity;
}

function openExistingProfilesLock(filePath: string, flags: number): number {
    const fd = openPathWithoutFollowing(filePath, flags);
    try {
        const identity = assertOpenedPathIdentity(filePath, fd);
        if (identity.nlink !== 1) throw new Error('Profiles config lock must not have additional hard links.');
        return fd;
    } catch (error: unknown) {
        fs.closeSync(fd);
        throw error;
    }
}

function createProfilesLock(lockPath: string): number {
    const owner = {
        lock_id: randomUUID(),
        pid: process.pid,
        created_at_utc: new Date().toISOString()
    };
    let lockFd: number | null = null;
    let lockIdentity: fs.Stats | null = null;
    try {
        const flags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR;
        lockFd = openPathWithoutFollowing(lockPath, flags);
        fs.writeFileSync(lockFd, JSON.stringify(owner));
        fs.fsyncSync(lockFd);
        lockIdentity = assertOpenedPathIdentity(lockPath, lockFd);
        if (lockIdentity.nlink !== 1) {
            throw new Error('Profiles config lock must not have additional hard links.');
        }
        const result = lockFd;
        lockFd = null;
        return result;
    } catch (error: unknown) {
        if (lockFd !== null) {
            try { lockIdentity ||= fs.fstatSync(lockFd); } catch { /* descriptor may be invalid */ }
            try { fs.closeSync(lockFd); } catch { /* best-effort descriptor cleanup */ }
        }
        if (lockIdentity) {
            try { unlinkObservedPath(lockPath, lockIdentity); } catch { /* uncertain ownership remains fail-closed */ }
        }
        throw error;
    }
}

function removeDeadProfilesLock(lockPath: string): boolean {
    const cleanupPath = `${lockPath}.dead-owner-cleanup`;
    const cleanupFd = acquireProfilesCleanupLock(cleanupPath);
    if (cleanupFd === null) return false;
    const removed = removeDeadLockFile(lockPath);
    const cleanupFailure = releaseOwnedCleanupGuard(cleanupPath, cleanupFd);
    if (cleanupFailure) {
        const message = cleanupFailure instanceof Error ? cleanupFailure.message : String(cleanupFailure);
        throw new ProfilesConfigLockAcquisitionError(
            `Could not release profiles dead-owner cleanup guard: ${message}`,
            { cause: cleanupFailure }
        );
    }
    return removed;
}

/** A lock file that cannot be inspected or removed safely stays in place. */
function removeDeadLockFile(lockPath: string): boolean {
    try {
        return tryRemoveDeadLockFile(lockPath);
    } catch {
        return false;
    }
}

function tryRemoveDeadLockFile(lockPath: string): boolean {
    const lockFd = openExistingProfilesLock(lockPath, fs.constants.O_RDONLY);
    let observedIdentity: fs.Stats;
    let owner: Record<string, unknown>;
    try {
        observedIdentity = fs.fstatSync(lockFd);
        try {
            owner = readProfilesLockOwner(lockFd);
        } catch {
            return removeAgedMalformedLock(lockPath, observedIdentity);
        }
    } finally {
        fs.closeSync(lockFd);
    }
    const pid = Number(owner.pid);
    const explicitlyReleased = owner.released === true;
    if (!explicitlyReleased && (!Number.isSafeInteger(pid) || pid <= 0)) {
        return removeAgedMalformedLock(lockPath, observedIdentity);
    }
    if (!explicitlyReleased && isProcessAlive(pid)) return false;
    return unlinkObservedPath(lockPath, observedIdentity);
}

function acquireProfilesCleanupLock(cleanupPath: string): number | null {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
            return createProfilesLock(cleanupPath);
        } catch (error: unknown) {
            const errorCode = String((error as NodeJS.ErrnoException).code || '').toUpperCase();
            if (attempt === 0 && errorCode === 'EEXIST' && removeDeadLockFile(cleanupPath)) continue;
            return null;
        }
    }
    return null;
}

function restoreMismatchedProfilesLockClaim(claimedPath: string, originalPath: string): void {
    if (fs.existsSync(originalPath)) {
        throw new Error('Profiles config lock replacement could not be restored because the original path is occupied.');
    }
    fs.renameSync(claimedPath, originalPath);
}

function claimAndUnlinkOwnedProfilesLockPath(
    lockPath: string,
    observedIdentity: fs.Stats,
    expectedLockId: string
): boolean {
    const currentIdentity = lstatFileIdentitySync(lockPath);
    if (!currentIdentity.isFile() || currentIdentity.isSymbolicLink()) return false;
    if (!profileFileIdentityMatches(currentIdentity, observedIdentity)) return false;

    const claimedPath = `${lockPath}.garda-release-${process.pid}-${randomUUID()}`;
    fs.renameSync(lockPath, claimedPath);
    let restoreClaim = true;
    try {
        const claimedFd = openExistingProfilesLock(claimedPath, fs.constants.O_RDONLY);
        let claimedIdentity: fs.Stats;
        let claimedOwner: Record<string, unknown>;
        try {
            claimedIdentity = fs.fstatSync(claimedFd);
            claimedOwner = readProfilesLockOwner(claimedFd);
        } finally {
            fs.closeSync(claimedFd);
        }
        const claimedLockId = typeof claimedOwner.lock_id === 'string'
            ? claimedOwner.lock_id.trim()
            : '';
        if (
            !profileFileIdentityMatches(claimedIdentity, observedIdentity)
            || claimedLockId !== expectedLockId
            || claimedOwner.released !== true
        ) {
            restoreMismatchedProfilesLockClaim(claimedPath, lockPath);
            restoreClaim = false;
            return false;
        }
        if (!unlinkObservedPath(claimedPath, claimedIdentity)) {
            throw new Error('Profiles config lock release claim changed before cleanup.');
        }
        restoreClaim = false;
        return true;
    } catch (error: unknown) {
        if (!restoreClaim) throw error;
        try {
            restoreMismatchedProfilesLockClaim(claimedPath, lockPath);
        } catch (restoreError: unknown) {
            throw new AggregateError(
                [error, restoreError],
                'Profiles config lock release claim failed and could not be restored safely.'
            );
        }
        throw error;
    }
}

function readProfilesLockOwner(lockFd: number): Record<string, unknown> {
    const size = fs.fstatSync(lockFd).size;
    const raw = Buffer.alloc(size);
    if (size > 0) fs.readSync(lockFd, raw, 0, size, 0);
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Profiles config lock owner metadata must be an object.');
    }
    return parsed as Record<string, unknown>;
}

function removeAgedMalformedLock(lockPath: string, identity: fs.Stats): boolean {
    if (Date.now() - identity.mtimeMs < MALFORMED_LOCK_MIN_AGE_MS) return false;
    return unlinkObservedPath(lockPath, identity);
}

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
}
