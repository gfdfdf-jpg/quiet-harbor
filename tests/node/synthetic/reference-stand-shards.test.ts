import './engine/walk-route-observer';
import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { constants as bufferConstants } from 'node:buffer';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { mergeReferenceShards, sealReferenceShard, type ShardIdentity } from './engine/reference-shards';
import { batchSweepFamilies, parseStandShard, partitionWalkWork, shardPlan, sweepWork, workCost, workIds } from './engine/walk-sharding';

import { walkHash, atomicWalkJson, atomicWalkText, readWalkResultIndex, walkResultIndex, WalkRunStore } from './engine/walk-run-store';
import { judgeWalk } from './engine/walk-verdict';
import { collectFieldDecisions, readFieldDecisions } from './engine/walk-field-decisions';
import { platformCounterBaseline } from './engine/walk-platform-baselines';
import { buildStandSummary, renderStandSummary, type SummaryInput } from './engine/stand-summary';
import { stackReviewResults } from './engine/walk-stack-review-scenarios';
import type { WalkReport } from './engine/walk-report';
import { standCheckPlan } from './engine/stand-check-plan';
import { propertyTrace, readStandProperties } from './engine/stand-properties';
import type { WalkResult } from './engine/navigator-walk';
import type { StandFinding } from '../../../scripts/node-foundation/synthetic/model';
import { NEUTRAL_STAND_STAGE, STAND_STAGES, standStage, standStageOfStack, walkRunPlan } from './engine/walk-plan';
import { STACK_MANIFESTS } from './engine/walk-stack-fixtures';
import { commonReviewMatrixCells } from './engine/common-review-matrix';
import { WALK_SCENARIOS } from './engine/walk-scenarios';
import { configureTimingSession, finishTimingSession, type TimingReport } from './engine/step-timing-session';

test('large checkpoints distribute paired replays without losing disturbances or sharing controls', () => {
    const injection = { seed: 1, baseline: 'clean-pass', step: 2, gate: null, disturbances: [] };
    const variants = Array.from({ length: 313 }, (_, i) => ({ id: 'sweep-unit-' + i, injection }));
    const items = batchSweepFamilies([{ baseline: injection.baseline, variants }]);
    assert.deepEqual(batchSweepFamilies([{ baseline: injection.baseline, variants: [...variants].reverse() }]), items);
    const bins = partitionWalkWork(items, 128).filter(bin => bin.length);
    assert.equal(bins.length, 10);
    const ids = bins.flat().map(workIds);
    assert.ok(ids.every(batch => batch.length <= 33 && batch[0].startsWith('checkpoint-control-clean-pass-s2-b')));
    assert.equal(new Set(ids.map(batch => batch[0])).size, bins.length);
    assert.deepEqual(ids.flatMap(batch => batch.slice(1)).sort(), variants.map(v => v.id).sort());
});

const MAX_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;
const ids = ['clean-pass', 'document-only', 'security-refactor-pass'];
const source = { unit: 'immutable-source', platform: process.platform };
const identity: ShardIdentity = { source, seed: '1785881697', level: 'full', provider: 'Codex', reviewStacks: '3', only: ids.join(','), ci: true };
const contractSource = fs.readFileSync('tests/node/policy/stack-universal-gates-contract.test.ts', 'utf8');
const checks: SummaryInput['checks'] = ['contract', ...standCheckPlan('full', contractSource)
    .filter(check => check.phase !== 'timing').map(check => check.id)]
    .map(id => ({ id, log: id + '.log', status: 'PASS', executed_tests: ['unit witness'], oracles_executed: ['route-coverage', 'work-budgets'] }));
for (const check of checks) {
    const declared = readStandProperties(path.resolve('.')).checks.filter(item => item.run === check.id);
    check.executed_tests = declared.flatMap(item => item.cases ?? item.tests ?? []);
    check.oracles_executed = declared.filter(item => item.symbol).map(item => item.id);
}
const input: SummaryInput = { level: 'full', final: true, partial: true, ci: true, timingRequested: false,
    checks, baselineProblems: [], traceProblems: [], policyFindings: [] };
