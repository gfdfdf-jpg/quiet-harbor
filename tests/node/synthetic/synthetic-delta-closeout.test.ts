import './engine/walk-route-observer';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import * as timelineReader from '../../../src/gate-runtime/timeline/task-events-integrity';
import { collectRemediationLaneHistory } from '../../../src/gates/review-remediation/review-remediation-scope-review-types';
import { auditDeltaCoverage } from '../../../src/gates/task-audit/delta-review-coverage';
import * as coverage from '../../../src/gates/review-context/review-context-coverage';
import { buildReviewCoverageContract } from '../../../src/gates/review/review-coverage-ledger';
import { buildReviewCoverageAuditSummary } from '../../../src/gates/task-audit/task-audit-summary-review-coverage';
import { createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';

// Exercise the history reducer with isolated permutations of the walk's real invocations, never writing timeline events.
function checkHistoryTransitions(t: TestContext, repoRoot: string, lines: string) {
    const events = lines.trim().split('\n').map(line => JSON.parse(line));
    const records = events.filter(event => event.event_type === 'REVIEW_RECORDED' && event.details.review_type === 'code');
    const [full, delta] = records;
    assert.equal(full.details.review_findings_disposition.counts_by_action.create_follow_up, 1);
    const invocations = events.filter(event => event.event_type === 'REVIEWER_INVOCATION_ATTESTED');
    const prior = full.details;
    const reuse = { ...full, details: { ...prior, receipt_sha256: 'a'.repeat(64), reused_existing_review: true,
        reused_from_receipt_sha256: prior.receipt_sha256, reused_from_review_tree_state_sha256: prior.review_tree_state_sha256 } };
    const next = { ...delta, details: { ...delta.details, receipt_sha256: 'b'.repeat(64) } };
    const stop = { event_type: 'REVIEW_CYCLE_RESTARTED', details: { authoritative_review_decision: { classification_sha256: 'stop' } } };
    let rows: Record<string, unknown>[] = [];
    const stub = t.mock.method(timelineReader, 'inspectTaskEventFile',
        (_file: string, _task: string, options: timelineReader.InspectTaskEventOptions) => {
            rows.forEach((event, index) => options.onIntegrityEvent?.(event, index + 1));
            return { status: 'PASS' };
        });
    const chain = (...history: Record<string, unknown>[]) => {
        rows = [...invocations, ...history, stop, full];
        return collectRemediationLaneHistory({ repoRoot, taskId: 'T-WALK', coverageReviewType: 'code',
            untilClassificationSha256: 'stop' }).coverageChain.map(item => item.receipt_sha256);
    };
    try {
        assert.deepEqual(chain(full, reuse, delta, next), [prior.receipt_sha256, delta.details.receipt_sha256, next.details.receipt_sha256]);
        assert.deepEqual(chain(delta), []);
        assert.deepEqual(chain(full, { ...delta, actor: 'operator' }), []);
        assert.deepEqual(chain(full, { ...delta, details: { ...delta.details, reviewer_provenance: null } }), []);
        for (const event_type of ['TASK_RESET', 'TASK_DISCARDED', 'TASK_MODE_ENTERED']) {
            assert.deepEqual(chain(full, { event_type }, reuse, delta), []);
        }
    } finally { stub.mock.restore(); }
}

test('field T-534: a TEST repair and grouped follow-up preserve FULL then DELTA code coverage through closeout',
    { timeout: 7_200_000, concurrency: false }, async t => {
        const scenario: WalkScenario = {
            id: 'field-t534-delta-grouped-closeout', windowsAclInput: 'inherited-trusted',
            edits: [{ path: 'src/app.ts', append: 'export const changed = true;\n' },
                { path: 'src/other.ts', append: 'export const other = true;\n' },
                { path: 'tests/app.test.ts', append: '// covered\n' }],
            failures: { test: 1 }, findingShapes: { code: { 1: 'low', 2: 'low' } },
            fix: [{ path: 'src/app.ts', append: '// fixed\n' }],
            expectedReviews: { code: 2, test: 2 },
            expectedModes: ['code:FULL', 'test:FULL', 'code:DELTA', 'test:DELTA'],
            inspectResult: (root, result) => {
                assert.equal(result.outcome, 'done', result.detail);
                assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), scenario.expectedModes);
                assert.match(fs.readFileSync(path.join(root, 'TASK.md'), 'utf8'), /T-WALK-F1/u);
                const reviewsRoot = path.join(root, 'garda-agent-orchestrator/runtime/reviews');
                const audit = () => buildReviewCoverageAuditSummary({ reviewsRoot, taskId: 'T-WALK',
                    requiredReviews: { code: true, test: true }, completionPassed: true });
                const closeout = JSON.parse(fs.readFileSync(path.join(reviewsRoot, 'T-WALK-final-closeout.json'), 'utf8'));
                assert.equal(closeout.audit_status, 'PASS');
                const summary: ReturnType<typeof audit> = closeout.review_coverage_summary;
                assert.equal(summary.status, 'COMPLETE', JSON.stringify(summary.entries));
                const code = summary.entries.find(entry => entry.review_type === 'code')!;
                const receipt = JSON.parse(fs.readFileSync(path.join(reviewsRoot, 'T-WALK-code-receipt.json'), 'utf8'));
                assert.ok(code.obligation_count > receipt.review_coverage.obligation_count);
                assert.equal(code.completed_obligation_count, code.obligation_count);
                // Require one more file without changing either accepted review or any historical snapshot.
                const declared = coverage.buildDeclaredReviewCoverageContract;
                const extra = t.mock.method(coverage, 'buildDeclaredReviewCoverageContract', (options: Parameters<typeof declared>[0]) => {
                    const scope = declared(options);
                    if (options.reviewType !== 'code') return scope;
                    const changedFiles = [...scope.changedFiles, 'src/unreviewed.ts'];
                    return { ...scope, changedFiles,
                        contract: buildReviewCoverageContract({ ...scope, reviewType: 'code', changedFiles }) };
                });
                try {
                    const gap = audit();
                    assert.equal(gap.status, 'INCOMPLETE');
                    assert.deepEqual(gap.omitted_obligation_ids, ['code:FILE-003']);
                    assert.deepEqual(gap.entries.find(entry => entry.review_type === 'code')?.violations,
                        ['DELTA history does not cover the full review scope.']);
                } finally { extra.mock.restore(); }
                const timeline = fs.readFileSync(path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl'), 'utf8');
                const original = timeline.trim().split('\n').map(line => JSON.parse(line))
                    .find(event => event.event_type === 'REVIEW_RECORDED' && event.details.review_type === 'code');
                const snapshot = original.details.remediation_baseline_snapshot_path;
                assert.equal(path.resolve(path.dirname(snapshot)), path.resolve(reviewsRoot));
                const bytes = fs.readFileSync(snapshot);
                try {
                    fs.writeFileSync(snapshot, '{}');
                    assert.equal(audit().status, 'INCOMPLETE', 'A missing FULL baseline cannot be replaced by DELTA');
                } finally { fs.writeFileSync(snapshot, bytes); }
                assert.equal(audit().status, 'COMPLETE');
                const context = JSON.parse(fs.readFileSync(path.join(reviewsRoot, 'T-WALK-code-review-context.json'), 'utf8'));
                const execution = context.review_execution;
                const check = (overrides: object) => auditDeltaCoverage(root, { ...execution, ...overrides },
                    context.coverage_contract, context.coverage_contract);
                assert.throws(() => check({ classification_sha256: 'f'.repeat(64) }), /No authenticated FULL/u);
                assert.throws(() => check({ base: { ...execution.base, delta_base_snapshot_sha256: 'f'.repeat(64) } }),
                    /Invalid DELTA base snapshot/u);
                checkHistoryTransitions(t, root, timeline);
            }
        };
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'done', result.detail);
        } finally { removeWalkDirectory(template); }
    });
