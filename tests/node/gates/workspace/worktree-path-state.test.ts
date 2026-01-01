import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { execFileSync } from 'node:child_process';
import { buildScopeContentFingerprint } from '../../../../src/gates/compile/compile-gate';
import { getScopedContentFingerprint } from '../../../../src/gates/review-reuse/review-scope-content-fingerprint';
import { getSafeWorktreePathState } from '../../../../src/gates/workspace/worktree-path-state';

describe('worktree path state', () => {
    it('keeps content hashing enabled by default and lets bounded callers disable it', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            const relativePath = 'tracked.txt';
            fs.writeFileSync(path.join(repoRoot, relativePath), 'reviewable content\n', 'utf8');

            const defaultState = getSafeWorktreePathState(repoRoot, relativePath);
            const metadataOnlyState = getSafeWorktreePathState(repoRoot, relativePath, {
                includeContentHashes: false
            });

            assert.equal(defaultState.status, 'file');
            assert.match(defaultState.sha256 || '', /^[0-9a-f]{64}$/u);
            assert.deepEqual(metadataOnlyState, {
                status: 'file',
                mode: defaultState.mode,
                size: defaultState.size,
                sha256: null
            });
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('lets bounded callers disable content hashing for symlink targets', (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            const targetPath = 'target.txt';
            const linkPath = 'link.txt';
            fs.writeFileSync(path.join(repoRoot, targetPath), 'reviewable content\n', 'utf8');
            try {
                fs.symlinkSync(targetPath, path.join(repoRoot, linkPath), 'file');
            } catch {
                t.skip('File symlink creation is unavailable in this Windows environment.');
                return;
            }

            const defaultState = getSafeWorktreePathState(repoRoot, linkPath);
            const metadataOnlyState = getSafeWorktreePathState(repoRoot, linkPath, {
                includeContentHashes: false
            });

            assert.equal(defaultState.status, 'symbolic_link');
            assert.equal(defaultState.target_status, 'file');
            assert.match(defaultState.target_sha256 || '', /^[0-9a-f]{64}$/u);
            assert.equal(metadataOnlyState.status, 'symbolic_link');
            assert.equal(metadataOnlyState.target_status, 'file');
            assert.equal(metadataOnlyState.target_sha256, null);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('distinguishes non-missing filesystem failures only for opted-in callers', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            const invalidPath = `invalid\0path`;

            assert.deepEqual(getSafeWorktreePathState(repoRoot, invalidPath), {
                status: 'missing'
            });
            assert.deepEqual(getSafeWorktreePathState(repoRoot, invalidPath, {
                distinguishAccessErrors: true
            }), {
                status: 'unreviewable'
            });
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('continues to classify genuinely absent paths as missing for opted-in callers', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            assert.deepEqual(getSafeWorktreePathState(repoRoot, 'absent.txt', {
                distinguishAccessErrors: true
            }), {
                status: 'missing'
            });
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('continues to classify ENOTDIR paths as missing for opted-in callers', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            fs.writeFileSync(path.join(repoRoot, 'regular-file'), 'content\n', 'utf8');

            assert.deepEqual(getSafeWorktreePathState(repoRoot, 'regular-file/child.txt', {
                distinguishAccessErrors: true
            }), {
                status: 'missing'
            });
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('distinguishes an unreviewable symlink target from a broken symlink for opted-in callers', (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        try {
            const relativePath = 'loop.txt';
            try {
                fs.symlinkSync(relativePath, path.join(repoRoot, relativePath), 'file');
            } catch {
                t.skip('File symlink creation is unavailable in this Windows environment.');
                return;
            }

            const defaultState = getSafeWorktreePathState(repoRoot, relativePath);
            const failClosedState = getSafeWorktreePathState(repoRoot, relativePath, {
                distinguishAccessErrors: true
            });

            assert.equal(defaultState.status, 'symbolic_link');
            assert.equal(defaultState.target_status, 'missing');
            assert.equal(failClosedState.status, 'symbolic_link');
            assert.equal(failClosedState.target_status, 'unreviewable');
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('classifies a symlink target access error through the resolver branch', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-worktree-state-'));
        const relativePath = 'blocked-link.txt';
        const linkPath = path.join(repoRoot, relativePath);
        fs.writeFileSync(linkPath, 'placeholder\n', 'utf8');

        const fsModule = require('node:fs') as typeof import('node:fs');
        const originalLstatSync = fsModule.lstatSync;
        const originalReadlinkSync = fsModule.readlinkSync;
        const originalRealpathSync = fsModule.realpathSync;
        const simulatedLinkStat = {
            ...originalLstatSync(linkPath),
            isSymbolicLink: () => true
        } as fs.Stats;

        Reflect.set(fsModule, 'lstatSync', ((filePath: fs.PathLike, options?: unknown) => (
            path.resolve(String(filePath)) === path.resolve(linkPath)
                ? simulatedLinkStat
                : originalLstatSync(filePath, options as never)
        )) as typeof originalLstatSync);
        fsModule.readlinkSync = ((filePath: fs.PathLike, options?: unknown) => (
            path.resolve(String(filePath)) === path.resolve(linkPath)
                ? relativePath
                : originalReadlinkSync(filePath, options as never)
        )) as typeof originalReadlinkSync;
        const denyBlockedTarget = (filePath: fs.PathLike): void => {
            if (path.resolve(String(filePath)) === path.resolve(linkPath)) {
                throw Object.assign(new Error('target access denied'), { code: 'EACCES' });
            }
        };
        const mockedRealpathSync = ((filePath: fs.PathLike, options?: unknown) => {
            denyBlockedTarget(filePath);
            return originalRealpathSync(filePath, options as never);
        }) as typeof originalRealpathSync;
        Object.defineProperty(mockedRealpathSync, 'native', {
            ...Object.getOwnPropertyDescriptor(originalRealpathSync, 'native'),
            value: ((filePath: fs.PathLike, options?: unknown) => {
                denyBlockedTarget(filePath);
                return originalRealpathSync.native(filePath, options as never);
            }) as typeof originalRealpathSync.native
        });
        fsModule.realpathSync = mockedRealpathSync;

        try {
            const defaultState = getSafeWorktreePathState(repoRoot, relativePath);
            const failClosedState = getSafeWorktreePathState(repoRoot, relativePath, {
                distinguishAccessErrors: true
            });

            assert.equal(defaultState.status, 'symbolic_link');
            assert.equal(defaultState.target_status, 'missing');
            assert.equal(failClosedState.status, 'symbolic_link');
            assert.equal(failClosedState.target_status, 'unreviewable');
        } finally {
            Reflect.set(fsModule, 'lstatSync', originalLstatSync);
            fsModule.readlinkSync = originalReadlinkSync;
            fsModule.realpathSync = originalRealpathSync;
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});

it('binds build and review to the checked-out gitlink commit', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nested-worktree-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const nested = path.join(root, 'component');
    fs.mkdirSync(nested);
    const git = (cwd: string, ...args: string[]) => execFileSync('git',
        ['-c', 'user.name=Tests', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'ignore' });
    git(root, 'init');
    git(nested, 'init');
    const advance = () => git(nested, 'commit', '--allow-empty', '-m', 'advance');
    advance();
    git(root, 'add', 'component');
    git(root, 'commit', '-m', 'base');
    advance();
    const build = () => buildScopeContentFingerprint(root, 'explicit_changed_files', ['component']);
    const review = () => getScopedContentFingerprint(root, {}, 'component').fingerprint;
    const before = [build(), review()];
    advance();
    assert.notEqual(build(), before[0]);
    assert.notEqual(review(), before[1]);
});

it('binds an execution bit change to build and review evidence', { skip: process.platform === 'win32' }, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-mode-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'run.sh');
    fs.writeFileSync(file, 'exit 0\n', { mode: 0o644 });
    const build = () => buildScopeContentFingerprint(root, 'explicit_changed_files', ['run.sh']);
    const review = () => getScopedContentFingerprint(root, {}, 'run.sh').fingerprint;
    const before = [build(), review()];
    fs.chmodSync(file, 0o755);
    assert.notEqual(build(), before[0]);
    assert.notEqual(review(), before[1]);
});