function result(id: string, gate: string): WalkResult {
    return { scenarioId: id, outcome: 'done', detail: '', steps: [{ index: 0, gate, status: 'BLOCKED', route: 'BLOCKED/' + gate,
        navigatorMs: 10, taskEvents: 0, command: '', commandMs: 0, exitCode: 0, output: '', reason: '', workspaceSha256: 'unit',
        routes: [], measurement: { work: {}, io: {}, phases_ms: {} } }],
    events: [], reviews: [], reviewsByLane: {} };
}
const results = ids.map((id, index) => result(id, ['compile-gate', 'completion-gate', 'required-reviews-check'][index]));
const finding: StandFinding = { layer: 'walk', kind: 'contract', id: 'walk:reviews:clean-pass:unit-witness', summary: 'Known finding stays red', detail: {} };
function fixture(root: string, findings: StandFinding[] = [], records: WalkResult[] = results) {
    for (let index = 1; index <= 2; index++) {
        const directory = path.join(root, 'inputs', 'shard-' + index), shard = { index, total: 2 };
        const plan = shardPlan(ids.map(baseline => ({ baseline })), shard);
        const selected = records.filter(item => plan.assigned.includes(item.scenarioId));
        const inputs = { source }, manifest = { shard, runInputsHash: walkHash(inputs) };
        const store = new WalkRunStore(path.join(directory, 'walk'), walkHash(manifest));
        for (const item of selected) store.save({ result: item, findings: item.scenarioId === ids[0] ? findings : [] });
        atomicWalkJson(path.join(directory, 'walk/run-manifest.json'), manifest);
        atomicWalkJson(path.join(directory, 'walk/run-inputs.json'), inputs);
        atomicWalkJson(path.join(directory, 'walk/shard-plan.json'), plan);
        atomicWalkJson(path.join(directory, 'walk/results.json'), walkResultIndex(store, selected.map(item => item.scenarioId), [],
            selected.some(item => item.scenarioId === ids[0]) ? findings : []));
        const shardChecks = (index === 1 ? checks : checks.filter(check => check.id === 'walk')).map(check => check.id === 'walk'
            ? { ...check, oracles_executed: check.oracles_executed?.filter(id => id !== 'adapter-parity') } : check);
        sealReferenceShard(directory, identity, shard, { ...input, checks: shardChecks });
    }
}
function temporary(run: (root: string) => void) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-shards-unit-'));
    const saved = { ...process.env };
    try { run(root); } finally { process.env = saved; fs.rmSync(root, { recursive: true, force: true }); }
}
test('packing is deterministic from IDs, discovery independent, cost balanced, and keeps checkpoint controls with variants', () => {
    for (const value of ['0/2', '3/2', '1/0', '1/257', '1.5/2', '1/2junk']) assert.throws(() => parseStandShard(value));
    const items = ['parent', 'document-only', 'clean-pass', 'review-edit', 'extra', 'a4-generic', 'long-gate-tour'].map(baseline => ({ baseline }));
    const forward = partitionWalkWork(items, 3), backward = partitionWalkWork([...items].reverse(), 3);
    assert.deepEqual(forward, backward);
    const costs = forward.map(bin => bin.reduce((sum, item) => sum + workCost(item), 0));
    assert.ok(Math.max(...costs) - Math.min(...costs) <= Math.max(...items.map(workCost)));
    assert.deepEqual(forward.flat().flatMap(workIds).sort(), items.flatMap(workIds).sort());
    const family = { baseline: 'clean-pass', variants: [{ id: 'sweep-unit', injection: { seed: 1, baseline: 'clean-pass', step: 2, gate: null, disturbances: [] } }] };
    const packed = partitionWalkWork([...items, family], 3);
    assert.equal(packed.flat().filter(item => item.variants).length, 1);
    assert.deepEqual(workIds(packed.flat().find(item => item.variants)!), ['checkpoint-control-clean-pass-s2', 'sweep-unit']);
});
test('all review stacks enables every deep scenario on full and sweep while rotation defaults stay unchanged', () => {
    const allIds = WALK_SCENARIOS.map(item => item.id), deep = allIds.filter(id => id.startsWith('deep-stack-'));
    for (const level of ['full', 'sweep']) {
        const plan = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: level, GARDA_SYNTHETIC_REVIEW_STACKS: 'all' }, allIds);
        assert.deepEqual(plan.scenarioIds.filter(id => id.startsWith('deep-stack-')), deep);
        assert.ok(plan.reviewRotation.families.every(family => family.stacks.length === 21));
    }
    assert.equal(walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full' }, allIds).scenarioIds.filter(id => id.startsWith('deep-stack-')).length, 0);
    // seeded: the default seeded rotation (unknown-quartz, three known stacks and permanent pairs) also runs at full,
    // exactly as sweep selects it; every other full scenario is unchanged.
    const seeded = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_REVIEW_STACKS: 'seeded' }, allIds);
    const sweepDeep = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'sweep' }, allIds).scenarioIds.filter(id => id.startsWith('deep-stack-'));
    assert.deepEqual(seeded.scenarioIds.filter(id => id.startsWith('deep-stack-')), sweepDeep);
    assert.ok(seeded.reviewRotation.families.every(family => family.stacks.includes('unknown-quartz') && family.stacks.length >= 4));
    assert.deepEqual(seeded.scenarioIds.filter(id => !id.startsWith('deep-stack-')),
        walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full' }, allIds).scenarioIds);
    assert.ok(walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'sweep' }, allIds).scenarioIds.filter(id => id.startsWith('deep-stack-')).length < deep.length);
});
test('stand stages put every stack in exactly one stage, default to the whole stand and partition the full plan and review matrix', () => {
    const stacks = Object.values(STAND_STAGES).flat();
    assert.deepEqual([...stacks].sort(), STACK_MANIFESTS.map(manifest => manifest.id).sort(), 'every catalogued stack has a stage');
    assert.equal(new Set(stacks).size, stacks.length, 'no stack is in two stages');
    const { STAGES } = require(path.resolve('scripts/ci/reference-stand-matrix.cjs')) as { STAGES: string[] };
    assert.deepEqual(STAGES, ['all', ...Object.keys(STAND_STAGES)], 'dispatch choices name the same stages');
    assert.equal(standStage(undefined), 'all'); assert.equal(standStage(''), 'all');
    for (const unknown of ['unknown', 'JVM', 'jvm,js-ts', 'constructor', 'toString']) assert.throws(() => standStage(unknown), /Unknown stand stage/u, unknown);
    assert.throws(() => standStageOfStack('cobol'), /no stand stage/u);
    assert.equal(standStageOfStack(null), NEUTRAL_STAND_STAGE);
    const allIds = WALK_SCENARIOS.map(item => item.id);
    for (const reviewStacks of ['all', 'seeded', undefined]) {
        const env = { GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_SEED: '1785881697', GARDA_SYNTHETIC_REVIEW_STACKS: reviewStacks };
        const whole = walkRunPlan(env, allIds);
        assert.equal(whole.stage, 'all');
        assert.deepEqual(walkRunPlan({ ...env, GARDA_SYNTHETIC_WALK_STAGE: 'all' }, allIds), whole, 'all is the default');
        const staged = Object.keys(STAND_STAGES).map(stage => walkRunPlan({ ...env, GARDA_SYNTHETIC_WALK_STAGE: stage }, allIds).scenarioIds);
        assert.ok(staged.every(ids => ids.length), 'no stage is empty');
        assert.deepEqual(staged.flat().sort(), [...whole.scenarioIds].sort(), 'the stages are a disjoint cover of the full plan');
        // Adapter parity compares an adapter case with its generic peer: both stay in one stage.
        for (const ids of staged) for (const id of ids.filter(id => /-auto(?:-|$)/u.test(id)))
            assert.ok(ids.includes(id.replace(/-auto(?=-|$)/u, '-generic')) || !whole.scenarioIds.includes(id.replace(/-auto(?=-|$)/u, '-generic')), id);
    }
    const neutral = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_WALK_STAGE: NEUTRAL_STAND_STAGE }, allIds).scenarioIds;
    assert.ok(['clean-pass', 'document-only', 'coverage-no-op'].every(id => neutral.includes(id)), 'stack-neutral scenarios run in the neutral stage');
    assert.ok(walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_WALK_STAGE: 'jvm' }, allIds).scenarioIds
        .includes('stack-spring-maven-a1-generic'));
    for (const invalid of [{ GARDA_SYNTHETIC_WALK_LEVEL: 'sweep' }, { GARDA_SYNTHETIC_WALK_LEVEL: 'sample' },
        { GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_WALK_ONLY: 'clean-pass' },
        { GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_WALK_DISTURBANCE: 'repeat-last' }])
        assert.throws(() => walkRunPlan({ ...invalid, GARDA_SYNTHETIC_WALK_STAGE: 'jvm' }, allIds), /stand stage/u, JSON.stringify(invalid));
    assert.throws(() => walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: 'full', GARDA_SYNTHETIC_WALK_STAGE: 'other' }, allIds), /Unknown stand stage/u);
    // The common review matrix uses the same map: every cell is judged in exactly one stage.
    const cells = commonReviewMatrixCells(), byStage = Object.keys(STAND_STAGES).map(stage => cells.filter(cell => standStageOfStack(cell.stack) === stage));
    assert.ok(byStage.every(stage => stage.length));
    assert.deepEqual(byStage.flat().map(cell => cell.id).sort(), cells.map(cell => cell.id).sort());
});
test('a stage verdict still requires its own stacks compact review cases and names the stage in its scope', () => {
    const families = ['review-edit', 'lost-evidence', 'reset-and-wrong-gate'];
    const missing = (summary: ReturnType<typeof buildStandSummary>) => summary.pillars.review_logic.reasons.filter(reason => reason.startsWith('Missing compact review case')).sort();
    const summaryFor = (input: Partial<SummaryInput>, results: WalkResult[] = []) => buildStandSummary({ level: 'full', final: true, partial: true, baselineProblems: [], timingRequested: false,
        checks: ['walk', 'contract', 'fixture-contract', 'economy', 'policy-reuse'].map(id => ({ id, status: 'PASS' as const, log: id + '.log' })),
        walk: { findings: [], anomalies: [], scenarios: [], stackReviewLogic: stackReviewResults(results, []) } as unknown as WalkReport, ...input });
    const staged = summaryFor({ stage: 'jvm' });
    assert.deepEqual(missing(staged), STAND_STAGES.jvm.flatMap(stack => families.map(family => 'Missing compact review case: stack-' + stack + '-' + family)).sort(),
        'a stage run checks exactly its own stacks');
    assert.equal(staged.pillars.review_logic.verdict, 'FAIL');
    const complete = STAND_STAGES.jvm.flatMap(stack => families.map(family => ({ scenarioId: 'stack-' + stack + '-' + family, outcome: 'done', detail: '',
        steps: [], events: [], reviewsByLane: {}, reviews: [] }) as unknown as WalkResult));
    assert.deepEqual(missing(summaryFor({ stage: 'jvm' }, complete)), [], 'other stages stacks are not required in a jvm stage');
    assert.deepEqual(missing(summaryFor({})), [], 'an --only selection is not a complete stage');
    assert.deepEqual(missing(summaryFor({ stage: 'jvm', shard: { index: 1, total: 2 } })), [], 'a shard never judges completeness');
    assert.ok(missing(summaryFor({ partial: false })).length > STAND_STAGES.jvm.length * families.length, 'the whole stand checks every stack');
    assert.equal(staged.scope, 'stage jvm only');
    assert.match(renderStandSummary(staged), /^FAIL; final; level full; stage jvm only[.]$/mu);
    assert.equal(summaryFor({}).scope, 'selected scenarios only');
    assert.equal(summaryFor({ partial: false }).scope, 'complete level');
    assert.match(renderStandSummary(summaryFor({ partial: false })), /^FAIL; final; level full; complete level[.]$/mu);
});
test('a failed field check keeps sealed scenarios in a red summary even when an older shard has no index', () => temporary(root => {
    fixture(root);
    const directory = path.join(root, 'inputs/shard-1'), walk = path.join(directory, 'walk');
    fs.writeFileSync(path.join(walk, 'field-decisions.tap'), '# pass 24\n# fail 1\n');
    const findings: StandFinding[] = [];
    assert.deepEqual(collectFieldDecisions(() => readFieldDecisions(walk), findings), []);
    assert.deepEqual(findings.map(item => item.id), ['walk:field-decisions']);
    const reseal = (status: 'PASS' | 'FAIL') => sealReferenceShard(directory, identity, { index: 1, total: 2 },
        { ...input, checks: checks.map(check => check.id === 'walk' ? { ...check, status } : check) });
    const index = path.join(walk, 'results.json');
    atomicWalkJson(index, { ...readWalkResultIndex(index), executionFindings: findings });
    reseal('FAIL');
    const output = path.join(root, 'indexed');
    assert.equal(mergeReferenceShards(path.join(root, 'inputs'), output, source).verdict, 'FAIL');
    assert.equal(fs.readFileSync(path.join(output, 'walk/field-decisions.tap'), 'utf8'), '# pass 24\n# fail 1\n');
    assert.equal(readWalkResultIndex(path.join(output, 'walk/results.json')).findings
        .filter(item => item.id === 'walk:field-decisions').length, 1);
    fs.unlinkSync(index);
    reseal('PASS');
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'missing'), source), /results.json/u);
    reseal('FAIL');
    const summary = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source);
    assert.equal(summary.verdict, 'FAIL');
    assert.deepEqual(readWalkResultIndex(path.join(root, 'merged/walk/results.json')).records.map(item => item.id).sort(), [...ids].sort());
    const files = path.join(walk, 'scenarios');
    fs.unlinkSync(path.join(files, fs.readdirSync(files)[0]));
    reseal('FAIL');
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'incomplete'), source), /no verified scenario/u);
}));

