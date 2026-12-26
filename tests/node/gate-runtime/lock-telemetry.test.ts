import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    classifyLockContention,
    acquireFilesystemLock,
    acquireFilesystemLockAsync,
    releaseFilesystemLock
} from '../../../src/gate-runtime/task-events';

function mkTmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'gao-locktel-'));
}


test('classifyLockContention returns none for zero retries and low elapsed', () => {
    assert.equal(classifyLockContention(0, 0), 'none');
    assert.equal(classifyLockContention(0, 10), 'none');
    assert.equal(classifyLockContention(0, 49), 'none');
});

test('classifyLockContention returns low for few retries under 500ms', () => {
    assert.equal(classifyLockContention(1, 25), 'low');
    assert.equal(classifyLockContention(5, 200), 'low');
    assert.equal(classifyLockContention(9, 499), 'low');
});

test('classifyLockContention returns moderate for mid-range contention', () => {
    assert.equal(classifyLockContention(10, 500), 'moderate');
    assert.equal(classifyLockContention(50, 1000), 'moderate');
    assert.equal(classifyLockContention(99, 2400), 'moderate');
});

test('classifyLockContention returns high for severe contention', () => {
    assert.equal(classifyLockContention(100, 3000), 'high');
    assert.equal(classifyLockContention(500, 5000), 'high');
    assert.equal(classifyLockContention(200, 10000), 'high');
});

test('classifyLockContention treats high elapsed with zero retries as none', () => {
    // Zero retries but slow filesystem — still considered no contention
    // because no retry loop ran.
    assert.equal(classifyLockContention(0, 100), 'none');
});

test('classifyLockContention handles boundary between low and moderate', () => {
    // Exactly at warn threshold (10 retries) with >= 500ms → moderate
    assert.equal(classifyLockContention(10, 500), 'moderate');
    // Below threshold with >= 500ms → moderate (elapsed pushes past low)
    assert.equal(classifyLockContention(5, 600), 'moderate');
});


test('acquireFilesystemLock returns telemetry with contention level none on fresh lock', () => {
    const tmp = mkTmpDir();
    const lockPath = path.join(tmp, '.test-tel.lock');
    try {
        const { handle, telemetry } = acquireFilesystemLock(lockPath);
        assert.equal(telemetry.contentionLevel, 'none');
        assert.equal(telemetry.staleLockRecovered, false);
        assert.equal(telemetry.staleLockReason, null);
        assert.equal(telemetry.retries, 0);
        assert.ok(typeof telemetry.elapsedMs === 'number');
        releaseFilesystemLock(handle);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('acquireFilesystemLock reports stale recovery in telemetry when reclaiming dead lock', () => {
    const tmp = mkTmpDir();
    const lockPath = path.join(tmp, '.test-tel-dead.lock');
    try {
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
            pid: 999999999,
            hostname: os.hostname(),
            created_at_utc: new Date().toISOString()
        }));

        const { handle, telemetry } = acquireFilesystemLock(lockPath);
        assert.equal(telemetry.staleLockRecovered, true);
        assert.equal(telemetry.staleLockReason, 'owner_dead');
        assert.equal(telemetry.retries, 0);
        releaseFilesystemLock(handle);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('acquireFilesystemLock reports stale recovery for missing metadata after grace period', () => {
    const tmp = mkTmpDir();
    const lockPath = path.join(tmp, '.test-tel-orphan.lock');
    try {
        fs.mkdirSync(lockPath);
        const oldTime = new Date(Date.now() - 5000);
        fs.utimesSync(lockPath, oldTime, oldTime);

        const { handle, telemetry } = acquireFilesystemLock(lockPath);
        assert.equal(telemetry.staleLockRecovered, true);
        assert.equal(telemetry.staleLockReason, 'owner_dead');
        releaseFilesystemLock(handle);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});


test('acquireFilesystemLockAsync returns telemetry with contention level none on fresh lock', async () => {
    const tmp = mkTmpDir();
    const lockPath = path.join(tmp, '.test-async-tel.lock');
    try {
        const { handle, telemetry } = await acquireFilesystemLockAsync(lockPath, { timeoutMs: 2000 });
        assert.equal(telemetry.contentionLevel, 'none');
        assert.equal(telemetry.staleLockRecovered, false);
        assert.equal(telemetry.staleLockReason, null);
        releaseFilesystemLock(handle);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('acquireFilesystemLockAsync reports stale recovery for dead process lock', async () => {
    const tmp = mkTmpDir();
    const lockPath = path.join(tmp, '.test-async-tel-dead.lock');
    try {
        fs.mkdirSync(lockPath);
        fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
            pid: 999999999,
            hostname: os.hostname(),
            created_at_utc: new Date().toISOString()
        }));

        const { handle, telemetry } = await acquireFilesystemLockAsync(lockPath, { timeoutMs: 2000, retryMs: 10 });
        assert.equal(telemetry.staleLockRecovered, true);
        assert.equal(telemetry.staleLockReason, 'owner_dead');
        releaseFilesystemLock(handle);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
