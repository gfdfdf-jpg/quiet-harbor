import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { splitCommandLine } from '../../../../src/cli/commands/gates';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode/task-mode';
import {
    assertSingleActiveImplementationOwner,
    findCurrentFileConflicts,
    findRequestedFileConflicts,
    findTaskToContinueFirst,
    findUnapprovedActiveImplementationOwners
} from '../../../../src/gates/workspace/active-implementation-ownership';
import { runCliWithCapturedOutput } from '../../cli/commands/gate-test-cli-capture';
import { runEnterTaskMode } from '../../cli/commands/gate-test-seed-helpers';
import {
    completeStartup,
    createRepo,
    edit,
    enter,
    navigate,
    readEntries,
    runPrinted,
    savePlan,
    timelinePath
} from './unfinished-tasks-fixtures';

const QUESTION_FLAGS = /--allow-active-task|--operator-confirmed/u;

test('a pristine unscoped writer must reserve files before a second task starts', async t => {
    const root = createRepo(t, undefined, ['src/extra.ts']);
    savePlan(root, 'T-103', ['src/second.ts']);
    const pending = await navigate(root, 'T-103');
    assert.match(pending.reason, /Wait for T-101 to declare its files/u);
    assert.doesNotMatch(pending.commands[0].command, QUESTION_FLAGS);
    assert.throws(() => enter(root, 'T-103', ['src/second.ts']), /Wait for T-101 to declare its files/u);
    assert.equal(getTaskModeEvidence(root, 'T-103').evidence_status, 'EVIDENCE_FILE_MISSING');
    enter(root, 'T-101', ['src/owner.ts'], { upgradeExistingTaskMode: true });
    const ready = await navigate(root, 'T-103');
    assert.match(ready.commands[0].command, /--planned-changed-file "src\/second\.ts"/u);
    assert.equal((await runPrinted(root, ready.commands[0].command)).exitCode, 0);
});

test('a task with a saved plan starts beside an unfinished one with the command as printed and without an approval', async t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    edit(repoRoot, 'src/owner.ts', 'unfinished work');
    savePlan(repoRoot, 'T-103', ['src/second.ts']);
    const answer = await navigate(repoRoot, 'T-103');
    assert.equal(answer.status, 'READY');
    assert.match(answer.reason, /T-101.*separate.*without a question/u);
    assert.match(answer.commands[0].command, /--planned-changed-file "src\/second\.ts"/u);
    assert.doesNotMatch(answer.commands[0].command, QUESTION_FLAGS);
    const entered = await runPrinted(repoRoot, answer.commands[0].command);
    assert.equal(entered.exitCode, 0, entered.errors.join('\n'));
    assert.match(entered.logs.join('\n'), /UnfinishedTasksAlongside: T-101\. Started automatically .* no operator approval was needed or recorded/u);

    const stale = await runPrinted(repoRoot, answer.commands[0].command);
    assert.notEqual(stale.exitCode, 0);
    assert.match([...stale.errors, ...stale.logs].join(' '), /no longer TODO.*next-step "T-103".*choose another free task/u);
    assert.equal(readEntries(repoRoot, 'T-103').length, 1);
    const [details] = readEntries(repoRoot, 'T-103');
    assert.equal(details.active_task_approval, null, 'an automatic start is never an operator approval');
    const mode = getTaskModeEvidence(repoRoot, 'T-103');
    assert.deepEqual(details.unfinished_tasks_alongside, {
        basis: 'automatic_separate_files', operator_confirmed: false, unknown_scope: [], task_mode_sha256: mode.evidence_hash,
        unfinished_tasks: { 'T-101': getTaskModeEvidence(repoRoot, 'T-101').evidence_hash }
    });
    assert.deepEqual(mode.planned_changed_files, ['src/second.ts']);
    assert.ok(mode.dirty_workspace_baseline?.changed_files.includes('src/owner.ts'), 'the other task keeps its change');
    assert.deepEqual(mode.dirty_workspace_baseline?.entry_authorized_files, []);
    assert.doesNotThrow(() => assertSingleActiveImplementationOwner(repoRoot, 'T-103', 'compile gate'));
    assert.notEqual((await navigate(repoRoot, 'T-103')).next_gate, 'enter-task-mode');
});

