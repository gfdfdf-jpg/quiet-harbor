import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    compareWalk, createWalkTemplate, runCommand, walkTask, type WalkScenario
} from '../../synthetic/engine/navigator-walk';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';

const LAUNCH_ARTIFACT = 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/security/reviewer-launch.json';
const PREPARES = 'prepare-reviewer-launch';
const STARTS = 'record-reviewer-delegation-started';
const FAILS = 'record-reviewer-launch-failed';

let template: Promise<string> | undefined;
after(async () => {
    if (template) fs.rmSync(await template, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

for (const [edit, expectedReviews, expectedModes] of [
    ['edit-production', { code: 2, security: 2, refactor: 1, test: 1 },
        ['code:FULL', 'security:FULL', 'code:DELTA', 'security:FULL', 'refactor:FULL', 'test:FULL']],
    ['edit-test', { code: 1, security: 2, refactor: 1, test: 1 },
        ['code:FULL', 'security:FULL', 'security:FULL', 'refactor:FULL', 'test:FULL']]
] as const) {
    test(`${edit} while a reviewer runs closes its launch as failed and reviews the new code`, { timeout: 900_000 }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === 'security-refactor-pass')!;
        let started: Buffer | null = null, complete = '', triedToComplete = false;
        const scenario: WalkScenario = {
            ...baseline, id: `launch-context-changed-${edit}`, expectedReviews: { ...expectedReviews }, expectedModes: [...expectedModes],
            // The security reviewer runs while the refactor launch is prepared.
            injection: { seed: 1, baseline: baseline.id, step: -1, gate: PREPARES, checkpoint: { lane: 'refactor' },
                disturbances: [{ kind: edit }] },
            prepare: async (repoRoot, steps) => {
                const last = steps.at(-1), file = path.join(repoRoot, LAUNCH_ARTIFACT);
                if (!started && last?.gate === STARTS && last.command?.includes('--review-type "security"')) {
                    started = fs.readFileSync(file);
                    complete = /^CompleteReviewerLaunchCommand: (.+)$/mu.exec(last.output)![1];
                } else if (!triedToComplete && last?.gate === FAILS) {
                    assert.equal(last.exitCode, 0, last.output);
                    const failed = fs.readFileSync(file);
                    // Neither the failed attempt nor its genuine started file can be completed against the new code.
                    for (const bytes of [failed, started!]) {
                        fs.writeFileSync(file, bytes);
                        const refusal = await runCommand(complete);
                        assert.notEqual(refusal.exitCode, 0, refusal.output);
                    }
                    fs.writeFileSync(file, failed);
                    triedToComplete = true;
                }
            }
        };
        template ??= createWalkTemplate(path.resolve('.'));
        const result = await walkTask(await template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
        assert.ok(triedToComplete);

        const events = (type: string): Record<string, unknown>[] => result.events
            .filter(event => event.type === type && event.details.review_type === 'security').map(event => event.details);
        const [abandoned, fresh, ...others] = events('REVIEWER_DELEGATION_STARTED');
        assert.equal(others.length, 0);
        assert.notEqual(fresh.review_context_sha256, abandoned.review_context_sha256);
        const [failure, ...repeated] = events('REVIEWER_LAUNCH_FAILED');
        assert.equal(repeated.length, 0);
        for (const field of ['reviewer_launch_attempt_id', 'review_context_sha256', 'review_execution_contract_sha256']) {
            assert.equal(failure[field], abandoned[field], `the failure names the ${field} the attempt was started with`);
        }
        assert.deepEqual(events('REVIEWER_LAUNCH_COMPLETED').map(details => details.reviewer_launch_attempt_id),
            [fresh.reviewer_launch_attempt_id]);
        assert.deepEqual(events('REVIEW_RECORDED').map(details => details.review_context_sha256), [fresh.review_context_sha256]);
    });
}

for (const [edit, lane, baselineId, file, expectedReviews] of [
    ['edit-document', 'code', 'clean-pass', 'docs/guide.md', { code: 1, test: 1 }],
    ['add-test-file', 'code', 'clean-pass', 'tests/added.test.ts', { code: 1, test: 1 }],
    // Code passed and security runs beside the refactor launch that is being prepared.
    ['edit-document', 'refactor', 'security-refactor-pass', 'docs/guide.md', { code: 1, security: 1, refactor: 1, test: 1 }]
] as const) {
    test(`${edit} while a reviewer runs lets it finish (${baselineId})`, { timeout: 900_000 }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === baselineId)!;
        const gate = lane === 'code' ? 'complete-reviewer-launch' : PREPARES, running = lane === 'code' ? 'code' : 'security';
        const scenario: WalkScenario = { ...baseline, id: `running-review-kept-${baselineId}-${edit}`, expectedReviews, expectedModes: [],
            injection: { seed: 1, baseline: baseline.id, step: -1, gate, checkpoint: { lane }, disturbances: [{ kind: edit }] } };
        template ??= createWalkTemplate(path.resolve('.'));
        const result = await walkTask(await template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(result.reviewsByLane, expectedReviews);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
        const next = result.steps.find(step => step.index > scenario.injection!.step)!;
        assert.equal(next.gate, 'complete-reviewer-launch');
        assert.match(next.reason, new RegExp(`every file it reviews is unchanged[\\s\\S]*${file.replace(/[.]/gu, '\\.')}`, 'u'));
        const events = (type: string) => result.events.filter(event => event.type === type && event.details.review_type === running);
        assert.equal(events('REVIEWER_DELEGATION_STARTED').length, 1);
        assert.equal(events('REVIEWER_LAUNCH_FAILED').length, 0);
        // The added file still becomes part of the task before it closes.
        const classified = result.events.filter(event => event.type === 'PREFLIGHT_CLASSIFIED').at(-1)!;
        assert.ok(JSON.stringify(classified.details).includes(file), JSON.stringify(classified.details).slice(0, 400));
    });
}
