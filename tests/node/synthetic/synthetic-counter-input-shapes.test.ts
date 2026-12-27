import NATIVE_COUNTER_SHAPES from './native-counter-input-shapes.json';
import test from 'node:test';
import assert from 'node:assert/strict';
import { measuredNativeCounterState, walkCounterVariant, type WalkResult } from './engine/navigator-walk';
import { platformCounterBaseline } from './engine/walk-platform-baselines';
import { counterBudgets, analyzeWalkMetrics, counterIdentities, verdictResult, type CounterBaseline } from './engine/walk-metrics';

function fixture(growing: boolean): WalkResult {
    return { scenarioId: 'native-acl-subjects', outcome: 'done', detail: '', reviewsByLane: {}, reviews: [], events: [], steps: [0, 1, 2].map(i => ({
        index: i, route: 'BLOCKED/unit', status: 'BLOCKED', gate: 'unit', command: null, taskEvents: i * 10,
        navigatorMs: 1, commandMs: 0, exitCode: null, reason: '', output: '', workspaceSha256: '',
        measurement: { phases_ms: {}, work: {
            'process:spawnSync:powershell.exe:principal-query': growing ? 4 + i : 2 * (2 + i),
            ...Object.fromEntries(Array.from({ length: growing ? 2 : 2 + i }, (_, j) =>
                ['acl_probe:initial:/tmp/garda-walk-subjects/protected-' + j, 1]))
        } }
    })) } as WalkResult;
}
const budgets: CounterBaseline = { schema: 1, provenance: 'ACL subject-set and excess-work negative controls', routes: {
    'BLOCKED/unit': { 'subprocess:powershell.exe': { expected: 8, tolerance: 0, constantWithEvents: true, growthTolerance: 0 } }
} };

test('native input profiles require authenticated entry facts or already admitted parent/recipe facts', () => {
    assert.equal(measuredNativeCounterState(undefined, []), undefined);
    assert.equal(measuredNativeCounterState(undefined, [{ type: 'TASK_MODE_ENTERED', details: { profile_policy_snapshot_required: true } }]), undefined);
    const events = [{ type: 'TASK_MODE_ENTERED', details: { profile_policy_snapshot_required: true, profile_policy_snapshot_hash: 'a'.repeat(64) } }];
    const shape = NATIVE_COUNTER_SHAPES.shapes.find(row => row.base_state === null && row.review_types?.length);
    assert.ok(shape);
    const preflight = { type: 'PREFLIGHT_CLASSIFIED', details: { required_reviews: Object.fromEntries(shape.review_types!.map(lane => [lane, true])) } };
    assert.equal(measuredNativeCounterState(undefined, [...events, preflight]), shape.id);
    assert.equal(measuredNativeCounterState(undefined, [], true), 'native-v4-pre-entry');
    assert.equal(measuredNativeCounterState(undefined, [{ type: 'TASK_MODE_ENTERED', details: {} }], true), undefined);
    assert.equal(measuredNativeCounterState('unmeasured-family', []), 'unmeasured-family');
    assert.equal(measuredNativeCounterState('native-child-tree', []), 'native-v4-native-child-tree');
    assert.equal(measuredNativeCounterState('native-api-selected-initial', events), 'native-api-selected-initial');
});

test('PowerShell identities include actual ACL subjects, while same-subject extra queries still fail', () => {
    const changed = fixture(false), extra = fixture(true);
    assert.notDeepEqual(counterIdentities(changed.steps[0])['subprocess:powershell.exe'],
        counterIdentities(changed.steps[1])['subprocess:powershell.exe']);
    assert.equal(analyzeWalkMetrics([changed], budgets, false).anomalies.length, 0);
    assert.ok(analyzeWalkMetrics([extra], budgets, false).anomalies.some(item => item.kind === 'counter-growth'));
    const reduced = verdictResult(changed);
    assert.deepEqual(counterIdentities(reduced.steps[1]), counterIdentities(changed.steps[1]),
        'Shard reduction retains every authority input used by growth attribution.');
    assert.equal(analyzeWalkMetrics([reduced], budgets, false).anomalies.length, 0);
    const over = fixture(false);
    over.steps[2].measurement!.work['process:spawnSync:powershell.exe:principal-query'] = 9;
    assert.ok(analyzeWalkMetrics([over], budgets, false).anomalies.some(item => item.kind === 'counter-budget'));
});

