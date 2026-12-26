import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

import { getErrorCode, redactLockPath, sleepMsSync } from './task-events-locking-support';

const PERMISSION_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EROFS']);
const PROBE_ATTEMPTS = 3;
const PROBE_RETRY_MS = 25;

/** The process may not create anything in the folder of the lock, so waiting for the lock cannot help. */
export class LockFolderWriteDeniedError extends Error {
    constructor(lockPath: string, readonly code: string) {
        super(`No write permission for this folder: ${redactLockPath(path.dirname(lockPath))}. `
            + `Garda has to create a lock there and was refused (${code} on ${path.basename(lockPath)}; lock_present=no; failure_kind=lock_creation_error). `
            + 'Run the same command again with write permission.');
        this.name = 'LockFolderWriteDeniedError';
    }
}

/** A refused read never needs the lock: the caller can verify that nothing is being published instead. */
export function isLockFolderWriteDenied(error: unknown): boolean {
    return error instanceof LockFolderWriteDeniedError;
}

export function isPermissionError(error: unknown): boolean {
    return PERMISSION_ERROR_CODES.has(getErrorCode(error));
}

export function createLockFolder(lockPath: string): void {
    try {
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    } catch (error: unknown) {
        if (isPermissionError(error)) throw new LockFolderWriteDeniedError(lockPath, getErrorCode(error));
        throw error;
    }
}

/**
 * Windows also reports EPERM while a released lock is still being deleted. Only a folder with an unused name that is
 * refused as well proves that the permission is missing.
 */
export function assertLockFolderWritable(lockPath: string): void {
    const probePath = `${lockPath}.probe-${randomUUID()}`;
    for (let attempt = 1; ; attempt += 1) {
        try {
            fs.mkdirSync(probePath);
            break;
        } catch (error: unknown) {
            if (!isPermissionError(error)) return;
            if (attempt === PROBE_ATTEMPTS) throw new LockFolderWriteDeniedError(lockPath, getErrorCode(error));
            sleepMsSync(PROBE_RETRY_MS);
        }
    }
    try {
        fs.rmdirSync(probePath);
    } catch {
        // An empty probe folder protects nothing and blocks nobody.
    }
}
