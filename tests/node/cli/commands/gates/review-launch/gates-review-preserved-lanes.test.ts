import test from 'node:test';
import assert from 'node:assert/strict';
import { createWalkTemplate, walkTask, type WalkScenario } from '../../../../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';
import { WALK_SCENARIOS } from '../../../../synthetic/engine/walk-scenarios';
import type { SweepDisturbance } from '../../../../synthetic/engine/walk-sweep';

const reviews = 'garda-agent-orchestrator/runtime/reviews/T-WALK-';
const order = ['code', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency', 'test'];

for (const declared of [false, true]) {
    const name = declared ? 'evidence-only restart repeats TEST when the profile declares its dependency on CODE'
        : 'evidence-only restart keeps the authenticated test review after record-review-result';
    test(name, { timeout: 1_800_000 }, async () => {
        const baseline = 'clean-pass';
        const source = WALK_SCENARIOS.find(scenario => scenario.id === baseline);
        assert.ok(source);
        // TEST loses its prompt first. Only after its replacement passes does the missing CODE evidence surface.
        const disturbances: SweepDisturbance[] = [
            { kind: 'stale-artifact', artifact: { path: reviews + 'code-findings-disposition-' + 'a'.repeat(64) + '.json', kind: 'report' } },
            { kind: 'delete-artifact', artifact: { path: reviews + 'test-review-context.md', kind: 'context' } }
        ];
        const scenario: WalkScenario = { ...source, id: declared ? 'dependent-test' : 'preserve-test',
            expectedReviews: { code: 2, test: declared ? 3 : 2 }, expectedModes: [],
            dependencyGraph: declared ? {
                preparation_order: order,
                dependencies: Object.fromEntries(order.map(lane => [lane, lane === 'test' ? ['code'] : []]))
            } : undefined,
            injection: { seed: 1, baseline, step: 0, gate: 'record-review-result', checkpoint: { lane: 'test' }, disturbances } };
        const template = await createWalkTemplate(process.cwd());
        try {
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'done', result.detail);
            assert.equal(result.sweep?.applied.length, disturbances.length);
            assert.deepEqual(result.reviewsByLane, scenario.expectedReviews);
            const restart = result.events.map(event => event.type).lastIndexOf('REVIEW_CYCLE_RESTARTED');
            assert.ok(restart >= 0);
            const following = result.events.slice(restart + 1).filter(event => event.details?.review_type === 'test');
            assert.equal(following.some(event => event.type === 'REVIEWER_DELEGATION_STARTED'), declared);
            assert.equal(following.some(event => event.type === 'REVIEW_CONTEXT_REUSE_ACCEPTED'
                && event.details?.current_pass_review_evidence === true), !declared);
        } finally { removeWalkDirectory(template); }
    });
}

test('equivalent rebuild preserves REFACTOR across a restart limited to SECURITY', { timeout: 1_800_000 }, async () => {
    const baseline = 'security-refactor-pass';
    const source = WALK_SCENARIOS.find(scenario => scenario.id === baseline);
    assert.ok(source);
    const disturbances: SweepDisturbance[] = [
        { kind: 'stale-artifact', artifact: { path: reviews + 'security-role-prompt.md', kind: 'report' } },
        { kind: 'delete-artifact', artifact: {
            path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/security/reviewer-launch-input.json', kind: 'launch'
        } },
        { kind: 'corrupt-artifact', artifact: { path: reviews + 'compile-gate.json', kind: 'report' } },
        { kind: 'stale-artifact', artifact: { path: reviews + 'security-review-context.json', kind: 'context' } }
    ];
    const scenario: WalkScenario = { ...source, id: 'preserve-independent-refactor', expectedReviews: {}, expectedModes: [],
        injection: { seed: 1, baseline, step: 0, gate: 'complete-reviewer-launch', checkpoint: { lane: 'security' }, disturbances } };
    const template = await createWalkTemplate(process.cwd());
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.equal(result.sweep?.applied.length, disturbances.length);
        assert.deepEqual(result.reviewsByLane, { code: 1, security: 2, refactor: 1, test: 1 });
        const restarts = result.events.filter(event => event.type === 'REVIEW_CYCLE_RESTARTED');
        assert.equal(restarts.length, 1);
        assert.deepEqual(restarts[0].details.invalidated_review_types, ['security']);
        assert.equal(result.events.filter(event => event.type === 'COMPILE_GATE_PASSED').length, 2);
    } finally { removeWalkDirectory(template); }
});
