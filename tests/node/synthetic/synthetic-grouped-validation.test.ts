import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { legacySourceRoute } from './engine/walk-legacy-task-contract';
import { STACK_MANIFESTS, stackInvocations, stackSelectedCases } from './engine/walk-stack-fixtures';
import { stackScenario } from './engine/walk-stack-scenarios';

test('coverage-checklist-before-focused-run: an early checklist routes to the current project check', { timeout: 7_200_000 }, async () => {
    const base = stackScenario(STACK_MANIFESTS.find(item => item.id === 'node')!, 8, 'generic');
    assert.equal(base.id, 'stack-node-a8-generic');
    const executeRoute = legacySourceRoute('src/gates/next-step/next-step-validation-routes.ts', 'Execute the current project check.');
    let earlyIndex = -1;
    const scenario: WalkScenario = { ...base, id: 'coverage-checklist-before-focused-run',
        get testSelectionCommand() { return base.testSelectionCommand; },
        expectedRoutes: [executeRoute],
        disturbanceReason: 'The agent records the completed checklist before the offered focused run.',
        act: async (root, gate, steps, run) => {
            if (earlyIndex >= 0 || gate !== 'run-intermediate-command'
                || !/no focused run bound to the current preflight/u.test(steps.at(-1)?.reason ?? '')) return await base.act!(root, gate, steps, run);
            earlyIndex = steps.at(-1)!.index;
            await run(['quality-checklist', '--task-id', 'T-WALK',
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json',
                '--answers-path', 'garda-agent-orchestrator/runtime/tmp/T-WALK-quality-checklist-answers.json', '--repo-root', '.']);
            return true;
        } };
    const template = await createWalkTemplate(path.resolve('.'), scenario.fixture);
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.ok(earlyIndex >= 0, 'The checklist was recorded before the focused run');
        const next = result.steps.find(step => step.index > earlyIndex);
        const observed = next?.effectResult ?? next;
        assert.equal(observed?.gate, 'run-intermediate-command', result.steps.map(step => step.gate).join(' > '));
        assert.ok(observed?.routes?.includes(executeRoute), 'The next decision is the current project check: ' + observed?.routes?.join(', '));
        assert.deepEqual(compareWalk(scenario, result), []);
    } finally { removeWalkDirectory(template); }
});

test('declared baseline selects task tests before validation even with a before-completion checkpoint', async () => {
    const scenario: WalkScenario = {
        id: 'coverage-baseline-check-before-reviews',
        fullSuitePlacement: 'before_completion',
        edits: [
            { path: 'src/app.ts', append: '// Product change.\n' },
            { path: 'tests/app.test.ts', append: '// Task regression.\n' }
        ],
        expectedReviews: { code: 1, test: 1 },
        expectedModes: ['code:FULL', 'test:FULL'],
        configure(root) {
            const file = path.join(root, 'garda-agent-orchestrator/live/config/workflow-config.json');
            const config = JSON.parse(fs.readFileSync(file, 'utf8'));
            config.baseline_checks = { commands: ['node scripts/build-check.cjs'] };
            fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
        }
    };
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const result = await walkTask(template, scenario);
        const gates = result.steps.map(step => step.gate);
        const selection = gates.indexOf('task-test-selection');
        const validation = gates.indexOf('full-suite-validation');
        assert.ok(selection >= 0 && selection < validation && validation < gates.indexOf('build-review-context'), gates.join(' > '));
        assert.equal(result.steps[validation].exitCode, 0);
        assert.deepEqual(compareWalk(scenario, result), []);
        assert.equal(result.outcome, 'done', result.detail);
    } finally { removeWalkDirectory(template); }
});

test('one focused gate for Maven and TypeScript reaches DONE without chaining', { timeout: 7_200_000 }, async () => {
    const manifest = STACK_MANIFESTS.find(item => item.id === 'polyglot-maven-ts')!;
    const runs = stackInvocations(manifest, 3);
    assert.equal(runs.length, 2);
    const scenario = stackScenario(manifest, 3, 'generic', false, runs);
    // Exercise the trust-boundary checklist that requires focused case evidence in the field workflow.
    scenario.edits.push({ path: 'src/security/checkout.ts', append: 'export const checkoutScope = "partner";\n' });
    const template = await createWalkTemplate(path.resolve('.'), scenario.fixture);
    try {
        const result = await walkTask(template, { ...scenario, act: async (root, gate, steps, run) => {
            if (gate !== 'run-intermediate-command' && gate !== 'project-validation-evidence')
                return await scenario.act!(root, gate, steps, run);
            await run(['run-intermediate-command', '--task-id', 'T-WALK',
                ...runs.flatMap(item => ['--group', JSON.stringify({
                    command: item.command, selected_cases: stackSelectedCases(item) })]),
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json', '--repo-root', '.']);
            return true;
        } });
        assert.equal(result.outcome, 'done', result.detail);
        const focused = result.steps.flatMap(step => step.preparation ?? []).filter(item => item.command.includes('--group'));
        assert.equal(focused.length, 1, result.steps.map(step => step.gate).join(' > '));
        assert.doesNotMatch(focused[0].command, /&&/u);
        assert.equal(focused[0].output.match(/INTERMEDIATE_COMMAND_PASSED/gu)?.length, 2);
    } finally { removeWalkDirectory(template); }
});
