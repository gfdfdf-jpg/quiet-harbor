import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TASK_ARCHIVE_FILENAME } from '../../../../src/core/orchestration-constants';
import { hasPossibleWorkspaceOwner } from '../../../../src/gates/next-step/next-step-workspace-wait';
import { initGitRepo, runGitFixtureCommand } from '../git-fixtures';
import {
    ALL_REVIEW_FLAGS, appendEvent, buildDefaultWorkflowConfig, formatNextStepText, fs, makeTempRepo,
    path, resolveNextStep, reviewsRoot, seedSplitRequiredLatchEvidence, seedStartedTask, sha256Text, writeJson, writePreflight
} from './next-step-review-cycle-fixtures';

const TASK_ID = 'T-810';
const peer = 'T-820';
const own = 'src/app.ts';
const other = 'src/separate.ts';

test('only independent active, finished or archived owners require a preliminary split or restore inventory', () => {
    const repoRoot = makeTempRepo();
    const row = (taskId: string, status: string) => ({ taskId, status, area: null, title: null, profile: null, notes: null });
    const taskEntries = new Map([[TASK_ID, row(TASK_ID, 'IN_PROGRESS')], [peer, row(peer, 'TODO')]]);
    const task = { repoRoot, taskId: TASK_ID, taskEntries };
    assert.equal(hasPossibleWorkspaceOwner(task), false);
    for (const status of ['IN_PROGRESS', 'IN_REVIEW', 'DONE']) {
        taskEntries.set(peer, row(peer, status));
        assert.equal(hasPossibleWorkspaceOwner(task), true, status);
    }
    assert.equal(hasPossibleWorkspaceOwner(task, [peer]), false, 'a completed repair child cannot be a competing owner');
    fs.writeFileSync(path.join(repoRoot, TASK_ARCHIVE_FILENAME), '# Archived work\n');
    assert.equal(hasPossibleWorkspaceOwner(task, [peer]), true);
});

function prepare() {
    const repoRoot = makeTempRepo();
    const file = (name: string) => path.join(repoRoot, name);
    const config = buildDefaultWorkflowConfig();
    config.full_suite_validation.enabled = false;
    config.review_cycle_guard.max_failed_non_test_reviews = 1;
    config.review_cycle_guard.auto_split_enabled = true;
    writeJson(file('garda-agent-orchestrator/live/config/workflow-config.json'), config);
    fs.appendFileSync(file('TASK.md'), '| ' + TASK_ID + ' | TODO | P2 | app | Parent work | fixture | 2026-10-30 | balanced | Parent work. |\n'
        + '| ' + peer + ' | TODO | P2 | app | Other work | fixture | 2026-10-30 | balanced | Separate work. |\n');
    seedStartedTask(repoRoot, TASK_ID, undefined, [own]);
    seedStartedTask(repoRoot, peer, undefined, [other]);
    initGitRepo(repoRoot);
    fs.appendFileSync(file(own), '// parent\n');
    writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
    for (const n of [1, 2]) {
        appendEvent(repoRoot, TASK_ID, 'REVIEW_RECORDED', 'FAIL', {
            review_type: 'code', reviewer_identity: 'agent:fixture-' + n,
            review_context_sha256: sha256Text('fixture-' + n), summary: 'code failure'
        });
    }
    fs.writeFileSync(file(other), 'export const separate = true;\n');
    const git = (...args: string[]) => runGitFixtureCommand(repoRoot, args).stdout;
    return { repoRoot, file, git };
}

