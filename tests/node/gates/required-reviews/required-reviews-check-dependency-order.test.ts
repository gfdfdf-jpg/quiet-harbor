import test from 'node:test';
import assert from 'node:assert/strict';

import { compileReviewDependencyGraph } from '../../../../src/core/review-dependency-graph';
import { checkReviewDependencyOrder } from '../../../../src/gates/required-reviews/required-reviews-check-dependencies';

const graph = compileReviewDependencyGraph({
    catalogLaneIds: ['code', 'test'],
    activeLaneIds: ['code', 'test'],
    requiredReviewIds: ['code', 'test'],
    mode: 'parallel_all',
    declaration: { preparation_order: ['code', 'test'], dependencies: { test: ['code'] } }
});
const preflightPayload = {
    review_execution_policy: { mode: 'parallel_all', dependency_graph: graph },
    effective_review_snapshot: { review_dependency_graph: graph }
};
const compile = { event_type: 'COMPILE_GATE_PASSED', details: {} };
const testStarted = { event_type: 'REVIEW_PHASE_STARTED', details: { review_type: 'test' } };
const codeRecorded = { event_type: 'REVIEW_RECORDED', details: { review_type: 'code' } };
const codeRejected = { event_type: 'REVIEW_RECORDED', details: { review_type: 'code', review_verdict: 'REVIEW FAILED' } };

const check = (events: Array<{ event_type: string; details: Record<string, unknown> }>, payload: Record<string, unknown> = preflightPayload) =>
    checkReviewDependencyOrder({
        preflightPayload: payload,
        timelineEvents: events.map((event, sequence) => ({ ...event, sequence })),
        timelinePath: null,
        taskId: 'T-dependency-order'
    });

test('dependency order check names why an upstream review cannot carry its downstream review', () => {
    const cases: Array<[Parameters<typeof check>[0], string[]]> = [
        [[compile, codeRecorded, testStarted], []],
        [[compile, testStarted], ["Required review 'test' cannot start before upstream review 'code' is recorded for the current cycle."]],
        [[compile, codeRejected, testStarted], ["Required review 'test' depends on upstream review 'code', but the latest recorded result is not accepted."]],
        [[codeRecorded, compile, testStarted], ["Required review 'test' depends on upstream review 'code', but its evidence predates COMPILE_GATE_PASSED."]],
        [[compile, testStarted, codeRecorded], ["Required review 'test' started before upstream review 'code' completed. Downstream review dependency order is invalid."]]
    ];
    for (const [events, violations] of cases) {
        assert.deepEqual(check(events), { graphSha256: graph.graph_sha256, violations });
    }
});

test('dependency order check reports a graph that contradicts the frozen snapshot instead of throwing', () => {
    const result = check([compile], { review_execution_policy: preflightPayload.review_execution_policy });
    assert.equal(result.graphSha256, null);
    assert.deepEqual(result.violations, [
        'Preflight review dependency graph must match the immutable effective review snapshot graph presence.'
    ]);
});
