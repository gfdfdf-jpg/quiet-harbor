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