test('split waits name both owners and warn against polling if both tasks need to split', () => {
    const { repoRoot } = prepare();
    writePreflight(repoRoot, peer, { ...ALL_REVIEW_FLAGS, code: true }, { changedFiles: [other] });
    for (const n of [1, 2]) {
        appendEvent(repoRoot, peer, 'REVIEW_RECORDED', 'FAIL', {
            review_type: 'code', reviewer_identity: 'agent:peer-' + n,
            review_context_sha256: sha256Text('peer-' + n), summary: 'code failure'
        });
    }
    for (const [taskId, owner] of [[TASK_ID, peer], [peer, TASK_ID]]) {
        const wait = resolveNextStep({ repoRoot, taskId });
        assert.equal(wait.next_gate, 'await-split-workspace', formatNextStepText(wait));
        assert.ok(wait.reason.includes(owner));
        assert.match(wait.reason, /do not poll/iu);
    }
});

test('split keeps the capture diagnostic for unknown work alongside a known peer', () => {
    const { repoRoot, file } = prepare();
    fs.writeFileSync(file('unclaimed.txt'), 'unknown\n');
    const next = resolveNextStep({ repoRoot, taskId: TASK_ID });
    assert.notEqual(next.next_gate, 'await-split-workspace');
    assert.equal(fs.readFileSync(file('unclaimed.txt'), 'utf8'), 'unknown\n');
    assert.match(fs.readFileSync(file(own), 'utf8'), /parent/u);
});

test('split waits for a separate task when a latched parent still needs a first capture', () => {
    const { repoRoot, file } = prepare();
    const queue = fs.readFileSync(file('TASK.md'), 'utf8');
    const lineForTask = queue.split(/\r?\n/u).find(line => line.startsWith('| ' + TASK_ID + ' |'))!;
    fs.writeFileSync(file('TASK.md'), queue.replace(
        lineForTask,
        '| ' + TASK_ID + ' | SPLIT_REQUIRED | P1 | app | Parent split | fixture | 2026-10-30 | balanced | Child tasks: `' + TASK_ID + '-1` and `' + TASK_ID + '-2`. |'
    ) + [1, 2].map(n => '| ' + TASK_ID + '-' + n + ' | TODO | P2 | app | ' + (n === 1 ? 'Implement parser' : 'Validate inputs') + ' | fixture | 2026-10-30 | balanced | Part ' + n + '. |\n').join(''));
    seedSplitRequiredLatchEvidence(repoRoot, TASK_ID);
    const wait = resolveNextStep({ repoRoot, taskId: TASK_ID });
    assert.equal(wait.next_gate, 'await-split-workspace', formatNextStepText(wait));
    assert.match(fs.readFileSync(file(own), 'utf8'), /parent/u);
    fs.unlinkSync(file(other));
    assert.equal(resolveNextStep({ repoRoot, taskId: TASK_ID }).next_gate, 'child-task');
});

for (const staged of [false, true]) {
    test('split waits for a separate active task without publishing a latch, staged=' + staged, () => {
        const { repoRoot, file, git } = prepare();
        if (staged) git('add', other);
        const queue = fs.readFileSync(file('TASK.md'), 'utf8');
        const status = git('status', '--porcelain');
        const next = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
        const wait = next();
        assert.equal(wait.next_gate, 'await-split-workspace', formatNextStepText(wait));
        assert.equal(wait.status, 'READY');
        assert.equal(wait.commands.length, 0);
        assert.ok(wait.reason.includes(peer) && wait.reason.includes(other));
        assert.equal(next().next_gate, wait.next_gate);
        assert.equal(fs.readFileSync(file('TASK.md'), 'utf8'), queue);
        assert.equal(git('status', '--porcelain'), status);
        assert.match(fs.readFileSync(file(own), 'utf8'), /parent/u);
        assert.equal(fs.readFileSync(file(other), 'utf8'), 'export const separate = true;\n');
        assert.ok(!fs.readdirSync(reviewsRoot(repoRoot)).some(name => /split-required|auto-split-prompt/u.test(name)));
        if (staged) git('commit', '-m', 'test: finish separate work');
        else fs.unlinkSync(file(other));
        const resumed = next();
        assert.equal(resumed.status, 'SPLIT_REQUIRED', formatNextStepText(resumed));
        assert.equal(git('status', '--short', '--', own), '');
    });
}
