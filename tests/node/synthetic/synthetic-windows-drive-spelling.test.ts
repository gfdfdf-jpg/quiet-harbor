import './engine/walk-route-observer';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { resolveNextStep } from '../../../src/gates/next-step/next-step';
import { readReviewArtifactState } from '../../../src/gates/next-step/next-step-review-artifact-readers';
import { buildNavigationTaskAuditSummary } from '../../../src/gates/task-audit/task-audit-summary';
import { getProjectMemoryImpactLifecycleEvidence } from '../../../src/gates/project-memory-impact/project-memory-impact';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { COVERAGE_WALK_SCENARIOS } from './engine/walk-coverage-scenarios';
import { beginRouteObservation, reachedRoutePoints } from './engine/walk-routes';

const TASK = 'T-WALK';
const RUNTIME = path.join(DEFAULT_BUNDLE_NAME, 'runtime');
const REQUEST = 'materialize-review-follow-up-tasks';
const GENUINE_FILES = [
    path.join(RUNTIME, 'task-events', `${TASK}.jsonl`),
    path.join(RUNTIME, 'reviews', `${TASK}-preflight.json`),
    path.join(RUNTIME, 'reviews', `${TASK}-code-receipt.json`),
    path.join(RUNTIME, 'reviews', `${TASK}-test-receipt.json`),
    path.join(RUNTIME, 'project-memory', `${TASK}-impact.json`),
    'TASK.md',
    path.join(RUNTIME, 'reviews', `${TASK}-code-findings-validation.json`),
    path.join(RUNTIME, 'reviews', `${TASK}-test-findings-validation.json`),
    path.join(RUNTIME, 'reviews', `${TASK}-code-findings-disposition.json`),
    path.join(RUNTIME, 'reviews', `${TASK}-test-findings-disposition.json`)
];

function spellDrive(value: string, casing: 'upper' | 'lower'): string {
    assert.match(value, /^[A-Za-z]:[\\/]/u);
    return (casing === 'upper' ? value[0].toUpperCase() : value[0].toLowerCase()) + value.slice(1);
}

function inspectPublicRoute(repoRoot: string, reviewsRoot?: string) {
    beginRouteObservation();
    const found = resolveNextStep({ repoRoot, taskId: TASK, reviewsRoot });
    return { gate: found.next_gate, status: found.status, title: found.title, routes: reachedRoutePoints(found),
        hasBatch: found.commands.some(command => command.command.includes('--review-types "code,test"')) };
}

function inspectPublication(repoRoot: string) {
    const route = inspectPublicRoute(repoRoot);
    const audit = buildNavigationTaskAuditSummary({ repoRoot, taskId: TASK });
    const memory = getProjectMemoryImpactLifecycleEvidence({ repoRoot, taskId: TASK });
    const preflightPath = path.join(repoRoot, GENUINE_FILES[1]);
    const preflight = fs.readFileSync(preflightPath);
    const preflightSha = createHash('sha256').update(preflight).digest('hex');
    const reviewReads = ['code', 'test'].map(lane => {
        const evidence = readReviewArtifactState(path.dirname(preflightPath), TASK, lane, preflightPath,
            preflightSha, JSON.parse(preflight.toString('utf8')), repoRoot);
        return { lane, ready: evidence.ready, violations: evidence.violations };
    });
    return {
        route, reviewReads,
        coverage: audit.review_coverage_summary?.entries.map(lane => ({
            lane: lane.review_type, status: lane.status, violations: lane.violations
        })),
        memory: { status: memory.evidence_status, violations: memory.violations }
    };
}

function readBoundDrive(root: string) {
    const code = JSON.parse(fs.readFileSync(path.join(root, GENUINE_FILES[2]), 'utf8')) as {
        review_findings_validation: { artifact_path: string };
    };
    const memory = JSON.parse(fs.readFileSync(path.join(root, GENUINE_FILES[4]), 'utf8')) as { preflight_path: string };
    const preflightPins = GENUINE_FILES.slice(6, 8).map(file => {
        const validation = JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as {
            validation_result: { bindings: { scope: { preflight_path: string } } };
        };
        return validation.validation_result.bindings.scope.preflight_path.slice(0, 2);
    });
    return [code.review_findings_validation.artifact_path.slice(0, 2), memory.preflight_path.slice(0, 2), ...preflightPins];
}

function probe(root: string, casing: 'upper' | 'lower') {
    const alternate = spellDrive(root, casing === 'upper' ? 'lower' : 'upper');
    assert.notEqual(root, alternate);
    assert.deepEqual(readBoundDrive(root), Array(4).fill(root.slice(0, 2)), 'All four bindings really used this drive spelling');
    assert.equal(fs.realpathSync.native(root).toLowerCase(), fs.realpathSync.native(alternate).toLowerCase());
    const adjacent = path.join(root, RUNTIME, 'reviews-nearby');
    fs.mkdirSync(adjacent);
    const before = GENUINE_FILES.map(file => fs.readFileSync(path.join(root, file)));
    const fromWriter = inspectPublication(root);
    const fromAlias = inspectPublication(alternate);
    const neighbor = inspectPublicRoute(root, adjacent);
    assert.deepEqual(GENUINE_FILES.map(file => fs.readFileSync(path.join(root, file))), before);
    return { fromWriter, fromAlias, neighbor };
}

async function demandSameDriveEvidence(t: TestContext, casing: 'upper' | 'lower'): Promise<void> {
    const oldTmp = process.env.TMP, oldTemp = process.env.TEMP;
    const tmp = spellDrive(os.tmpdir(), casing);
    process.env.TMP = tmp;
    process.env.TEMP = tmp;
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base);
    let observed: ReturnType<typeof probe> | undefined;
    const scenario: WalkScenario = {
        ...base,
        id: `live-drive-spelling-${casing}`,
        failures: { code: 1, test: 1 },
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (observed || last?.gate !== 'completion-gate' || last.exitCode !== 0) return;
            observed = probe(root, casing);
        }
    };
    let root: string | undefined;
    try {
        root = await createWalkTemplate(process.cwd(), scenario.fixture);
        const result = await walkTask(root, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result), []);
        assert.ok(observed);
        t.diagnostic(JSON.stringify(observed));
        assert.equal(observed.fromWriter.route.gate, REQUEST);
        assert.equal(observed.fromWriter.route.status, 'READY');
        assert.equal(observed.fromWriter.route.hasBatch, true);
        assert.equal(observed.fromWriter.memory.status, 'CURRENT');
        assert.deepEqual(observed.fromWriter.coverage?.map(entry => entry.status), ['COMPLETE', 'COMPLETE']);
        assert.deepEqual(observed.fromWriter.reviewReads, [
            { lane: 'code', ready: true, violations: [] }, { lane: 'test', ready: true, violations: [] }
        ]);
        assert.deepEqual(observed.fromAlias, observed.fromWriter);
        assert.notEqual(observed.neighbor.gate, REQUEST);
        assert.notEqual(observed.neighbor.status, 'DONE');
    } finally {
        if (root) removeWalkDirectory(root);
        if (oldTmp === undefined) delete process.env.TMP; else process.env.TMP = oldTmp;
        if (oldTemp === undefined) delete process.env.TEMP; else process.env.TEMP = oldTemp;
    }
}

for (const casing of ['upper', 'lower'] as const) {
    test(`Windows ${casing} drive writer journal remains current through the alternate drive spelling`,
        { skip: process.platform !== 'win32' }, async t => demandSameDriveEvidence(t, casing));
}
