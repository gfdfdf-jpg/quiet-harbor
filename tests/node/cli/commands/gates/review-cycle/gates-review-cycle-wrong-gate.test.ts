import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { compareWalk, createWalkTemplate, walkTask, walkTaskFamily, type WalkScenario } from '../../../../synthetic/engine/navigator-walk';
import { WALK_SCENARIOS } from '../../../../synthetic/engine/walk-scenarios';
import type { WrongGate } from '../../../../synthetic/engine/walk-sweep';
import { readPrematureCompletionRefusal } from '../../../../../../src/gates/completion/completion-premature-refusal';
import { buildInterruptedRunRecoveryRoute } from '../../../../../../src/gates/next-step/next-step-full-suite-routing';
import {
    INTACT_CYCLE_FORWARD_GATES,
    POST_COMPILE_GATES,
    POST_REVIEW_GATES,
    REVIEW_LAUNCH_GATES,
    routesIntactCycleElsewhere,
    type NavigatorRoute
} from '../../../../../../src/cli/commands/gate-flows/support/out-of-order-gate-guard';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';

// An agent that ignores next-step and runs another gate must not cost a new review cycle (tests/node/synthetic/README.md).

test('a premature completion-gate is refused only before the current cycle passed its review gate', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-premature-completion-'));
    try {
        const timeline = path.join(root, 'T-1.jsonl');
        const write = (...types: string[]) => fs.writeFileSync(timeline, types.map(type => JSON.stringify({
            event_type: type, timestamp_utc: '2026-11-01T00:00:00.000Z', details: {} })).join('\n') + '\n');
        write('TASK_MODE_ENTERED', 'PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_PASSED', 'REVIEW_RECORDED');
        assert.match(readPrematureCompletionRefusal('T-1', timeline)?.reason ?? '', /REVIEW_GATE_PASSED in the current task cycle/u);
        write('TASK_MODE_ENTERED', 'COMPILE_GATE_PASSED', 'REVIEW_GATE_PASSED', 'DOC_IMPACT_ASSESSED');
        assert.equal(readPrematureCompletionRefusal('T-1', timeline), null);
        write('TASK_MODE_ENTERED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE');
        assert.equal(readPrematureCompletionRefusal('T-1', timeline), null);
        for (const restart of ['COHERENT_CYCLE_RESTARTED', 'REVIEW_CYCLE_RESTARTED', 'TASK_RESET', 'TASK_MODE_ENTERED']) {
            write('TASK_MODE_ENTERED', 'REVIEW_GATE_PASSED', restart, 'COMPILE_GATE_PASSED');
            assert.ok(readPrematureCompletionRefusal('T-1', timeline), 'A review gate before ' + restart + ' is not current');
        }
        // An unreadable or missing timeline is judged by the gate itself, never refused here.
        fs.writeFileSync(timeline, '{broken\n');
        assert.equal(readPrematureCompletionRefusal('T-1', timeline), null);
        assert.equal(readPrematureCompletionRefusal('T-1', path.join(root, 'missing.jsonl')), null);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('the out-of-order guard refuses only when the navigator routes an intact cycle elsewhere', () => {
    const route = (nextGate: string | null, status: NavigatorRoute['status'] = 'READY', commands: string[] = []): NavigatorRoute =>
        ({ nextGate, status, lane: '', navigatorCommand: 'garda next-step T-1', commands });
    assert.equal(routesIntactCycleElsewhere(route('record-review-result'), 'restart-coherent-cycle', INTACT_CYCLE_FORWARD_GATES), true);
    assert.equal(routesIntactCycleElsewhere(route('restart-coherent-cycle'), 'restart-coherent-cycle', INTACT_CYCLE_FORWARD_GATES), false);
    assert.equal(routesIntactCycleElsewhere(route('completion-gate', 'READY', ['garda gate restart-coherent-cycle --task-id T-1']),
        'restart-coherent-cycle', INTACT_CYCLE_FORWARD_GATES), false, 'A command naming the gate is a route to it');
    assert.equal(routesIntactCycleElsewhere(route('full-suite-validation', 'READY', ['garda gate compile-gate-extra --task-id T-1']),
        'compile-gate', INTACT_CYCLE_FORWARD_GATES), true, 'Only the exact gate name counts');
    for (const recovery of ['next-step-effect', 'quality-checklist', 'classify-change', 'review-cycle-attempt-guard'])
        assert.equal(routesIntactCycleElsewhere(route(recovery), 'restart-coherent-cycle', INTACT_CYCLE_FORWARD_GATES), false, recovery);
    assert.equal(routesIntactCycleElsewhere(route(null, 'DONE'), 'compile-gate', INTACT_CYCLE_FORWARD_GATES), false);
    assert.equal(routesIntactCycleElsewhere(null, 'compile-gate', INTACT_CYCLE_FORWARD_GATES), false, 'A navigator that cannot route never blocks');
    assert.ok(REVIEW_LAUNCH_GATES.every(gate => INTACT_CYCLE_FORWARD_GATES.includes(gate)));
    assert.ok(POST_REVIEW_GATES.every(gate => INTACT_CYCLE_FORWARD_GATES.includes(gate)));
});

test('the out-of-order guard refuses compile, completion and restart while a task test owner is alive', () => {
    const navigatorCommand = 'garda next-step T-1';
    const command = 'garda gate full-suite-validation --task-id T-1';
    const recoveryCommand = 'garda gate full-suite-run-marker-recovery --task-id T-1';
    const route = buildInterruptedRunRecoveryRoute({
        interruptedRun: {
            markerPath: 'garda-agent-orchestrator/runtime/reviews/T-1-full-suite-run-marker.json',
            startedAtUtc: '2026-11-01T00:00:00.000Z', command: 'npm test', timeoutMs: 120000,
            gatePid: 12345, gateProcessAlive: true, childPid: null, childProcessAlive: null, childCommand: null
        },
        commandText: 'npm test', timeoutForecastLine: null, navigatorCommand, command,
        runMarkerRecoveryCommand: recoveryCommand,
        runMarkerCleanupCommand: `${recoveryCommand} --clear-dead-marker --operator-confirmed yes`
    }, 'Run task test validation.', 'Retry after recovery.');
    assert.ok(route);
    const guardRoute = { ...route, status: 'READY' as const, lane: '', navigatorCommand, commands: route.commands.map(entry => entry.command) };
    assert.deepEqual({
        'compile-gate': routesIntactCycleElsewhere(guardRoute, 'compile-gate', ['implementation', ...POST_COMPILE_GATES]),
        'completion-gate': routesIntactCycleElsewhere(guardRoute, 'completion-gate',
            INTACT_CYCLE_FORWARD_GATES.filter(gate => gate !== 'completion-gate')),
        'restart-coherent-cycle': routesIntactCycleElsewhere(guardRoute, 'restart-coherent-cycle', INTACT_CYCLE_FORWARD_GATES)
    }, { 'compile-gate': true, 'completion-gate': true, 'restart-coherent-cycle': true });
});

test('wrong gates while a review is in flight and after reviews are recorded cost no extra review or restart',
    { timeout: 900_000, concurrency: false }, async () => {
        const baseline = WALK_SCENARIOS.find(entry => entry.id === 'clean-pass');
        assert.ok(baseline);
        // Step indexes of the clean-pass baseline for recording code review and checking all reviews.
        const checkpoints: Array<{ step: number; gate: string; route: string; wrong: WrongGate[] }> = [
            { step: 20, gate: 'record-review-result', route: 'READY/record-review-result/code',
                wrong: ['compile-gate', 'build-review-context', 'required-reviews-check', 'completion-gate', 'restart-coherent-cycle'] },
            { step: 27, gate: 'required-reviews-check', route: 'READY/required-reviews-check',
                wrong: ['compile-gate', 'build-review-context', 'completion-gate', 'restart-coherent-cycle'] }
        ];
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            for (const checkpoint of checkpoints) {
                const variants: WalkScenario[] = checkpoint.wrong.map(gate => ({ ...baseline, id: 'wrong-' + gate + '-s' + checkpoint.step,
                    expectedReviews: {}, expectedModes: [],
                    injection: { seed: 0, baseline: baseline.id, step: checkpoint.step, gate: checkpoint.gate,
                        disturbances: [{ kind: 'wrong-gate', gate }],
                        undisturbed: { reviews: { code: 1, test: 1 }, restarts: {}, returnRoutes: [checkpoint.route],
                            milestones: ['COMPILE_GATE_PASSED', 'FULL_SUITE_VALIDATION_PASSED', 'REVIEW_GATE_PASSED', 'COMPLETION_GATE_PASSED'] } } }));
                const results = await walkTaskFamily(template, baseline, variants);
                for (const result of results.filter(entry => !entry.checkpointControl)) {
                    const variant = variants.find(entry => entry.id === result.scenarioId)!;
                    const wrong = result.steps.find(step => step.wrongGate)?.wrongGate;
                    assert.ok(wrong, result.scenarioId + ': ' + result.detail);
                    assert.notEqual(wrong.exitCode, 0, result.scenarioId + ' must refuse: ' + wrong.output.slice(0, 600));
                    assert.match(wrong.output, /_REFUSED\b/u, result.scenarioId);
                    assert.equal(result.outcome, 'done', result.scenarioId + ': ' + result.detail.slice(0, 600));
                    assert.deepEqual(result.reviewsByLane, { code: 1, test: 1 }, result.scenarioId);
                    assert.deepEqual(compareWalk(variant, result).map(finding => finding.id + ': ' + finding.summary), [], result.scenarioId);
                }
            }
        } finally { removeWalkDirectory(template); }
    });

/** What an agent gets that runs a gate of the walk's own installed CLI by hand. */
function runGate(root: string, ...args: string[]): { exitCode: number | null; output: string } {
    const run = spawnSync(process.execPath, ['garda-agent-orchestrator/bin/garda.js', 'gate', ...args, '--repo-root', '.'],
        { cwd: root, encoding: 'utf8', windowsHide: true });
    return { exitCode: run.status, output: run.stdout + run.stderr };
}
const PREFLIGHT = 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json';

test('an early required-reviews-check that names only its preflight is refused before it records a failure', { timeout: 600_000, concurrency: false }, async () => {
    const baseline = WALK_SCENARIOS.find(entry => entry.id === 'clean-pass');
    assert.ok(baseline);
    const template = await createWalkTemplate(path.resolve('.'));
    let root = '', checked = 0;
    try {
        const result = await walkTask(template, { ...baseline, id: 'early-reviews-check-by-preflight',
            setup: repoRoot => { baseline.setup?.(repoRoot); root = repoRoot; },
            inspectNavigation: navigation => {
                if (navigation.next_gate !== 'record-review-result' || checked++) return;
                const timeline = path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl');
                const before = fs.readFileSync(timeline, 'utf8');
                const early = runGate(root, 'required-reviews-check', '--preflight-path', PREFLIGHT);
                assert.notEqual(early.exitCode, 0);
                assert.match(early.output, /REQUIRED_REVIEWS_CHECK_REFUSED\r?\nTaskId: T-WALK\r?\n.*is out of order/u);
                assert.equal(fs.readFileSync(timeline, 'utf8'), before, 'Nothing was recorded');
            } });
        assert.ok(checked > 0);
        assert.equal(result.outcome, 'done', result.detail);
    } finally { removeWalkDirectory(template); }
});

test('repeating the task tests at closeout says that the result is still valid instead of failing', { timeout: 300_000, concurrency: false }, async () => {
    const baseline = WALK_SCENARIOS.find(entry => entry.id === 'document-only');
    assert.ok(baseline);
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        let root = '';
        const checked = new Set<string>();
        const scenario: WalkScenario = { ...baseline, id: 'repeated-task-tests-at-closeout', expectedReviews: {}, expectedModes: [],
            setup: repoRoot => { baseline.setup?.(repoRoot); root = repoRoot; },
            inspectNavigation: navigation => {
                const gate = String(navigation.next_gate);
                if (!['doc-impact-gate', 'completion-gate'].includes(gate) || checked.has(gate)) return;
                checked.add(gate);
                const repeat = (label: string, preflight: string) => {
                    const refused = runGate(root, 'task-test-validation', '--task-id', 'T-WALK', '--preflight-path', preflight);
                    assert.notEqual(refused.exitCode, 0, label + ': ' + refused.output);
                    assert.doesNotMatch(refused.output, /still valid/u, label);
                };
                if (gate === 'doc-impact-gate') {
                    const docs = runGate(root, 'restart-coherent-cycle', '--task-id', 'T-WALK',
                        '--planned-changed-file', 'module/README.md');
                    assert.equal(docs.exitCode, 0, docs.output);
                    assert.match(docs.output, /COHERENT_CYCLE_UNCHANGED/u);
                    repeat('missing preflight', 'missing.json');
                    const copy = PREFLIGHT.replace('preflight', 'other-preflight');
                    fs.copyFileSync(path.join(root, PREFLIGHT), path.join(root, copy));
                    repeat('another preflight file', copy);
                    fs.rmSync(path.join(root, copy));
                    return;
                }
                const configPath = path.join(root, 'garda-agent-orchestrator/live/config/workflow-config.json');
                const saved = fs.readFileSync(configPath, 'utf8');
                const config = JSON.parse(saved) as { full_suite_validation: { enabled: boolean } };
                config.full_suite_validation.enabled = false;
                fs.writeFileSync(configPath, JSON.stringify(config));
                repeat('task validation switched off', PREFLIGHT);
                fs.writeFileSync(configPath, saved);
            },
            injection: { seed: 0, baseline: baseline.id, step: -1, checkpoint: {}, gate: 'doc-impact-gate', disturbances: [{ kind: 'repeat-last' }] } };
        const result = await walkTask(template, scenario);
        const repeated = result.steps.find(step => step.repeatedCommand)?.repeatedCommand;
        assert.match(repeated?.command ?? '', /gate task-test-validation/u, result.detail);
        assert.equal(repeated?.exitCode, 0, repeated?.output);
        assert.match(repeated?.output ?? '', /still valid\. The tests were not run again and nothing was changed\. Next step: 'doc-impact-gate'\. Run .*next-step/u);
        assert.equal(repeated?.stateUnchanged, true);
        assert.equal(checked.size, 2);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id), []);
    } finally { removeWalkDirectory(template); }
});
