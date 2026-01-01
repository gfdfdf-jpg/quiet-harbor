import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { withInvocationReadObservation } from '../../../src/core/invocation-read-observation';
import { captureWorkspacePlannedFiles, publishWorkspacePlannedFiles, observeWorkspacePlannedFiles,
    assertWorkspacePlannedFilesCurrent, filterMaterializedPlannedFiles } from '../../../src/core/workspace-planned-files';

const root = () => path.join(os.tmpdir(), 'garda-planned-files-' + randomUUID());

test('planned files keep the paths they were published with and stay separate per repository', () => {
    const repo = root(), files = ['bin/source.sh'];
    publishWorkspacePlannedFiles(repo, 'T-ONE', files);
    files.push('bin/foreign.sh');
    assert.deepEqual(captureWorkspacePlannedFiles(repo).paths, ['bin/source.sh']);
    assert.deepEqual(captureWorkspacePlannedFiles(root()).paths, []);
    assert.throws(() => publishWorkspacePlannedFiles(repo, 'T-ONE', ['../foreign.sh']), /Invalid/u);
});

test('planned files of the active child task stay visible after parent task evidence is read in the same command', () => {
    const repo = root();
    withInvocationReadObservation(() => {
        observeWorkspacePlannedFiles(repo, 'T-CHILD', ['bin/child.sh']);
        const captured = captureWorkspacePlannedFiles(repo);
        observeWorkspacePlannedFiles(repo, 'T-PARENT', ['bin/parent.sh']);
        assert.deepEqual(captureWorkspacePlannedFiles(repo).paths, ['bin/child.sh']);
        assertWorkspacePlannedFilesCurrent(repo, captured);
    });
});

test('publishing new planned files invalidates a read that still runs in another async context', async () => {
    const repo = root();
    publishWorkspacePlannedFiles(repo, 'T-ONE', ['bin/one.sh']);
    let publish!: () => void;
    const changed = new Promise<void>(resolve => { publish = resolve; });
    const reading = assert.rejects(withInvocationReadObservation(async () => {
        const captured = captureWorkspacePlannedFiles(repo);
        await changed;
        assertWorkspacePlannedFilesCurrent(repo, captured);
    }), /planned-source scope changed/u);
    publishWorkspacePlannedFiles(repo, 'T-ONE', ['bin/two.sh']);
    publish();
    await reading;
});

test('publishing the same planned files again also invalidates an earlier read', () => {
    const repo = root();
    publishWorkspacePlannedFiles(repo, 'T-ONE', ['bin/one.sh']);
    const before = captureWorkspacePlannedFiles(repo);
    publishWorkspacePlannedFiles(repo, 'T-ONE', ['bin/one.sh']);
    assert.equal(captureWorkspacePlannedFiles(repo).digest, before.digest, 'semantic visibility is unchanged');
    assert.throws(() => assertWorkspacePlannedFilesCurrent(repo, before), /planned-source scope changed/u);
});

test('another task entry read from evidence invalidates an earlier read even with the same planned files', () => {
    const repo = root();
    observeWorkspacePlannedFiles(repo, 'T-ONE', ['bin/one.sh'], '', 'a'.repeat(64));
    const before = captureWorkspacePlannedFiles(repo);
    observeWorkspacePlannedFiles(repo, 'T-ONE', ['bin/one.sh'], '', 'b'.repeat(64));
    assert.equal(captureWorkspacePlannedFiles(repo).digest, before.digest);
    assert.throws(() => assertWorkspacePlannedFilesCurrent(repo, before), /planned-source scope changed/u);
});

test('outside Git a missing planned file is kept, not dropped as never created', () => {
    const repo = root();
    fs.mkdirSync(repo, { recursive: true });
    try {
        assert.deepEqual(filterMaterializedPlannedFiles(repo, ['src/new.ts'], []), ['src/new.ts']);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});

test('in Git only a planned file found in no worktree, index or HEAD is dropped from review scope', () => {
    const repo = root();
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
    try {
        git('init');
        fs.writeFileSync(path.join(repo, 'src', 'deleted.ts'), 'old\n');
        fs.writeFileSync(path.join(repo, 'src', 'kept.ts'), 'old\n');
        git('add', '.');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed');
        git('rm', '-q', 'src/deleted.ts');
        fs.writeFileSync(path.join(repo, 'src', 'staged.ts'), 'new\n');
        git('add', 'src/staged.ts');
        fs.rmSync(path.join(repo, 'src', 'staged.ts'));
        fs.writeFileSync(path.join(repo, 'src', 'created.ts'), 'new\n');
        const planned = ['src/created.ts', 'src/deleted.ts', 'src/kept.ts', 'src/never.ts', 'src/staged.ts'];
        assert.deepEqual(filterMaterializedPlannedFiles(repo, planned, []),
            ['src/created.ts', 'src/deleted.ts', 'src/kept.ts', 'src/staged.ts']);
        assert.deepEqual(filterMaterializedPlannedFiles(repo, ['src/kept.ts'], []), ['src/kept.ts'],
            'a scope without never-created files is returned unchanged');
        assert.deepEqual(filterMaterializedPlannedFiles(repo, ['src/../never.ts'], []), ['src/../never.ts'],
            'a path that cannot be checked stays in scope');
        fs.writeFileSync(path.join(repo, 'src', 'never.ts'), 'late\n');
        assert.deepEqual(filterMaterializedPlannedFiles(repo, ['src/never.ts'], []), ['src/never.ts']);
    } finally {
        fs.rmSync(repo, { recursive: true, force: true });
    }
});
