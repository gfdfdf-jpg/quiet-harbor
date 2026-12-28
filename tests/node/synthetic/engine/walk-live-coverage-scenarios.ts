import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { delayedRulePackBinding } from './walk-live-rule-pack-scenario';
import { interruptedReviewRestart, localCompileEnvironmentRecovery, missingRemediationClassification } from './walk-live-restart-scenario';
import { slowCurrentFocusedCheck } from './walk-live-timeout-scenario';
import { unresolvedMissingAttemptRecord, unresolvedQuietCaseScenario } from './walk-unresolved-case-field-scenario';
import { NODE_WALK_FIXTURE } from './walk-fixture';
import { legacySourceRoute } from './walk-legacy-task-contract';
import { groupedAuditAfterSourceEdit, incorrectDocumentationFlag, interruptedGroupedCompletion } from './walk-live-closeout-scenarios';
import { handleSet } from '../../../../src/cli/commands/workflow/workflow-command-set';
import { resolveCanonicalTaskPlanPath } from '../../../../src/core/task-plan-read';
import { serializeTaskPlan, validateTaskPlan } from '../../../../src/schemas/task-plan';
import { parseCanonicalActiveTaskQueue, replaceTaskMdTableCell } from '../../../../src/core/task-md-table';

const APP = 'src/app.ts';
const CHECK = 'scripts/check-declared-baseline.cjs';
const PHASE = 'src/gates/next-step/';
const CHECK_COMMAND = 'node ' + CHECK;
const MARK = '// unfinished baseline regression';
const baselineRoute = (signature: string) => legacySourceRoute(PHASE + 'next-step-baseline-check-route.ts', signature);

const protectedPlanHandoff: WalkScenario = {
    id: 'coverage-live-protected-plan-entry', edits: [], expectedReviews: {}, expectedModes: [],
    expectedBlockedGate: 'operator-maintenance', expectedGuidance: /attached task plan includes protected Garda control-plane files: AGENTS\.md/u,
    expectedRoutes: [legacySourceRoute(PHASE + 'next-step-startup-routing.ts', 'Inspect protected Garda control-plane evidence before task entry.')],
    setup: root => {
        const file = resolveCanonicalTaskPlanPath(root, 'T-WALK');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, serializeTaskPlan(validateTaskPlan({
            schema_version: 1, task_id: 'T-WALK', status: 'approved', goal: 'Clarify the development instructions',
            scope_files: ['AGENTS.md'], risk_level: 'low', steps: [{ id: 'one', title: 'Review the wording' }],
            acceptance_criteria: ['Instructions are clear'], verification_expectations: ['Focused check'],
            out_of_scope: ['Application and runtime']
        })));
    },
    inspectResult: (_root, result) => {
        assert.equal(result.outcome, 'blocked', result.detail);
        assert.equal(result.steps.length, 1, 'No task entry may follow the protected plan.');
        assert.equal(result.events.length, 0, 'No lifecycle authority is published.');
        assert.match(result.steps[0].command ?? '', / doctor --target-root "\."/u);
    }
};

const draftHandoff: WalkScenario = {
    id: 'coverage-draft-start-refused', edits: [], expectedReviews: {}, expectedModes: [],
    expectedBlockedGate: null, expectedGuidance: /T-WALK is a draft; the operator must change its status to TODO/u,
    expectedRoutes: [legacySourceRoute(PHASE + 'next-step.ts', 'Wait for the operator to promote the draft.')],
    setup: root => {
        const file = path.join(root, 'TASK.md');
        const text = fs.readFileSync(file, 'utf8');
        const queue = parseCanonicalActiveTaskQueue(text);
        const row = queue.rows.find(entry => entry.taskId === 'T-WALK');
        assert.ok(row);
        const draft = replaceTaskMdTableCell(row.rawLine, 1, ' DRAFT ');
        assert.ok(draft);
        const lines = text.split(/\r?\n/u);
        lines[row.lineIndex] = draft;
        fs.writeFileSync(file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
    },
    inspectResult: (_root, result) => {
        assert.equal(result.outcome, 'blocked', result.detail);
        assert.equal(result.steps.length, 1, 'The draft must stop before any runnable gate.');
        assert.equal(result.events.length, 0, 'No lifecycle authority is published for a draft.');
    }
};

function brokenDeclaredBaseline(): WalkScenario {
    return {
        id: 'coverage-declared-baseline-regression',
        fixture: { ...NODE_WALK_FIXTURE, files: { ...NODE_WALK_FIXTURE.files,
            [CHECK]: 'const fs = require("node:fs");\n'
                + 'if (fs.readFileSync(' + JSON.stringify(APP) + ', "utf8").includes(' + JSON.stringify(MARK) + ')) process.exitCode = 2;\n' } },
        edits: [{ path: APP, append: MARK + '\n' }, { path: 'tests/app.test.ts', append: '// baseline regression fixture\n' }],
        fullSuitePlacement: 'before_completion',
        expectedReviews: {}, expectedModes: [],
        expectedBlockedGate: 'implementation', expectedTerminalStatus: 'READY',
        expectedGuidance: /Declared baseline check .* is red: it exited 2/u,
        expectedFailingGates: ['full-suite-validation'],
        expectedRoutes: [baselineRoute('Evaluate the declared project checks before reviews.'), baselineRoute('Make the declared project check green again.')],
        disturbanceReason: 'A project check passes at entry and fails on the changed application after compile.',
        prepare: async (root, steps) => {
            if (steps.length) return;
            handleSet({ targetRoot: root, baselineChecks: JSON.stringify([CHECK_COMMAND]), operatorConfirmed: 'yes',
                operatorConfirmedAtUtc: new Date().toISOString(), json: true });
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'blocked', result.detail);
            const gates = result.steps.map(step => step.gate);
            assert.ok(gates.indexOf('compile-gate') >= 0);
            assert.ok(gates.indexOf('full-suite-validation') > gates.indexOf('compile-gate'));
            assert.equal(gates.filter(gate => gate === 'full-suite-validation').length, 1);
            assert.ok(!gates.includes('prepare-reviewer-launch'));
            assert.equal(result.events.filter(event => event.type === 'BASELINE_CHECK_RECORDED' && event.details.verdict === 'GREEN').length, 1);
            assert.equal(result.events.filter(event => event.type === 'BASELINE_CHECK_EVALUATED' && event.details.verdict === 'RED').length, 1);
        }
    };
}