test('one additional timeline identity is bounded to the affected entry and child routes', () => {
    for (const platform of ['linux', 'win32']) {
        const baseline = platformCounterBaseline(process.cwd(), platform);
        for (const [route, state, count] of [
            ['READY/task-id-casing', 'native-v4-pre-entry', 2],
            ['DECOMPOSED/child-task', 'native-v4-native-child-tree', 2],
            ['DECOMPOSED/parent-audit', 'native-v4-task-local-full-suite-child-tree', 4],
            ['DECOMPOSED/parent-audit', 'native-v4-native-child-tree', 4],
            ['DONE/(done)', 'native-v4-native-child-tree', 5]
        ] as const) {
            const budgets = counterBudgets(baseline, route, state)!;
            for (const key of ['timeline_capture:file', 'timeline_revalidate', 'timeline_revalidate:file']) {
                assert.equal(budgets[key].expected + budgets[key].tolerance, count, platform + '/' + route + '/' + key);
            }
        }
    }
});

test('repair handoff and failed TEST plans require the matching current input', () => {
    const child = { gate: 'child-task', reason: 'one independent child', counterState: 'native-v4-task-local-full-suite-child-tree' };
    const repair = { type: 'FULL_SUITE_REPAIR_TASK_MATERIALIZED', details: { child_task_ids: ['T-CASE-F1'] } };
    assert.equal(walkCounterVariant(child, [repair]), 'repair-handoff');
    assert.equal(walkCounterVariant(child, [repair, { type: 'FULL_SUITE_REPAIR_WIP_RESTORED', details: {} }]), undefined);
    assert.equal(walkCounterVariant(child, [{ ...repair, details: { child_task_ids: ['T-A', 'T-B'] } }]), undefined);
    const checklist = { gate: 'next-step-effect', reason: 'ordered effect(s): Materialize the quality-checklist answers template for T-CASE.' };
    const failed = { type: 'REVIEW_RECORDED', details: { review_type: 'test', verdict_token: 'TEST REVIEW FAILED' } };
    assert.equal(walkCounterVariant(checklist, [failed]), 'failed-test-checklist');
    assert.equal(walkCounterVariant(checklist, [{ type: 'REVIEW_RECORDED', details: { review_type: 'test', cadence_failed: true } }]), 'failed-test-checklist');
    assert.equal(walkCounterVariant(checklist, [{ ...failed, details: { ...failed.details, cadence_failed: false } }]), undefined);
    assert.equal(walkCounterVariant(checklist, [failed, { type: 'REVIEW_CYCLE_RESTARTED', details: {} }]), 'failed-test-checklist');
    const reused = { type: 'REVIEW_RECORDED', details: { review_type: 'code', cadence_failed: false } };
    const restart = (lane: string) => ({ type: 'REVIEW_CYCLE_RESTARTED', details: {
        status: 'PASSED', authoritative_review_decision: { status: 'READY', current_review_type: lane, category: 'leaf_test' }
    } });
    const recorded = { type: 'REVIEW_RECORDED', details: { review_type: 'test', cadence_failed: false } };
    assert.equal(walkCounterVariant(checklist, [recorded, reused, restart('test')]), 'failed-test-checklist');
    assert.equal(walkCounterVariant(checklist, [failed, restart('code')]), undefined);
    assert.equal(walkCounterVariant(checklist, [recorded, reused, restart('test'), { type: 'TASK_MODE_ENTERED', details: {} }]), undefined);
    for (const type of ['TASK_MODE_ENTERED', 'TASK_DISCARDED', 'TASK_RESET', 'TASK_MODE_RESET']) {
        const boundary = { type, details: {} };
        assert.equal(walkCounterVariant(checklist, [failed, boundary, { type: 'PREFLIGHT_CLASSIFIED', details: {} }]), undefined);
        assert.equal(walkCounterVariant(child, [repair, boundary]), undefined);
    }
    assert.equal(walkCounterVariant(checklist, []), undefined);
    assert.equal(walkCounterVariant(checklist, [failed, { type: 'QUALITY_CHECKLIST_RECORDED', details: {} }]), undefined);
    assert.equal(walkCounterVariant({ ...checklist, reason: 'ordered effect(s): Restore task history.' }, [failed]), undefined);
});

