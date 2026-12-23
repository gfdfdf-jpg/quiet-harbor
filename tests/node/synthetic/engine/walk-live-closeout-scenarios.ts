import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { COVERAGE_WALK_SCENARIOS } from './walk-coverage-scenarios';
import { legacySourceRoute } from './walk-legacy-task-contract';
import { runOperatorApprovedCommand } from './walk-operator-approval';
import { splitCommandLine } from '../../../../src/core/command-line';
import { NativeWalkOwner } from './walk-native-owner';
import { interruptPublication } from './walk-publication-interrupt';

const rootSource = 'src/gates/next-step/';
const closeoutRoute = (signature: string) => legacySourceRoute(rootSource + 'next-step-closeout-routing.ts', signature);
const REPO_APP = 'src/app.ts';
const MEMORY_FLAGS = ['--project-memory-updated true', '--project-memory-update-not-needed true'] as const;

export function incorrectDocumentationFlag(): WalkScenario {
    let choseWrong = false;
    return {
        id: 'coverage-live-doc-impact-conflict',
        edits: [{ path: REPO_APP, append: '// Product behavior change.\n' },
            { path: 'tests/app.test.ts', append: '// Cover the change.\n' }],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'], enforceReviewExpectations: true,
        disturbanceReason: 'The agent claims the opposite of the recorded project-memory decision, then follows the navigator directly.',
        expectedRoutes: [closeoutRoute('Rerun documentation impact with corrected evidence.')],
        configure: () => { choseWrong = false; },
        execute: async (_root, step) => {
            if (choseWrong || step.gate !== 'doc-impact-gate') return false;
            const correct = MEMORY_FLAGS.find(flag => step.command?.includes(flag));
            const incorrect = MEMORY_FLAGS.find(flag => flag !== correct);
            assert.ok(correct && incorrect, step.command ?? step.reason);
            choseWrong = true;
            await runOperatorApprovedCommand(step, [[correct, incorrect]]);
            assert.equal(step.exitCode, 0, step.output);
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(choseWrong);
            assert.equal(result.events.filter(event => event.type === 'DOC_IMPACT_ASSESSED').length, 2);
            assert.ok(!result.steps.some(step => step.gate === 'restart-coherent-cycle' || step.gate === 'restart-review-cycle'));
        }
    };
}

export function groupedAuditAfterSourceEdit(): WalkScenario {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base);
    let modified = false;
    return {
        ...base, id: 'coverage-live-grouped-audit-source-edit',
        expectedGates: [], enforceReviewExpectations: true,
        expectedBlockedGate: 'task-audit-summary',
        expectedGuidance: /Preserve the accepted completion and grouped child.*Ask the operator/u,
        expectedRoutes: [closeoutRoute('Resolve the final grouped follow-up audit.')],
        disturbanceReason: 'The agent edits application source after grouped completion and before follow-up publication.',
        configure: root => { modified = false; base.configure?.(root); },
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (modified || last?.gate !== 'completion-gate' || last.exitCode !== 0) return;
            fs.appendFileSync(path.join(root, REPO_APP), '// An unreviewed edit after group completion.\n');
            modified = true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'blocked', result.detail);
            assert.ok(modified);
            assert.equal(result.events.filter(event => event.type === 'COMPLETION_GATE_PASSED').length, 1);
            assert.ok(!result.steps.some(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0));
        }
    };
}

export function interruptedGroupedCompletion(): WalkScenario {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base);
    let owner: NativeWalkOwner | undefined;
    const finalization = require.resolve('../../../../src/cli/commands/gate-flows/completion/completion-finalization');
    return {
        ...base, id: 'coverage-live-grouped-completion-resume',
        enforceReviewExpectations: true, boundedRetries: [{ gate: 'completion-gate', attempts: 1 }],
        expectedRoutes: [legacySourceRoute(rootSource + 'next-step.ts', 'Resume grouped completion validation.')],
        disturbanceReason: 'Stop the isolated completion owner after its durable provisional PASS, before prepublication authorization.',
        configure: root => { owner = undefined; base.configure?.(root); },
        execute: async (root, step) => {
            if (owner || step.gate !== 'completion-gate') return false;
            const argv = splitCommandLine(step.command!);
            owner = new NativeWalkOwner(root, argv.slice(argv.indexOf('gate') + 1), true);
            const boundary = await interruptPublication(owner, finalization,
                'await authorizeGroupedFollowUpPublication(repoRoot, taskId,');
            step.output = 'Native owner interrupted at ' + boundary + '. Evidence was not edited.';
            return true;
        },
        cleanup: async () => { await owner?.killTree(); },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const completions = result.steps.filter(step => step.gate === 'completion-gate');
            assert.equal(completions.length, 2, 'The same grouped completion resumes once.');
            assert.equal(completions[1].exitCode, 0, completions[1].output);
            assert.equal(result.events.filter(event => event.type === 'COMPLETION_GATE_PASSED').length, 1);
            assert.equal(result.events.filter(event => event.type === 'REVIEW_FOLLOW_UP_PUBLICATION_AUTHORIZED').length, 1);
            assert.equal(result.steps.filter(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0).length, 1);
        }
    };
}
