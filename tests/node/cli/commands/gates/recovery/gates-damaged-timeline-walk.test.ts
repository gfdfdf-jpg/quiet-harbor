import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

// The walk engine observes navigator modules, so it loads before them.
import { createWalkTemplate, fillProviderValues, runCommand, walkTask, type WalkResult, type WalkScenario, type WalkStep }
    from '../../../../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';
import { NativeWalkOwner } from '../../../../synthetic/engine/walk-native-owner';
import { interruptPublication } from '../../../../synthetic/engine/walk-publication-interrupt';
import { resolveNextStep } from '../../../../../../src/gates/next-step';

const TIMELINE = 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl';
const ALL_TASKS = 'garda-agent-orchestrator/runtime/task-events/all-tasks.jsonl';

const describe = (result: WalkResult): string => result.outcome + ' ' + result.detail.slice(0, 1200)
    + ' routes=' + result.steps.map(step => step.gate + (step.exitCode ? '(exit ' + step.exitCode + ')' : '')).join(' > ');
const recorded = (steps: readonly WalkStep[], lane: string): boolean => {
    const last = steps.at(-1);
    return last?.gate === 'record-review-result' && last.exitCode === 0 && !!last.command?.includes('--review-type "' + lane + '"');
};

const EDITS = [{ path: 'src/app.ts', append: '// damaged timeline\n' }, { path: 'tests/app.test.ts', append: '// damaged timeline\n' }];

async function walk(scenario: Omit<WalkScenario, 'edits'>): Promise<WalkResult> {
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        return await walkTask(template, { edits: EDITS, ...scenario });
    } finally { removeWalkDirectory(template); }
}

async function runOperatorReset(step: WalkStep): Promise<void> {
    const command = /then run: (.* gate task-reset .*?--repo-root "\.")/u.exec(step.reason)?.[1];
    assert.ok(command, 'The stop names the reset the operator approves: ' + step.reason);
    const run = await runCommand(command.replace('<ISO-8601 timestamp>', new Date().toISOString()));
    assert.equal(run.exitCode, 0, run.output);
    step.output = run.output;
}

const resetArguments = (target: string): string[] => ['task-reset', '--task-id', 'T-WALK', target, '--one-action', '--confirm',
    '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString(), '--repo-root', '.'];

async function killReset(root: string, target: string, statement: string): Promise<void> {
    const owner = new NativeWalkOwner(root, resetArguments(target), true);
    try {
        await interruptPublication(owner, require.resolve('../../../../../../src/cli/commands/gate-flows/task/task-reset-execution'), statement);
    } finally { await owner.killTree(); }
}

async function enterWithKeptChanges(step: WalkStep): Promise<void> {
    const planned = EDITS.map(edit => ` --planned-changed-file "${edit.path}"`).join('');
    const run = await runCommand(fillProviderValues(step.command!, 'main-agent') + planned);
    step.exitCode = run.exitCode;
    step.output = run.output;
}

test('a torn last timeline line and a deleted timeline recover without the operator and keep both reviews', { timeout: 1_800_000 }, async () => {
    let torn = false, deleted: Buffer | null = null;
    const result = await walk({
        id: 'damaged-timeline', expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'],
        disturbanceReason: 'Tear the unfinished last timeline line after the code review, then delete the timeline after the test review.',
        prepare: async (root, steps) => {
            const file = path.join(root, TIMELINE);
            if (!torn && recorded(steps, 'code')) {
                // An append cut off by a power failure: the start of the next event, with no line end.
                fs.appendFileSync(file, fs.readFileSync(file, 'utf8').trimEnd().split('\n').at(-1)!.slice(0, 200));
                torn = true;
            } else if (!deleted && recorded(steps, 'test')) {
                deleted = fs.readFileSync(file);
                fs.rmSync(file);
            }
        },
        execute: async (root, step) => {
            if (deleted) {
                assert.ok(fs.readFileSync(path.join(root, TIMELINE)).subarray(0, deleted.length).equals(deleted), 'The exact history returns before ' + step.gate);
            }
            return false;
        }
    });
    assert.equal(result.outcome, 'done', describe(result));
    const repairs = result.steps.filter(step => step.gate === 'next-step-effect')
        .flatMap(step => /Set aside the unfinished|Restore the missing/u.exec(step.reason) ?? []);
    assert.deepEqual(repairs, ['Set aside the unfinished', 'Restore the missing'], describe(result));
    assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'test:FULL'], describe(result));
});

