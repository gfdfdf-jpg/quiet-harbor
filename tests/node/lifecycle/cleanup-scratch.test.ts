import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGc, runTaskRuntimePurge, runTaskRuntimeBatchPurge } from '../../../src/lifecycle/cleanup';
import { processCleanupCandidates } from '../../../src/lifecycle/cleanup/cleanup-removal';
import { writeTaskQueue } from './cleanup-fixtures';

describe('scratch boundaries in ordinary cleanup and purge', () => {
    let targetRoot: string;
    let bundleRoot: string;
    beforeEach(() => {
        targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-scratch-cleanup-'));
        bundleRoot = path.join(targetRoot, 'garda-agent-orchestrator');
        fs.mkdirSync(bundleRoot);
        fs.writeFileSync(path.join(bundleRoot, 'VERSION'), '1.0.0\n');
    });
    afterEach(() => {
        fs.rmSync(targetRoot, { recursive: true, force: true });
    });
    function locations() {
        const runtime = path.join(bundleRoot, 'runtime'), tmpDir = path.join(runtime, 'tmp');
        return { tmpDir, scratchPath: path.join(tmpDir, 'worker-cache'),
            ownerPath: path.join(runtime, 'scratch-writers', 'worker-cache.json'),
            lockPath: path.join(runtime, '.scratch-writers.lock') };
    }
    function createScratch(pid = process.pid) {
        const writer = locations();
        fs.mkdirSync(writer.scratchPath, { recursive: true });
        fs.mkdirSync(path.dirname(writer.ownerPath), { recursive: true });
        fs.writeFileSync(writer.ownerPath, JSON.stringify({ pid }));
        return writer;
    }
    function ageTree(root: string): void {
        const old = new Date(Date.now() - 4 * 86400000);
        for (const entry of fs.readdirSync(root)) {
            const member = path.join(root, entry);
            if (fs.lstatSync(member).isDirectory()) ageTree(member);
            else fs.utimesSync(member, old, old);
        }
        fs.utimesSync(root, old, old);
    }
    function stale(): string {
        const registration = createScratch(0);
        fs.mkdirSync(path.join(registration.scratchPath, 'nested'));
        fs.writeFileSync(path.join(registration.scratchPath, 'a.txt'), 'first');
        fs.writeFileSync(path.join(registration.scratchPath, 'nested', 'b.txt'), 'second');
        ageTree(registration.scratchPath);
        return registration.scratchPath;
    }
    function contents(root = targetRoot): unknown {
        return fs.readdirSync(root).sort().map(name => {
            const member = path.join(root, name), stat = fs.lstatSync(member);
            return [name, stat.ino, stat.birthtimeMs, stat.mtimeMs, stat.ctimeMs,
                stat.isSymbolicLink() ? fs.readlinkSync(member)
                    : stat.isDirectory() ? contents(member) : fs.readFileSync(member).toString('hex')];
        });
    }
    it('rejects task or batch purge authority over generic scratch and writer metadata', () => {
        const root = stale();
        writeTaskQueue(targetRoot, [{ id: 'T-001', status: 'DONE', title: 'Done' }]);
        const before = contents(root), owner = fs.readFileSync(locations().ownerPath);
        runTaskRuntimePurge({ targetRoot, bundleRoot, taskId: 'T-001', confirm: true });
        runTaskRuntimeBatchPurge({ targetRoot, bundleRoot, confirm: true, eligibleOlderThanDays: 0, keepLatestTasks: 0 });
        assert.deepEqual(contents(root), before);
        assert.deepEqual(fs.readFileSync(locations().ownerPath), owner);
    });
    it('rejects generic tmp handed to the legacy candidate remover without its own confirmation', () => {
        const root = stale(), before = contents(root);
        const result = processCleanupCandidates([{ path: root, category: 'tmp', reason: 'age', sizeBytes: 11 }],
            false, path.join(bundleRoot, 'runtime'));
        assert.equal(result.removed.length, 0);
        assert.equal(result.errors.length, 1);
        assert.deepEqual(contents(root), before);
    });
    it('rejects category relabeling that targets generic scratch or writer metadata', () => {
        const registration = createScratch();
        const payload = path.join(registration.scratchPath, 'payload'); fs.writeFileSync(payload, 'live');
        const runtime = path.join(bundleRoot, 'runtime'), writer = locations();
        const legacy = path.join(writer.tmpDir, 'legacy-cache'); fs.mkdirSync(legacy); fs.writeFileSync(path.join(legacy, 'keep'), 'legacy');
        const orphan = path.join(runtime, 'orphan.partial'); fs.writeFileSync(orphan, 'unowned');
        fs.writeFileSync(writer.lockPath, '{}');
        const allowedCache = path.join(runtime, 'cache', 'obsolete'), allowedTask = path.join(writer.tmpDir, 'T-002');
        for (const root of [allowedCache, allowedTask]) { fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'old'), 'old'); }
        const protectedPaths = [payload, registration.scratchPath, legacy, orphan, writer.ownerPath,
            path.dirname(writer.ownerPath), writer.lockPath, writer.tmpDir, runtime];
        const candidates = protectedPaths.flatMap(candidate => ['cache', 'reports', 'tmp'].map(category => ({
            path: candidate, category, reason: 'relabeled-age', sizeBytes: 1
        })));
        const before = contents(), protectedBefore = contents(registration.scratchPath);
        const result = processCleanupCandidates(candidates, false, runtime);
        assert.equal(result.removed.length, 0);
        assert.equal(result.errors.length, candidates.length);
        assert.equal(result.totalFreedBytes, 0);
        assert.deepEqual(contents(), before);
        const allowed = processCleanupCandidates([allowedCache, allowedTask].map(candidate => ({
            path: candidate, category: 'cache', reason: 'explicit-compatible-selection', sizeBytes: 1
        })), false, runtime);
        assert.equal(allowed.errors.length, 0);
        assert.equal(allowed.removed.length, 2);
        assert.equal(fs.existsSync(allowedCache), false);
        assert.equal(fs.existsSync(allowedTask), false);
        assert.deepEqual(contents(registration.scratchPath), protectedBefore);
    });
    it('rejects legacy aliases into registered scratch and writer metadata', () => {
        const registration = createScratch();
        fs.writeFileSync(path.join(registration.scratchPath, 'payload'), 'live');
        const runtime = path.join(bundleRoot, 'runtime'), writer = locations(), aliases = path.join(runtime, 'cache');
        fs.mkdirSync(aliases);
        const scratchAlias = path.join(aliases, 'scratch-alias'), writerAlias = path.join(aliases, 'writer-alias');
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        fs.symlinkSync(registration.scratchPath, scratchAlias, linkType);
        fs.symlinkSync(path.dirname(writer.ownerPath), writerAlias, linkType);
        const before = contents(registration.scratchPath), owner = fs.readFileSync(writer.ownerPath);
        const result = processCleanupCandidates([path.join(scratchAlias, 'payload'),
            path.join(writerAlias, path.basename(writer.ownerPath))].map(candidate => ({
            path: candidate, category: 'cache', reason: 'internal-alias', sizeBytes: 1
        })), false, runtime);
        assert.equal(result.removed.length, 0);
        assert.equal(result.errors.length, 2);
        assert.deepEqual(contents(registration.scratchPath), before);
        assert.deepEqual(fs.readFileSync(writer.ownerPath), owner);
        assert.equal(fs.lstatSync(scratchAlias).isSymbolicLink(), true);
        assert.equal(fs.lstatSync(writerAlias).isSymbolicLink(), true);
    });
    it('blocks legacy mutation without an explicit runtime root', () => {
        const root = stale(), before = contents(root);
        const result = processCleanupCandidates([{ path: root, category: 'cache', reason: 'missing-root', sizeBytes: 1 }], false);
        assert.equal(result.removed.length, 0);
        assert.equal(result.errors.length, 1);
        assert.equal(result.totalFreedBytes, 0);
        assert.deepEqual(contents(root), before);
    });
    it('rejects workspace and bundle roots passed to the legacy remover', () => {
        const registration = createScratch();
        fs.writeFileSync(path.join(registration.scratchPath, 'payload'), 'live');
        const writer = locations();
        const wrongRoots = [targetRoot, bundleRoot];
        const candidates = [registration.scratchPath, writer.ownerPath].flatMap(candidate =>
            ['cache', 'reports'].map(category => ({ path: candidate, category, reason: 'wrong-root-role', sizeBytes: 1 })));
        const before = contents();
        const results = wrongRoots.map(root => processCleanupCandidates(candidates, false, root));
        assert.equal(results.flatMap(result => result.removed).length, 0);
        assert.equal(results.flatMap(result => result.errors).length, candidates.length * wrongRoots.length);
        assert.deepEqual(contents(), before);
    });
    it('rejects missing or nonregular bundle markers and ambiguous runtime roles', () => {
        const runtime = path.join(bundleRoot, 'runtime');
        const version = path.join(bundleRoot, 'VERSION');
        const candidate = path.join(runtime, 'cache', 'payload');
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        fs.writeFileSync(candidate, 'keep');
        const results = [];
        for (const variant of ['missing-version', 'directory-version', 'shared-version', 'runtime-version', 'runtime-task']) {
            fs.rmSync(version, { recursive: true, force: true });
            if (variant === 'directory-version') fs.mkdirSync(version);
            else if (variant !== 'missing-version') fs.writeFileSync(version, '1.0.0\n');
            if (variant === 'shared-version') fs.linkSync(version, path.join(targetRoot, 'shared-version'));
            const marker = variant === 'runtime-version' ? path.join(runtime, 'VERSION')
                : variant === 'runtime-task' ? path.join(runtime, 'TASK.md') : undefined;
            if (marker) fs.writeFileSync(marker, 'ambiguous');
            results.push(processCleanupCandidates([{ path: candidate, category: 'cache', reason: 'invalid-root', sizeBytes: 4 }], false, runtime));
            if (marker) fs.unlinkSync(marker);
        }
        assert.equal(results.flatMap(result => result.removed).length, 0);
        assert.equal(results.flatMap(result => result.errors).length, 5);
        assert.ok(results.flatMap(result => result.errors).every(error => error.message.includes('canonical bundle runtime root')));
        assert.equal(fs.readFileSync(candidate, 'utf8'), 'keep');
    });
    it('removes ordinary cache from a canonical runtime in a custom bundle', () => {
        const customBundle = path.join(targetRoot, 'custom-bundle');
        const runtime = path.join(customBundle, 'runtime');
        const candidate = path.join(runtime, 'cache', 'payload');
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        fs.writeFileSync(path.join(customBundle, 'VERSION'), '1.0.0\n');
        fs.writeFileSync(candidate, 'remove');
        const result = processCleanupCandidates([{ path: candidate, category: 'cache', reason: 'old', sizeBytes: 6 }], false, runtime);
        assert.equal(result.errors.length, 0);
        assert.equal(result.removed.length, 1);
        assert.equal(result.totalFreedBytes, 6);
        assert.equal(fs.existsSync(candidate), false);
    });
    it('rejects nested runtime roots within protected scratch namespaces', () => {
        const registration = createScratch();
        const runtime = path.join(bundleRoot, 'runtime');
        const parents = [registration.scratchPath, path.join(runtime, 'tmp', 'legacy'),
            path.join(runtime, 'scratch-writers', 'fixture'), path.join(runtime, '.scratch-writers.lock', 'fixture'),
            path.join(runtime, 'orphan.partial')];
        const roots = parents.map(parent => {
            const innerRuntime = path.join(parent, 'runtime');
            fs.mkdirSync(path.join(innerRuntime, 'cache'), { recursive: true });
            fs.writeFileSync(path.join(parent, 'VERSION'), '1.0.0\n');
            return innerRuntime;
        });
        const alias = path.join(runtime, 'cache', 'inner-runtime-alias');
        fs.mkdirSync(path.dirname(alias), { recursive: true });
        fs.symlinkSync(roots[0], alias, 'junction');
        const selections = [...roots, alias].map((root, index) => {
            const candidates = ['cache', 'reports'].map(category => {
                const file = path.join(root, 'cache', `${category}-${index}`);
                fs.writeFileSync(file, 'live payload');
                return { path: file, category, reason: 'nested-root-role', sizeBytes: 12 };
            });
            return { root, candidates };
        });
        const before = contents();
        const results = selections.map(({ root, candidates }) => processCleanupCandidates(candidates, false, root));
        assert.equal(results.flatMap(result => result.removed).length, 0);
        assert.equal(results.flatMap(result => result.errors).length, selections.length * 2);
        assert.ok(results.flatMap(result => result.errors).every(error => error.message.includes('nested in a protected scratch namespace')));
        assert.deepEqual(contents(), before);
        assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
        assert.equal(JSON.parse(fs.readFileSync(locations().ownerPath, 'utf8')).pid, process.pid);
    });
    it('retains ordinary nested cache runtime roles outside protected namespaces', () => {
        const customBundle = path.join(bundleRoot, 'runtime', 'cache', 'custom-bundle');
        const runtime = path.join(customBundle, 'runtime');
        const candidate = path.join(runtime, 'cache', 'payload');
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        fs.writeFileSync(path.join(customBundle, 'VERSION'), '1.0.0\n');
        fs.writeFileSync(candidate, 'remove');
        const result = processCleanupCandidates([{ path: candidate, category: 'cache', reason: 'old', sizeBytes: 6 }], false, runtime);
        assert.equal(result.errors.length, 0);
        assert.equal(result.removed.length, 1);
        assert.equal(fs.existsSync(candidate), false);
    });
    it('preserves active task prefixes while retaining inactive task scratch cleanup', () => {
        stale();
        writeTaskQueue(targetRoot, [{ id: 'T-001', status: 'IN_PROGRESS', title: 'Active' }]);
        const runtime = path.join(bundleRoot, 'runtime');
        const active = path.join(locations().tmpDir, 'T-001-output');
        const inactive = path.join(locations().tmpDir, 'T-002-output');
        const inactiveChild = path.join(locations().tmpDir, 'T-001-2');
        for (const root of [active, inactive, inactiveChild]) { fs.mkdirSync(root); fs.writeFileSync(path.join(root, 'payload'), 'keep'); ageTree(root); }
        const activeTemp = path.join(runtime, 'T-001-debug.partial'), inactiveTemp = path.join(runtime, 'T-002-debug.partial');
        const old = new Date(Date.now() - 4 * 86400000);
        for (const file of [activeTemp, inactiveTemp]) { fs.writeFileSync(file, 'temp'); fs.utimesSync(file, old, old); }
        const result = runGc({ targetRoot, bundleRoot, confirm: true, categories: ['tmp'], retentionPolicy: { maxAgeDays: 2 } });
        assert.equal(result.errors.length, 0);
        assert.equal(fs.existsSync(active), true); assert.equal(fs.existsSync(activeTemp), true);
        assert.equal(fs.existsSync(inactive), false); assert.equal(fs.existsSync(inactiveTemp), false);
        assert.equal(fs.existsSync(inactiveChild), false, 'active parent does not suppress an inactive exact child');
        assert.equal(fs.existsSync(locations().scratchPath), true);
    });
    it('rejects active task-prefixed review directories from GC while admitting inactive exact owners', () => {
        stale();
        writeTaskQueue(targetRoot, [
            { id: 'T-001', status: 'IN_PROGRESS', title: 'Active' },
            { id: 'T-002', status: 'DONE', title: 'Inactive' },
            { id: 'T-001-2', status: 'DONE', title: 'Inactive child' }
        ]);
        const reviews = path.join(locations().tmpDir, 'reviews');
        const active = path.join(reviews, 'T-001-output'), canonicalActive = path.join(reviews, 'T-001');
        const inactive = path.join(reviews, 'T-002-output'), inactiveChild = path.join(reviews, 'T-001-2-output');
        for (const root of [active, canonicalActive, inactive, inactiveChild]) {
            fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path.join(root, 'payload'), 'fresh');
        }
        const options = { targetRoot, bundleRoot, categories: ['tmp'], retentionPolicy: { maxAgeDays: 2 } };
        const preview = runGc(options);
        assert.equal(preview.errors.length, 0);
        assert.equal(preview.skipped.some(item => item.path === active || item.path === canonicalActive), false);
        assert.equal(preview.skipped.some(item => item.path === inactive), true);
        assert.equal(preview.skipped.some(item => item.path === inactiveChild), true);
        assert.equal(fs.readFileSync(path.join(active, 'payload'), 'utf8'), 'fresh');
        const result = runGc({ ...options, confirm: true });
        assert.equal(result.errors.length, 0);
        assert.equal(fs.readFileSync(path.join(active, 'payload'), 'utf8'), 'fresh');
        assert.equal(fs.readFileSync(path.join(canonicalActive, 'payload'), 'utf8'), 'fresh');
        assert.equal(fs.existsSync(inactive), false);
        assert.equal(fs.existsSync(inactiveChild), false, 'active parent does not protect an inactive exact child owner');
    });
});
