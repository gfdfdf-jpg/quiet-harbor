import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseCanonicalActiveTaskQueue } from '../../../../src/core/task-md-table';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { fileSha256 } from '../../../../src/gates/shared/helpers';
import { readCompileReadiness } from '../../../../src/gates/next-step/next-step-compile-readiness';
import { readPreflightWorkspaceReadiness } from '../../../../src/gates/next-step/next-step-preflight-workspace-readiness';
import { assertReviewTreeStateFresh, buildReviewTreeState } from '../../../../src/gates/review/review-tree-state';
import { hasNonTestCoherentRecoveryChange } from '../../../../src/gates/test-first/expected-red-scope';
import { buildAcceptedContentBlocker } from '../../../../src/gates/task-audit/task-audit-summary-drift';
import { removeManagedTestTempDirectory } from '../../cli/commands/gate-test-temp-manager';
import {
    createTempRepo, initializeGitRepo, seedTaskQueue, seedInitAnswers, runEnterTaskMode, getReviewsRoot, getOrchestratorRoot
} from '../../cli/commands/gates/completion/gates-completion-fixtures';
import { readTaskWorkspaceSnapshot } from '../../../../src/gates/workspace/task-workspace-scope';
import { createWorkspaceSnapshotRequest } from '../../../../src/gates/workspace/workspace-snapshot-cache';
import { assessTaskQualityChecklistEvidence } from '../../../../src/reports/report-data/task-quality-checklist-evidence';
import {
    writeStagedPreflight, seedStagedCompilePass, seedCompilePass, writeGitAutoPreflight, seedGitAutoCompilePass
} from '../next-step/next-step-doc-impact-fixtures';
import {
    getWorkspaceSnapshot, writePreflight, writeEvent, buildTaskAuditSummary, synchronizeFinalCloseoutArtifacts
} from '../task-audit/task-audit-summary-fixtures';

const taskId = 'T-901-own', neighbour = 'T-902-other';
const own = 'tests/app.test.ts', other = 'src/other.ts', extra = 'src/extra.ts';

function workspace(t: TestContext, active = true) {
    const root = createTempRepo();
    t.after(() => removeManagedTestTempDirectory(root));
    const file = (name: string) => path.join(root, name);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    fs.appendFileSync(file('.gitignore'), '\nTASK.md\ngarda-agent-orchestrator/\n');
    fs.mkdirSync(file('tests'), { recursive: true });
    fs.writeFileSync(file(own), '// test\n');
    fs.writeFileSync(file(other), '// other\n');
    initializeGitRepo(root);
    seedTaskQueue(root, taskId);
    seedInitAnswers(root);
    const queue = fs.readFileSync(file('TASK.md'), 'utf8');
    const row = parseCanonicalActiveTaskQueue(queue).rows[0].rawLine;
    fs.writeFileSync(file('TASK.md'), queue.replace(row,
        row + '\n| ' + neighbour + ' | TODO | P2 | test | Other changes | unassigned | 2026-10-06 | default | Separate work. |'));
    if (active) runEnterTaskMode({ repoRoot: root, taskId, taskSummary: 'Add a unit test', plannedChangedFiles: [own] });
    runEnterTaskMode({ repoRoot: root, taskId: neighbour, taskSummary: 'Independent changes', plannedChangedFiles: [other, extra] });
    fs.appendFileSync(file(own), '// updated\n');
    return { root, file, git, reviews: getReviewsRoot(root), events: path.join(getOrchestratorRoot(root), 'runtime/task-events') };
}

