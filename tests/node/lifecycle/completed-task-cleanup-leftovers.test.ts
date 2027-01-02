import { runTaskAuditSummaryCommand } from '../../../src/cli/commands/gate-flows/task/task-summary-flow';
import { buildRuntimeRetentionPreview } from '../../../src/lifecycle/runtime-policy/runtime-retention-policy';
import { SQLITE_BULK_QUERY_MIN_TASK_EVENT_FILES } from '../../../src/runtime/sqlite-catalog/sqlite-query-repository';
import type { SqliteCatalogInspection } from '../../../src/runtime/sqlite-catalog/sqlite-catalog-contracts';
import { runCleanup, runTaskRuntimeBatchPurge, runTaskRuntimePurge } from '../../../src/lifecycle/cleanup/cleanup-orchestration';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, it, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import '../isolate-compile-cache';
import * as compileCachePath from '../../../src/bin/garda/node-compile-cache-path';
import { removeGateIntermediates } from '../../../src/gates/task-audit/terminal-intermediates';
import { runFinalCloseoutMaintenance } from '../../../src/gates/task-audit/task-audit-summary-closeout-sync';
import { runDailyRetentionMaintenance } from '../../../src/lifecycle/daily-retention-maintenance';
import { collectTaskScopedArtifactInventory } from '../../../src/lifecycle/cleanup/cleanup-runtime-retention';
import { appendTaskEvent, seedHealthyDoneTaskArtifacts, writeTaskQueue } from './cleanup-fixtures';

const TASK_ID = 'T-777';
// An active task whose id extends the completed one, and a DONE task without a verified ledger (a problem task).
const ACTIVE_TASK_ID = 'T-777-1';
const PROBLEM_TASK_ID = 'T-778';
const TASK_IDS = [TASK_ID, ACTIVE_TASK_ID, PROBLEM_TASK_ID];
const KIB = 1024;
const REPO_TEMPLATE_CONFIG = path.resolve('template', 'config');

beforeEach(() => {
    // Maintenance must never prune the developer's real compile cache.
    mock.method(compileCachePath, 'resolveNodeCompileCacheRoot', () => path.join(os.tmpdir(), `garda-missing-cache-${process.pid}`));
});
afterEach(() => mock.restoreAll());

/** A file of about `bytes`; a JSON record is written the way the producing gate writes it (with its task id, if any). */
function write(filePath: string, bytes: number, record?: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, record ? JSON.stringify({ ...record, payload: 'x'.repeat(bytes) }) : Buffer.alloc(bytes, 0x78));
}

