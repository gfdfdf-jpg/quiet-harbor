import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from '../../synthetic/engine/navigator-walk';
import { FULL_SUITE_FAILURE_FLAG } from '../../synthetic/engine/walk-fixture';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';

const RUN = 'full-suite-validation';
const SELECT = 'task-test-selection';

let template: Promise<string> | undefined;
after(async () => {
    if (template) fs.rmSync(await template, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

for (const [name, failures, expected] of [
    ['run once more', 1, [RUN, SELECT, RUN]],
    ['are fixed in this task after they failed again', 2, [RUN, SELECT, RUN, 'implementation']]
] as const) {
    test(`failed project tests that the agent selects again ${name}`, { timeout: 900_000 }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === 'clean-pass')!;
        const scenario: WalkScenario = {
            ...baseline, id: 'repeated-test-selection', expectedFailingGates: [RUN],
            injection: { seed: 1, baseline: baseline.id, step: -1, gate: RUN, checkpoint: {}, disturbances: [{ kind: 'fail-gate' }] },
            prepare: async (repoRoot, steps) => {
                const failed = steps.filter(step => step.gate === RUN && step.exitCode).length;
                // The project test script fails once for each flag.
                if (steps.at(-1)?.gate === SELECT && failed && failed < failures) fs.writeFileSync(path.join(repoRoot, FULL_SUITE_FAILURE_FLAG), '');
            }
        };
        template ??= createWalkTemplate(path.resolve('.'));
        const result = await walkTask(await template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
        const disturbed = result.steps.findIndex(step => step.disturbances?.length);
        const observed = result.steps.slice(disturbed, disturbed + expected.length);
        assert.deepEqual(observed.map(step => step.gate), expected);
        assert.equal(result.steps.filter(step => step.gate === RUN && step.exitCode).length, failures);
        assert.match(observed[2].reason, /they are this task's own tests/u);
        assert.equal(result.steps.filter(step => step.gate === SELECT).length, 2, 'The same selection is asked for only once after a failure');
        assert.deepEqual(result.reviewsByLane, { code: 1, test: 1 });
    });
}