test('an unknown scope is asked from the agent in the first answer, and task start names the same way on', async t => {
    const repoRoot = createRepo(t, undefined);
    edit(repoRoot, 'src/owner.ts', 'unfinished work');
    const answer = await navigate(repoRoot, 'T-103');
    assert.equal(answer.status, 'READY');
    assert.match(answer.reason, /Replace <task-owned-file> .* repeat --planned-changed-file/u);
    assert.doesNotMatch(answer.commands[0].command, QUESTION_FLAGS);
    const start = ['task', 'T-103', 'start', '--provider', 'Codex', '--repo-root', '.', '--as-json'];
    const stopped = JSON.parse((await runCliWithCapturedOutput(start, { cwd: repoRoot })).logs.join('\n'));
    assert.equal(stopped.stop.kind, 'agent');
    assert.match(stopped.stop.reason, /--planned-changed-file for every file.*need no operator confirmation/u);
    // Nobody recorded the files of T-101, so what changed since its entry counts as its own.
    const taken = await runPrinted(repoRoot, answer.commands[0].command, 'src/owner.ts');
    assert.notEqual(taken.exitCode, 0);
    assert.match(taken.errors.join('\n'), /overlaps unfinished task T-101: src\/owner\.ts\. Continue with T-101 first: run next-step "T-101"/u);
    assert.equal(getTaskModeEvidence(repoRoot, 'T-103').evidence_status, 'EVIDENCE_FILE_MISSING');
    const started = JSON.parse((await runCliWithCapturedOutput([...start, '--planned-changed-file', 'src/second.ts'], { cwd: repoRoot }))
        .logs.join('\n'));
    assert.equal(started.completed[0]?.gate, 'enter-task-mode', JSON.stringify(started));
    assert.deepEqual(readEntries(repoRoot, 'T-103')[0].unfinished_tasks_alongside?.unknown_scope, ['T-101']);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
});

test('overlapping files continue with the unfinished task; the operator option is offered only where entry takes it', async t => {
    const planned = createRepo(t, ['src/owner.ts']);
    savePlan(planned, 'T-103', [process.platform === 'win32' ? 'SRC/Owner.ts' : 'src/owner.ts', 'src/second.ts']);
    const both = await navigate(planned, 'T-103');
    assert.equal(both.status, 'READY');
    assert.match(both.title, /Continue with T-101 first/u);
    assert.match(both.reason, /T-101: src\/owner\.ts\./iu);
    assert.deepEqual(both.commands.map(entry => splitCommandLine(entry.command).slice(-4)), [['next-step', 'T-101', '--repo-root', '.']]);
    assert.notEqual((await navigate(planned, 'T-101')).commands[0]?.command.includes('next-step "T-103"'), true);

    const changedOnly = createRepo(t, undefined);
    edit(changedOnly, 'src/owner.ts', 'unfinished work');
    savePlan(changedOnly, 'T-103', ['src/owner.ts']);
    const shared = await navigate(changedOnly, 'T-103');
    assert.equal(shared.status, 'READY');
    assert.match(shared.commands[0].command, /next-step "T-101"/u);
    assert.match(shared.commands[1].command, /--allow-active-task "T-101".*--operator-confirmed yes/u);
    const refused = await runPrinted(changedOnly, shared.commands[1].command);
    assert.notEqual(refused.exitCode, 0, 'the confirmation time is still the operator\'s to give');
    const approved = await runPrinted(changedOnly, shared.commands[1].command.replace('<ISO-8601 timestamp>', new Date().toISOString()));
    assert.equal(approved.exitCode, 0, approved.errors.join('\n'));
    assert.deepEqual(Object.keys(readEntries(changedOnly, 'T-103')[0].active_task_approval?.owners as object), ['T-101']);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(changedOnly, 'T-103'), []);
});

