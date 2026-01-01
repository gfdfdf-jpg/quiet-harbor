import { afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    acquireFilesystemLock,
    acquireFilesystemLockAsync,
    releaseFilesystemLock
} from '../../../src/gate-runtime/timeline/task-events-locking-acquire';
import { holdTaskEventLockInChildProcess } from './task-events-test-helpers';

function captureError(callback: () => unknown): Error {
    try {
        callback();
    } catch (error: unknown) {
        return error as Error;
    }
    throw new Error('Expected lock acquisition to fail');
}

describe('lock acquisition timeout diagnostics', () => {
    afterEach(() => { mock.restoreAll(); });

    it('reports a denied lock creation as a creation error, not contention', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-lock-denied-'));
        try {
            const lockPath = path.join(tempDir, 'runtime', '.T-DENIED.lock');
            const original = fs.mkdirSync;
            let deniedAttempts = 0;
            mock.method(fs, 'mkdirSync', (...args: unknown[]) => {
                if (String(args[0]) === lockPath) {
                    deniedAttempts += 1;
                    throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
                }
                return Reflect.apply(original, fs, args);
            });

            const error = captureError(() => acquireFilesystemLock(lockPath, { timeoutMs: 60, retryMs: 5 }));
            mock.restoreAll();

            assert.match(error.message, /^Timed out acquiring file lock:/u);
            assert.match(error.message, /last_fs_code=EACCES; lock_present=no; failure_kind=lock_creation_error/u);
            assert.doesNotMatch(error.message, /failure_kind=contention/u);
            assert.ok(deniedAttempts > 1, 'a denied write must still be retried until the timeout');
            assert.equal(fs.existsSync(lockPath), false);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('fails at once and names the missing permission when nothing can be created in the lock folder', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-lock-folder-denied-'));
        try {
            const lockPath = path.join(tempDir, 'runtime', '.T-DENIED.lock');
            fs.mkdirSync(path.dirname(lockPath));
            const original = fs.mkdirSync;
            mock.method(fs, 'mkdirSync', (...args: unknown[]) => {
                if (path.dirname(String(args[0])) === path.dirname(lockPath)) {
                    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
                }
                return Reflect.apply(original, fs, args);
            });
            const startedAt = Date.now();
            const errors = [
                captureError(() => acquireFilesystemLock(lockPath, { timeoutMs: 5000 })),
                await acquireFilesystemLockAsync(lockPath, { timeoutMs: 5000 }).then(() => new Error('acquired'), error => error as Error)
            ];
            assert.ok(Date.now() - startedAt < 2000, 'a missing permission must not wait for the lock timeout');
            for (const error of errors) {
                assert.match(error.message, /^No write permission for this folder: .*lock_present=no.*Run the same command again with write permission\.$/u);
                assert.doesNotMatch(error.message, /Timed out/u);
            }
        } finally {
            mock.restoreAll();
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('still waits out a released lock whose deletion Windows reports as a permission error', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-lock-pending-delete-'));
        try {
            const lockPath = path.join(tempDir, 'runtime', '.T-PENDING.lock');
            const original = fs.mkdirSync;
            let refusals = 3;
            mock.method(fs, 'mkdirSync', (...args: unknown[]) => {
                if (String(args[0]) === lockPath && refusals-- > 0) {
                    throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
                }
                return Reflect.apply(original, fs, args);
            });
            const { handle, telemetry } = acquireFilesystemLock(lockPath, { timeoutMs: 2000, retryMs: 5 });
            assert.equal(telemetry.retries, 3);
            assert.deepEqual(fs.readdirSync(path.dirname(lockPath)), [path.basename(lockPath)], 'the probe folder is removed');
            releaseFilesystemLock(handle);
        } finally {
            mock.restoreAll();
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('reports genuine contention with the observed lock and keeps the holder lock intact', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-lock-contention-'));
        const lockPath = path.join(tempDir, 'runtime', '.T-HELD.lock');
        fs.mkdirSync(path.dirname(lockPath), { recursive: true });
        const holder = await holdTaskEventLockInChildProcess(lockPath, 10);
        try {
            const error = await acquireFilesystemLockAsync(lockPath, { timeoutMs: 150, retryMs: 10 })
                .then(() => new Error('Expected lock acquisition to fail'), (caught: unknown) => caught as Error);

            assert.match(error.message, /^Timed out acquiring file lock:/u);
            assert.match(error.message, /last_fs_code=EEXIST; lock_present=yes; failure_kind=contention/u);
            assert.ok(fs.existsSync(lockPath), 'the holder lock must not be removed by a waiting process');
        } finally {
            await holder.cleanup();
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('acquires normally once the lock can be created', () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-lock-normal-'));
        try {
            const lockPath = path.join(tempDir, 'runtime', '.T-FREE.lock');
            const { handle, telemetry } = acquireFilesystemLock(lockPath, { timeoutMs: 200, retryMs: 5 });
            assert.equal(telemetry.retries, 0);
            assert.ok(fs.existsSync(lockPath));
            releaseFilesystemLock(handle);
            assert.equal(fs.existsSync(lockPath), false);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
