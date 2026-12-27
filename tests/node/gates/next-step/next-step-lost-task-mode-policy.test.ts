import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The walk installs its route observer before any navigator module is loaded, so it comes first.
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario, type WalkStep } from '../../synthetic/engine/navigator-walk';
import { cliArgs } from '../../synthetic/engine/default-text-consumer';
import { captureWalkOutput } from '../../synthetic/engine/walk-output';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';
import { mutateSweepFile } from '../../synthetic/engine/walk-sweep';
import { removeWalkDirectory } from '../../synthetic/engine/walk-checkpoint';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { readRestorableTaskMode } from '../../../../src/gates/task-mode/task-mode-copy';

// A lost or damaged pinned task-mode policy is never regenerated. next-step puts the exact entry bytes back from the
// copy its signed history names; only when that copy is gone too does it name the operator reset and re-entry.
const REVIEWS = 'garda-agent-orchestrator/runtime/reviews';
const TASK_MODE = REVIEWS + '/T-WALK-task-mode.json';
const DAMAGES = ['delete-artifact', 'corrupt-artifact', 'stale-artifact'] as const;
const clean = () => WALK_SCENARIOS.find(entry => entry.id === 'clean-pass')!;

const entryFiles = (root: string) => fs.readdirSync(path.join(root, REVIEWS))
    .filter(name => /^T-WALK-task-mode(?:-[a-f0-9]{64})?\.json$/u.test(name));

async function runGate(argv: string[]) {
    const output: string[] = [], previousExitCode = process.exitCode;
    try {
        process.exitCode = 0;
        await captureWalkOutput(output, () => handleGate(argv));
        return { exitCode: Number(process.exitCode ?? 0), output: output.join('\n') };
    } catch (error) { return { exitCode: 1, output: [...output, String(error)].join('\n') }; }
    finally { process.exitCode = previousExitCode; }
}

/** Real commands an agent may run instead of next-step while the entry artifact is lost. */
function gatesOf(root: string): string[][] {
    const common = ['--task-id', 'T-WALK', '--repo-root', root];
    const preflight = ['--preflight-path', REVIEWS + '/T-WALK-preflight.json'];
    return [
        ['enter-task-mode', ...common, '--provider', 'Codex', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
            '--task-summary', 'Change the status renderer again'],
        ['load-rule-pack', ...common, '--stage', 'POST_PREFLIGHT', ...preflight,
            '--loaded-rule-file', 'garda-agent-orchestrator/live/docs/agent-rules/00-core.md'],
        ['classify-change', ...common, '--task-intent', 'Change the status renderer', '--changed-file', 'src/app.ts'],
        ['compile-gate', ...common, ...preflight],
        ['restart-coherent-cycle', ...common, '--changed-file', 'src/app.ts'],
        ['required-reviews-check', ...common, ...preflight],
        ['completion-gate', ...common, ...preflight]
    ];
}

const codeReviewRecorded = (step: WalkStep) => step.gate === 'record-review-result'
    && !!step.command?.includes('--review-type "code"') && step.exitCode === 0;

test('a lost, corrupt or outdated task-mode artifact is restored before compile, between reviews and at closeout', { timeout: 1_800_000, concurrency: false }, async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    const moments: Array<[string, (step: WalkStep) => boolean]> = [
        ['before compile', step => step.gate === 'implementation'],
        ['between two reviews', codeReviewRecorded],
        ['closeout', step => step.gate === 'required-reviews-check' && step.exitCode === 0]
    ];
    const reached: string[] = [];
    let pending: Array<typeof DAMAGES[number]> = [], original = Buffer.alloc(0);
    const scenario: WalkScenario = { ...clean(), id: 'restored-task-mode', disturbanceReason: 'Damage the entry artifact nine times.',
        expectedGates: ['next-step-effect'], progressBoundary: () => String(reached.length),
        prepare: async (root, steps) => {
            const last = steps.at(-1), file = path.join(root, TASK_MODE);
            if (!last) return;
            if (reached.length) assert.deepEqual(fs.readFileSync(file), original, 'the exact entry bytes are back after ' + reached.at(-1));
            const moment = moments[reached.length / DAMAGES.length];
            if (!pending.length && reached.length % DAMAGES.length === 0 && moment?.[1](last)) pending = [...DAMAGES];
            const kind = pending.shift();
            if (!kind) return;
            original = fs.readFileSync(file);
            mutateSweepFile(root, { kind, artifact: { path: TASK_MODE, kind: 'report' } });
            reached.push(moments[Math.floor(reached.length / DAMAGES.length)][0] + ': ' + kind);
        } };
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', reached.at(-1) + ': ' + result.detail);
        assert.equal(reached.length, moments.length * DAMAGES.length, reached.join(', '));
        assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'test:FULL'], 'no review repeats');
        assert.equal(result.events.filter(event => event.type === 'TASK_MODE_ENTERED').length, 1, 'the task keeps its one entry');
        const restores = result.steps.filter(step => step.gate === 'next-step-effect' && /Restore the exact task-mode entry/u.test(step.reason));
        assert.equal(restores.length, reached.length);
        assert.ok(restores.every(step => step.exitCode === 0 && /next-step .*--execute-effects/u.test(String(step.command))));
        assert.equal(result.steps.some(step => step.gate === 'task-reset'), false);
    } finally {
        removeWalkDirectory(template);
    }
});