test('a late peer document stays out of automatic refresh only with current bound documentation evidence', t => {
    const { root, file, reviews } = workspace(t);
    const doc = 'README.md', code = 'src/unclaimed.ts';
    const bundle = getOrchestratorRoot(root);
    const output = path.join(reviews, neighbour + '-preflight.json');
    fs.writeFileSync(output, JSON.stringify({ task_id: neighbour, changed_files: [other], authorized_files: [other] }));
    const digest = fileSha256(output);
    appendTaskEvent(bundle, neighbour, 'PREFLIGHT_CLASSIFIED', 'INFO', 'Classified.', { output_path: output, output_sha256: digest });
    fs.writeFileSync(file(doc), 'New documentation\n');
    fs.writeFileSync(file(code), '// still unclaimed\n');
    const changed = () => readTaskWorkspaceSnapshot(root, taskId, 'git_auto', true, [own]).changed_files;
    const impact = (hash: string | null) => appendTaskEvent(bundle, neighbour, 'DOC_IMPACT_ASSESSED', 'PASS', 'Updated.', {
        decision: 'DOCS_UPDATED', preflight_hash_sha256: hash, docs_updated: [doc, code]
    });
    impact('0'.repeat(64));
    assert.ok(changed().includes(doc));
    impact(digest);
    assert.ok(!changed().includes(doc));
    assert.ok(changed().includes(code));
    assert.ok(readTaskWorkspaceSnapshot(root, taskId, 'git_auto', true, [own, doc]).changed_files.includes(doc));
    appendTaskEvent(bundle, neighbour, 'PREFLIGHT_CLASSIFIED', 'INFO', 'Refreshed.', { output_path: output, output_sha256: digest });
    assert.ok(changed().includes(doc));
});

test('automatic task scope uses the git snapshot already frozen by the same request', t => {
    const { root, file } = workspace(t);
    const request = createWorkspaceSnapshotRequest(root);
    const before = request.read('git_auto', true, []);
    fs.appendFileSync(file(own), '// new edit\n');
    const read = (reader = request) => readTaskWorkspaceSnapshot(root, taskId, 'git_auto', true, [own], reader);
    assert.equal(read().scope_content_sha256, before.scope_content_sha256);
    assert.notEqual(read(createWorkspaceSnapshotRequest(root)).scope_content_sha256, before.scope_content_sha256);
});

test('a concurrent staged change does not prevent an ordinary docs-only update in automatic scope', t => {
    const { root, git, file, reviews, events } = workspace(t);
    const preflightPath = writeGitAutoPreflight(root, taskId, {});
    seedGitAutoCompilePass(root, taskId);
    const check = (expected: boolean) => {
        const result = readCompileReadiness(root, reviews, events, taskId, preflightPath);
        assert.equal(result.ready, expected, result.reason);
    };
    fs.appendFileSync(file('README.md'), 'Updated documentation\n');
    check(true);
    fs.appendFileSync(file(other), '// neighbour\n');
    git('add', other);
    check(true);
    fs.appendFileSync(file(own), '// new edit\n');
    check(false);
});

test('a concurrent staged edit keeps classification, compile and review current only for separate files', t => {
    const { root, git, file, reviews, events } = workspace(t);
    git('add', own);
    const preflightPath = writeStagedPreflight(root, taskId, {});
    seedStagedCompilePass(root, taskId);
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    const tree = buildReviewTreeState({ repoRoot: root, detectionSource: 'git_staged_only',
        includeUntracked: false, changedFiles: [own], metrics: preflight.metrics });
    const review = () => assertReviewTreeStateFresh({ repoRoot: root, contextPath: preflightPath,
        gateName: 'TEST', reviewContext: { task_id: taskId, review_type: 'TEST', tree_state: tree } });
    const check = (expected: boolean) => {
        assert.equal(readPreflightWorkspaceReadiness(root, preflight).ready, expected, 'preflight');
        assert.equal(readCompileReadiness(root, reviews, events, taskId, preflightPath).ready, expected, 'compile');
        if (expected) review();
        else assert.throws(review, /stale|changed/iu);
    };
    check(true);
    fs.appendFileSync(file(other), '// neighbour\n');
    git('add', other);
    check(true);
    fs.writeFileSync(file('unknown.ts'), '// unclaimed\n');
    git('add', 'unknown.ts');
    check(false);
    git('restore', '--staged', '--', 'unknown.ts');
    fs.appendFileSync(file(own), '// new edit\n');
    git('add', own);
    check(false);
    assert.ok(git('diff', '--cached', '--name-only').includes(other));
});

