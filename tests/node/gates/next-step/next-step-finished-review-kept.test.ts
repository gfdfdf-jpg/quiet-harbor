import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readFinishedReviewObligations } from '../../../../src/gates/review-context/review-context-finished-review';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from '../../synthetic/engine/navigator-walk';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';
import { selectNextStepRecommendedAction } from '../../../../src/gates/next-step/next-step-recommended-action';

const RECORDS = 'record-review-result';
const CONTEXT = 'garda-agent-orchestrator/runtime/reviews/T-WALK-test-review-context.json';
const FIRST_REVIEWS = ['code:FULL', 'security:FULL', 'refactor:FULL', 'test:FULL'];

let template: Promise<string> | undefined;
after(async () => {
    if (template) fs.rmSync(await template, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Only the context that the finished reviewer was launched with keeps its obligations. */
function assertOnlySignedContextKeepsObligations(repoRoot: string): void {
    const reviewContext = JSON.parse(fs.readFileSync(path.join(repoRoot, CONTEXT), 'utf8')) as Record<string, unknown>;
    const read = (contextPath: string, reviewType = 'test') => readFinishedReviewObligations({
        repoRoot, taskId: 'T-WALK', reviewType, contextPath, reviewContext });
    assert.equal(read(CONTEXT)?.length, 1);
    assert.equal(read(CONTEXT, 'code'), null);
    const altered = path.join(repoRoot, CONTEXT + '.altered');
    fs.writeFileSync(altered, JSON.stringify(reviewContext));
    assert.equal(read(altered), null);
    fs.rmSync(altered);
}

for (const [edit, repeated] of [
    ['edit-document', []],
    ['edit-production', ['code:DELTA', 'test:DELTA']]
] as const) {
    test(`a finished test review is recorded after ${edit} and repeats ${repeated.length ? 'in DELTA' : 'nothing'}`, { timeout: 900_000 }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === 'security-refactor-pass')!;
        const lanes = repeated.length ? 2 : 1;
        let checked = false;
        let stated = false;
        const scenario: WalkScenario = {
            ...baseline, id: `finished-review-kept-${edit}`,
            expectedReviews: { code: lanes, security: 1, refactor: 1, test: lanes }, expectedModes: [...FIRST_REVIEWS, ...repeated],
            injection: { seed: 1, baseline: baseline.id, step: -1, gate: RECORDS, checkpoint: { lane: 'test' }, disturbances: [{ kind: edit }] },
            prepare: async (repoRoot, steps) => {
                if (edit !== 'edit-production' || checked || !steps.at(-1)?.disturbances?.length) return;
                assertOnlySignedContextKeepsObligations(repoRoot);
                checked = true;
            },
            inspectNavigation: (navigation, steps) => {
                if (!steps.at(-1)?.disturbances?.length) return;
                assert.equal(selectNextStepRecommendedAction(navigation)?.kind, 'reviewer-returned', navigation.reason);
                stated = true;
            }
        };
        template ??= createWalkTemplate(path.resolve('.'));
        const result = await walkTask(await template, scenario);
        assert.equal(result.outcome, 'done', result.detail);
        assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), []);
        assert.equal(checked, edit === 'edit-production');
        assert.equal(stated, true, 'the finished review is recorded by the one stated command');
        const disturbed = result.steps.findIndex(step => step.disturbances?.length);
        assert.equal(result.steps[disturbed + 1].gate, RECORDS, result.steps[disturbed + 1].reason);
    });
}