test('the old name of a file the unfinished task renamed is still its file', t => {
    const repoRoot = createRepo(t, undefined);
    execFileSync('git', ['-C', repoRoot, 'mv', 'src/owner.ts', 'src/renamed.ts']);
    assert.deepEqual(findRequestedFileConflicts(repoRoot, 'T-103', ['src/owner.ts', 'src/renamed.ts', 'src/second.ts']),
        [{ taskId: 'T-101', files: ['src/owner.ts', 'src/renamed.ts'] }]);
});

for (const source of ['declared', 'classified']) test(`resuming the first task with ${source} files keeps the neighbour out`, async t => {
    const repoRoot = createRepo(t, source === 'declared' ? ['src/owner.ts'] : undefined);
    completeStartup(repoRoot, 'T-101');
    edit(repoRoot, 'src/owner.ts', 'first part');
    const classify = await navigate(repoRoot, 'T-101');
    assert.equal(classify.next_gate, 'classify-change', classify.reason);
    assert.equal((await runPrinted(repoRoot, classify.commands[0].command)).exitCode, 0);
    enter(repoRoot, 'T-103', ['src/second.ts']);
    edit(repoRoot, 'src/second.ts', 'work of the second task');
    const staged = () => execFileSync('git', ['-C', repoRoot, 'diff', '--cached', '--binary'], { encoding: 'utf8' });
    if (source === 'classified') execFileSync('git', ['-C', repoRoot, 'add', '--', 'src/second.ts']);
    const before = staged();

    const same = await navigate(repoRoot, 'T-101');
    assert.equal(same.status, 'READY');
    assert.notEqual(same.next_gate, 'enter-task-mode');
    assert.notEqual(same.next_gate, 'classify-change', `an unrelated change does not make the preflight stale: ${same.reason}`);
    edit(repoRoot, 'src/owner.ts', 'second part');
    const refresh = await navigate(repoRoot, 'T-101');
    assert.equal(refresh.next_gate, 'classify-change', refresh.reason);
    assert.doesNotMatch(refresh.commands[0].command, /second\.ts/u);
    assert.equal((await runPrinted(repoRoot, refresh.commands[0].command)).exitCode, 0);
    const preflight = JSON.parse(fs.readFileSync(
        path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-preflight.json'), 'utf8'));
    assert.deepEqual(preflight.changed_files, ['src/owner.ts']);
    assert.doesNotThrow(() => assertSingleActiveImplementationOwner(repoRoot, 'T-101', 'compile gate'));
    assert.equal(staged(), before);
    assert.equal(readEntries(repoRoot, 'T-101').length, 1);
});

test('a resumed task that never named its files declares them itself with the printed command', async t => {
    const repoRoot = createRepo(t, undefined);
    edit(repoRoot, 'src/owner.ts', 'first part');
    enter(repoRoot, 'T-103', ['src/second.ts']);
    edit(repoRoot, 'src/second.ts', 'work of the second task');
    const answer = await navigate(repoRoot, 'T-101');
    assert.equal(answer.status, 'READY');
    assert.equal(answer.title, 'Enter task mode again with the files of this task.');
    assert.match(answer.commands[0].command, /--planned-changed-file "src\/owner\.ts"/u);
    assert.doesNotMatch(answer.commands[0].command, /second\.ts|--allow-active-task|--operator-confirmed/u);
    const entered = await runPrinted(repoRoot, answer.commands[0].command);
    assert.equal(entered.exitCode, 0, entered.errors.join('\n'));
    assert.notEqual((await navigate(repoRoot, 'T-101')).next_gate, 'enter-task-mode');
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), [], 'the restarted owner interrupts nobody');
});

