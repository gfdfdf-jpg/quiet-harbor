import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { InvocationGitObservationError } from '../../../../src/core/invocation-git-observation';
import { readTaskQueueEntries } from '../../../../src/core/task-queue-read';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { fileSha256 } from '../../../../src/gate-runtime/hash';
import { buildNoOpArtifact } from '../../../../src/gates/task-mode/no-op';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import type { NextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';
import { resolveUnfinishedTasksRoute } from '../../../../src/gates/next-step/next-step-unfinished-tasks';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode/task-mode';
import { findRequestedFileConflicts, findTaskToContinueFirst, findUnapprovedActiveImplementationOwners } from '../../../../src/gates/workspace/active-implementation-ownership';
import { readCurrentRun } from '../../../../src/gates/workspace/task-file-claims';
import { orderFileWaits, readFileWait } from '../../../../src/gates/workspace/task-file-wait';
import { runEnterTaskMode } from '../../cli/commands/gate-test-seed-helpers';
import { completeStartup, createRepo, edit, enter, navigate, runPrinted, writeQueue } from './unfinished-tasks-fixtures';

const a = 'T-101', b = 'T-103';
const own = 'src/owner.ts', other = 'src/second.ts', extra = 'src/extra.ts';
const edge = (taskId: string) => ({ taskId, files: [own] });

function request(root: string, taskId: string, plannedChangedFiles: string[]) {
    return () => runEnterTaskMode({ repoRoot: root, taskId, taskSummary: 'Coordinate the file change',
        plannedChangedFiles, upgradeExistingTaskMode: true });
}

test('a concurrent publication retries only the read plan, never a permanent failure', t => {
    const repoRoot = createRepo(t, [own]);
    const api = require('../../../../src/gates/next-step/next-step-invocation') as typeof import('../../../../src/gates/next-step/next-step-invocation');
    const read = api.inspectInReadSnapshots;
    const run = () => resolveNextStep({ repoRoot, taskId: a });
    const first = run();
    try {
        let gitReads = 0;
        api.inspectInReadSnapshots = (...args) => ++gitReads === 1
            ? { rejected: { kind: 'git', error: new InvocationGitObservationError('changed-result', 'changed') } }
            : read(...args);
        assert.equal(run().next_gate, first.next_gate);
        assert.equal(gitReads, 2);
        for (const message of ['Review artifact read snapshot was invalidated by a concurrent review publication.',
            'Task timeline snapshot changed while reading: peer.jsonl', 'Task timeline snapshot is unavailable: peer.jsonl']) {
            let calls = 0;
            api.inspectInReadSnapshots = (...args) => {
                if (++calls === 1) throw new Error(message);
                return read(...args);
            };
            assert.equal(run().next_gate, first.next_gate);
            assert.equal(calls, 2);
            calls = 0;
            api.inspectInReadSnapshots = () => { calls++; throw new Error(message); };
            if (message.startsWith('Task timeline snapshot is unavailable:')) assert.throws(run, { message });
            else {
                const pause = run();
                assert.equal(pause.next_gate, 'git-observation');
                assert.equal(pause.retryable, true);
                assert.ok(pause.reason.includes(message));
                assert.equal(pause.commands.length, 1);
                assert.match(pause.commands[0].command, /next-step/u);
            }
            assert.equal(calls, 3);
        }
        let attempts = 0;
        api.inspectInReadSnapshots = () => { attempts++; throw new Error('Invalid review evidence'); };
        assert.throws(run, /Invalid review evidence/u);
        assert.equal(attempts, 1);
    } finally { api.inspectInReadSnapshots = read; }
});

test('an unwritten document stays reserved across re-entry only within its owning attempt', t => {
    const root = createRepo(t, undefined);
    const bundle = path.join(root, 'garda-agent-orchestrator');
    const entry = readCurrentRun(root, a).entry!;
    const sha = (entry.details as { artifact_sha256: string }).artifact_sha256;
    appendTaskEvent(bundle, a, 'SUPPORTING_DOCS_RESERVED', 'PASS', 'Reserve', {
        task_mode_sha256: sha, planned_changed_files: ['guide.md']
    }, { actor: 'gate' });
    const check = () => readCurrentRun(root, a).reservedPlan?.has('guide.md') ?? false;
    assert.equal(check(), true);
    enter(root, b, [other]);
    assert.deepEqual(findUnapprovedActiveImplementationOwners(root, a), [b], 'a guide alone cannot replace a code scope');
    appendTaskEvent(bundle, a, 'TASK_MODE_ENTERED', 'PASS', 'Replay', entry.details);
    assert.equal(check(), true);
    appendTaskEvent(bundle, a, 'TASK_RESET', 'PASS', 'Reset', {});
    appendTaskEvent(bundle, a, 'TASK_MODE_ENTERED', 'PASS', 'New attempt', entry.details);
    assert.equal(check(), false);
});

test('recorded audit waits for the writer without inventing scope and retains its own evidence', async t => {
    const root = createRepo(t, undefined);
    const bundle = path.join(root, 'garda-agent-orchestrator');
    const preflightPath = path.join(bundle, 'runtime/reviews', a + '-preflight.json');
    fs.writeFileSync(preflightPath, JSON.stringify({ code_changed: false, task_id: a }));
    appendTaskEvent(bundle, a, 'PREFLIGHT_CLASSIFIED', 'PASS', 'No changes.', { code_changed: false });
    const file = path.join(bundle, 'runtime/reviews', a + '-no-op.json');
    const audit = buildNoOpArtifact({ taskId: a, classification: 'AUDIT_ONLY', reason: 'Existing behavior verified.',
        preflightPath, preflightSha256: fileSha256(preflightPath) });
    fs.writeFileSync(file, JSON.stringify(audit));
    appendTaskEvent(bundle, a, 'NO_OP_RECORDED', 'INFO', audit.reason, { artifact_path: file.replace(/\\/gu, '/'),
        artifact_sha256: fileSha256(file), classification: audit.classification, reason: audit.reason,
        preflight_path: audit.preflight_path, preflight_sha256: audit.preflight_sha256 });
    enter(root, b, [other]);
    edit(root, other, 'changed');
    const before = fileSha256(file);
    const next = await navigate(root, a);
    assert.match(next.reason, /Keep|Pause/u);
    assert.match(next.commands[0].command, /next-step "T-103"/u);
    assert.doesNotMatch(JSON.stringify(next.commands), /upgrade-existing|task-owned-file|reset-task/u);
    assert.equal(fileSha256(file), before);
    const protectedFile = path.join(bundle, 'live/docs/agent-rules/70-security.md');
    fs.mkdirSync(path.dirname(protectedFile), { recursive: true });
    fs.appendFileSync(protectedFile, '\nChanged after the audit.\n');
    const changed = await navigate(root, a);
    assert.match(changed.title, /Enter task mode again/u);
    assert.doesNotMatch(changed.reason, /Pause T-101/u);
    assert.equal(fileSha256(file), before);
});

test('dependency, priority, progress and entry time break cycles consistently even from a third task', async t => {
    const root = createRepo(t, [own]);
    enter(root, b, [other]);
    const entries = readTaskQueueEntries(root);
    const order = (start: string) => orderFileWaits(root, start, [edge(start === a ? b : a)], entries,
        id => [edge(id === a ? b : a)]);
    assert.equal(order(b).first, a);
    completeStartup(root, b);
    edit(root, other, 'own');
    const next = await navigate(root, b);
    assert.equal(next.next_gate, 'classify-change');
    assert.equal((await runPrinted(root, next.commands[0].command)).exitCode, 0);
    assert.equal(order(a).first, b);
    entries.get(a)!.priority = 'P1';
    assert.equal(order(b).first, a);
    entries.get(a)!.notes = 'Depends on: T-103;';
    for (const id of [a, b, 'T-104']) assert.equal(order(id).first, b);
    assert.deepEqual(order('T-104').cycle, [a, b]);
    const branch = orderFileWaits(root, a, [edge(b), edge('T-104')], entries, id => id === b ? [edge(a)] : []);
    assert.equal(branch.first, 'T-104');
    assert.deepEqual(branch.cycle, []);
    const ready = orderFileWaits(root, 'T-104', [edge(a), edge(b)], entries, () => []);
    assert.equal(ready.first, b);
});

test('a third owner able to finish prevents either side of a partial cycle from releasing a file', async t => {
    const root = createRepo(t, [own, extra]);
    enter(root, b, [other]);
    writeQueue(root, { [a]: 'IN_PROGRESS', [b]: 'IN_PROGRESS', 'T-104': 'TODO' });
    const third = 'src/deleted.ts';
    enter(root, 'T-104', [third]);
    assert.throws(request(root, b, [other, extra]), /Continue with T-101 first/u);
    assert.throws(request(root, a, [own, extra, other, third]), /Continue with T-104 first/u);
    for (const id of [a, b]) {
        const notice = (await navigate(root, id)).warnings?.join(' ') ?? '';
        assert.match(notice, /Continue with T-104 first/u);
        assert.doesNotMatch(notice, /--upgrade-existing-task-mode|Priority:/u);
    }
});

test('independent holders continue in parallel and a successful build retires the unanswered request', async t => {
    const root = createRepo(t, [own]);
    enter(root, b, [other]);
    writeQueue(root, { [a]: 'IN_PROGRESS', [b]: 'IN_PROGRESS', 'T-104': 'TODO' });
    enter(root, 'T-104', [extra]);
    assert.throws(request(root, a, [own, extra, other]), /Continue with T-103 first/u);
    for (const id of [b, 'T-104']) {
        const notice = (await navigate(root, id)).warnings?.join(' ') ?? '';
        assert.ok(notice.includes(`Continue with ${id} first`), notice);
    }
    const bundle = path.join(root, 'garda-agent-orchestrator');
    appendTaskEvent(bundle, a, 'COMPILE_GATE_FAILED', 'FAIL', 'Build failed.', {});
    assert.equal(readFileWait(root, a, readTaskQueueEntries(root)).length, 2);
    appendTaskEvent(bundle, a, 'COMPILE_GATE_PASSED', 'PASS', 'Built without the requested files.', {});
    assert.deepEqual(readFileWait(root, a, readTaskQueueEntries(root)), []);
    assert.throws(request(root, b, [other, own]), /Continue with T-101 first/u);
});

test('a waiting owner follows its own chain even if a different owner can finish first', async t => {
    const root = createRepo(t, [own]);
    enter(root, b, [other]);
    writeQueue(root, { [a]: 'IN_PROGRESS', [b]: 'IN_PROGRESS', 'T-104': 'TODO', 'T-105': 'TODO' });
    enter(root, 'T-104', [extra]);
    enter(root, 'T-105', ['src/deleted.ts']);
    assert.throws(request(root, b, [other, 'src/deleted.ts']), /Continue with T-105 first/u);
    assert.throws(request(root, a, [own, other, extra]), /Continue with T-104 first/u);
    const notice = (await navigate(root, b)).warnings?.join(' ') ?? '';
    assert.match(notice, /Continue with T-105 first/u);
    assert.doesNotMatch(notice, /T-104|release the unchanged/u);
});

test('a cycle keeps the explicit shared-work route for unplanned files without a self-referencing next-step', t => {
    const root = createRepo(t, undefined);
    edit(root, own, 'first task has begun work without a plan');
    enter(root, b, [other]);
    edit(root, extra, 'new shared file');
    assert.throws(request(root, a, [own, other]), /Continue with T-103 first/u);
    const context = { repoRoot: root, taskId: b, taskMode: {}, cliPrefix: 'garda' } as NextStepResolutionContext;
    const route = resolveUnfinishedTasksRoute(context, {
        owners: [a], entry: { files: [other], completeScope: false }, conflicts: [{ taskId: a, files: [extra] }],
        sharedEntryFiles: [other, extra], canKeepPlannedFiles: false, protectedWork: false
    }, readTaskQueueEntries(root), () => 'explicit shared work')!;
    assert.match(route.reason, /wait for each other/u);
    assert.deepEqual(route.commands.map(c => c.command), ['explicit shared work']);
});

test('refused reciprocal requests show one priority, owner releases a clean path and the waiting agent retries', async t => {
    const root = createRepo(t, [own]);
    enter(root, b, [other, extra]);
    edit(root, own, 'requester work');
    edit(root, other, 'holder work');
    assert.throws(request(root, a, [own, extra]), /Continue with T-103 first/u);
    completeStartup(root, a);
    assert.deepEqual(readFileWait(root, a, readTaskQueueEntries(root)), [{ taskId: b, files: [extra] }]);
    assert.match((await navigate(root, a)).warnings?.join(' ') ?? '', /Pending request for src\/extra.ts.*held by T-103/u);
    const oneWay = await navigate(root, b);
    assert.match(oneWay.warnings?.join(' ') ?? '', /Continue with T-103 first/u);
    assert.doesNotMatch(oneWay.warnings?.join(' ') ?? '', /--upgrade-existing-task-mode/u);
    assert.throws(request(root, b, [other, extra, own]), /wait for each other.*Priority: T-101.*pause T-103/iu);
    assert.equal(findTaskToContinueFirst(root, b, [{ taskId: a, files: [own] }]), null);
    assert.deepEqual(getTaskModeEvidence(root, b).planned_changed_files, [extra, other]);
    const priority = (await navigate(root, a)).warnings?.join(' ') ?? '';
    assert.match(priority, /Priority: T-101.*continue your next step now/u);
    assert.doesNotMatch(priority, /until the coordinator arranges|--upgrade-existing-task-mode/u);
    const holder = await navigate(root, b);
    const notice = holder.warnings?.find(s => s.includes('release the unchanged'));
    assert.ok(notice, JSON.stringify(holder.warnings));
    assert.match(notice, /Priority: T-101/u);
    const command = notice.split('\n').at(-1)!;
    assert.doesNotMatch(command, /--operator-confirmed|extra\.ts|allow-active-task/u);
    assert.match(command, /--upgrade-existing-task-mode/u);
    const result = await runPrinted(root, command);
    assert.equal(result.exitCode, 0, result.errors.join('\n'));
    assert.deepEqual(getTaskModeEvidence(root, b).planned_changed_files, [other]);
    assert.deepEqual(readFileWait(root, a, readTaskQueueEntries(root)), [], 'old request expires on owner re-entry');
    const archived = new Map(readTaskQueueEntries(root));
    archived.delete(b);
    assert.deepEqual(readFileWait(root, a, archived, true), [{ taskId: b, files: [extra] }]);
    assert.deepEqual(readFileWait(root, a, archived), [], 'an archived owner cannot block progress');
    assert.match((await navigate(root, a)).warnings?.join(' ') ?? '', /retry the scope expansion/u);
    assert.deepEqual(findRequestedFileConflicts(root, a, [extra]), []);
    request(root, a, [own, extra])();
    assert.deepEqual(getTaskModeEvidence(root, a).planned_changed_files, [extra, own]);
    assert.deepEqual(findRequestedFileConflicts(root, b, [extra]), [{ taskId: a, files: [extra] }]);
    assert.match(fs.readFileSync(path.join(root, own), 'utf8'), /requester work/u);
    assert.match(fs.readFileSync(path.join(root, other), 'utf8'), /holder work/u);
});

test('a late staged edit prevents the printed transfer and never changes the file, the index or the holder', async t => {
    const root = createRepo(t, [own, extra]);
    enter(root, b, [other]);
    const queue = path.join(root, 'TASK.md');
    fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace(/(T-103 \| [^|]+\| )P2/u, '$1P1'));
    assert.throws(request(root, b, [other, extra]), /Continue with T-101 first/u);
    assert.throws(request(root, a, [own, extra, other]), /Priority: T-103/u);
    const answer = await navigate(root, a);
    const command = answer.warnings?.find(w => w.includes('release the unchanged'))?.split('\n').at(-1);
    assert.ok(command, JSON.stringify(answer.warnings));
    edit(root, extra, 'new work');
    const git = (...args: string[]) => execFileSync('git', ['-C',root,...args], {encoding:'utf8'});
    git('add','--',extra);
    const index = git('ls-files','--stage');
    const file = fs.readFileSync(path.join(root, extra));
    const denied = await runPrinted(root, command);
    assert.notEqual(denied.exitCode, 0);
    assert.match(denied.errors.join('\n'), /src\/extra.ts/u);
    assert.deepEqual(getTaskModeEvidence(root, a).planned_changed_files, [extra, own]);
    assert.equal(git('ls-files','--stage'), index);
    assert.deepEqual(fs.readFileSync(path.join(root, extra)), file);
    const next = await navigate(root, a);
    assert.match(next.warnings?.join(' ') ?? '', /No automatic release/u);
    assert.doesNotMatch(next.warnings?.join(' ') ?? '', /--upgrade-existing-task-mode/u);
    writeQueue(root, { [a]: 'IN_PROGRESS', [b]: 'TODO' });
    assert.deepEqual(readFileWait(root, b, readTaskQueueEntries(root)), []);
});

test('an expansion after classification gives the owner a notice without claiming its changed path', async t => {
    const root = createRepo(t, [own,extra]);
    edit(root, extra, 'uncommitted owner');
    enter(root, b, [other]);
    completeStartup(root,b);
    edit(root, other, 'own edit');
    const classify = await navigate(root,b);
    assert.equal(classify.next_gate, 'classify-change');
    assert.equal((await runPrinted(root, classify.commands[0].command)).exitCode, 0);
    const response = await runPrinted(root, 'node bin/garda.js gate restart-coherent-cycle --task-id T-103 --planned-changed-file "src/extra.ts" --repo-root "."');
    assert.notEqual(response.exitCode, 0);
    assert.match([...response.errors,...response.logs].join(' '), /overlaps unfinished task T-101/u);
    const holder = await navigate(root,a);
    assert.match(holder.warnings?.join(' ') ?? '', /T-103 needs src\/extra.ts.*No automatic release/u);
    assert.deepEqual(getTaskModeEvidence(root,b).planned_changed_files,[other]);
});
