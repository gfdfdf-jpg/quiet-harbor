import '../../../../src/bin/garda/derivation-source-receipts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveNextStep } from '../../../../src/gates/next-step';
import { createAuthenticatedNextStepHistoryFixture, completeAuthenticatedHistoryFixture } from './next-step-authenticated-history-fixture';
import { appendMandatoryTaskEvent } from '../../../../src/gate-runtime/task-events';
import { assertNoRepeatedRouteWork, assertHistoryGrowsByOnePass, assertNoReviewIndexScan, assertProcessBudget, measureNavigationCost, navigationCostDifferences, readAddedHistory, type NavigationCostSample } from './next-step-navigation-cost-fixture';

test('active review and DONE routes of an authenticated task stay within their work budget', { timeout: 600_000 }, async t => {
    const active: NavigationCostSample[] = [];
    const fixture = await createAuthenticatedNextStepHistoryFixture(1, 1, state => {
        const sample = measureNavigationCost('active-review', 'native-one-cycle', () => resolveNextStep(state));
        assert.equal(sample.result.next_gate, 'record-review-result', sample.result.reason);
        active.push(sample);
    });
    const required = measureNavigationCost('required-reviews-check', 'native-one-cycle', () => resolveNextStep(fixture));
    assert.equal(required.result.next_gate, 'required-reviews-check', required.result.reason);
    await t.test('current review routes build no report and copy no task history', () => {
        for (const sample of [...active, required]) {
            assertNoRepeatedRouteWork(sample); assertProcessBudget(sample, 18, 13);
        }
    });
    await t.test('current review routes do not scan the review index', () => {
        for (const sample of [...active, required]) assertNoReviewIndexScan(sample);
    });
    await completeAuthenticatedHistoryFixture(fixture);
    const control = measureNavigationCost('DONE', 'stable-control', () => resolveNextStep(fixture));
    const done = measureNavigationCost('DONE', 'native-one-cycle', () => resolveNextStep(fixture));
    assert.equal(done.result.status, 'DONE', done.result.reason);
    await t.test('unchanged terminal inputs have identical work', () => {
        assert.deepEqual(navigationCostDifferences(control, done), []);
    });
    const timelinePath = path.join(fixture.repoRoot, 'garda-agent-orchestrator/runtime/task-events', fixture.taskId + '.jsonl');
    const beforeBytes = fs.statSync(timelinePath).size;
    // Use the native producer so history growth keeps the signed cadence head current. Direct
    // JSONL edits change a second authority input and belong to cadence/recovery negative controls.
    for (let index = 0; index < 126; index++) appendMandatoryTaskEvent(path.join(fixture.repoRoot, 'garda-agent-orchestrator'), fixture.taskId,
        'P5_HISTORY_NOTE', 'INFO', 'P5 history note', { index }, { lowNoiseRuntimeWrites: true });
    const historyInput = readAddedHistory(timelinePath, beforeBytes);
    assert.equal(historyInput.events, 126);
    const longer = measureNavigationCost('DONE', '126-extra-notes', () => resolveNextStep(fixture));
    assert.equal(longer.result.status, 'DONE', longer.result.reason);
    const stable = (sample: NavigationCostSample) => ({ ...sample.result, generated_utc: '<time>' });
    assert.deepEqual(stable(longer), stable(done), 'History-only growth must preserve the entire terminal navigation result');
    await t.test('DONE uses the stored final projection without building a report or scanning the review index', () => {
        for (const sample of [done, longer]) {
            assert.equal(sample.measurement.work.terminal_materialized_projection_selected, 1);
            assertProcessBudget(sample, 10, 8);
            assertNoRepeatedRouteWork(sample); assertNoReviewIndexScan(sample);
        }
    });
    await t.test('history added after DONE costs one pass and no other work', () => {
        assertHistoryGrowsByOnePass(done, longer, historyInput);
    });
    fs.appendFileSync(path.join(fixture.repoRoot, fixture.files[0]), 'export const laterWork = true;\n');
    const later = measureNavigationCost('DONE-after-later-work', '126-extra-notes', () => resolveNextStep(fixture));
    assert.equal(later.result.status, 'DONE', later.result.reason);
    await t.test('a source change after DONE still uses the stored final projection without building a report or scanning the review index', () => {
        assert.equal(later.measurement.work.terminal_materialized_projection_selected, 1);
        assertProcessBudget(later, 10, 8);
        assertNoRepeatedRouteWork(later); assertNoReviewIndexScan(later);
    });
});
