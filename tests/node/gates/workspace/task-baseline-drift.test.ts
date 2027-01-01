import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { appendMandatoryTaskEvent } from '../../../../src/gate-runtime/task-events';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode/task-mode';
import { getProtectedDirtyWorkspaceScopeFromPreflight } from '../../../../src/gates/workspace/dirty-worktree-protection';
import { captureFinishedFileStates } from '../../../../src/gates/workspace/finished-task-files';
import { detectTaskBaselineDrift } from '../../../../src/gates/workspace/task-baseline-drift';
import { createTempRepo, initializeGitRepo } from '../../cli/commands/gate-test-repo-bootstrap';
import { seedInitAnswers } from '../../cli/commands/gate-test-seed-helpers';
import { seedRemediationRepoBase } from '../../cli/commands/gates/review-cycle/gates-review-cycle-fixtures';
import { completeStartup, createRepo, edit, enter, navigate, readEntries, runPrinted, timelinePath, writeQueue } from './unfinished-tasks-fixtures';

const PROTECTED_FILE = 'garda-agent-orchestrator/live/docs/agent-rules/70-security.md';

interface Preflight {
    changed_files: string[];
    triggers: Record<string, unknown>;
}

/** T-101 left unfinished changes; T-103 started after them, changed its own file and still has to classify. */
function createSecondTask(t: TestContext, ownerFiles: string[], modifiedBefore: string[] = []): string {
    const repoRoot = createRepo(t, ownerFiles, modifiedBefore);
    for (const file of ownerFiles) if (fs.existsSync(path.join(repoRoot, file))) edit(repoRoot, file, 'first part');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS' });
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/second.ts', 'own work');
    return repoRoot;
}

async function classify(repoRoot: string, printed = /^ChangedFiles: \d/mu): Promise<Preflight> {
    const answer = await navigate(repoRoot, 'T-103');
    assert.equal(answer.next_gate, 'classify-change', answer.reason);
    const result = await runPrinted(repoRoot, answer.commands[0].command);
    assert.equal(result.exitCode, 0, result.errors.join('\n'));
    assert.match(result.logs.join('\n'), printed);
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-103-preflight.json'), 'utf8'));
}

/** What compile, review, completion and the final report compare: the scope that the preflight protects. */
const readDrift = (repoRoot: string, preflight: unknown) =>
    detectTaskBaselineDrift(repoRoot, 'T-103', getProtectedDirtyWorkspaceScopeFromPreflight(preflight));

/** The verdict, the changes other tasks account for, and the files left alone without anyone behind them. */
function readUnexplained(repoRoot: string, preflight: unknown): [string, string[] | undefined, string[]] {
    const drift = readDrift(repoRoot, preflight);
    return [drift.status, drift.changes_of_other_tasks && Object.keys(drift.changes_of_other_tasks), Object.keys(drift.left_alone_files ?? {})];
}

function finishOwner(repoRoot: string): void {
    appendMandatoryTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), 'T-101', 'COMPLETION_GATE_PASSED', 'PASS',
        'Completion gate passed.', { finished_files: captureFinishedFileStates(repoRoot, 'T-101') });
    writeQueue(repoRoot, { 'T-101': 'DONE', 'T-103': 'IN_PROGRESS' });
}

function commitAll(repoRoot: string, files: string[]): void {
    execFileSync('git', ['-C', repoRoot, 'add', '-A', '--', ...files]);
    execFileSync('git', ['-C', repoRoot, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'finished', '--', ...files]);
}

