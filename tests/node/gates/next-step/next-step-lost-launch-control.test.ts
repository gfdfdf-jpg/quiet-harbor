import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    compareWalk, createWalkTemplate, runCommand, walkTask, type WalkResult, type WalkScenario, type WalkStep
} from '../../synthetic/engine/navigator-walk';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';

const LAUNCH_ARTIFACT = 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/code/reviewer-launch.json';
const LANE_RESERVATION = LAUNCH_ARTIFACT + '.lane-reservation.json';
const BROKEN = '{broken synthetic artifact\n';
const SAME_WAY_ON = /Run next-step: it repeats only this review .* restart-review-cycle --review-evidence-only/u;
const OPERATOR_RESET = /operator to reset this task|gate task-reset/iu;

const STARTS = 'record-reviewer-delegation-started';
const COMPLETES = 'complete-reviewer-launch';
const RECORDS = 'record-review-result';

type Damage = 'delete-artifact' | 'corrupt-artifact' | 'stale-artifact';
type Hook = (repoRoot: string, steps: readonly WalkStep[]) => Promise<void>;

let template: Promise<string> | undefined;
after(async () => {
    if (template) fs.rmSync(await template, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function launchEvents(result: WalkResult, type: string, lane: string): WalkResult['events'] {
    return result.events.filter(event => event.type === type && event.details.review_type === lane);
}

/**
 * Walks the clean task with the real commands and damages one control file of the code review just before `gate`.
 * Without a damage only `betweenSteps` changes files.
 */
async function walkWithDamage(gate: string, file: string, kind: Damage | null, betweenSteps?: Hook): Promise<WalkResult> {
    template ??= createWalkTemplate(path.resolve('.'));
    const clean = WALK_SCENARIOS.find(scenario => scenario.id === 'clean-pass')!;
    const scenario: WalkScenario = {
        ...clean, id: 'lost-launch-control',
        expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:FULL', 'test:FULL'],
        prepare: betweenSteps ? (repoRoot, steps) => betweenSteps(repoRoot, steps) : undefined,
        injection: kind ? { seed: 1, baseline: clean.id, step: -1, gate, checkpoint: { lane: 'code' },
            disturbances: [{ kind, artifact: { path: file, kind: 'launch' } }] } : undefined
    };
    const result = await walkTask(await template, scenario);
    assert.equal(result.outcome, 'done', result.detail);
    assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
    return result;
}

/** Exactly the damaged review is repeated: one extra launch for its lane, none for the other lane, all in FULL. */
function assertOnlyCodeReviewRepeated(
    result: WalkResult, gate: string, damaged = result.steps.findIndex(step => step.disturbances?.length),
    startedCodeReviewers = gate === STARTS ? 1 : 2
): void {
    assert.equal(result.steps[damaged].gate, gate);
    if (result.steps[damaged].exitCode) {
        assert.match(result.steps[damaged].output, SAME_WAY_ON);
        assert.doesNotMatch(result.steps[damaged].output, /ENOENT:|SyntaxError:/u);
    }
    const recovery = result.steps[damaged + 1];
    assert.equal(recovery.gate, 'restart-review-cycle', recovery.reason);
    assert.match(recovery.command ?? '', /--review-type "code".*--review-evidence-only/u);
    assert.equal(recovery.exitCode, 0, recovery.output);
    for (const step of result.steps) assert.doesNotMatch(step.reason + step.output, OPERATOR_RESET);

    const prepared = launchEvents(result, 'REVIEWER_LAUNCH_PREPARED', 'code');
    assert.equal(prepared.length, 2, 'the abandoned launch stays counted');
    assert.notEqual(prepared[0].details.reviewer_launch_attempt_id, prepared[1].details.reviewer_launch_attempt_id);
    assert.equal(launchEvents(result, 'REVIEWER_LAUNCH_PREPARED', 'test').length, 1);
    // A launch lost before its reviewer started has cost no reviewer yet.
    assert.deepEqual(result.reviewsByLane, { code: startedCodeReviewers, test: 1 });
    assert.ok(result.reviews.every(review => review.mode === 'FULL'));

    for (const lane of ['code', 'test']) assert.equal(launchEvents(result, 'REVIEW_RECORDED', lane).length, 1);
    const recorded = result.events.findIndex(event => event.type === 'REVIEW_RECORDED' && event.details.review_type === 'code');
    const accepted = result.events.slice(0, recorded).filter(event => event.type === 'REVIEWER_LAUNCH_COMPLETED').at(-1);
    assert.equal(accepted?.details.reviewer_launch_attempt_id, prepared[1].details.reviewer_launch_attempt_id,
        'the recorded verdict comes from the fresh reviewer');
}

for (const [moment, gate] of [
    ['before delegation', STARTS], ['after delegation', COMPLETES], ['after completion', RECORDS]
] as const) {
    for (const [name, file] of [['launch artifact', LAUNCH_ARTIFACT], ['lane reservation', LANE_RESERVATION]] as const) {
        // A completed launch no longer needs its reservation; its own case is below.
        if (gate === RECORDS && file === LANE_RESERVATION) continue;
        test(`lost ${name} ${moment} repeats only this review`, { timeout: 900_000 }, async () => {
            assertOnlyCodeReviewRepeated(await walkWithDamage(gate, file, 'delete-artifact'), gate);
        });
        test(`corrupt ${name} ${moment} repeats only this review and keeps the damaged bytes`, { timeout: 900_000 }, async () => {
            let kept: string[] = [];
            assertOnlyCodeReviewRepeated(await walkWithDamage(gate, file, 'corrupt-artifact', async (repoRoot, steps) => {
                if (steps.at(-1)?.gate !== 'prepare-reviewer-launch' || !steps.some(step => step.disturbances?.length) || kept.length) return;
                const directory = path.join(repoRoot, path.dirname(file));
                kept = fs.readdirSync(directory).filter(entry => entry.includes('-lost-'))
                    .map(entry => fs.readFileSync(path.join(directory, entry), 'utf8'));
            }), gate);
            assert.deepEqual(kept, [BROKEN]);
        });
    }
}

test('rewritten launch artifact before delegation repeats only this review', { timeout: 900_000 }, async () => {
    assertOnlyCodeReviewRepeated(await walkWithDamage(STARTS, LAUNCH_ARTIFACT, 'stale-artifact'), STARTS);
});

test('rewritten launch artifact after delegation repeats only this review', { timeout: 900_000 }, async () => {
    assertOnlyCodeReviewRepeated(await walkWithDamage(COMPLETES, LAUNCH_ARTIFACT, 'stale-artifact'), COMPLETES);
});

test('rewritten launch artifact after completion repeats only this review', { timeout: 900_000 }, async () => {
    assertOnlyCodeReviewRepeated(await walkWithDamage(RECORDS, LAUNCH_ARTIFACT, 'stale-artifact'), RECORDS);
});

test('an earlier launch artifact restored after the delegation start repeats only this review', { timeout: 900_000 }, async () => {
    let prepared: Buffer | null = null, restoredAfter = -1;
    const result = await walkWithDamage(STARTS, LAUNCH_ARTIFACT, null, async (repoRoot, steps) => {
        const file = path.join(repoRoot, LAUNCH_ARTIFACT), last = steps.at(-1);
        if (restoredAfter >= 0 || !last?.command?.includes('--review-type "code"')) return;
        if (last.gate === 'prepare-reviewer-launch') prepared = fs.readFileSync(file);
        if (last.gate !== STARTS || !prepared) return;
        assert.equal(last.exitCode, 0, last.output);
        fs.writeFileSync(file, prepared);
        restoredAfter = steps.length - 1;
        const refusal = await runCommand(last.command);
        assert.notEqual(refusal.exitCode, 0);
        assert.match(refusal.output, SAME_WAY_ON);
    });
    assert.ok(restoredAfter >= 0);
    assertOnlyCodeReviewRepeated(result, STARTS, restoredAfter, 2);
});

test('lost lane reservation after completion costs no extra review', { timeout: 900_000 }, async () => {
    const result = await walkWithDamage(RECORDS, LANE_RESERVATION, 'delete-artifact');
    assert.deepEqual(result.reviewsByLane, { code: 1, test: 1 });
    assert.ok(!result.events.some(event => event.type === 'REVIEW_CYCLE_RESTARTED'));
});

for (const [moment, gate] of [['started', COMPLETES], ['completed', RECORDS]] as const) {
    test(`every launch gate refuses a lost ${moment} attempt with the same way on, also after its files are put back`,
        { timeout: 900_000 }, async () => {
            const original = new Map<string, Buffer>();
            let refusedWhileLost = false, refusedAfterRestart = false;
            const result = await walkWithDamage(gate, LAUNCH_ARTIFACT, 'delete-artifact', async (repoRoot, steps) => {
                const files = [LAUNCH_ARTIFACT, LANE_RESERVATION].map(file => path.join(repoRoot, file));
                const damaged = steps.find(step => step.disturbances?.length);
                if (!damaged) {
                    for (const file of files) if (fs.existsSync(file)) original.set(file, fs.readFileSync(file));
                    return;
                }
                const lane = steps.filter(step => step.command?.includes('--review-type "code"'));
                const prepare = lane.find(step => step.gate === 'prepare-reviewer-launch')!.command!;
                const complete = lane.find(step => step.gate === COMPLETES)!.command!;
                const fail = complete.replace(' gate ' + COMPLETES, ' gate record-reviewer-launch-failed')
                    .replace(/ --(?:launch-input-[a-z0-9-]+|attestation-source|review-output-path|fork-context) (?:"[^"]*"|\S+)/gu, '')
                    .replace(/ --(?:record-invocation|fresh-context|isolated-context)\b/gu, '')
                    + ' --failure-reason "The reviewer launch control file was lost."';
                if (!refusedWhileLost) {
                    for (const command of [prepare, complete, fail]) {
                        const refusal = await runCommand(command);
                        assert.notEqual(refusal.exitCode, 0, command);
                        assert.match(refusal.output, SAME_WAY_ON, command);
                        assert.doesNotMatch(refusal.output, OPERATOR_RESET);
                    }
                    refusedWhileLost = true;
                } else if (!refusedAfterRestart && steps.at(-1)?.gate === 'restart-review-cycle') {
                    // Even the genuine old files give the retired attempt no way back.
                    for (const [file, bytes] of original) fs.writeFileSync(file, bytes);
                    for (const command of new Set([complete, damaged.command!])) {
                        const refusal = await runCommand(command);
                        assert.notEqual(refusal.exitCode, 0, command);
                        assert.match(refusal.output, /current.cycle/u, command);
                    }
                    refusedAfterRestart = true;
                }
            });
            assert.ok(refusedWhileLost && refusedAfterRestart);
            assertOnlyCodeReviewRepeated(result, gate);
        });
}

for (const [kind, lane, gate, next] of [
    ['delete-artifact', 'code', 'build-review-context', 'test'],
    ['stale-artifact', 'code', 'build-review-context', 'test'],
    ['corrupt-artifact', 'test', 'required-reviews-check', undefined]
] as const) {
    test(`${kind} of the launch file of a recorded ${lane} review repeats only that review`, { timeout: 900_000 }, async () => {
        template ??= createWalkTemplate(path.resolve('.'));
        const clean = WALK_SCENARIOS.find(scenario => scenario.id === 'clean-pass')!;
        const scenario: WalkScenario = {
            ...clean, id: 'lost-recorded-launch-control',
            expectedReviews: { code: 1, test: 1, [lane]: 2 },
            expectedModes: lane === 'code' ? ['code:FULL', 'code:FULL', 'test:FULL'] : ['code:FULL', 'test:FULL', 'test:FULL'],
            injection: { seed: 1, baseline: clean.id, step: -1, gate, checkpoint: next ? { lane: next } : {},
                disturbances: [{ kind, artifact: { path: LAUNCH_ARTIFACT.replace('/code/', `/${lane}/`), kind: 'launch' } }] }
        };
        const result = await walkTask(await template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
        const damaged = result.steps.findIndex(step => step.disturbances?.length);
        const recovery = result.steps.slice(damaged).find(step => step.gate === 'restart-review-cycle');
        assert.match(recovery?.command ?? '', new RegExp(`--review-type "${lane}".*--review-evidence-only`, 'u'));
        assert.ok(!result.steps.some(step => step.gate === 'prepare-reviewer-launch' && step.exitCode), 'No refused preparation is offered');
        for (const step of result.steps) assert.doesNotMatch(step.reason + step.output, OPERATOR_RESET);
    });
}

test('losing launch control after a recorded failed review does not wash the result away', { timeout: 900_000 }, async () => {
    template ??= createWalkTemplate(path.resolve('.'));
    const failing = WALK_SCENARIOS.find(scenario => scenario.id === 'code-failed-fixed-in-source')!;
    let lost = false;
    const scenario: WalkScenario = { ...failing, prepare: async (repoRoot, steps) => {
        if (lost || steps.at(-1)?.gate !== RECORDS) return;
        fs.writeFileSync(path.join(repoRoot, LAUNCH_ARTIFACT), BROKEN);
        fs.rmSync(path.join(repoRoot, LANE_RESERVATION));
        lost = true;
    } };
    const result = await walkTask(await template, scenario);
    assert.equal(result.outcome, 'done', result.detail);
    assert.ok(lost);
    assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
    const recorded = result.steps.findIndex(step => step.gate === RECORDS);
    assert.equal(result.steps[recorded + 1].gate, 'implementation', result.steps[recorded + 1].reason);
});