test('follow-up publication costs expire on entry, invalidation and superseding completion', () => {
    for (const [gate, type] of [['task-audit-summary', 'REVIEW_FOLLOW_UP_CHILD_PUBLISHED'],
        ['materialize-review-follow-up-tasks', 'REVIEW_FOLLOW_UP_PUBLICATION_AUTHORIZED']]) {
        const step = { gate, reason: '', counterState: 'native-v4-task--code+test' };
        const evidence = { type, details: {} };
        assert.equal(walkCounterVariant(step, [evidence]), 'review-follow-up');
        for (const boundary of ['TASK_MODE_ENTERED', 'TASK_DISCARDED', 'TASK_RESET', 'PREFLIGHT_CLASSIFIED',
            'COMPILE_GATE_PASSED', 'COMPILE_GATE_FAILED', 'REVIEW_RECORDED', 'REVIEW_GATE_FAILED', 'REVIEW_GATE_PASSED',
            'REVIEW_GATE_PASSED_WITH_OVERRIDE', 'COMPLETION_GATE_FAILED', 'COMPLETION_GATE_PASSED']) {
            assert.equal(walkCounterVariant(step, [evidence, { type: boundary, details: {} }]), undefined, boundary);
        }
    }
});

test('a failed TEST checklist cannot replace a parent or repair tree budget', () => {
    for (const platform of ['linux', 'win32']) {
        const baseline = platformCounterBaseline(process.cwd(), platform);
        for (const [counterState, limit] of [
            ['native-v4-native-child-tree', 44], ['native-v4-task-local-full-suite-child-tree', 28]
        ] as const) {
            const result = fixture(false);
            result.steps.length = 1;
            const step = result.steps[0];
            Object.assign(step, { route: 'READY/next-step-effect', counterState, counterVariant: 'failed-test-checklist' });
            const work = Object.fromEntries(Array.from({ length: limit / 2 }, (_, index) => ['process:execFileSync:git:' + index, 2]));
            step.measurement = { ...step.measurement!, work };
            const hits = () => analyzeWalkMetrics([verdictResult(result)], baseline, false).anomalies;
            assert.deepEqual(hits(), []);
            step.measurement = { ...step.measurement, work: { ...work, 'process:execFileSync:git:extra': 1 } };
            assert.ok(hits().some(row => row.metric === 'subprocess:git' && row.limit === limit));
        }
    }
});

test('named Git budgets retain the ordinary ceiling and reject one extra call or a repeated query', () => {
    for (const platform of ['linux', 'win32']) {
        const baseline = platformCounterBaseline(process.cwd(), platform);
        for (const [route, counterState, counterVariant, ordinary, limit] of [
            ['READY/next-step-effect', 'native-v4-task--code+test', 'failed-test-checklist', 2, 10],
            ['READY/child-task', 'native-v4-task-local-full-suite-child-tree', 'repair-handoff', 0, 6]
        ] as const) {
            const git = counterBudgets(baseline, route, counterState)!['subprocess:git'];
            assert.equal(git.expected + git.tolerance, ordinary);
            const result = fixture(false);
            result.steps.length = 1;
            const step = result.steps[0];
            Object.assign(step, { route, counterState, counterVariant });
            const hits = () => analyzeWalkMetrics([verdictResult(result)], baseline, false).anomalies;
            const work = Object.fromEntries(Array.from({ length: limit / 2 }, (_, index) => ['process:execFileSync:git:' + index, 2]));
            step.measurement = { ...step.measurement!, work };
            assert.deepEqual(hits(), []);
            step.measurement = { ...step.measurement, work: { ...work, 'process:execFileSync:git:extra': 1 } };
            assert.ok(hits().some(row => row.metric === 'subprocess:git' && row.limit === limit));
            step.measurement = { ...step.measurement, work: { 'process:execFileSync:git:dup': 3 } };
            assert.ok(hits().some(row => row.metric.endsWith(':repeated')));
        }
    }
});


test('Linux measured budgets keep ordinary and same-state Git ceilings and prohibit Windows ACL tools', () => {
    const root = process.cwd(), windows = platformCounterBaseline(root, 'win32'), linux = platformCounterBaseline(root, 'linux');
    assert.ok(Object.keys(linux.routes).length > 100);
    assert.match(linux.provenance, /native Linux/u);
    for (const state of [undefined, ...Object.keys(windows.states ?? {})]) for (const route of Object.keys(linux.routes)) {
        const measured = counterBudgets(linux, route, state)!, reference = counterBudgets(windows, route, state);
        assert.equal(measured['subprocess:icacls.exe'].expected + measured['subprocess:icacls.exe'].tolerance, 0);
        assert.equal(measured['subprocess:powershell.exe'].expected + measured['subprocess:powershell.exe'].tolerance, 0);
        const git = measured['subprocess:git'], cap = reference?.['subprocess:git'];
        if (git) assert.ok(git.expected + git.tolerance <= (cap ? cap.expected + cap.tolerance : 0), route + '/' + state);
        for (const budget of Object.values(measured)) assert.equal(budget.growthTolerance ?? 0, 0);
    }
});
