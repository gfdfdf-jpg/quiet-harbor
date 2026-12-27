import './engine/walk-route-observer';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { splitCommandLine } from '../../../src/core/command-line';
import { resolveNextStep } from '../../../src/gates/next-step';
import { recordFieldDecision } from './engine/walk-routes';
import { compareWalk, createWalkTemplate, walkTask, type WalkResult, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { COVERAGE_WALK_SCENARIOS } from './engine/walk-coverage-scenarios';
import { FINAL_COVERAGE_WALK_SCENARIOS } from './engine/walk-final-coverage-scenarios';
import { legacySourceRoute } from './engine/walk-legacy-task-contract';

const TASK = 'T-WALK';
const REVIEWS = path.join(DEFAULT_BUNDLE_NAME, 'runtime', 'reviews');
const FILE = 'src/gates/next-step/next-step-post-review-routes.ts';
const APPROVAL_ROUTE = legacySourceRoute(FILE, 'Grouped review follow-up lanes need operator-confirmed recovery.');
const NONSTANDARD_GROUP_ROUTE = legacySourceRoute(FILE, 'Grouped review follow-up lanes use non-standard evidence paths.');
const NONSTANDARD_SINGLE_ROUTE = legacySourceRoute(FILE, "options.reviewType}' deferred items to the grouped follow-up task.");
const STANDARD_GROUP_ROUTE = legacySourceRoute(FILE, "title: reviewTypes.length === 1");
const FAILED_REVIEW_FILE = 'src/gates/next-step/next-step-review-reuse-routing.ts';
const STALE_FAILED_REVIEW_CONTEXT_ROUTE = legacySourceRoute(FAILED_REVIEW_FILE, 'review context after implementation changes.');
const STALE_FAILED_REVIEW_SCOPED_ROUTE = legacySourceRoute(FAILED_REVIEW_FILE, 'but scoped diff metadata must be refreshed ');

function readDispositionPath(repoRoot: string, reviewType: string): string {
    const receipt = path.join(repoRoot, REVIEWS, `${TASK}-${reviewType}-receipt.json`);
    const value = JSON.parse(fs.readFileSync(receipt, 'utf8')) as {
        review_findings_disposition_artifact?: { artifact_path?: string };
    };
    const relative = value.review_findings_disposition_artifact?.artifact_path;
    assert.ok(relative, receipt);
    return path.resolve(repoRoot, relative);
}

function assertCanonicalDispositions(repoRoot: string): void {
    for (const reviewType of ['code', 'test']) {
        const pathFromReceipt = readDispositionPath(repoRoot, reviewType);
        assert.equal(pathFromReceipt, path.join(repoRoot, REVIEWS, `${TASK}-${reviewType}-findings-disposition.json`));
        assert.ok(fs.statSync(pathFromReceipt).isFile());
    }
}

function assertGroupedCommand(result: WalkResult, deferred: readonly string[]): void {
    const steps = result.steps.filter(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0);
    assert.equal(steps.length, 1, 'The fixture publishes one actual group, using the native command.');
    const argv = splitCommandLine(steps[0].command ?? '');
    assert.ok(argv.includes('--review-types'));
    assert.equal(argv[argv.indexOf('--review-types') + 1], deferred.join(','));
    for (const option of ['--review-type', '--disposition-artifact-path', '--receipt-path', '--artifact-path', '--operator-confirmed']) {
        assert.ok(!argv.includes(option), option);
    }
    const seen = new Set(result.steps.flatMap(step => step.routes ?? []));
    assert.ok(seen.has(STANDARD_GROUP_ROUTE), 'The native navigator chose the canonical batch route.');
    assert.ok([APPROVAL_ROUTE, NONSTANDARD_GROUP_ROUTE, NONSTANDARD_SINGLE_ROUTE].every(route => !seen.has(route)));
}

async function runWalk(scenario: WalkScenario): Promise<WalkResult> {
    const root = await createWalkTemplate(process.cwd(), scenario.fixture);
    try {
        const result = await walkTask(root, scenario);
        assert.deepEqual(compareWalk(scenario, result), []);
        return result;
    } finally { removeWalkDirectory(root); }
}

function checkMissingGroupedOriginal(repoRoot: string): void {
    const original = path.join(repoRoot, REVIEWS, TASK + '-final-closeout.json');
    const saved = fs.readFileSync(original);
    try {
        fs.unlinkSync(original);
        const missing = resolveNextStep({ repoRoot, taskId: TASK });
        assert.deepEqual([missing.status, missing.next_gate], ['WAITING_FOR_OPERATOR', 'task-audit-summary'], missing.reason);
        assert.match(missing.reason, /Restore missing originals.*final-closeout\.json/u);
        assert.ok(!fs.existsSync(original));
        recordFieldDecision(missing);
    } finally { fs.writeFileSync(original, saved); }
    const recovered = resolveNextStep({ repoRoot, taskId: TASK });
    assert.equal(recovered.status, 'DONE', recovered.reason);
}

function buildGroupedScenario(deferred: readonly string[]): WalkScenario {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base);
    let observed = false;
    return {
        ...base, id: `live-native-grouped-provenance-${deferred.length}`,
        failures: Object.fromEntries(deferred.map(lane => [lane, 1])),
        expectedRoutes: [STANDARD_GROUP_ROUTE],
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (observed || last?.gate !== 'completion-gate' || last.exitCode !== 0) return;
            assertCanonicalDispositions(root);
            if (deferred.length > 1) {
                const queue = path.join(root, 'TASK.md');
                const before = fs.readFileSync(queue);
                await assert.rejects(() => run(['materialize-review-follow-up-tasks', '--task-id', TASK, '--review-type', deferred[0], '--repo-root', '.']),
                    /Grouped follow-up publication requires every deferred review lane: code, test/u);
                assert.deepEqual(fs.readFileSync(queue), before, 'A refused first partial publication cannot create a child.');
            }
            observed = true;
        },
        inspectResult: (root, result) => {
            base.inspectResult?.(root, result);
            assert.ok(observed);
            assert.equal(result.outcome, 'done', result.detail);
            assertGroupedCommand(result, deferred);
            if (deferred.length === 2) checkMissingGroupedOriginal(root);
        }
    };
}