test('a late expansion can take a clean file committed by the previous owner after entry', async t => {
    const shared = 'src/public.ts';
    const repoRoot = createTempRepo(t);
    seedRemediationRepoBase(repoRoot);
    seedInitAnswers(repoRoot);
    initializeGitRepo(repoRoot);
    writeQueue(repoRoot, { 'T-101': 'TODO', 'T-103': 'TODO' });
    enter(repoRoot, 'T-101', [shared]);
    edit(repoRoot, shared, 'new public entry');
    const summary = 'Extend the public interface after the previous writer finishes.';
    enter(repoRoot, 'T-103', ['src/second.ts'], { taskSummary: summary });
    writeQueue(repoRoot, { 'T-101': 'IN_PROGRESS', 'T-103': 'IN_PROGRESS' });
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/second.ts', 'own work');
    await classify(repoRoot);
    const expand = () => runPrinted(repoRoot,
        `node bin/garda.js gate restart-coherent-cycle --task-id T-103 --planned-changed-file "${shared}" --repo-root "."`);
    const busy = await expand();
    assert.notEqual(busy.exitCode, 0);
    assert.match([...busy.errors, ...busy.logs].join('\n'), /overlaps unfinished task T-101/u);
    finishOwner(repoRoot);
    assert.notEqual((await expand()).exitCode, 0, 'uncommitted work still belongs to the previous owner');
    execFileSync('git', ['-C', repoRoot, 'add', '--', shared]);
    assert.notEqual((await expand()).exitCode, 0, 'staging alone does not release a file');
    commitAll(repoRoot, [shared]);
    const previousHash = getTaskModeEvidence(repoRoot, 'T-103').evidence_hash;
    const admitted = await expand();
    assert.equal(admitted.exitCode, 0, [...admitted.errors, ...admitted.logs].join('\n'));
    const mode = getTaskModeEvidence(repoRoot, 'T-103');
    assert.ok(previousHash);
    assert.equal(readEntries(repoRoot, 'T-103').at(-1)?.scope_upgrade_from_sha256, previousHash);
    assert.equal(mode.task_summary, summary, 'scope expansion must not rewrite the entry summary to the queue title');
    assert.deepEqual([...mode.planned_changed_files].sort(), [shared, 'src/second.ts']);
    assert.equal(execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', shared], { encoding: 'utf8' }), '');
    fs.appendFileSync(path.join(repoRoot, shared), 'export const added = true;\n');
    completeStartup(repoRoot, 'T-103');
    assert.deepEqual((await classify(repoRoot)).changed_files.sort(), [shared, 'src/second.ts']);
});

test('a file the unfinished task goes on changing is recorded as its change and never enters the other task', async t => {
    const repoRoot = createSecondTask(t, ['src/owner.ts']);
    edit(repoRoot, 'src/owner.ts', 'second part');
    const preflight = await classify(repoRoot, /^LeftToOtherTasks: src\/owner\.ts -> T-101$/mu);
    assert.deepEqual(preflight.changed_files, ['src/second.ts']);
    const change = { 'src/owner.ts': { task_id: 'T-101', basis: 'held_by_unfinished_task' } };
    assert.deepEqual(preflight.triggers.dirty_workspace_changes_of_other_tasks, change);

    edit(repoRoot, 'src/owner.ts', 'third part');
    const drift = readDrift(repoRoot, preflight);
    assert.deepEqual([drift.status, drift.changed_files, drift.changes_of_other_tasks], ['PASS', [], change]);
    // A scope changed by hand proves nothing any more, so nobody accounts for the change; it still stops nothing.
    const modePath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-task-mode.json');
    const mode = JSON.parse(fs.readFileSync(modePath, 'utf8'));
    fs.writeFileSync(modePath, JSON.stringify({ ...mode, planned_changed_files: ['src/owner.ts', 'src/extra.ts'] }));
    assert.deepEqual(readUnexplained(repoRoot, preflight), ['PASS', undefined, ['src/owner.ts']]);
});

test('files another task finished, deleted, renamed and committed stop nobody; a later change of them is nobody\'s', async t => {
    const repoRoot = createSecondTask(t, ['src/owner.ts', 'src/extra.ts', 'src/renamed.ts', 'src/deleted.ts'], ['src/deleted.ts']);
    const preflight = await classify(repoRoot);
    const before = await navigate(repoRoot, 'T-103');
    edit(repoRoot, 'src/owner.ts', 'final part');
    fs.renameSync(path.join(repoRoot, 'src/extra.ts'), path.join(repoRoot, 'src/renamed.ts'));
    fs.rmSync(path.join(repoRoot, 'src/deleted.ts'));
    finishOwner(repoRoot);
    const left = Object.fromEntries(['src/deleted.ts', 'src/extra.ts', 'src/owner.ts']
        .map(file => [file, { task_id: 'T-101', basis: 'left_by_finished_task' }]));
    assert.deepEqual([readDrift(repoRoot, preflight).status, readDrift(repoRoot, preflight).changes_of_other_tasks], ['PASS', left]);

    commitAll(repoRoot, ['src/owner.ts', 'src/extra.ts', 'src/renamed.ts']);
    assert.equal(execFileSync('git', ['-C', repoRoot, 'status', '--porcelain', '--', 'src/owner.ts'], { encoding: 'utf8' }), '');
    assert.deepEqual([readDrift(repoRoot, preflight).status, readDrift(repoRoot, preflight).changes_of_other_tasks], ['PASS', left]);
    const after = await navigate(repoRoot, 'T-103');
    assert.equal(after.next_gate, before.next_gate, `the commit of the finished task changes nothing: ${after.reason}`);

    const history = fs.readFileSync(timelinePath(repoRoot, 'T-101'), 'utf8');
    fs.writeFileSync(timelinePath(repoRoot, 'T-101'), history.replace('"message":"Completion gate passed."', '"message":"Edited by hand."'));
    assert.deepEqual(readUnexplained(repoRoot, preflight), ['PASS', undefined, ['src/deleted.ts', 'src/extra.ts', 'src/owner.ts']],
        'an edited history explains nothing');
    fs.writeFileSync(timelinePath(repoRoot, 'T-101'), history);
    edit(repoRoot, 'src/owner.ts', 'changed by nobody known');
    assert.deepEqual(readUnexplained(repoRoot, preflight),
        ['PASS', ['src/deleted.ts', 'src/extra.ts'], ['src/owner.ts']]);
});

test('a change no task accounts for stops nothing: Garda names it once and prints the command that takes the file in', async t => {
    const repoRoot = createSecondTask(t, ['src/owner.ts'], ['src/extra.ts']);
    edit(repoRoot, 'src/extra.ts', 'changed by nobody known');
    const first = await navigate(repoRoot, 'T-103');
    assert.equal(first.next_gate, 'classify-change', first.reason);
    assert.doesNotMatch(first.commands[0].command, /extra\.ts/u, 'the planned files stay the scope');
    const run = await runPrinted(repoRoot, first.commands[0].command);
    assert.equal(run.exitCode, 0, run.errors.join('\n'));
    const lines = run.logs.join('\n').split('\n');
    assert.deepEqual(lines.filter(line => line.startsWith('TellUser: ')),
        ['TellUser: "src/extra.ts" changed again; it does not belong to this task and is left alone.']);
    const takeIn = lines.find(line => line.startsWith('AgentNote: '))?.split(' run: ')[1] ?? '';
    assert.match(takeIn, /gate classify-change .*--changed-file "src\/extra\.ts" --changed-file "src\/second\.ts"/u);
    const readPreflight = (): Preflight =>
        JSON.parse(fs.readFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-103-preflight.json'), 'utf8'));
    assert.deepEqual(readPreflight().changed_files, ['src/second.ts']);
    assert.deepEqual(readUnexplained(repoRoot, readPreflight()), ['PASS', undefined, ['src/extra.ts']]);
    const after = await navigate(repoRoot, 'T-103');
    assert.notEqual(after.next_gate, 'classify-change', after.reason);
    assert.doesNotMatch(JSON.stringify(after), /TellUser/u);

    const repeated = await runPrinted(repoRoot, first.commands[0].command);
    assert.doesNotMatch(repeated.logs.join('\n'), /TellUser|AgentNote/u, 'the same state is named once');
    const taken = await runPrinted(repoRoot, takeIn);
    assert.equal(taken.exitCode, 0, taken.errors.join('\n'));
    assert.doesNotMatch(taken.logs.join('\n'), /TellUser/u);
    assert.deepEqual(readPreflight().changed_files, ['src/extra.ts', 'src/second.ts']);
    edit(repoRoot, 'src/extra.ts', 'more of this task');
    const refresh = await navigate(repoRoot, 'T-103');
    assert.equal(refresh.next_gate, 'classify-change', 'the file belongs to the task now');
    assert.match(refresh.commands[0].command, /--changed-file "src\/extra\.ts"/u);
});

test('a changed file of the protected control plane still stops the task', async t => {
    const repoRoot = createSecondTask(t, ['src/owner.ts'], ['src/extra.ts', PROTECTED_FILE]);
    const { commands: [{ command }] } = await navigate(repoRoot, 'T-103');
    edit(repoRoot, 'src/extra.ts', 'changed by nobody known');
    edit(repoRoot, PROTECTED_FILE, 'changed by nobody known');
    const refused = await runPrinted(repoRoot, command);
    assert.notEqual(refused.exitCode, 0);
    assert.match(refused.errors.join('\n'), /70-security\.md/u);
    assert.doesNotMatch(refused.errors.join('\n'), /outside task scope: [^.]*extra\.ts/u);
    assert.notEqual((await navigate(repoRoot, 'T-103')).next_gate, 'classify-change');
});