test('task snapshots share the Git read without hiding an unknown change or a cross-task rename', t => {
    const { root, file, git } = workspace(t);
    fs.appendFileSync(file(other), '// neighbour\n');
    git('add', other, own);
    const request = createWorkspaceSnapshotRequest(root);
    for (const source of ['git_auto', 'git_staged_only']) {
        const read = (id: string, files: string[]) => readTaskWorkspaceSnapshot(root, id, source, true, files, request);
        assert.deepEqual(read(taskId, [own]).changed_files, [own]);
        assert.deepEqual(read(neighbour, [other]).changed_files, [other]);
        assert.deepEqual(read(taskId, [own, other]).changed_files, [other, own]);
        assert.deepEqual(request.read(source, true, [own]).changed_files, [other, own]);
    }
    git('restore', '--staged', '--worktree', '--', own);
    git('mv', own, extra);
    const moved = readTaskWorkspaceSnapshot(root, taskId, 'git_staged_only', false, [own]);
    assert.ok(moved.changed_files.includes(extra), 'the new name must remain visible when the old path belongs to this task');
});

test('a concurrent change cannot start implementation during test-first recovery', t => {
    const { root, file } = workspace(t);
    const preflight = { task_id: taskId, changed_files: [own], detection_source: 'explicit_changed_files' };
    const started = () => hasNonTestCoherentRecoveryChange(preflight, root);
    assert.equal(started(), false);
    fs.appendFileSync(file(other), '// neighbour\n');
    fs.writeFileSync(file(extra), '// neighbour\n');
    assert.equal(started(), false);
    fs.appendFileSync(file('src/app.ts'), '// implementation\n');
    assert.equal(started(), true);
});

test('the checklist measures the task beside changes owned by another task', t => {
    const { root, file, reviews } = workspace(t);
    const preflightPath = path.join(reviews, taskId + '-preflight.json');
    const snapshot = getWorkspaceSnapshot(root, 'explicit_changed_files', true, [own]);
    writePreflight(reviews, taskId, { task_id: taskId, detection_source: snapshot.detection_source,
        changed_files: [own], metrics: snapshot, required_reviews: {} });
    seedCompilePass(root, taskId);
    const checklist = JSON.parse(fs.readFileSync(path.join(reviews, taskId + '-quality-checklist.json'), 'utf8'));
    const status = () => assessTaskQualityChecklistEvidence(checklist, taskId, root, preflightPath,
        createWorkspaceSnapshotRequest(root));
    assert.equal(status().evidenceStatus, 'current', JSON.stringify(status()));
    fs.appendFileSync(file(other), '// neighbour\n');
    assert.equal(status().evidenceStatus, 'current');
    fs.appendFileSync(file(own), '// new change\n');
    assert.equal(status().evidenceStatus, 'stale');
});

for (const includeUntracked of [false, true]) {
    test('a staged closeout stays valid beside another task, includeUntracked=' + includeUntracked, t => {
        const { root, file, git, reviews, events } = workspace(t, false);
        git('add', own);
        const source = includeUntracked ? 'git_staged_plus_untracked' : 'git_staged_only';
        const snapshot = getWorkspaceSnapshot(root, source, includeUntracked, []);
        const preflight = { task_id: taskId, detection_source: source, include_untracked: includeUntracked, use_staged: true,
            changed_files: snapshot.changed_files, metrics: snapshot, required_reviews: {} };
        writeEvent(events, taskId, { timestamp_utc: new Date().toISOString(), task_id: taskId,
            event_type: 'COMPLETION_GATE_PASSED', outcome: 'PASS', actor: 'gate', message: 'Completion gate passed.' });
        writePreflight(reviews, taskId, preflight);
        synchronizeFinalCloseoutArtifacts(buildTaskAuditSummary({ repoRoot: root, taskId, eventsRoot: events, reviewsRoot: reviews }));
        const blocker = () => buildAcceptedContentBlocker(root, [own], [own], preflight,
            path.join(reviews, taskId + '-final-closeout.json'));
        assert.equal(blocker(), null);
        fs.appendFileSync(file(other), '// neighbour\n');
        git('add', other);
        fs.writeFileSync(file(extra), '// neighbour\n');
        assert.equal(blocker(), null);
        fs.appendFileSync(file(own), '// changed after acceptance\n');
        git('add', own);
        assert.ok(blocker());
    });
}