test('live canonical grouped publication has one batch for one or two deferred lanes', async t => {
    for (const deferred of [['code'], ['code', 'test']]) {
        await t.test(deferred.join(' + '), async () => { await runWalk(buildGroupedScenario(deferred)); });
    }
});

function buildUnchangedFailedReviewScenario(loss: readonly string[]): WalkScenario {
    const base = FINAL_COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-failed-review-recompile');
    assert.ok(base);
    let saved: Array<[string, string]> = [];
    let failedAt: number | undefined;
    return {
        ...base, id: `live-native-failed-review-guard-${loss.length}`, fix: undefined,
        expectedReviews: { code: 1 }, expectedModes: ['code:FULL'],
        expectedBlockedGate: 'implementation', expectedTerminalStatus: 'READY',
        expectedGuidance: /Recorded 'code' review verdict is 'CODE REVIEW FAILED'.*reviewed code is unchanged/su,
        prepare: async (root, steps) => {
            const last = steps.at(-1);
            if (failedAt !== undefined || last?.gate !== 'record-review-result' || last.exitCode !== 0
                || !last.command?.includes('--review-type "code"')) return;
            for (const name of loss) {
                const file = path.join(root, REVIEWS, `${TASK}-${name}.json`);
                const backup = path.join(root, '.git', `stand-retained-${name}.json`);
                // This profile need not write code-scoped metadata before a full code review.
                if (name === 'code-scoped' && !fs.existsSync(file)) continue;
                fs.renameSync(file, backup);
                saved.push([file, backup]);
            }
            assert.ok(loss.every(name => !fs.existsSync(path.join(root, REVIEWS, `${TASK}-${name}.json`))));
            failedAt = last.index;
        },
        cleanup: async () => {
            for (const [file, backup] of saved) {
                if (fs.existsSync(backup) && !fs.existsSync(file)) fs.renameSync(backup, file);
            }
        },
        inspectResult: (_root, result) => {
            assert.ok(failedAt !== undefined);
            assert.equal(result.outcome, 'blocked', result.detail);
            const after = result.steps.filter(step => step.index > failedAt!);
            assert.ok(after.every(step => step.exitCode === null || (step.gate === 'next-step-effect' && step.exitCode === 0
                && step.effectResult?.gate === 'implementation')), 'Only a guarded recovery ending in implementation may run.');
            assert.ok(after.filter(step => step.gate === 'next-step-effect').length <= 1, 'No repeated recovery effect.');
            assert.equal(result.events.filter(event => event.type === 'COMPILE_GATE_PASSED').length, 1);
            assert.equal(result.events.filter(event => event.type === 'REVIEW_RECORDED').length, 1);
            const seen = new Set(after.flatMap(step => [...(step.routes ?? []), ...(step.effectResult?.routes ?? [])]));
            assert.ok(!seen.has(STALE_FAILED_REVIEW_CONTEXT_ROUTE) && !seen.has(STALE_FAILED_REVIEW_SCOPED_ROUTE));
        }
    };
}

test('live failed-review lineage is not bypassed by a missing compile or scoped context', async t => {
    for (const loss of [['compile-gate'], ['code-review-context', 'code-scoped']]) {
        await t.test(loss.join(' + '), async () => { await runWalk(buildUnchangedFailedReviewScenario(loss)); });
    }
    const fixed = FINAL_COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-failed-review-recompile');
    assert.ok(fixed);
    const repaired = await runWalk(fixed);
    assert.equal(repaired.outcome, 'done', repaired.detail);
    assert.equal(repaired.steps.filter(step => step.gate === 'restart-review-cycle' && step.exitCode === 0).length, 1);
});
