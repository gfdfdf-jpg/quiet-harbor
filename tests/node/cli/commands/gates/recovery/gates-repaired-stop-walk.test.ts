import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The walk engine observes navigator modules, so it loads before them.
import { createWalkTemplate, fillProviderValues, runCommand, walkTask, type WalkResult, type WalkScenario }
    from '../../../../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';
import { COVERAGE_WALK_SCENARIOS } from '../../../../synthetic/engine/walk-coverage-scenarios';
import { OWNER_COVERAGE_WALK_SCENARIOS } from '../../../../synthetic/engine/walk-owner-coverage-scenarios';
import { resolveNextStep } from '../../../../../../src/gates/next-step';

const FULL_REVIEWS = { expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] };

const describe = (result: WalkResult): string => result.outcome + ' ' + result.detail.slice(0, 1200)
    + ' routes=' + result.steps.map(step => step.gate + (step.exitCode ? '(exit ' + step.exitCode + ')' : '')).join(' > ');

async function walkToDone(scenario: WalkScenario): Promise<WalkResult> {
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', describe(result));
        assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), FULL_REVIEWS.expectedModes, describe(result));
        return result;
    } finally { removeWalkDirectory(template); }
}

function handoff(scenarios: readonly WalkScenario[], id: string): WalkScenario {
    return { ...scenarios.find(scenario => scenario.id === id)!, ...FULL_REVIEWS, expectedBlockedGate: undefined, expectedGuidance: undefined,
        inspectResult: undefined };
}

test('a corrupt approved plan whose bytes are restored lets the task reach DONE', { timeout: 1_800_000 }, async () => {
    const scenario = handoff(COVERAGE_WALK_SCENARIOS, 'coverage-plan-corrupt');
    const PLAN = 'garda-agent-orchestrator/runtime/reviews/T-WALK-task-plan.json';
    let approved: Buffer | null = null, stops = 0;
    await walkToDone({ ...scenario,
        prepare: async (root, steps, run) => {
            if (stops) return;
            approved ??= fs.readFileSync(path.join(root, PLAN));
            await scenario.prepare!(root, steps, run);
        },
        act: async (root, gate) => {
            if (gate !== 'task-plan-integrity') return false;
            stops += 1;
            fs.writeFileSync(path.join(root, PLAN), approved!);
            return true;
        } });
    assert.equal(stops, 1);
});

test('a task test owner that crashed before the test review is cleared and the task reaches DONE', { timeout: 1_800_000 }, async () => {
    const result = await walkToDone(handoff(OWNER_COVERAGE_WALK_SCENARIOS, 'coverage-full-suite-owner-crashed-before-test-review'));
    assert.ok(result.steps.some(step => step.command?.includes('gate full-suite-run-marker-recovery') && step.exitCode === 0), describe(result));
});

test('a status that task entry could not write to TASK.md is written once the file is writable', { timeout: 1_800_000 }, async t => {
    let entered = false;
    const result = await walkToDone({ id: 'read-only-queue', ...FULL_REVIEWS,
        edits: [{ path: 'src/app.ts', append: '// read-only queue\n' }, { path: 'tests/app.test.ts', append: '// read-only queue\n' }],
        disturbanceReason: 'Make TASK.md read-only while the task is entered, then writable again.',
        execute: async (root, step) => {
            if (entered) {
                const queue = path.join(root, 'TASK.md'), text = fs.readFileSync(queue, 'utf8');
                assert.match(text, /T-WALK \| [^|]*(?:IN_PROGRESS|IN_REVIEW)/u);
                if (step.gate === 'load-rule-pack') {
                    fs.writeFileSync(queue, text.replace(/IN_PROGRESS/u, 'TODO'));
                    assert.notEqual(resolveNextStep({ repoRoot: root, taskId: 'T-WALK' }).next_gate, 'next-step-effect',
                        'a status the operator chose after the repair stays');
                    fs.writeFileSync(queue, text);
                }
            }
            if (entered || step.gate !== 'enter-task-mode') return false;
            // POSIX allows replacing a read-only file in a writable directory. Deny only this queue's atomic publication.
            const queue = path.join(fs.realpathSync(root), 'TASK.md');
            const filesystem = require('node:fs') as typeof fs;
            const rename = filesystem.renameSync;
            const denied = t.mock.method(filesystem, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
                if (to === queue) throw Object.assign(new Error('Read-only task queue'), { code: 'EACCES' });
                rename(from, to);
            });
            const run = await runCommand(fillProviderValues(step.command!, 'main-agent')).finally(() => denied.mock.restore());
            assert.equal(run.exitCode, 0, run.output);
            assert.ok(denied.mock.calls.some(call => call.arguments[1] === queue));
            entered = true;
            assert.match(fs.readFileSync(queue, 'utf8'), /T-WALK \| [^|]*TODO/u);
            step.exitCode = run.exitCode;
            step.output = run.output;
            return true;
        } });
    assert.equal(result.steps.filter(step => step.gate === 'next-step-effect' && /task entry could not write the file/u.test(step.reason)).length, 1);
});
