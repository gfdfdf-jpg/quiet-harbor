import * as fs from 'node:fs';
import * as path from 'node:path';

import { ensureContainedDirectory } from '../../core/contained-filesystem';
import { normalizePath, stringSha256 } from '../shared/helpers';
import { isProcessAlive } from './full-suite-validation-process-table';

interface FullSuiteValidationRunMarkerMutationLock {
    fd: number;
    path: string;
}

export function acquireRunMarkerMutationLock(
    repoRoot: string,
    markerPath: string,
    taskId: string
): FullSuiteValidationRunMarkerMutationLock {
    const lockPath = `${markerPath}.mutation-lock`;
    ensureContainedDirectory(repoRoot, path.dirname(lockPath));
    for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
            const fd = fs.openSync(lockPath, 'wx');
            try {
                fs.writeFileSync(fd, `${JSON.stringify({
                    schema_version: 1,
                    task_id: taskId,
                    owner_pid: process.pid,
                    acquired_at_utc: new Date().toISOString()
                })}\n`, 'utf8');
            } catch (writeError) {
                fs.closeSync(fd);
                fs.rmSync(lockPath, { force: true });
                throw writeError;
            }
            return { fd, path: lockPath };
        } catch (error: unknown) {
            const code = error && typeof error === 'object' && 'code' in error
                ? String((error as { code?: unknown }).code || '').toUpperCase()
                : '';
            if (code !== 'EEXIST') {
                throw error;
            }
            const observedLock = readMutationLockSnapshot(lockPath);
            if (!observedLock) {
                throw new Error(
                    `Task-test run marker mutation lock owner is not safely verifiable: ${normalizePath(lockPath)}`
                );
            }
            const ownerAlive = isProcessAlive(observedLock.ownerPid);
            if (ownerAlive !== false) {
                const state = ownerAlive === true ? 'alive' : 'not safely verifiable';
                throw new Error(
                    `Task-test run marker mutation is locked by owner pid ${observedLock.ownerPid} (${state}): ${normalizePath(lockPath)}`
                );
            }
            const recoveryGuard = acquireStaleLockRecoveryGuard(lockPath, taskId);
            try {
                const currentLock = readMutationLockSnapshot(lockPath);
                if (!currentLock) {
                    continue;
                }
                if (
                    currentLock.contentSha256 !== observedLock.contentSha256
                    || currentLock.ownerPid !== observedLock.ownerPid
                ) {
                    continue;
                }
                const currentOwnerAlive = isProcessAlive(currentLock.ownerPid);
                if (currentOwnerAlive !== false) {
                    const state = currentOwnerAlive === true ? 'alive' : 'not safely verifiable';
                    throw new Error(
                        `Task-test run marker mutation lock owner changed state during stale recovery `
                        + `(pid ${currentLock.ownerPid}, ${state}): ${normalizePath(lockPath)}`
                    );
                }
                fs.rmSync(lockPath, { force: true });
            } finally {
                releaseRunMarkerMutationLock(recoveryGuard);
            }
        }
    }
    throw new Error(`Unable to acquire task-test run marker mutation lock: ${normalizePath(lockPath)}`);
}

function readMutationLockSnapshot(
    lockPath: string
): { ownerPid: number; contentSha256: string } | null {
    try {
        const content = fs.readFileSync(lockPath, 'utf8');
        const lock = JSON.parse(content) as Record<string, unknown>;
        const ownerPid = Number(lock.owner_pid);
        const contentSha256 = stringSha256(content);
        return Number.isInteger(ownerPid) && ownerPid > 0 && contentSha256
            ? { ownerPid, contentSha256 }
            : null;
    } catch {
        return null;
    }
}

function acquireStaleLockRecoveryGuard(
    lockPath: string,
    taskId: string
): FullSuiteValidationRunMarkerMutationLock {
    const recoveryPath = `${lockPath}.stale-recovery`;
    let fd: number;
    try {
        fd = fs.openSync(recoveryPath, 'wx');
    } catch (error: unknown) {
        const code = error && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code || '').toUpperCase()
            : '';
        if (code === 'EEXIST') {
            throw new Error(
                `Task-test run marker stale-lock recovery is already in progress or requires operator maintenance: `
                + normalizePath(recoveryPath)
            );
        }
        throw error;
    }
    try {
        fs.writeFileSync(fd, `${JSON.stringify({
            schema_version: 1,
            task_id: taskId,
            owner_pid: process.pid,
            acquired_at_utc: new Date().toISOString()
        })}\n`, 'utf8');
    } catch (error) {
        fs.closeSync(fd);
        fs.rmSync(recoveryPath, { force: true });
        throw error;
    }
    return { fd, path: recoveryPath };
}

export function releaseRunMarkerMutationLock(lock: FullSuiteValidationRunMarkerMutationLock): void {
    try {
        fs.closeSync(lock.fd);
    } finally {
        fs.rmSync(lock.path, { force: true });
    }
}