test('growth into files of the other task has a way on for one task and never sends both to each other', async t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    enter(repoRoot, 'T-103', ['src/second.ts']);
    completeStartup(repoRoot, 'T-103');
    edit(repoRoot, 'src/second.ts', 'own work');
    edit(repoRoot, 'src/owner.ts', 'foreign work');
    const classify = await navigate(repoRoot, 'T-103');
    assert.equal(classify.next_gate, 'classify-change', classify.reason);
    const widened = classify.commands[0].command.replace(' --repo-root', ' --changed-file "src/owner.ts" --repo-root');
    const classified = await runPrinted(repoRoot, widened);
    assert.equal(classified.exitCode, 0, classified.errors.join('\n'));
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-103'), [{ taskId: 'T-101', files: ['src/owner.ts'] }]);
    assert.throws(() => assertSingleActiveImplementationOwner(repoRoot, 'T-103', 'compile gate'),
        /compile gate refused for T-103: Task scope overlaps unfinished task T-101: src\/owner\.ts\..*next-step "T-103"/u);
    const answer = await navigate(repoRoot, 'T-103');
    assert.equal(answer.status, 'READY');
    assert.match(answer.commands[0].command, /next-step "T-101"/u);
    assert.deepEqual(findCurrentFileConflicts(repoRoot, 'T-101'), [], 'the holder goes on');
    assert.equal(findTaskToContinueFirst(repoRoot, 'T-103', findCurrentFileConflicts(repoRoot, 'T-103')), 'T-101');
    // The second way on: the file stays with its holder.
    assert.equal(answer.commands.length, 2, 'no approval lets two tasks share a planned file, so none is offered');
    assert.equal(answer.commands[1].label, 'Enter task mode again with only the planned files');
    const narrowed = await runPrinted(repoRoot, answer.commands[1].command);
    assert.equal(narrowed.exitCode, 0, narrowed.errors.join('\n'));
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
    assert.notEqual((await navigate(repoRoot, 'T-103')).next_gate, 'enter-task-mode');

    const taken = { repoRoot, taskId: 'T-103', taskSummary: 'Change the T-103 source file', plannedChangedFiles: ['src/second.ts', 'src/owner.ts'] };
    assert.throws(() => runEnterTaskMode(taken), /overlaps unfinished task T-101: src\/owner\.ts\. Continue with T-101 first/u);
});

test('a forged or edited record grants nothing', async t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    enter(repoRoot, 'T-103', ['src/second.ts']);
    const modePath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-103-task-mode.json');
    const mode = fs.readFileSync(modePath, 'utf8');
    fs.writeFileSync(modePath, JSON.stringify({ ...JSON.parse(mode), task_summary: 'Another summary of the task' }));
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), ['T-101'], 'the record belongs to one artifact');
    fs.writeFileSync(modePath, mode);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);

    const timeline = timelinePath(repoRoot, 'T-103');
    const history = fs.readFileSync(timeline, 'utf8');
    fs.writeFileSync(timeline, history.replace('"operator_confirmed":false', '"operator_confirmed":true'));
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), ['T-101'], 'an edited history is not trusted');
    fs.writeFileSync(timeline, history);

    // The record itself is no permission: a true one does not help once the files meet.
    fs.rmSync(path.join(repoRoot, 'src/second.ts'));
    fs.linkSync(path.join(repoRoot, 'src/owner.ts'), path.join(repoRoot, 'src/second.ts'));
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), ['T-101']);
});

test('an unreadable entry of the other task counts as unknown scope and stops nobody with separate files', t => {
    const repoRoot = createRepo(t, ['src/owner.ts']);
    edit(repoRoot, 'src/extra.ts', 'changed by somebody');
    fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-task-mode.json'), '{damaged');
    assert.deepEqual(findRequestedFileConflicts(repoRoot, 'T-103', ['src/extra.ts']), [{ taskId: 'T-101', files: ['src/extra.ts'] }]);
    fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-101-preflight.json'),
        JSON.stringify({ changed_files: ['../outside.ts', 'src/extra.ts'] }));
    enter(repoRoot, 'T-103', ['src/second.ts']);
    const record = readEntries(repoRoot, 'T-103')[0].unfinished_tasks_alongside;
    assert.deepEqual([record?.unfinished_tasks, record?.unknown_scope], [{ 'T-101': null }, ['T-101']]);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(repoRoot, 'T-103'), []);
});
