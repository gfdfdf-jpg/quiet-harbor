import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { buildOperatorConfirmationArgs } from './operator-confirmation-test-helpers';

const METRICS = ['files', 'changed_lines', 'required_reviews', 'review_tokens'] as const;

function limitArgs(kind: 'max' | 'warn' | 'block', firstValue: number): string[] {
    return METRICS.flatMap((metric, index) => [
        `--scope-budget-${kind}-${metric.replace('_', '-')}`, String(firstValue + index)
    ]);
}

function setScopeBudget(t: test.TestContext, args: string[]) {
    const bundleRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-workflow-scope-budget-'));
    t.after(() => fs.rmSync(bundleRoot, { recursive: true, force: true }));
    t.mock.method(console, 'log', () => {});
    const result = handleWorkflow(
        ['set', '--bundle-root', bundleRoot, ...args, ...buildOperatorConfirmationArgs()],
        { name: 'garda-agent-orchestrator', version: '1.0.0' }
    );
    assert.ok(result && result.action === 'set');
    return result;
}

test('workflow set lets every explicit scope budget threshold override its legacy maximum', (t) => {
    const result = setScopeBudget(t, [...limitArgs('block', 90), ...limitArgs('warn', 20), ...limitArgs('max', 5)]);
    METRICS.forEach((metric, index) => {
        assert.equal(result.scope_budget_guard[`max_${metric}`], 20 + index);
        assert.equal(result.scope_budget_guard[`warn_${metric}`], 20 + index);
        assert.equal(result.scope_budget_guard[`block_${metric}`], 90 + index);
    });
    assert.deepEqual(result.requested_fields, [
        ...METRICS.map((metric) => `scope_budget_guard.max_${metric}`),
        ...METRICS.flatMap((metric) => [`scope_budget_guard.warn_${metric}`, `scope_budget_guard.block_${metric}`])
    ]);
});

test('workflow set turns a legacy maximum into the blocking threshold when the guard blocks for split', (t) => {
    const result = setScopeBudget(t, ['--scope-budget-action', 'block_for_split', ...limitArgs('max', 3)]);
    METRICS.forEach((metric, index) => {
        assert.equal(result.scope_budget_guard[`max_${metric}`], 3 + index);
        assert.equal(result.scope_budget_guard[`warn_${metric}`], 2 + index);
        assert.equal(result.scope_budget_guard[`block_${metric}`], 3 + index);
    });
});