test('a timeline lost with its copy starts the task again with kept changes and counts no old review', { timeout: 1_800_000 }, async () => {
    let lost = false, resets = 0;
    const result = await walk({
        id: 'lost-timeline', expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:FULL', 'test:FULL'],
        disturbanceReason: 'Delete the task timeline and the shared log after the code review.',
        progressBoundary: () => String(resets),
        prepare: async (root, steps) => {
            if (lost || !recorded(steps, 'code')) return;
            lost = true;
            fs.rmSync(path.join(root, TIMELINE));
            fs.rmSync(path.join(root, ALL_TASKS));
        },
        execute: async (root, step) => {
            if (step.gate === 'task-reset') {
                assert.match(step.reason, /the old review files no longer count.*--planned-changed-file "src\/app\.ts"/su);
                // A gate run without the navigator starts a new history, which must not hide the loss.
                await runCommand('node garda-agent-orchestrator/bin/garda.js gate handshake-diagnostics --task-id "T-WALK" --can-launch-subagents yes --repo-root "."');
                assert.ok(fs.existsSync(path.join(root, TIMELINE)));
                assert.equal(resolveNextStep({ repoRoot: root, taskId: 'T-WALK' }).next_gate, 'task-reset');
                await runOperatorReset(step);
                resets += 1;
                assert.match(fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8'), /damaged timeline/u);
                return true;
            }
            assert.ok(!lost || resets, 'Nothing runs on the lost history: ' + step.gate);
            if (!resets || step.gate !== 'enter-task-mode') return false;
            await enterWithKeptChanges(step);
            return true;
        }
    });
    assert.equal(result.outcome, 'done', describe(result));
    assert.equal(resets, 1, describe(result));
    assert.deepEqual(result.reviews.map(review => review.lane), ['code', 'code', 'test'], describe(result));
});

async function checkInterruptedDiscard(root: string): Promise<void> {
    const discarded = root + '-discarded';
    try {
        fs.cpSync(root, discarded, { recursive: true });
        await killReset(discarded, '--discard', 'const syncResult = ');
        assert.equal(fs.existsSync(path.join(discarded, TIMELINE)), false);
        const next = resolveNextStep({ repoRoot: discarded, taskId: 'T-WALK' });
        assert.match(next.title + next.reason, /Finish the interrupted task reset.*task-reset --task-id "T-WALK" --discard --one-action/su);
        const again = new NativeWalkOwner(discarded, resetArguments('--discard'));
        await again.finish();
        assert.doesNotMatch(resolveNextStep({ repoRoot: discarded, taskId: 'T-WALK' }).title, /interrupted/u);
    } finally { fs.rmSync(discarded, { recursive: true, force: true }); }
}

for (const timing of ['before', 'after'] as const) test(
    `a task reset killed ${timing} it removed the history is finished and the task reaches DONE`, { timeout: 1_800_000 }, async () => {
    let killed = false, reentries = 0;
    const result = await walk({
        id: `killed-reset-${timing}`, expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:FULL', 'test:FULL'],
        disturbanceReason: `Kill task-reset ${timing} it removes the task history.`,
        progressBoundary: () => killed + ':' + reentries,
        execute: async (root, step) => {
            if (!killed && step.gate === 'build-review-context' && step.command!.includes('"test"')) {
                killed = true;
                const timeline = path.join(root, TIMELINE);
                const original = fs.readFileSync(timeline);
                if (timing === 'after') await checkInterruptedDiscard(root);
                await killReset(root, '--reopen', timing === 'before' ? 'for (const artifact of scope.artifacts)' : 'const syncResult = ');
                if (timing === 'before') {
                    // The old entry is still authoritative. The operator retries the interrupted reset.
                    assert.deepEqual(fs.readFileSync(timeline), original);
                    await new NativeWalkOwner(root, resetArguments('--reopen')).finish();
                }
                assert.equal(fs.existsSync(timeline), false);
                assert.match(fs.readFileSync(path.join(root, 'src/app.ts'), 'utf8'), /damaged timeline/u);
                step.exitCode = 1;
                step.output = 'The operator reset was killed.';
                return true;
            }
            if (!killed || reentries) return false;
            // Reopening with no evidence left needs no second reset, unlike discarding the row.
            assert.equal(step.gate, 'enter-task-mode', step.reason);
            await enterWithKeptChanges(step);
            assert.equal(step.exitCode, 0, step.output);
            reentries++;
            return true;
        }
    });
    assert.equal(result.outcome, 'done', describe(result));
    assert.equal(reentries, 1, describe(result));
    assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'code:FULL', 'test:FULL']);
});

test('a coherent restart that keeps failing before its first step stops with the cause and works once it is fixed', { timeout: 1_800_000 }, async () => {
    let lost = false, entry: Buffer | null = null, rounds = 0;
    const result = await walk({
        id: 'failing-restart', expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'], boundedRetries: [{ gate: 'restart-coherent-cycle', attempts: 2 }],
        disturbanceReason: 'Lose the handshake after compile while the protected agent entry file is missing.',
        progressBoundary: () => String(rounds),
        prepare: async (root, steps) => {
            if (lost || steps.at(-1)?.gate !== 'compile-gate' || steps.at(-1)?.exitCode !== 0) return;
            lost = true;
            entry = fs.readFileSync(path.join(root, 'AGENTS.md'));
            fs.rmSync(path.join(root, 'AGENTS.md'));
            fs.rmSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-handshake.json'));
        },
        execute: async (root, step) => {
            if (step.gate !== 'restart-coherent-cycle') return false;
            rounds += 1;
            const attempts = rounds === 1 ? 3 : 1;
            if (rounds === 2) {
                assert.match(step.reason, /failed 3 times before its first step\. Last cause: .*AGENTS\.md/su);
                fs.writeFileSync(path.join(root, 'AGENTS.md'), entry!);
            }
            for (let attempt = 0; attempt < attempts; attempt += 1) {
                const next = resolveNextStep({ repoRoot: root, taskId: 'T-WALK' });
                assert.equal(next.next_gate, 'restart-coherent-cycle', next.reason);
                assert.equal(/before its first step/u.test(next.reason), rounds === 2, next.reason);
                const run = await runCommand(fillProviderValues(step.command!, 'main-agent'));
                assert.equal(run.exitCode === 0, rounds === 2, run.output);
                step.exitCode = run.exitCode;
                step.output = run.output;
            }
            return true;
        }
    });
    assert.equal(result.outcome, 'done', describe(result));
    assert.equal(rounds, 2, describe(result));
});
