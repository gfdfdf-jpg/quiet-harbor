import './engine/walk-route-observer';
import { recordFieldDecision } from './engine/walk-routes';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as identity from '../../../src/core/project-validation-identity';
import { executeNextStepEffects, resolveNextStep } from '../../../src/gates/next-step/next-step';
import { createWalkTemplate, walkTask, compareWalk } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { WALK_SCENARIOS } from './engine/walk-scenarios';

test('a concurrent declared-validation edit rejects the invocation before effects and emits one bounded, inert retry', async () => {
    const scenario = WALK_SCENARIOS.find(entry => entry.id === 'coverage-declared-recipe');
    assert.ok(scenario?.fixture);
    const root = await createWalkTemplate(process.cwd(), scenario.fixture);
    let observed = false;
    try {
        const result = await walkTask(root, { ...scenario, id: 'live-declared-validation-inspection-regression',
            prepare: async (fixture, steps, run) => {
                await scenario.prepare?.(fixture, steps, run);
                const last = steps.at(-1);
                if (observed || last?.gate !== 'run-intermediate-command' || last.exitCode !== 0
                    || !last.command?.includes('--recipe-id')) return;
                observed = true;
                const target = path.join(fixture, 'tests/app.test.ts');
                const timeline = path.join(fixture, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl');
                const original = fs.readFileSync(target), eventBytes = fs.readFileSync(timeline);
                const originalRead = identity.readValidationFile;
                const attempt = (validate: () => ReturnType<typeof resolveNextStep>) => {
                    let changed = false;
                    const release = mock.method(identity, 'readValidationFile', (...args: Parameters<typeof originalRead>) => {
                        const retained = originalRead(...args);
                        if (!changed && args[1].endsWith('/result.json')) {
                            changed = true;
                            // A genuine external write after an authenticated result read, not a fabricated validator result.
                            fs.appendFileSync(target, '\n// Concurrent benign edit during inspection.\n');
                        }
                        return retained;
                    });
                    try {
                        const refusal = validate();
                        assert.ok(changed, 'The native result was really read before the input changed.');
                        assert.deepEqual(fs.readFileSync(timeline), eventBytes, 'The rejected invocation publishes no gate event.');
                        return refusal;
                    } finally {
                        release.mock.restore();
                        if (changed) fs.writeFileSync(target, original);
                    }
                };
                const options = { repoRoot: fixture, taskId: 'T-WALK' };
                const refused = attempt(() => resolveNextStep(options));
                assert.equal(refused.next_gate, 'validation-inspection');
                assert.equal(refused.status, 'READY');
                assert.equal(refused.retryable, true);
                recordFieldDecision(refused);
                assert.match(refused.reason, /planned effects were not accepted/u);
                const command = refused.commands.find(entry => entry.label === 'Retry next-step')?.command ?? '';
                const witness = /--inspection-retry "(1:[a-f0-9]{64})"/u.exec(command)?.[1];
                assert.ok(witness, command);
                assert.doesNotMatch(command, / gate |--confirm/u);
                const declinedEffect = attempt(() => executeNextStepEffects({ ...options, inspectionRetry: witness }, '0'.repeat(64)));
                assert.equal(declinedEffect.next_gate, 'project-validation-evidence');
                assert.equal(declinedEffect.status, 'WAITING_FOR_OPERATOR');
                assert.equal(declinedEffect.route_decision, 'operator');
                assert.match(declinedEffect.reason, /unchanged preflight, timeline and recipe content/u);
                assert.ok(!declinedEffect.commands.some(entry => entry.command.includes('--inspection-retry')));
            }
        });
        assert.ok(observed);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result), []);
        assert.equal(result.events.filter(event => event.type === 'PROJECT_VALIDATION_STARTED').length, 1);
    } finally {
        assert.ok(path.basename(root).startsWith('garda-'));
        assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(os.tmpdir()));
        removeWalkDirectory(root);
    }
});
