import { afterEach, beforeEach, describe, it, mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import '../isolate-compile-cache';
import * as compileCachePath from '../../../src/bin/garda/node-compile-cache-path';
import { runFinalCloseoutMaintenance } from '../../../src/gates/task-audit/task-audit-summary-closeout-sync';
import { runDailyRetentionMaintenance } from '../../../src/lifecycle/daily-retention-maintenance';
import { collectTaskScopedArtifactInventory } from '../../../src/lifecycle/cleanup/cleanup-runtime-retention';
import { seedHealthyDoneTaskArtifacts, writeTaskQueue } from './cleanup-fixtures';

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

/** The large intermediate outputs a real reviewed task leaves, by the names the producing gates use (field T-475). */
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
    // Kept evidence: a review receipt and the final user report.
    write(path.join(reviews, `${taskId}-code-receipt.json`), 4 * KIB, { task_id: taskId });
    write(path.join(reviews, `${taskId}-final-user-report.md`), 1 * KIB);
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

// Receipts, gate receipts, final reports and the ledger: kept on purpose (d7bbdb901).
const KEPT_EVIDENCE = [
    'reviews/T-777-code-receipt.json', 'reviews/T-777-compile-gate.json', 'reviews/T-777-final-closeout.json',
    'reviews/T-777-final-closeout.md', 'reviews/T-777-final-user-report.md', 'reviews/T-777-preflight.json',
    'reviews/T-777-task-mode.json', 'task-ledger/T-777.json'
];
const TASK_ATTEMPT_ID = '7ee67f57-e8dc-40f0-ac05-d57b69510cf7';

describe('lifecycle: what a completed task leaves after the closeout and the regular cleanup (T-186)', () => {
    it('keeps receipts, final reports and the ledger; the healthy-DONE retention removes every intermediate output', (t) => {
        const targetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-t186-leftovers-'));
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
            'tmp/reviews/T-777/code/review-output.json'
        ], 'the closeout removes only the task review scratch; the rest waits for the retention window');

        // 2. The regular daily maintenance once the task is past the 30-day retention window.
        ageTree(runtimeDir, 45);
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        const daily = runDailyRetentionMaintenance({ targetRoot, bundleRoot, now: tomorrow });
        assert.equal(daily.status, 'SUCCESS', daily.error ?? daily.skipped_reason ?? '');
        const remaining = inventory(runtimeDir, TASK_ID);
        report(t, 'After daily maintenance past the retention window', remaining);

        assert.deepEqual(Object.keys(remaining), [...KEPT_EVIDENCE].sort((left, right) => left.localeCompare(right)));
        const reviews = path.join(runtimeDir, 'reviews');
        assert.equal(fs.existsSync(path.join(reviews, 'intermediate-attempts', TASK_ATTEMPT_ID)), false);
        for (const tree of [`${TASK_ID}-full-suite-failure-evidence`, `${TASK_ID}-full-suite-validation.json.snapshots`,
        `${TASK_ID}-full-suite-reports`, `project-validation/${TASK_ID}`]) {
        assert.equal(fs.existsSync(path.join(reviews, tree)), false, tree);
    }
        assert.deepEqual(TASK_IDS.slice(1).map(taskId => inventory(runtimeDir, taskId)), othersBefore,
            'the active task and the problem task keep all their files');
    });

    it('attributes an unindexed intermediate only to the task its name and its task_id both name', (t) => {
        const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-t186-owner-'));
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