function explicitPendingChecklist(): WalkScenario {
    const runtime = 'garda-agent-orchestrator/runtime';
    const answers = runtime + '/tmp/T-WALK-quality-checklist-answers.json';
    const preflight = runtime + '/reviews/T-WALK-preflight.json';
    let recorded = false;
    return {
        id: 'coverage-live-pending-native-checklist', fixture: NODE_WALK_FIXTURE,
        edits: [{ path: 'src/auth/session.ts', append: 'export const session = "pending";\n' },
            { path: 'tests/app.test.ts', append: '// Verify session case.\n' }],
        expectedReviews: { code: 1, security: 1, test: 1 }, expectedModes: ['code:FULL', 'security:FULL', 'test:FULL'],
        expectedRoutes: [legacySourceRoute(PHASE + 'next-step-validation-routes.ts', 'Execute the current project check.')],
        disturbanceReason: 'An older client explicitly submitted its current quality checklist before executing any selected case.',
        configure: () => { recorded = false; },
        act: async (root, gate, _steps, run) => {
            if (gate !== 'run-intermediate-command' || recorded) return false;
            assert.ok(fs.existsSync(path.join(root, answers)));
            await run(['quality-checklist', '--task-id', 'T-WALK', '--preflight-path', preflight,
                '--answers-path', answers, '--repo-root', '.']);
            const artifact = JSON.parse(fs.readFileSync(path.join(root, runtime, 'reviews/T-WALK-quality-checklist.json'), 'utf8')) as {
                status: string; validation_phases?: { execution_kind: string; execution: string }
            };
            assert.equal(artifact.status, 'PENDING_VALIDATION');
            assert.equal(artifact.validation_phases?.execution_kind, 'task-command');
            assert.equal(artifact.validation_phases?.execution, 'PENDING');
            recorded = true;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.ok(recorded);
            assert.equal(result.outcome, 'done', result.detail);
            const events = result.events.map(event => event.type);
            const checked = events.indexOf('INTERMEDIATE_COMMAND_RUN');
            assert.ok(events.indexOf('QUALITY_CHECKLIST_RECORDED') < checked && checked < events.lastIndexOf('QUALITY_CHECKLIST_RECORDED'),
                'The early checklist counts only after its selected case really ran.');
            assert.ok(events.lastIndexOf('QUALITY_CHECKLIST_RECORDED') < events.indexOf('REVIEWER_DELEGATION_ROUTED'));
        }
    };
}

export const LIVE_COVERAGE_WALK_SCENARIOS: readonly WalkScenario[] = [
    draftHandoff, protectedPlanHandoff, brokenDeclaredBaseline(), incorrectDocumentationFlag(), groupedAuditAfterSourceEdit(), interruptedGroupedCompletion(),
    delayedRulePackBinding(), interruptedReviewRestart(), explicitPendingChecklist(), localCompileEnvironmentRecovery(), missingRemediationClassification(), slowCurrentFocusedCheck(),
    unresolvedQuietCaseScenario(false), unresolvedQuietCaseScenario(true), unresolvedMissingAttemptRecord()
];
