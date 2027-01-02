import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    findCurrentFileConflicts,
    findRequestedFileConflicts,
    findUnapprovedActiveImplementationOwners
} from '../../../../src/gates/workspace/active-implementation-ownership';
import { runEnterTaskMode } from '../../cli/commands/gate-test-seed-helpers';
import { completeStartup, createRepo, edit, enter, readEntries, runPrinted, timelinePath, writeQueue } from './unfinished-tasks-fixtures';

async function classify(repoRoot: string, taskId: string, files: string[], outputPath?: string): Promise<void> {
    const result = await runPrinted(repoRoot, `gate classify-change --task-id "${taskId}" --task-intent "Change the ${taskId} source file" `
        + files.map(file => `--changed-file "${file}" `).join('') + (outputPath ? `--output-path "${outputPath}" ` : '') + '--repo-root "."');
    assert.equal(result.exitCode, 0, result.errors.join('\n'));
}

/** Both tasks are entered with their own file and have finished their startup. */
function createTwoTasks(t: TestContext, ownerFiles: string[] | undefined = ['src/owner.ts']): string {
    const repoRoot = createRepo(t, ownerFiles);
    enter(repoRoot, 'T-103', ['src/second.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS' });
    completeStartup(repoRoot, 'T-101');
    completeStartup(repoRoot, 'T-103');
    return repoRoot;
}

const approveSharing = (allowedActiveTasks: string[]) =>
    ({ allowedActiveTasks, operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });

function assertReentryRefused(repoRoot: string, taskId: string, files: string[], message: RegExp): void {
    assert.throws(() => runEnterTaskMode({ repoRoot, taskId, taskSummary: `Change the ${taskId} source file`, plannedChangedFiles: files }), message);
}

test('a repeated entry sees what the other task changed after both had entered', t => {
    const repoRoot = createTwoTasks(t, undefined);
    edit(repoRoot, 'src/extra.ts', 'later work of the first task');
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('a task that never named its files keeps the one it had begun to change before the other task entered', t => {
    const repoRoot = createRepo(t, undefined);
    edit(repoRoot, 'src/owner.ts', 'first part');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS' });
    edit(repoRoot, 'src/owner.ts', 'second part');
    edit(repoRoot, 'src/extra.ts', 'begun by either of them');
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/owner.ts'], /overlaps unfinished task T-101: src\/owner\.ts\./u);
    assertReentryRefused(repoRoot, 'T-101', ['src/owner.ts', 'src/extra.ts'], /overlaps unfinished task T-103: src\/extra\.ts\./u);
    enter(repoRoot, 'T-101', ['src/owner.ts']);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
});

test('classifying a change found at entry gives no right to declare it later', async t => {
    const repoRoot = createRepo(t, undefined);
    edit(repoRoot, 'src/extra.ts', 'undeclared work of the first task');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/second.ts', 'own work');
    await classify(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/extra.ts'] }]);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('a third task that classified the same change does not free it for the second one', async t => {
    const repoRoot = createRepo(t, undefined);
    edit(repoRoot, 'src/extra.ts', 'undeclared work of the first task');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    completeStartup(repoRoot, 'T-103');
    await classify(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']);
    enter(repoRoot, 'T-104', ['src/third.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS', 'T-104': 'IN_PROGRESS' });
    completeStartup(repoRoot, 'T-104');
    await classify(repoRoot, 'T-104', ['src/third.ts', 'src/extra.ts']);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('an approval to share one file does not cover a planned file classified later', async t => {
    const repoRoot = createTwoTasks(t);
    edit(repoRoot, 'src/extra.ts', 'undeclared work of the first task');
    enter(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], approveSharing(['T-101']));
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/owner.ts', 'changed by both');
    await classify(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts', 'src/owner.ts']);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/owner.ts'] }]);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), ['T-101']);
});

test('a file staged by the other task and restored on disk is not taken for earlier work of this one', t => {
    const repoRoot = createRepo(t, undefined);
    fs.rmSync(timelinePath(repoRoot, 'T-101'));
    fs.rmSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-task-mode.json'));
    edit(repoRoot, 'src/extra.ts', 'staged before any task began');
    execFileSync('git', ['-C', repoRoot, 'add', 'src/extra.ts']);
    enter(repoRoot, 'T-101');
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts'], /Wait for T-101 to declare its files/u);
    edit(repoRoot, 'src/owner.ts', 'work begun after the staged baseline');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS' });
    const before = fs.readFileSync(path.join(repoRoot, 'src/extra.ts'));
    edit(repoRoot, 'src/extra.ts', 'staged by the second task');
    execFileSync('git', ['-C', repoRoot, 'add', 'src/extra.ts']);
    fs.writeFileSync(path.join(repoRoot, 'src/extra.ts'), before);
    assertReentryRefused(repoRoot, 'T-101', ['src/owner.ts', 'src/extra.ts'], /overlaps unfinished task T-103: src\/extra\.ts\./u);
});

