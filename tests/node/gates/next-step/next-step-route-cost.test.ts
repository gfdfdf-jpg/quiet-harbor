import '../../../../src/bin/garda/derivation-source-receipts';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveNextStep } from '../../../../src/gates/next-step';
import { ALL_REVIEW_FLAGS, TASK_ID, appendEvent, eventsRoot, makeTempRepo, seedStartedTask, writePreflight } from './next-step-review-cycle-fixtures';
import { assertNoRepeatedRouteWork, assertHistoryGrowsByOnePass, assertNoReviewIndexScan, assertProcessBudget, measureNavigationCost, navigationCostDifferences, readAddedHistory } from './next-step-navigation-cost-fixture';

for (const route of ['enter-task-mode', 'classify-change', 'compile-gate'] as const) {
    test('history notes add only one history pass on the route ' + route, { timeout: 120_000 }, async t => {
        const repoRoot = makeTempRepo();
        // Keep timeline existence/ACL contracts equal in both samples.
        for (let index = 0; index < 2; index++) appendEvent(repoRoot, TASK_ID, 'P5_HISTORY_NOTE', 'INFO', { index });
        if (route !== 'enter-task-mode') seedStartedTask(repoRoot, TASK_ID);
        if (route === 'compile-gate') writePreflight(repoRoot, TASK_ID, ALL_REVIEW_FLAGS);
        const read = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
        const control = measureNavigationCost(route, 'stable-control', read);
        const before = measureNavigationCost(route, '2-notes', read);
        assert.equal(before.result.next_gate, route, before.result.reason);
        const timelinePath = path.join(eventsRoot(repoRoot), TASK_ID + '.jsonl');
        const beforeBytes = fs.statSync(timelinePath).size;
        for (let index = 2; index < 128; index++) appendEvent(repoRoot, TASK_ID, 'P5_HISTORY_NOTE', 'INFO', { index });
        const historyInput = readAddedHistory(timelinePath, beforeBytes);
        assert.equal(historyInput.events, 126);
        const after = measureNavigationCost(route, '128-notes', read);
        const stable = (result: typeof before.result) => ({ ...result, generated_utc: '<time>' });
        assert.deepEqual(stable(after.result), stable(before.result), 'History-only growth must preserve the entire navigation result');
        // The shared fixture's afterEach also runs after subtests. Finish all filesystem work first.
        await t.test('an unchanged input has identical work', () => {
            assert.deepEqual(navigationCostDifferences(control, before), []);
        });
        await t.test('no report is built, no history is copied and no file is hashed twice', () => {
            assertNoRepeatedRouteWork(before); assertNoRepeatedRouteWork(after);
        });
        await t.test('active navigation does not scan the review index', () => {
            assertNoReviewIndexScan(before); assertNoReviewIndexScan(after);
        });
        const differences = navigationCostDifferences(before, after);
        await t.test('history adds no Git or ACL processes, probes, reads or hashes', () => {
            const gitMaximum = { 'enter-task-mode': 0, 'classify-change': 4, 'compile-gate': 16 }[route];
            const aclMaximum = route === 'enter-task-mode' ? 4 : 7;
            assertProcessBudget(before, gitMaximum, aclMaximum); assertProcessBudget(after, gitMaximum, aclMaximum);
            assert.deepEqual(differences.filter(row => /^(?:process:|acl_|file_hash:|payload_read:|artifact_)/u.test(row.counter)
                || /^io:(?:statSync|lstatSync|fstatSync|existsSync|realpathSync(?:\.native)?|readlinkSync|readdirSync|readFileSync|openSync|readSync|closeSync)$/u.test(row.counter)), []);
        });
        await t.test('added history costs one pass and no other work', () => {
            assertHistoryGrowsByOnePass(before, after, historyInput);
        });
        t.diagnostic('Raw counts retained in GARDA_NAVIGATION_COST_REPORT_PATH');
    });
}