for (const findings of [[], [finding]]) test('single and merged verdicts, findings, coverage, counters, economy and property trace (findings=' + findings.length + ')', () => temporary(root => {
    fixture(root, findings);
    const walk = judgeWalk(results, findings, 'full', true), properties = readStandProperties(path.resolve('.'));
    const singleInput = { ...input, walk, checks: checks.map(check => check.id === 'walk' && walk.findings.length ? { ...check, status: 'FAIL' as const } : check) };
    const single = buildStandSummary({ ...singleInput, traceability: propertyTrace(properties, { ...singleInput, only: ids }) });
    const merged = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source);
    // Merged evidence names walk.log (the shard artifacts holding the raw records) instead of a walk/scenarios/ copy.
    const navigator = single.pillars.navigator_correctness;
    navigator.details = navigator.details.map(file => file === 'walk/scenarios/' ? 'walk.log' : file);
    assert.deepEqual(merged.pillars, single.pillars);
    assert.deepEqual(merged.traceability, single.traceability);
    assert.deepEqual(merged.totals, single.totals);
    assert.equal(merged.verdict, single.verdict);
    if (process.platform === 'win32' && !findings.length) assert.equal(single.verdict, 'PASS');
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'merged/walk/navigator-walk.json'), 'utf8')) as ReturnType<typeof judgeWalk>;
    assert.deepEqual(raw.findings, JSON.parse(JSON.stringify(walk.findings)));
    assert.deepEqual(raw.metrics, walk.metrics);
    for (const gate of ['compile-gate', 'completion-gate', 'required-reviews-check'])
        assert.ok(raw.coverage.gates.find(item => item.id === 'gate:' + gate)!.steps > 0);
    assert.equal(merged.speed.step_timing, 'INCONCLUSIVE');
    // T-486: raw shards are not copied into the verdict again; walk.log points at each shard's own artifact input.
    assert.equal(fs.existsSync(path.join(root, 'merged/shards')), false);
    assert.match(fs.readFileSync(path.join(root, 'merged/walk.log'), 'utf8'), /^Raw shard evidence: shard 1 artifact input shard-1\/walk[.]log$/mu);
    assert.equal(buildStandSummary({ ...input, shard: { index: 1, total: 2 } }).verdict, 'PARTIAL');
    assert.equal(buildStandSummary({ ...input, shard: { index: 1, total: 2 } }).state, 'partial');
}));
test('a result set beyond the single-string limit is written, indexed, verified and merged record by record', () => temporary(root => {
    // Each record fits in one string; the set does not. JSON escapes a control character in six characters, so one shared
    // 31M-character string serializes to about 186M characters per record while the set stays small in memory.
    const noise = '\u0001'.repeat(31_000_000);
    const large = results.map(item => ({ ...item, steps: item.steps.map(step => ({ ...step, output: noise, measurement: { phases_ms: {}, work: {
        'payload_read:/tmp/garda-walk-unit/TASK.md': 1, 'visit:derivation_descriptor_value': 9 } } })) }));
    const parts = large.map(item => JSON.stringify(item));
    assert.ok(parts.every(part => part.length < MAX_STRING_LENGTH));
    assert.ok(parts.reduce((sum, part) => sum + part.length, 0) + parts.length + 1 > MAX_STRING_LENGTH, 'The old results.json text cannot exist');
    // Streaming serialization is byte-identical to JSON.stringify, for the hash and for the file.
    const expected = (suffix: string) => {
        const hash = createHash('sha256');
        parts.forEach((part, index) => hash.update((index ? ',' : '[') + part));
        return hash.update(']' + suffix).digest('hex');
    };
    assert.equal(walkHash(large), expected(''));
    const file = path.join(root, 'large.json');
    atomicWalkJson(file, large);
    const written = createHash('sha256'), descriptor = fs.openSync(file, 'r'), buffer = Buffer.alloc(1 << 24);
    try { for (let count; (count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0;) written.update(buffer.subarray(0, count)); }
    finally { fs.closeSync(descriptor); }
    assert.equal(written.digest('hex'), expected('\n'));
    fs.rmSync(file);
    parts.length = 0;
    fixture(root, [], large);
    const shardIndexes = [1, 2].map(index => readWalkResultIndex(path.join(root, 'inputs', 'shard-' + index, 'walk/results.json')));
    // The shard index is a few hundred bytes; the records it names are the only copy of the results.
    for (const index of [1, 2]) assert.ok(fs.statSync(path.join(root, 'inputs', 'shard-' + index, 'walk/results.json')).size < 4096);
    const summary = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source);
    assert.equal(summary.totals.scenarios, ids.length);
    const merged = readWalkResultIndex(path.join(root, 'merged/walk/results.json'));
    assert.deepEqual(merged.records.map(entry => entry.id).sort(), [...ids].sort());
    assert.deepEqual(Object.fromEntries(merged.records.map(entry => [entry.id, entry.digest])),
        Object.fromEntries(shardIndexes.flatMap(index => index.records).map(entry => [entry.id, entry.digest])));
    const report = JSON.parse(fs.readFileSync(path.join(root, 'merged/walk/navigator-walk.json'), 'utf8')) as ReturnType<typeof judgeWalk>;
    const single = judgeWalk(large, [], 'full', true);
    assert.deepEqual(report.metrics, single.metrics);
    assert.deepEqual(report.findings, JSON.parse(JSON.stringify(single.findings)));
    // A record altered after sealing is still refused, even when the envelope is resealed around it.
    const directory = path.join(root, 'inputs/shard-1/walk/scenarios'), victim = path.join(directory, fs.readdirSync(directory)[0]);
    const record = JSON.parse(fs.readFileSync(victim, 'utf8')) as { result: WalkResult };
    record.result.steps[0].output = noise.slice(1);
    atomicWalkJson(victim, record);
    sealReferenceShard(path.join(root, 'inputs/shard-1'), identity, { index: 1, total: 2 }, { ...input, checks });
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'tampered'), source), /tampered scenario/u);
}));
test('sweep merge independently reconstructs variants and requires the family completion checksum', () => temporary(root => {
    const baselines = results.map(item => ({ result: item, scenario: WALK_SCENARIOS.find(scenario => scenario.id === item.scenarioId)! }));
    const family = sweepWork(baselines, Number(identity.seed))[0];
    assert.ok(family?.variants?.length);
    const common = { ...identity, only: family.variants.map(variant => variant.id).join(',') };
    const items = [...ids.map(baseline => ({ baseline })), family];
    const records = [...results, ...workIds(family).map(id => ({ ...result(id, 'compile-gate'), checkpointControl: id.startsWith('checkpoint-control-')
        ? { baseline: family.baseline, step: family.variants![0].injection.step } : undefined }))];
    for (let index = 1; index <= 2; index++) {
        const shard = { index, total: 2 }, directory = path.join(root, 'inputs', String(index)), plan = shardPlan(items, shard);
        const inputs = { source }, manifest = { shard, runInputsHash: walkHash(inputs) };
        const store = new WalkRunStore(path.join(directory, 'walk'), walkHash(manifest));
        const selected = records.filter(item => plan.assigned.includes(item.scenarioId));
        for (const item of selected) store.save({ result: item, findings: [] });
        if (plan.assigned.includes(workIds(family)[0])) store.finishFamily(workIds(family));
        atomicWalkJson(path.join(directory, 'walk/run-manifest.json'), manifest);
        atomicWalkJson(path.join(directory, 'walk/run-inputs.json'), inputs);
        atomicWalkJson(path.join(directory, 'walk/shard-plan.json'), plan);
        atomicWalkJson(path.join(directory, 'walk/results.json'), walkResultIndex(store, selected.map(item => item.scenarioId), [], []));
        sealReferenceShard(directory, common, shard, { ...input, checks: index === 1 ? checks : checks.filter(check => check.id === 'walk') });
    }
    const summary = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source);
    assert.equal(summary.totals.scenarios, records.length);
    const scenarios = (index: number) => path.join(root, 'inputs', String(index), 'walk/scenarios');
    for (const index of [1, 2]) fs.renameSync(scenarios(index), path.join(root, 'raw-' + index));
    const fetch = (index: number, directory: string) => {
        assert.equal(fs.existsSync(scenarios(3 - index)), false, 'release each shard before fetching another');
        fs.cpSync(path.join(root, 'raw-' + index), directory, { recursive: true });
    };
    let downloads = 0;
    const streamed = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'streamed'), source, (index, directory) => {
        if (++downloads === 1) {
            fs.writeFileSync(path.join(directory, 'partial'), 'incomplete');
            throw new Error('transfer interrupted');
        }
        assert.deepEqual(fs.readdirSync(directory), []);
        fetch(index, directory);
    });
    assert.equal(downloads, 3);
    assert.deepEqual(streamed.totals, summary.totals);
    assert.equal(streamed.verdict, summary.verdict);
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'broken'), source, (index, directory) => {
        fetch(index, directory);
        fs.appendFileSync(path.join(directory, fs.readdirSync(directory)[0]), 'broken');
    }), /Tampered shard evidence/u);
    for (const index of [1, 2]) fs.renameSync(path.join(root, 'raw-' + index), scenarios(index));
    const owner = partitionWalkWork(items, 2).findIndex(bin => bin.some(item => item.variants)) + 1;
    const directory = path.join(root, 'inputs', String(owner)), families = path.join(directory, 'walk/families');
    const marker = path.join(families, fs.readdirSync(families)[0]);
    fs.writeFileSync(marker, '{}');
    // Reseal the envelope so the immutable family marker, rather than just the outer file checksum, rejects it.
    sealReferenceShard(directory, common, { index: owner, total: 2 }, { ...input, checks: owner === 1 ? checks : checks.filter(check => check.id === 'walk') });
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'tampered'), source), /checkpoint family:.*mismatched run hash/su);
    fs.unlinkSync(marker);
    sealReferenceShard(directory, common, { index: owner, total: 2 }, { ...input, checks: owner === 1 ? checks : checks.filter(check => check.id === 'walk') });
    assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'missing'), source), (error: Error) =>
        error.message.includes('shard ' + owner + ', ' + workIds(family)[0] + ': missing completion marker'));
}));
test('worker job copies excluded from the shard upload are not needed to merge (T-486)', () => temporary(root => {
    for (const index of [1, 2]) {
        for (const job of ['walk/full-job-0', 'walk/ordinary-job-1', 'baselines-job-2']) {
            fs.mkdirSync(path.join(root, 'inputs', 'shard-' + index, job), { recursive: true });
            fs.writeFileSync(path.join(root, 'inputs', 'shard-' + index, job, 'copy.txt'), 'worker copy');
        }
    }
    fixture(root);
    // The workflow upload drops exactly these working copies, as the merge's own evidence filter does.
    for (const index of [1, 2]) for (const job of ['walk/full-job-0', 'walk/ordinary-job-1', 'baselines-job-2'])
        fs.rmSync(path.join(root, 'inputs', 'shard-' + index, job), { recursive: true, force: true });
    const summary = mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source);
    assert.equal(summary.totals.scenarios, ids.length);
    const workflow = fs.readFileSync(path.resolve('.github/workflows/reference-stand.yml'), 'utf8');
    for (const prefix of ['', 'walk/']) for (const stage of ['full', 'ordinary', 'sweep', 'baselines'])
        assert.ok(workflow.includes('!${{ runner.temp }}/reference-shard/' + prefix + stage + '-job-*/**'), prefix + stage);
    // A crashed worker's log stays in the upload: the last matching upload pattern wins, so it follows the exclusions.
    const upload = workflow.slice(workflow.indexOf('!${{ runner.temp }}/reference-shard/walk/baselines-job-*/**'));
    for (const prefix of ['', 'walk/']) {
        assert.ok(upload.includes('\n            ${{ runner.temp }}/reference-shard/' + prefix + '*-job-*/**/worker.log\n'), prefix);
    }
    // The merge ignores the uploaded worker logs: they are diagnostics, not shard evidence.
    for (const index of [1, 2]) {
        fs.mkdirSync(path.join(root, 'inputs', 'shard-' + index, 'walk/full-job-0'), { recursive: true });
        fs.writeFileSync(path.join(root, 'inputs', 'shard-' + index, 'walk/full-job-0', 'worker.log'), 'crash');
    }
    assert.equal(mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged-logs'), source).totals.scenarios, ids.length);
}));
test('merge refuses missing, duplicate, mixed identity, omitted planned scenarios and altered raw or sealed evidence', () => {
    const cases: Array<(root: string) => void> = [
        root => fs.renameSync(path.join(root, 'inputs/shard-2/shard-result.json'), path.join(root, 'missing.json')),
        root => fs.cpSync(path.join(root, 'inputs/shard-1'), path.join(root, 'inputs/duplicate'), { recursive: true }),
        root => {
            const file = path.join(root, 'inputs/shard-2/shard-result.json');
            const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
            artifact.identity.seed = '1'; const { digest: _digest, ...body } = artifact; artifact.digest = walkHash(body); atomicWalkJson(file, artifact);
        },
        // Field case (reference stand run 48346934122): a runner image rollout gave some shards another Node patch release.
        root => {
            const file = path.join(root, 'inputs/shard-2/shard-result.json');
            const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
            artifact.identity.source.node = 'v24.23.0'; const { digest: _digest, ...body } = artifact; artifact.digest = walkHash(body); atomicWalkJson(file, artifact);
        },
        root => {
            const file = path.join(root, 'inputs/shard-2/shard-result.json');
            const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
            artifact.summaryInput.policyFindings = [finding];
            const { digest: _digest, ...body } = artifact; artifact.digest = walkHash(body); atomicWalkJson(file, artifact);
        },
        root => {
            const file = path.join(root, 'inputs/shard-2/shard-result.json');
            const artifact = JSON.parse(fs.readFileSync(file, 'utf8'));
            artifact.assigned = []; const { digest: _digest, ...body } = artifact; artifact.digest = walkHash(body); atomicWalkJson(file, artifact);
        },
        root => fs.appendFileSync(path.join(root, 'inputs/shard-2/walk/results.json'), ' '),
        root => {
            const directory = path.join(root, 'inputs/shard-2/walk/scenarios');
            fs.appendFileSync(path.join(directory, fs.readdirSync(directory)[0]), ' ');
        }
    ];
    for (const mutate of cases) temporary(root => {
        fixture(root); mutate(root);
        assert.throws(() => mergeReferenceShards(path.join(root, 'inputs'), path.join(root, 'merged'), source));
        assert.ok(!fs.existsSync(path.join(root, 'merged/summary.json')));
    });
});
test('unmeasured platforms never inherit Windows budgets; CI timing cannot fail or pass timing acceptance', () => {
    temporary(root => {
        const directory = path.join(root, 'tests/node/synthetic');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(path.join(directory, 'walk-counter-baseline.json'), JSON.stringify({ schema: 1, routes: { sentinel: {} } }));
        fs.writeFileSync(path.join(directory, 'walk-counter-platforms.json'), JSON.stringify({ schema: 1, platforms: {
            linux: { status: 'NEEDS_CALIBRATION', evidence: 'Deliberately unmeasured unit fixture.', baseline: null }
        } }));
        const linux = platformCounterBaseline(root, 'linux');
        assert.deepEqual(linux.routes, {}); assert.match(linux.provenance, /NEEDS_CALIBRATION/u);
        assert.deepEqual(Object.keys(platformCounterBaseline(root, 'win32').routes), ['sentinel']);
    });
    const walk = judgeWalk(results, [], 'full', true);
    const summary = buildStandSummary({ ...input, walk });
    assert.equal(summary.speed.step_timing, 'INCONCLUSIVE');
    const failedTiming = { verdict: 'FAIL' } as NonNullable<SummaryInput['timing']>;
    assert.equal(buildStandSummary({ ...input, walk, timing: failedTiming }).speed.step_timing, 'INCONCLUSIVE');
});
test('CI timing reports retain an explicit non-baseline marker even when called directly', () => temporary(root => {
    process.env.GITHUB_ACTIONS = 'true';
    const data = path.resolve('tests/node/synthetic');
    const config: Parameters<typeof configureTimingSession>[0] = {
        output: root, selected: [], source: { sourceCommit: 'a'.repeat(40), release: 'unit', packageHash: 'unit', harnessHash: 'unit' },
        environment: {} as Parameters<typeof configureTimingSession>[0]['environment'],
        quiet: { quiet: true, duration_ms: 30000, host_cpu_percent: 0, heavy_processes: [], reasons: [] },
        manifest: JSON.parse(fs.readFileSync(path.join(data, 'step-timing-manifest.json'), 'utf8')),
        baseline: JSON.parse(fs.readFileSync(path.join(data, 'step-timing-baseline.json'), 'utf8')),
        workReportPath: path.join(root, 'work.json')
    };
    atomicWalkJson(config.workReportPath, { anomalies: [] });
    configureTimingSession(config); finishTimingSession();
    const report = JSON.parse(fs.readFileSync(path.join(root, 'step-timing.json'), 'utf8')) as TimingReport;
    assert.equal(report.ci, true); assert.equal(report.verdict, 'INCONCLUSIVE'); assert.equal(report.acceptable_for_baseline, false);
}));