test('a third task does not make a sharing approval disappear, and the restarted owner still ends it', t => {
    const repoRoot = createTwoTasks(t, undefined);
    edit(repoRoot, 'src/extra.ts', 'undeclared work of the first task');
    enter(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], approveSharing(['T-101']));
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS', 'T-104': 'IN_PROGRESS' });
    enter(repoRoot, 'T-104', ['src/deleted.ts']);
    enter(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']);
    assert.deepEqual(readEntries(repoRoot, 'T-103').at(-1)?.active_task_approval?.shared_files, { 'T-101': ['src/extra.ts'] });
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
    enter(repoRoot, 'T-101', ['src/owner.ts']);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/extra.ts'] }]);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('a folder claims every file below it and inherits no right from one of them', t => {
    const repoRoot = createTwoTasks(t);
    assert.deepEqual(findRequestedFileConflicts(repoRoot, 'T-101', ['src']), [{ taskId: 'T-103', files: ['src/second.ts'] }]);
    assertReentryRefused(repoRoot, 'T-101', ['src'], /overlaps unfinished task T-103: src\/second\.ts\./u);
    assert.deepEqual(findRequestedFileConflicts(repoRoot, 'T-103', ['src']), [{ taskId: 'T-101', files: ['src/owner.ts'] }]);
});

test('two tasks that classified the files of each other are refused file by file', async t => {
    const repoRoot = createTwoTasks(t);
    edit(repoRoot, 'src/owner.ts', 'one');
    edit(repoRoot, 'src/second.ts', 'two');
    await classify(repoRoot, 'T-101', ['src/owner.ts', 'src/second.ts']);
    await classify(repoRoot, 'T-103', ['src/owner.ts', 'src/second.ts']);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-101'), [{ taskId: 'T-103', files: ['src/second.ts'] }]);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/owner.ts'] }]);
    assertReentryRefused(repoRoot, 'T-101', ['src/owner.ts', 'src/second.ts'], /overlaps unfinished task T-103: src\/second\.ts\./u);
    assertReentryRefused(repoRoot, 'T-103', ['src/owner.ts', 'src/second.ts'], /overlaps unfinished task T-101: src\/owner\.ts\./u);
});

test('the classification that counts is the one its event binds, wherever it was written', async t => {
    const repoRoot = createTwoTasks(t);
    const custom = 'garda-agent-orchestrator/runtime/reviews/T-101-custom-preflight.json';
    await classify(repoRoot, 'T-101', ['src/owner.ts', 'src/extra.ts'], custom);
    // A file nobody bound is no evidence, whatever it says.
    fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-preflight.json'),
        JSON.stringify({ changed_files: ['src/owner.ts'] }));
    assert.deepEqual(findRequestedFileConflicts(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']),
        [{ taskId: 'T-101', files: ['src/extra.ts'] }]);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
    // Repeating the classification does not make the claim younger than the one of the other task.
    await classify(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']);
    await classify(repoRoot, 'T-101', ['src/owner.ts', 'src/extra.ts'], custom);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-101'), []);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/extra.ts'] }]);
});

test('the old name of a renamed file stays with the task that classified the rename', async t => {
    const repoRoot = createTwoTasks(t);
    execFileSync('git', ['-C', repoRoot, 'mv', 'src/extra.ts', 'src/renamed.ts']);
    await classify(repoRoot, 'T-101', ['src/renamed.ts']);
    // Taking the rename back hides it from the workspace, not from the evidence.
    execFileSync('git', ['-C', repoRoot, 'mv', 'src/renamed.ts', 'src/extra.ts']);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('new staged content counts as a change although the file on disk is as before', t => {
    const repoRoot = createRepo(t, undefined, ['src/extra.ts']);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts'], /Wait for T-101 to declare its files/u);
    edit(repoRoot, 'src/owner.ts', 'work begun after the unstaged baseline');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    const before = fs.readFileSync(path.join(repoRoot, 'src/extra.ts'));
    edit(repoRoot, 'src/extra.ts', 'staged by the first task');
    execFileSync('git', ['-C', repoRoot, 'add', 'src/extra.ts']);
    fs.writeFileSync(path.join(repoRoot, 'src/extra.ts'), before);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], /overlaps unfinished task T-101: src\/extra\.ts\./u);
});

test('a file that was modified before any task began is taken as by a single task, not more easily', t => {
    const reenter = (repoRoot: string) => {
        enter(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts']);
        const mode = JSON.parse(fs.readFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-103-task-mode.json'), 'utf8'));
        return [mode.planned_changed_files, mode.dirty_workspace_baseline.changed_files, mode.dirty_workspace_baseline.entry_authorized_files];
    };
    const beside = createRepo(t, ['src/owner.ts'], ['src/extra.ts']);
    enter(beside, 'T-103', ['src/second.ts']);
    const alone = createRepo(t, ['src/owner.ts'], ['src/extra.ts']);
    writeQueue(alone, { 'T-101': 'TODO', 'T-103': 'TODO' });
    fs.rmSync(timelinePath(alone, 'T-101'));
    enter(alone, 'T-103', ['src/second.ts']);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(alone, 'T-103'), []);
    assert.deepEqual(reenter(beside), reenter(alone));
});

test('a file both tasks declared belongs to the one that declared it first, also after a repeated entry', t => {
    const repoRoot = createTwoTasks(t, undefined);
    edit(repoRoot, 'src/extra.ts', 'work of the second task');
    enter(repoRoot, 'T-103', ['src/second.ts', 'src/extra.ts'], approveSharing(['T-101']));
    assertReentryRefused(repoRoot, 'T-101', ['src/owner.ts', 'src/extra.ts'], /overlaps unfinished task T-103: src\/extra\.ts\./u);
    enter(repoRoot, 'T-101', ['src/owner.ts']);
    enter(repoRoot, 'T-101', ['src/owner.ts']);
    assertReentryRefused(repoRoot, 'T-103', ['src/second.ts', 'src/owner.ts'], /overlaps unfinished task T-101: src\/owner\.ts\./u);
});