/** The large intermediate outputs a real reviewed task leaves, by the names the producing gates use. */
function seedTaskIntermediateOutputs(runtimeDir: string, taskId: string, attemptId: string): void {
    const reviews = path.join(runtimeDir, 'reviews');
    const hash = 'f6148d9da879';
    const attempt = path.join(reviews, 'intermediate-attempts', attemptId);
    write(path.join(attempt, `${taskId}-intermediate-command-targeted-test-${hash}.log`), 960 * KIB);
    write(path.join(attempt, `${taskId}-intermediate-command-targeted-test-${hash}.json`), 8 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-code-remediation-baseline-${'a'.repeat(64)}.json`), 740 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-code-remediation-baseline.json`), 740 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-review-classification-${'b'.repeat(64)}.json`), 420 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-review-remediation-cycle.json`), 688 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-source-acceptance-${'c'.repeat(40)}.json`), 120 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-code-review-context.json`), 92 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-code-review-context.md`), 88 * KIB);
    write(path.join(reviews, `${taskId}-code-evidence-manifest.json`), 56 * KIB, { task_id: taskId });
    // The diff-summary cache carries no task id, only its cache key.
    write(path.join(reviews, `${taskId}-scoped-diff-summary.json`), 48 * KIB, { schema_version: 2, cache_key: 'c'.repeat(64) });
    write(path.join(reviews, `${taskId}-full-suite-output.log`), 512 * KIB);
    write(path.join(reviews, `${taskId}-full-suite-failure-evidence`, 'shard-log-01.log'), 256 * KIB);
    write(path.join(reviews, `${taskId}-full-suite-failure-evidence`, 'summary.json'), 2 * KIB, { task_id: taskId });
    // A rerun after a retained failure, its validation snapshots, declared report captures and project-validation attempts.
    write(path.join(reviews, `${taskId}-full-suite-output-${attemptId}.log`), 384 * KIB);
    write(path.join(reviews, `${taskId}-full-suite-validation.json.snapshots`, `${'e'.repeat(64)}.json`), 16 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-full-suite-reports`, attemptId, 'output.json'), 32 * KIB, { report_capture: {} });
    write(path.join(reviews, `${taskId}-full-suite-reports`, attemptId, 'junit.xml'), 24 * KIB);
    const validationAttempt = path.join(reviews, 'project-validation', taskId, attemptId);
    write(path.join(validationAttempt, 'attempt.json'), 4 * KIB, { snapshot: { task_id: taskId } });
    write(path.join(validationAttempt, 'output.json'), 128 * KIB, { stdout: '' });
    write(path.join(validationAttempt, 'sources.json'), 64 * KIB, { files: [] });
    write(path.join(validationAttempt, 'result.json'), 2 * KIB, { task_id: taskId });
    // Snapshots, signed review history, accepted claims, rejected outputs and entry failures.
    const sha = 'f'.repeat(64);
    write(path.join(reviews, `${taskId}-preflight-snapshot.json`), 48 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-review-history-state.json`), 4 * KIB, { kind: 'state' });
    write(path.join(reviews, `${taskId}-review-history-navigation.json`), 4 * KIB, { kind: 'navigation' });
    write(path.join(reviews, `${taskId}-code-accepted-claims-${sha}.json`), 3 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-test-output-correction.json`), 2 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-test-output-correction-attempt-1-${sha}.json`), 2 * KIB, { task_id: taskId });
    fs.writeFileSync(path.join(reviews, `${taskId}-test-rejected-output-${sha}.md`), '{"verdict": broken');
    write(path.join(reviews, `${taskId}-code-evidence-manifest-values`, `${sha}.txt`), 1 * KIB);
    write(path.join(reviews, `${taskId}-task-mode-entry-failure.json`), 1 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-task-mode-entry-failure-${attemptId}.json`), 1 * KIB, { task_id: taskId });
    // Kept evidence: a review receipt, the final user report and the signed navigation of the final closeout.
    write(path.join(reviews, `${taskId}-code-receipt.json`), 4 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-final-user-report.md`), 1 * KIB);
    write(path.join(reviews, `${taskId}-final-navigation.json`), 1 * KIB, { version: 'v2' });
}

/** Review scratch and the quality-checklist answers the gates tell the agent to write under runtime/tmp. */
function seedTaskScratch(runtimeDir: string, taskId: string): void {
    write(path.join(runtimeDir, 'tmp', 'reviews', taskId, 'code', 'review-output.json'), 64 * KIB);
    write(path.join(runtimeDir, 'tmp', `${taskId}-quality-checklist-answers.json`), 4 * KIB);
    write(path.join(runtimeDir, 'tmp', `${taskId}-quality-checklist-answers.json.binding.json`), 1 * KIB);
    write(path.join(runtimeDir, 'tmp', `${taskId}-quality-checklist-questions.md`), 2 * KIB);
}

/** The task a runtime path belongs to: the longest task id that a path segment names. */
function ownerOf(relative: string): string | null {
    for (const segment of relative.split('/')) {
        const owners = TASK_IDS.filter(taskId => segment === taskId || segment.startsWith(`${taskId}-`)
            || segment.startsWith(`${taskId}.`));
        if (owners.length > 0) return owners.sort((left, right) => right.length - left.length)[0];
    }
    return null;
}

/** Every file under runtime/ that names the task, with its size. */
function inventory(runtimeDir: string, taskId: string): Record<string, number> {
    const found: Record<string, number> = {};
    const walk = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const absolute = path.join(directory, entry.name);
            if (entry.isDirectory()) walk(absolute);
            else if (entry.isFile()) {
                const relative = path.relative(runtimeDir, absolute).split(path.sep).join('/');
                if (ownerOf(relative) === taskId) found[relative] = fs.statSync(absolute).size;
            }
        }
    };
    walk(runtimeDir);
    return Object.fromEntries(Object.entries(found).sort(([left], [right]) => left.localeCompare(right)));
}

function ageTree(directory: string, days: number): void {
    const past = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const absolute = path.join(directory, entry.name);
        if (entry.isDirectory()) ageTree(absolute, days);
        fs.utimesSync(absolute, past, past);
    }
}

function report(t: TestContext, label: string, files: Record<string, number>): void {
    const total = Object.values(files).reduce((sum, size) => sum + size, 0);
    t.diagnostic(`${label}: ${Object.keys(files).length} files, ${total} bytes`);
    for (const [file, size] of Object.entries(files)) t.diagnostic(`  ${size}\t${file}`);
}

// Receipts, gate receipts, final reports and the ledger: kept on purpose.
const KEPT_EVIDENCE = [
    'reviews/T-777-code-receipt.json', 'reviews/T-777-compile-gate.json', 'reviews/T-777-final-closeout.json',
    'reviews/T-777-final-closeout.md', 'reviews/T-777-final-navigation.json', 'reviews/T-777-final-user-report.md',
    'reviews/T-777-preflight.json',
    'reviews/T-777-task-mode.json', 'task-ledger/T-777.json'
];
const TASK_ATTEMPT_ID = '7ee67f57-e8dc-40f0-ac05-d57b69510cf7';

describe('lifecycle: what a completed task leaves after the closeout and the regular cleanup', () => {
    it('keeps receipts, final reports and the ledger; the healthy-DONE retention removes every intermediate output', (t) => {
        const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-completed-task-leftovers-'));
        t.after(() => fs.rmSync(targetRoot, { recursive: true, force: true }));
        const bundleRoot = path.join(targetRoot, 'garda-agent-orchestrator');
        const runtimeDir = path.join(bundleRoot, 'runtime');
        fs.mkdirSync(runtimeDir, { recursive: true });
        fs.writeFileSync(path.join(bundleRoot, 'VERSION'), '2.0.0\n');
        // The shipped retention and storage policy, as an installed workspace has them.
        fs.mkdirSync(path.join(bundleRoot, 'live', 'config'), { recursive: true });
        for (const name of ['runtime-retention.json', 'review-artifact-storage.json']) {
            fs.copyFileSync(path.join(REPO_TEMPLATE_CONFIG, name), path.join(bundleRoot, 'live', 'config', name));
        }
        writeTaskQueue(targetRoot, [
            { id: TASK_ID, status: 'DONE' }, { id: ACTIVE_TASK_ID, status: 'IN_PROGRESS' }, { id: PROBLEM_TASK_ID, status: 'DONE' }
        ]);
        seedHealthyDoneTaskArtifacts({ bundleRoot, taskId: TASK_ID, ageDays: 0 });
        seedTaskIntermediateOutputs(runtimeDir, TASK_ID, TASK_ATTEMPT_ID);
        seedTaskScratch(runtimeDir, TASK_ID);
        seedTaskIntermediateOutputs(runtimeDir, ACTIVE_TASK_ID, '0b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f');
        seedTaskIntermediateOutputs(runtimeDir, PROBLEM_TASK_ID, '9a8b7c6d-5e4f-4321-8fed-cba987654321');
        const before = inventory(runtimeDir, TASK_ID);
        const othersBefore = TASK_IDS.slice(1).map(taskId => inventory(runtimeDir, taskId));
        report(t, 'Before closeout', before);

        // 1. The automatic cleanup in the closeout flow right after DONE.
        runFinalCloseoutMaintenance({ repoRoot: targetRoot, bundleRoot, taskId: TASK_ID });
        const afterCloseout = inventory(runtimeDir, TASK_ID);
        report(t, 'After closeout maintenance', afterCloseout);
        assert.deepEqual(Object.keys(before).filter(file => !(file in afterCloseout)), [
            `reviews/T-777-code-evidence-manifest-values/${'f'.repeat(64)}.txt`, 'tmp/reviews/T-777/code/review-output.json'
        ], 'the closeout removes only the manifest values and the task review scratch; the rest waits for the retention window');

        // 2. The regular daily maintenance once the task is past the 30-day retention window.
        ageTree(runtimeDir, 45);
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const daily = runDailyRetentionMaintenance({ targetRoot, bundleRoot, now: tomorrow });
        assert.equal(daily.status, 'SUCCESS', daily.error ?? daily.skipped_reason ?? '');
        const remaining = inventory(runtimeDir, TASK_ID);
        report(t, 'After daily maintenance past the retention window', remaining);

        assert.deepEqual(Object.keys(remaining), [...KEPT_EVIDENCE].sort((left, right) => left.localeCompare(right)));
        const preserved = () => KEPT_EVIDENCE.map(file => fs.readFileSync(path.join(runtimeDir, file), 'utf8'));
        const original = preserved();
        runTaskAuditSummaryCommand({ repoRoot: targetRoot, taskId: TASK_ID, asJson: true });
        assert.deepEqual(preserved(), original);
        const reviews = path.join(runtimeDir, 'reviews');
        assert.equal(fs.existsSync(path.join(reviews, 'intermediate-attempts', TASK_ATTEMPT_ID)), false);
        for (const tree of [`${TASK_ID}-full-suite-failure-evidence`, `${TASK_ID}-full-suite-validation.json.snapshots`,
        `${TASK_ID}-full-suite-reports`, `project-validation/${TASK_ID}`]) {
        assert.equal(fs.existsSync(path.join(reviews, tree)), false, tree);
    }
        assert.deepEqual(TASK_IDS.slice(1).map(taskId => inventory(runtimeDir, taskId)), othersBefore,
            'the active task and the problem task keep all their files');
    });

    it('leaves nothing of a purged task and touches no task with a similar id', (t) => {
        const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-purged-task-'));
        t.after(() => fs.rmSync(targetRoot, { recursive: true, force: true }));
        const bundleRoot = path.join(targetRoot, 'garda-agent-orchestrator');
        const runtimeDir = path.join(bundleRoot, 'runtime');
        fs.mkdirSync(runtimeDir, { recursive: true });
        fs.writeFileSync(path.join(bundleRoot, 'VERSION'), '2.0.0\n');
        writeTaskQueue(targetRoot, TASK_IDS.map(id => ({ id, status: 'DONE' })));
        seedHealthyDoneTaskArtifacts({ bundleRoot, taskId: TASK_ID, ageDays: 0 });
        TASK_IDS.forEach((taskId, index) => seedTaskIntermediateOutputs(
            runtimeDir, taskId, `${index}b1c2d3e-4f50-4617-8829-3a4b5c6d7e8f`));
        // A task id may also have word segments; the name of such a task must not be cut to its number. A file that
        // carries no task id inside stays when the word could belong to the review type as well.
        const reviews = path.join(runtimeDir, 'reviews');
        const wordId = `${TASK_ID}-dependents`;
        const sha = '0'.repeat(64);
        const wordFiles = [`${wordId}-code-rejected-output-${sha}.md`, `${wordId}-code-evidence-manifest-values/${sha}.txt`,
            `${wordId}-code-accepted-claims-${sha}.json`, `${wordId}-preflight-snapshot.json`].map(name => path.join(reviews, name));
        for (const file of wordFiles) write(file, 1, file.endsWith('.json') ? { task_id: wordId } : undefined);
        // An older cleanup may already have compressed a file it did not know.
        fs.writeFileSync(path.join(reviews, `${TASK_ID}-review-history-journal.json.gz`), gzipSync('{}'));
        const others = () => TASK_IDS.slice(1).map(taskId => inventory(runtimeDir, taskId));
        const othersBefore = others();
        const foreign = path.join(reviews, `${TASK_ID}-code-accepted-claims-${sha}.json`);
        write(foreign, 1, { task_id: PROBLEM_TASK_ID });
        const purge = runTaskRuntimePurge({ targetRoot, bundleRoot, taskId: TASK_ID, confirm: true });
        assert.equal(purge.result, 'SUCCESS', JSON.stringify(purge.errors));
        const kept = [foreign, ...wordFiles].map(file => path.relative(runtimeDir, file).split(path.sep).join('/'));
        assert.deepEqual(Object.keys(inventory(runtimeDir, TASK_ID)).sort(), kept.sort());
        assert.deepEqual(others(), othersBefore);
        assert.equal(runTaskRuntimePurge({ targetRoot, bundleRoot, taskId: wordId, confirm: true }).result, 'SUCCESS');
        assert.deepEqual(Object.keys(inventory(runtimeDir, TASK_ID)).sort(), kept.slice().sort()
            .filter(file => !file.includes(`${wordId}-code-accepted`) && !file.includes(`${wordId}-preflight`)));
    });

    it('attributes an unindexed intermediate only to the task its name and its task_id both name', (t) => {
        const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-intermediate-owner-'));
        t.after(() => fs.rmSync(runtimeDir, { recursive: true, force: true }));
        const reviews = path.join(runtimeDir, 'reviews');
        const attempts = path.join(reviews, 'intermediate-attempts');
        write(path.join(attempts, 'own', `${TASK_ID}-intermediate-command-targeted-test-1.json`), 1, { task_id: TASK_ID });
        write(path.join(attempts, 'own', `${TASK_ID}-intermediate-command-targeted-test-1.log`), 1);
        write(path.join(attempts, 'mixed', `${TASK_ID}-intermediate-command-targeted-test-2.log`), 1);
        write(path.join(attempts, 'mixed', `${PROBLEM_TASK_ID}-intermediate-command-targeted-test-2.log`), 1);
        write(path.join(attempts, 'foreign', `${TASK_ID}-intermediate-command-targeted-test-3.json`), 1, { task_id: PROBLEM_TASK_ID });
        write(path.join(reviews, `${TASK_ID}-review-classification-${'d'.repeat(64)}.json`), 1, { task_id: PROBLEM_TASK_ID });
        write(path.join(reviews, `${TASK_ID}-scoped-diff-summary.json`), 1, { schema_version: 2 });
        write(path.join(reviews, `${TASK_ID}-full-suite-output-${TASK_ATTEMPT_ID}.log`), 1);
        write(path.join(reviews, `${TASK_ID}-full-suite-validation.json.snapshots`, 'a.json'), 1, { task_id: TASK_ID });
        write(path.join(reviews, `${TASK_ID}-full-suite-reports`, 'a', 'output.json'), 1, { task_id: PROBLEM_TASK_ID });
        write(path.join(reviews, 'project-validation', TASK_ID, 'a', 'result.json'), 1, { task_id: TASK_ID });
        write(path.join(reviews, 'project-validation', TASK_ID, '.execution.lock'), 1);
        write(path.join(reviews, 'project-validation', PROBLEM_TASK_ID, 'a', 'result.json'), 1, { task_id: TASK_ID });
        const listed = collectTaskScopedArtifactInventory(runtimeDir, new Set(), new Set(TASK_IDS))
            .map(item => `${item.taskId} ${path.relative(runtimeDir, item.path).split(path.sep).join('/')}`).sort();
        // Foreign task_id, a mixed attempt, a held execution lock and a foreign file in another task's tree all stay.
        assert.deepEqual(listed, [
            `${TASK_ID} reviews/${TASK_ID}-full-suite-output-${TASK_ATTEMPT_ID}.log`,
            `${TASK_ID} reviews/${TASK_ID}-full-suite-validation.json.snapshots`,
            `${TASK_ID} reviews/${TASK_ID}-scoped-diff-summary.json`,
            `${TASK_ID} reviews/intermediate-attempts/own`
        ]);
    });
});

function retentionWorkspace(t: TestContext) {
    const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-retention-'));
    t.after(() => fs.rmSync(targetRoot, { recursive: true, force: true }));
    const bundleRoot = path.join(targetRoot, 'garda-agent-orchestrator');
    const runtime = path.join(bundleRoot, 'runtime');
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(bundleRoot, 'VERSION'), '2.0.0\n');
    const config = path.join(bundleRoot, 'live', 'config');
    fs.mkdirSync(config, { recursive: true });
    fs.copyFileSync(path.join(REPO_TEMPLATE_CONFIG, 'runtime-retention.json'), path.join(config, 'runtime-retention.json'));
    writeTaskQueue(targetRoot, [{ id: TASK_ID, status: 'DONE' }]);
    const task = seedHealthyDoneTaskArtifacts({ bundleRoot, taskId: TASK_ID });
    return { targetRoot, bundleRoot, runtime, task, config: path.join(config, 'runtime-retention.json') };
}

it('blocks single-task preview and purge until all follow-ups are DONE, even with an ordinary child still open', t => {
    const { targetRoot, bundleRoot, runtime, task } = retentionWorkspace(t);
    const followUps = [TASK_ID + '-F1', TASK_ID + '-F23'];
    const setFollowUps = (status: string) => writeTaskQueue(targetRoot, [
        { id: TASK_ID, status: 'DONE' }, { id: ACTIVE_TASK_ID, status: 'TODO' },
        ...followUps.map(id => ({ id, status }))
    ]);
    setFollowUps('TODO');
    const shared = [path.join(task.eventsDir, 'all-tasks.jsonl'), path.join(runtime, 'metrics.jsonl')];
    for (const file of shared) fs.writeFileSync(file, JSON.stringify({ task_id: TASK_ID }) + '\n');
    const files = [task.timelinePath, task.ledgerPath, ...task.reviewPaths, ...shared, path.join(task.eventsDir, '.timeline-summary.json')];
    const contents = () => files.map(file => fs.readFileSync(file, 'utf8'));
    const before = contents();
    const options = { targetRoot, bundleRoot, taskId: TASK_ID };
    for (const confirm of [false, true]) {
        const result = runTaskRuntimePurge({ ...options, confirm });
        assert.equal(result.result, 'BLOCKED');
        assert.equal(result.activeTaskProtected, true);
        assert.deepEqual(result.removed, []);
        assert.deepEqual(result.skipped, []);
        assert.equal(result.totalFreedBytes, 0);
        for (const id of followUps) assert.ok(result.errors[0].message.includes(id));
        assert.deepEqual(contents(), before);
    }
    setFollowUps('DONE');
    assert.equal(runTaskRuntimePurge({ ...options, confirm: true }).result, 'SUCCESS');
    assert.equal(fs.existsSync(task.timelinePath), false);
});

it('keeps active parent audit files in ordinary cleanup and purges only the exact owner', t => {
    const { targetRoot, bundleRoot, task } = retentionWorkspace(t);
    const sha = 'a'.repeat(64);
    const validation = 'validation-' + 'b'.repeat(24);
    const names = ['contract.json', `contract-${sha}.json`, `${validation}.json`, `${validation}-${sha}.json`,
        `${validation}-output-${TASK_ATTEMPT_ID}.log`];
    const seed = (id: string) => names.map(name => {
        const file = path.join(task.reviewsDir, `${id}-parent-${name}`);
        write(file, 1, name.endsWith('.json') ? { task_id: id } : undefined);
        return file;
    });
    const owned = seed(TASK_ID);
    const others = [...seed(ACTIVE_TASK_ID), ...seed(TASK_ID + '-F1')];
    ageTree(task.reviewsDir, 45);
    assert.equal(runCleanup({ targetRoot, bundleRoot, activeTaskIds: [TASK_ID] }).result, 'SUCCESS');
    for (const file of owned) assert.ok(fs.existsSync(file), file);
    assert.equal(runTaskRuntimePurge({ targetRoot, bundleRoot, taskId: TASK_ID, confirm: true }).result, 'SUCCESS');
    for (const file of owned) assert.equal(fs.existsSync(file), false, file);
    for (const file of others) assert.ok(fs.existsSync(file), file);
});

it('keeps parent history for an open follow-up and excludes unhealthy batch targets', t => {
    const options = retentionWorkspace(t);
    const { targetRoot, task, bundleRoot } = options;
    writeTaskQueue(targetRoot, [{ id: TASK_ID, status: 'DONE' }, { id: TASK_ID + '-F1', status: 'TODO' }]);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(task.timelinePath), true);
    const batch = { targetRoot, bundleRoot, confirm: true, eligibleOlderThanDays: 30 };
    assert.deepEqual(runTaskRuntimeBatchPurge({ ...batch, includeProblematicTasks: true }).selectedTaskIds, []);
    writeTaskQueue(targetRoot, [{ id: TASK_ID + '-F1', status: 'IN_PROGRESS' }]);
    assert.deepEqual(runTaskRuntimeBatchPurge({ ...batch, includeProblematicTasks: true }).selectedTaskIds, []);
    assert.equal(fs.existsSync(task.timelinePath), true);
    writeTaskQueue(targetRoot, [{ id: TASK_ID, status: 'DONE' }]);
    const ledger = JSON.parse(fs.readFileSync(task.ledgerPath, 'utf8'));
    fs.writeFileSync(task.ledgerPath, JSON.stringify({ ...ledger, audit_status: 'BLOCKED' }));
    assert.deepEqual(runTaskRuntimeBatchPurge(batch).selectedTaskIds, []);
    fs.unlinkSync(task.ledgerPath);
    assert.deepEqual(runTaskRuntimeBatchPurge(batch).selectedTaskIds, []);
    assert.equal(fs.existsSync(task.timelinePath), true);
});

it('protects the parent of a runtime-active follow-up even without an open queue row', t => {
    const options = retentionWorkspace(t);
    const child = TASK_ID + '-F1';
    appendTaskEvent(options.bundleRoot, child, 'TASK_MODE_ENTERED', 'PASS', 'Task mode entered.', {}, { passThru: true });
    appendTaskEvent(options.bundleRoot, child, 'STATUS_CHANGED', 'PASS', 'Task status changed.', {
        previous_status: 'TODO', new_status: 'IN_PROGRESS'
    }, { passThru: true });
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(options.task.timelinePath), true);
    writeTaskQueue(options.targetRoot, [{ id: TASK_ID, status: 'DONE' }, { id: child, status: 'DONE' }]);
    const batch = runTaskRuntimeBatchPurge({ ...options, confirm: true, eligibleOlderThanDays: 30, includeProblematicTasks: true });
    assert.deepEqual(batch.selectedTaskIds, []);
    assert.equal(fs.existsSync(options.task.timelinePath), true);
});

it('retains the timeline when a nested manual validation file is recent', t => {
    const options = retentionWorkspace(t);
    const directory = path.join(options.runtime, 'manual-validation', TASK_ID);
    write(path.join(directory, 'result.txt'), 512);
    fs.utimesSync(directory, 1, 1);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(options.task.timelinePath), true);
});

it('rotates only named update backups during daily maintenance', t => {
    const options = retentionWorkspace(t);
    const paths = ['bundle-backups', 'update-rollbacks'].map(folder => {
        const base = path.join(options.runtime, folder);
        const prefix = folder === 'update-rollbacks' ? 'update-' : '';
        const name = (stamp: string) => path.join(base, prefix + stamp, 'payload');
        const old = name('20010101-000000-000');
        const unknown = name('000-unknown');
        const impossible = name('20010231-000000-000');
        write(impossible, KIB);
        write(old, KIB);
        write(unknown, KIB);
        const recent = Array.from({ length: 11 }, (_, i) => name('20990101-000000-' + String(i).padStart(3, '0')));
        for (const file of recent) write(file, KIB);
        return { old, unknown, impossible, recent };
    });
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    for (const { old, unknown, impossible, recent } of paths) {
        assert.equal(fs.existsSync(old), false);
        assert.equal(fs.existsSync(unknown), true);
        assert.equal(fs.existsSync(impossible), true);
        assert.deepEqual(recent.filter(file => fs.existsSync(file)), recent.slice(1));
    }
});

it('skips validation reads for named proofs and keeps unclaimed UUID-only anchors', t => {
    const { targetRoot, bundleRoot, runtime, task } = retentionWorkspace(t);
    const outputs = path.join(runtime, 'validation-output');
    const named = path.join(outputs, 'task-test-proof-' + TASK_ID + '-' + TASK_ATTEMPT_ID);
    const legacy = path.join(outputs, 'task-test-proof-' + TASK_ATTEMPT_ID);
    const name = 'report-start-' + TASK_ATTEMPT_ID + '.json';
    const validation = path.join(task.reviewsDir, TASK_ID + '-full-suite-validation.json');
    write(validation, KIB, { cycle_binding: { task_id: TASK_ID } });
    write(path.join(named, name), KIB);
    const reads = t.mock.method(require('node:fs') as typeof fs, 'readFileSync');
    removeGateIntermediates(targetRoot, bundleRoot, TASK_ID);
    assert.equal(fs.existsSync(named), false);
    assert.equal(reads.mock.calls.some(call => call.arguments[0] === validation), false);
    write(path.join(legacy, name), KIB);
    removeGateIntermediates(targetRoot, bundleRoot, TASK_ID);
    assert.equal(reads.mock.calls.some(call => call.arguments[0] === validation), true);
    assert.equal(fs.existsSync(path.join(legacy, name)), true);
});

it('reads nested evidence age once during batch selection and still checks task health', t => {
    const { targetRoot, bundleRoot, runtime, task } = retentionWorkspace(t);
    const directory = path.join(runtime, 'manual-validation', TASK_ID);
    const nested = path.join(directory, 'result.txt');
    write(nested, KIB);
    fs.utimesSync(nested, 1, 1);
    fs.utimesSync(directory, 1, 1);
    const stats = t.mock.method(require('node:fs') as typeof fs, 'lstatSync');
    const batch = runTaskRuntimeBatchPurge({ targetRoot, bundleRoot, eligibleOlderThanDays: 30 });
    assert.deepEqual(batch.selectedTaskIds, [TASK_ID]);
    assert.equal(stats.mock.calls.filter(call => call.arguments[0] === nested).length, 1);
    assert.equal(fs.existsSync(task.timelinePath), true);
});

it('removes only matching proof anchors and manifest sidecars at closeout', t => {
    const { targetRoot, bundleRoot, runtime, task } = retentionWorkspace(t);
    const anchor = (owner: string) => path.join(runtime, 'validation-output', 'task-test-proof-' + owner + TASK_ATTEMPT_ID,
        'report-start-' + TASK_ATTEMPT_ID + '.json');
    const legacy = anchor('');
    const owned = anchor(TASK_ID + '-');
    const other = anchor(ACTIVE_TASK_ID + '-');
    for (const file of [owned, other, legacy]) write(file, KIB);
    const identity = { path: path.relative(targetRoot, legacy), sha256: createHash('sha256').update(fs.readFileSync(legacy)).digest('hex') };
    write(path.join(task.reviewsDir, TASK_ID + '-full-suite-validation.json'), 1,
        { cycle_binding: { task_id: TASK_ID }, task_test_execution_proof: [{ start: { anchor: { identity } } }] });
    const sidecar = (lane: string, owner: string) => {
        const base = path.join(task.reviewsDir, TASK_ID + '-' + lane + '-evidence-manifest');
        write(base + '.json', 1, { task_id: owner });
        const file = path.join(base + '-values', 'a'.repeat(64) + '.txt');
        write(file, KIB);
        return file;
    };
    const disposable = sidecar('code', TASK_ID);
    const foreign = sidecar('test', ACTIVE_TASK_ID);
    const conflicting = sidecar('F1-code', TASK_ID);
    const orphan = sidecar('api', TASK_ID);
    fs.unlinkSync(path.join(task.reviewsDir, TASK_ID + '-api-evidence-manifest.json'));
    const extra = path.join(path.dirname(owned), 'unknown.txt');
    write(extra, 1);
    fs.appendFileSync(legacy, 'changed');
    runFinalCloseoutMaintenance({ repoRoot: targetRoot, bundleRoot, taskId: TASK_ID });
    for (const file of [owned, extra, legacy, orphan]) assert.equal(fs.existsSync(file), true, file);
    fs.unlinkSync(extra);
    write(legacy, KIB);
    runFinalCloseoutMaintenance({ repoRoot: targetRoot, bundleRoot, taskId: TASK_ID });
    for (const file of [owned, legacy, disposable]) assert.equal(fs.existsSync(path.dirname(file)), false, file);
    for (const file of [other, foreign, conflicting, task.timelinePath]) assert.equal(fs.existsSync(file), true, file);
});

it('includes retained final reports in batch age selection', t => {
    const { targetRoot, bundleRoot, task } = retentionWorkspace(t);
    const report = path.join(task.reviewsDir, TASK_ID + '-final-closeout.md');
    fs.utimesSync(report, new Date(), new Date());
    const batch = { targetRoot, bundleRoot, eligibleOlderThanDays: 30 };
    assert.deepEqual(runTaskRuntimeBatchPurge(batch).selectedTaskIds, []);
    assert.deepEqual(runTaskRuntimeBatchPurge({ ...batch, confirm: true }).selectedTaskIds, []);
    assert.equal(fs.existsSync(task.timelinePath), true);
});

it('applies the longer compaction threshold to unindexed validation snapshots', t => {
    const options = retentionWorkspace(t);
    const { config } = options;
    const policy = JSON.parse(fs.readFileSync(config, 'utf8'));
    policy.daily_maintenance.eligible_older_than_days = 7;
    fs.writeFileSync(config, JSON.stringify(policy));
    const tree = path.join(options.task.reviewsDir, TASK_ID + '-full-suite-validation.json.snapshots');
    write(path.join(tree, 'a.json'), KIB, { task_id: TASK_ID });
    ageTree(options.task.reviewsDir, 45);
    ageTree(tree, 10);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(tree), true);
    assert.equal(fs.existsSync(options.task.timelinePath), true);
});

it('expires a lone valid rollback by age while ignoring invalid calendar dates', t => {
    const options = retentionWorkspace(t);
    const root = path.join(options.runtime, 'update-rollbacks');
    const old = path.join(root, 'update-20010228-000000-000', 'payload');
    const invalid = path.join(root, 'update-20010231-000000-000', 'payload');
    write(old, KIB);
    write(invalid, KIB);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(old), false);
    assert.equal(fs.existsSync(invalid), true);
});

it('does not spend a second daily slot on a compacted task', t => {
    const options = retentionWorkspace(t);
    const { config } = options;
    const policy = JSON.parse(fs.readFileSync(config, 'utf8'));
    policy.daily_maintenance.max_tasks_per_run = 1;
    fs.writeFileSync(config, JSON.stringify(policy));
    const later = seedHealthyDoneTaskArtifacts({ bundleRoot: options.bundleRoot, taskId: PROBLEM_TASK_ID, ageDays: 35 });
    writeTaskQueue(options.targetRoot, [{ id: TASK_ID, status: 'DONE' }, { id: PROBLEM_TASK_ID, status: 'DONE' }]);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(options.task.timelinePath), false);
    assert.equal(fs.existsSync(later.timelinePath), true);
    const tomorrow = new Date(Date.now() + 86400000);
    assert.equal(runDailyRetentionMaintenance({ ...options, now: tomorrow }).status, 'SUCCESS');
    assert.equal(fs.existsSync(later.timelinePath), false);
    assert.equal(fs.existsSync(options.task.ledgerPath), true);
});

it('protects the checklist from the shorter general tmp cleanup window', t => {
    const { runtime, targetRoot, bundleRoot } = retentionWorkspace(t);
    const checklist = path.join(runtime, 'tmp', TASK_ID + '-quality-checklist-answers.json');
    const scratch = path.join(runtime, 'tmp', TASK_ID + '-code-review-output.md');
    const report = path.join(runtime, 'update-reports', 'update-20010101-000000-000');
    fs.mkdirSync(report, { recursive: true });
    write(checklist, KIB, { task_id: TASK_ID });
    write(scratch, KIB);
    ageTree(path.dirname(checklist), 10);
    runCleanup({ targetRoot, bundleRoot, dryRun: false, retentionPolicy: { maxAgeDays: 1 } });
    assert.equal(fs.existsSync(scratch), false);
    assert.equal(fs.existsSync(checklist), true);
    assert.equal(fs.existsSync(report), true);
});

it('keeps blocked audits even when the ledger requirement is disabled', t => {
    const { config, task, targetRoot, bundleRoot } = retentionWorkspace(t);
    const policy = JSON.parse(fs.readFileSync(config, 'utf8'));
    policy.healthy_done.require_ledger = false;
    fs.writeFileSync(config, JSON.stringify(policy));
    const ledger = JSON.parse(fs.readFileSync(task.ledgerPath, 'utf8'));
    fs.writeFileSync(task.ledgerPath, JSON.stringify({ ...ledger, audit_status: 'BLOCKED' }));
    runCleanup({ targetRoot, bundleRoot, dryRun: false });
    assert.equal(fs.existsSync(task.timelinePath), true);
});

it('uses the maintenance clock for both daily selection and compaction', t => {
    const options = retentionWorkspace(t);
    const policy = JSON.parse(fs.readFileSync(options.config, 'utf8'));
    policy.daily_maintenance.eligible_older_than_days = 7;
    fs.writeFileSync(options.config, JSON.stringify(policy));
    const now = new Date(Date.now() - 35 * 86400000);
    assert.equal(runDailyRetentionMaintenance({ ...options, now }).status, 'SUCCESS');
    assert.equal(fs.existsSync(options.task.timelinePath), true);
});

it('skips a forensic task with no compressible evidence when counting daily slots', t => {
    const options = retentionWorkspace(t);
    const policy = JSON.parse(fs.readFileSync(options.config, 'utf8'));
    policy.daily_maintenance.max_tasks_per_run = 1;
    policy.problem_tasks.preserve_detailed_evidence = false;
    fs.writeFileSync(options.config, JSON.stringify(policy));
    const plan = path.join(options.runtime, 'plans', PROBLEM_TASK_ID + '.md');
    write(plan, KIB);
    fs.utimesSync(plan, 1, 1);
    const review = path.join(options.task.reviewsDir, PROBLEM_TASK_ID + '-code-review-context.json');
    write(review, KIB, { task_id: PROBLEM_TASK_ID });
    write(review + '.gz.tmp', 1);
    fs.utimesSync(review, 1, 1);
    fs.utimesSync(review + '.gz.tmp', 1, 1);
    assert.equal(runDailyRetentionMaintenance(options).status, 'SUCCESS');
    assert.equal(fs.existsSync(options.task.timelinePath), false);
    assert.equal(fs.existsSync(plan), true);
    assert.equal(fs.existsSync(review), true);
    assert.equal(fs.existsSync(review + '.gz.tmp'), true);
});

it('continues daily maintenance if terminal scratch cleanup fails', t => {
    const { targetRoot, bundleRoot, runtime } = retentionWorkspace(t);
    const rollback = path.join(runtime, 'update-rollbacks', 'update-20010101-000000-000', 'payload');
    write(rollback, 1);
    write(path.join(runtime, 'validation-output'), 1);
    const warn = mock.method(console, 'warn', () => {});
    runFinalCloseoutMaintenance({ repoRoot: targetRoot, bundleRoot, taskId: TASK_ID });
    assert.ok(warn.mock.calls.some(call => call.arguments[0] === 'Terminal cleanup pending:'));
    assert.equal(fs.existsSync(rollback), false);
});

it('checks TODO follow-ups outside the bulk activity index', t => {
    const { targetRoot, bundleRoot, task } = retentionWorkspace(t);
    writeTaskQueue(targetRoot, [{ id: TASK_ID, status: 'DONE' }, { id: TASK_ID + '-F1', status: 'TODO' }]);
    const candidates = Array.from({ length: SQLITE_BULK_QUERY_MIN_TASK_EVENT_FILES }, (_, i) => ({
        category: 'plans', path: task.timelinePath, taskId: i ? 'T-' + (1000 + i) : TASK_ID
    }));
    const queryTaskActivitySummaries = mock.fn(() => ({
        source: 'sqlite' as const, value: [], inspection: {} as SqliteCatalogInspection
    }));
    const preview = buildRuntimeRetentionPreview(targetRoot, bundleRoot, candidates, { queryTaskActivitySummaries });
    assert.equal(queryTaskActivitySummaries.mock.callCount(), 1);
    assert.equal(preview.tasks.find(entry => entry.task_id === TASK_ID)?.has_open_follow_up, true);
});