const nativeFs: typeof fs = require('node:fs');
const atomicWriters = [
    { name: 'JSON', bytes: JSON.stringify({ status: 'new' }) + '\n', write: (file: string) => atomicWalkJson(file, { status: 'new' }) },
    { name: 'text', bytes: 'new report\n', write: (file: string) => atomicWalkText(file, 'new report\n') }
];
for (const writer of atomicWriters) {
    for (const code of ['EPERM', 'EACCES', 'EBUSY']) test(`atomic stand artifacts retry transient ${code} for ${writer.name}`, t => temporary(root => {
        const file = path.join(root, 'progress.txt'); fs.writeFileSync(file, 'previous complete report');
        const rename = fs.renameSync, pauses: number[] = []; let attempts = 0;
        t.mock.method(Atomics, 'wait', (_array: Int32Array | BigInt64Array, _index: number, _expected: number | bigint, delay?: number) => { pauses.push(delay ?? 0); return 'timed-out' as const; });
        t.mock.method(nativeFs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
            assert.equal(fs.readFileSync(file, 'utf8'), 'previous complete report');
            assert.equal(fs.readFileSync(from, 'utf8'), writer.bytes, 'each attempt keeps the complete streamed temporary file');
            attempts++;
            if (attempts < 3) throw Object.assign(new Error('Transient sharing conflict'), { code });
            return rename(from, to);
        });
        writer.write(file);
        assert.equal(fs.readFileSync(file, 'utf8'), writer.bytes);
        assert.equal(attempts, 3); assert.deepEqual(pauses, [10, 25]);
        assert.deepEqual(fs.readdirSync(root), ['progress.txt']);
    }));
    for (const code of ['EPERM', 'ENOSPC']) test(`atomic stand artifacts retain failure and old bytes on ${code} for ${writer.name}`, t => temporary(root => {
        const file = path.join(root, 'progress.txt'); fs.writeFileSync(file, 'previous complete report');
        const failure = Object.assign(new Error('Persistent replacement refusal'), { code });
        let attempts = 0; const pauses: number[] = [];
        t.mock.method(Atomics, 'wait', (_array: Int32Array | BigInt64Array, _index: number, _expected: number | bigint, delay?: number) => { pauses.push(delay ?? 0); return 'timed-out' as const; });
        t.mock.method(nativeFs, 'renameSync', () => { attempts++; throw failure; });
        assert.throws(() => writer.write(file), error => error === failure);
        assert.equal(fs.readFileSync(file, 'utf8'), 'previous complete report');
        assert.equal(attempts, code === 'EPERM' ? 5 : 1);
        assert.deepEqual(pauses, code === 'EPERM' ? [10, 25, 50, 100] : []);
        assert.deepEqual(fs.readdirSync(root), ['progress.txt']);
    }));
}