test('every command that refuses a lost task-mode artifact names next-step, and the task still finishes without a repeated review', { timeout: 1_800_000, concurrency: false }, async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    const refusals: Array<{ gate: string; exitCode: number; output: string }> = [];
    let afterDone = '';
    const scenario: WalkScenario = { ...clean(), id: 'refused-gates-on-lost-task-mode',
        disturbanceReason: 'Lose the entry artifact between the reviews and run other gates before next-step.',
        // The refused gates leave their own failures behind, so the cycle after them repeats earlier steps by design.
        progressBoundary: () => String(refusals.length),
        prepare: async (root, steps) => {
            const last = steps.at(-1), file = path.join(root, TASK_MODE);
            if (refusals.length || !last || !codeReviewRecorded(last)) return;
            fs.unlinkSync(file);
            for (const argv of gatesOf(root)) {
                refusals.push({ gate: argv[0], ...await runGate(argv) });
                assert.equal(fs.existsSync(file), false, argv[0] + ' must not write another entry artifact');
            }
        },
        inspectResult: root => {
            fs.unlinkSync(path.join(root, TASK_MODE));
            const step = resolveNextStep({ taskId: 'T-WALK', repoRoot: root });
            afterDone = step.status === 'DONE' ? 'DONE' : `${step.status} ${step.next_gate}: ${step.reason}`;
        } };
    try {
        const result = await walkTask(template, scenario);
        assert.equal(refusals.length, 7);
        // The review gate shortens long violations, and completion-gate refuses before it reads the entry.
        assert.deepEqual(refusals.filter(entry => !entry.exitCode || !/Run next-step\b/u.test(entry.output)), []);
        assert.equal(result.outcome, 'done', result.detail);
        assert.equal(afterDone, 'DONE', 'a finished task needs no restore');
        assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'test:FULL'], 'no review repeats');
    } finally {
        removeWalkDirectory(template);
    }
});

test('without the copy a lost task-mode policy ends at an operator reset handoff, never at re-entry', { timeout: 900_000, concurrency: false }, async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const damages: Record<string, (root: string) => void> = {
            'both files lost': root => entryFiles(root).forEach(name => fs.unlinkSync(path.join(root, REVIEWS, name))),
            'changed copy': root => {
                for (const name of entryFiles(root)) fs.appendFileSync(path.join(root, REVIEWS, name), name.endsWith('mode.json') ? '{' : '\n');
            }
        };
        for (const [id, damage] of Object.entries(damages)) {
            let done = false, preview = { exitCode: -1, output: 'the preview was not run' };
            const scenario: WalkScenario = { ...clean(), id: 'lost-task-mode-policy', expectedReviews: {}, expectedModes: [], disturbanceReason: id,
                expectedBlockedGate: 'task-reset', expectedGuidance: /reset the task[\s\S]*task-reset --task-id "T-WALK" --reopen --dry-run/iu,
                prepare: async (root, steps) => {
                    if (!steps.length) done = false;
                    if (done || steps.at(-1)?.gate !== 'load-rule-pack') return;
                    done = true;
                    assert.equal(entryFiles(root).length, 2, 'the entry keeps one copy');
                    damage(root);
                    assert.equal(readRestorableTaskMode(root, 'T-WALK'), null, id);
                },
                // The walk stops at the expected handoff, so the printed command itself is run here.
                inspectResult: async (_root, walked) => {
                    const [area, ...argv] = cliArgs(String(walked.steps.at(-1)!.command));
                    assert.equal(area, 'gate');
                    preview = await runGate(argv);
                } };
            const result = await walkTask(template, scenario);
            const terminal = result.steps.at(-1)!;
            assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), [], id);
            assert.equal(terminal.gate, 'task-reset', id + ': ' + terminal.reason);
            assert.match(String(terminal.command), /gate task-reset --task-id "T-WALK" --reopen --dry-run/u, id);
            assert.equal(preview.exitCode, 0, id + ': the reset preview must run: ' + preview.output);
            assert.match(preview.output, /DRY_RUN/u, id);
            assert.match(terminal.reason, /No kept copy matches the entry recorded in the task history\./u, id);
            assert.match(terminal.reason, /never regenerates a frozen task policy/u, id);
            assert.match(terminal.reason, /Ask the operator to preserve the task evidence and source work, reset the task, then enter it again\./u, id);
            assert.doesNotMatch(terminal.reason, /Run next-step/u, id + ': next-step must not send the agent back to itself');
            assert.equal(result.steps.filter(entry => entry.gate === 'enter-task-mode').length, 1, id + ': next-step must not recommend re-entry');
        }
    } finally {
        removeWalkDirectory(template);
    }
});
