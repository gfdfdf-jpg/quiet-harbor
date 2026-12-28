import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

import {
    evaluateProtectedControlPlaneManifest,
    resolveProtectedControlPlaneManifestPath,
    writeProtectedControlPlaneManifest
} from '../../../../src/gates/protected-control-plane';

// npm pack stamps every file with this mtime, so two package versions can share size and mtime.
const NPM_PACK_MTIME = new Date('1985-10-26T08:15:00Z');

function recordWithSameSizeAndMtimeReplacement(strictRerecord: boolean): void {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-control-plane-'));
    try {
        const relPath = 'garda-agent-orchestrator/dist/publish-runtime-manifest.json';
        const filePath = path.join(repoRoot, relPath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        const versionA = '{"version":"rc.4"}\n';
        const versionB = '{"version":"rc.5"}\n';
        assert.equal(Buffer.byteLength(versionA), Buffer.byteLength(versionB));
        fs.writeFileSync(filePath, versionA, 'utf8');
        fs.utimesSync(filePath, NPM_PACK_MTIME, NPM_PACK_MTIME);
        const statA = fs.statSync(filePath);
        writeProtectedControlPlaneManifest(repoRoot);

        fs.writeFileSync(filePath, versionB, 'utf8');
        fs.utimesSync(filePath, NPM_PACK_MTIME, NPM_PACK_MTIME);
        const statB = fs.statSync(filePath);
        assert.equal(statB.size, statA.size);
        assert.equal(statB.mtimeMs, statA.mtimeMs);
        writeProtectedControlPlaneManifest(repoRoot, strictRerecord ? { strict: true } : {});

        const manifest = JSON.parse(fs.readFileSync(resolveProtectedControlPlaneManifestPath(repoRoot), 'utf8'));
        assert.equal(manifest.protected_snapshot[relPath], crypto.createHash('sha256').update(versionB).digest('hex'));
        const entryCheck = evaluateProtectedControlPlaneManifest(repoRoot, null, { readOnly: true, strict: true });
        assert.equal(entryCheck.status, 'MATCH');
        assert.deepEqual(entryCheck.changed_files, []);
        const cachedCheck = evaluateProtectedControlPlaneManifest(repoRoot, null, true);
        assert.equal(cachedCheck.status, 'MATCH');
        assert.deepEqual(cachedCheck.changed_files, []);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
}

test('writeProtectedControlPlaneManifest records fresh bytes when size and mtime are unchanged', () => {
    recordWithSameSizeAndMtimeReplacement(false);
});

test('strict writeProtectedControlPlaneManifest refreshes the hash cache for later cached checks', () => {
    recordWithSameSizeAndMtimeReplacement(true);
});

test('writeProtectedControlPlaneManifest preserves the previous manifest when final rename fails', () => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-control-plane-'));
    try {
        const manifestPath = resolveProtectedControlPlaneManifestPath(repoRoot);
        fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
        fs.writeFileSync(manifestPath, '{"previous":true}\n', 'utf8');

        const realFs = require('node:fs');
        const originalRenameSync = realFs.renameSync;
        try {
            realFs.renameSync = function (...args: any[]) {
                if (args[1] === manifestPath) {
                    throw new Error('simulated manifest rename failure');
                }
                return originalRenameSync.apply(realFs, args);
            };

            assert.throws(
                () => writeProtectedControlPlaneManifest(repoRoot),
                /simulated manifest rename failure/
            );
        } finally {
            realFs.renameSync = originalRenameSync;
        }

        assert.equal(fs.readFileSync(manifestPath, 'utf8'), '{"previous":true}\n');
        assert.deepStrictEqual(
            fs.readdirSync(path.dirname(manifestPath)).filter((entry) => entry.includes('.tmp-')),
            []
        );
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

test('writeProtectedControlPlaneManifest rejects a linked runtime directory', (t) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'protected-control-plane-'));
    try {
        const outside = path.join(repoRoot, 'outside');
        fs.mkdirSync(outside);
        const manifestPath = resolveProtectedControlPlaneManifestPath(repoRoot);
        fs.mkdirSync(path.dirname(path.dirname(manifestPath)), { recursive: true });
        try {
            fs.symlinkSync(outside, path.dirname(manifestPath), 'junction');
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException).code;
            if (['EPERM', 'EACCES', 'ENOTSUP'].includes(code || '')) {
                t.skip(`Junctions unavailable: ${code}`);
                return;
            }
            throw error;
        }
        assert.throws(() => writeProtectedControlPlaneManifest(repoRoot), /symlink|junction/);
        assert.deepEqual(fs.readdirSync(outside), []);
    } finally {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});
