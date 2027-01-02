import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { seedCompletedAgentInitialization } from '../../gate-test-repo-bootstrap';
import { writeBudgetOutputFilters, writeReceiptBackedReviewArtifact } from '../../gate-test-helpers';
import {
    seedRemediationRepoBase,
    buildCurrentReviewCycleCaseResolutions,
    prepareCurrentReviewCycleValidation,
    TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH,
    writeCurrentReviewCycleValidationSource
} from '../review-cycle/gates-review-cycle-fixtures';

import {
    runClassifyChangeCommand,
    runCompileGateCommand,
    runDocImpactGateCommand,
    runLoadRulePackCommand
} from '../../../../../../src/cli/commands/gates';
import { latestDeclaredAttempts } from '../../../../../../src/gates/completion/completion-required-task-validation';
import { runCompletionGate } from '../../../../../../src/gates/completion';
import { readTaskOwnedIntermediateExecutionEvidence } from '../../../../../../src/gates/review/focused-intermediate-evidence';
import { readImmutableValidationEventSnapshot } from '../../../../../../src/gates/project-validation/attempt-evidence';
import { resolveFullSuiteValidationRunMarkerPath } from '../../../../../../src/gates/full-suite/full-suite-validation-run-marker';
import { runIntermediateCommandCommand } from '../../../../../../src/cli/commands/gate-flows/command-run/command-run-flow';
import { TEST_COMPILE_FIXTURE_PATH, TEST_COMPILE_GATE_COMMAND } from '../../gate-test-repo-bootstrap';
import { runFullSuiteValidationWithSelection } from '../../../../task-test-selection-fixtures';
import { appendTaskEvent } from '../../../../../../src/gate-runtime/task-events';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import { readNextStepCommandExecution } from '../../../../../../src/gates/next-step/next-step-command-execution';
import { resolveNextStep } from '../../../../gates/next-step/next-step-test-support';
import { runCliWithCapturedOutput } from '../../gate-test-cli-capture';
import { buildSharedStartTaskWorkflowContent } from '../../../../../../src/materialization/content-builders';
import { writeProtectedControlPlaneManifest } from '../../../../../../src/gates/shared/helpers';

const taskEvents = require('../../../../../../src/gate-runtime/timeline/task-events-io') as
    typeof import('../../../../../../src/gate-runtime/timeline/task-events-io');
const rulePackTimeline = require('../../../../../../src/gates/rule-pack/rule-pack-timeline') as
    typeof import('../../../../../../src/gates/rule-pack/rule-pack-timeline');

import {
    createTempRepo,
    escapeRegExp,
    getOrchestratorRoot,
    getReviewsRoot,
    initializeGitRepo,
    loadTaskEntryRulePack,
    loadPostPreflightRulePack,
    readTaskQueueStatusFromTaskFile,
    runRequiredReviewsCheckCommand,
    runEnterTaskMode,
    runHandshakeForTask,
    runShellSmokeForTask,
    seedInitAnswers,
    seedTaskQueue,
    writeCleanReviewArtifact,
    writeCompilePassEvidence,
    writePreflight
} from './gates-completion-fixtures';

test('a late successful validation cannot hide a newer failed or unfinished launch on reclassification', () => {
    const command = 'node check.cjs';
    const attempt = (sequence: number, execution_id: string, outcome?: string) => ({
        event_type: outcome ? 'INTERMEDIATE_COMMAND_RUN' : 'INTERMEDIATE_COMMAND_STARTED',
        actor: 'gate', timestamp_utc: '', sequence, outcome,
        details: { command, execution_id, validation_inputs_sha256: 'inputs' }
    });
    const launches = [attempt(1, 'a'), attempt(2, 'b')];
    const late = attempt(4, 'a', 'PASSED');
    for (const events of [[...launches, late], [...launches, attempt(3, 'b', 'FAILED'), late]]) {
        const tracked = new Set([command]);
        assert.equal(latestDeclaredAttempts(events, tracked).get(command)?.result, undefined);
        const retry = [...events, attempt(5, 'c'), attempt(6, 'c', 'PASSED')];
        assert.equal(latestDeclaredAttempts(retry, tracked).get(command)?.start.sequence, 5);
    }
});

for (const variant of ['required', 'advisory', 'task-test', 'inputs'] as const) test({
    required: 'requires exact current application and integration command evidence before review and DONE',
    inputs: 'carries a required command only across unrelated edits with unchanged declared inputs',
    advisory: 'still treats advisory commands in an attached task plan as guidance',
    'task-test': 'reuses native task-test-only proof for a required command without rerunning it'
}[variant], async t => {
    const repoRoot = createTempRepo();
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const taskId = 'T-901a';
    const reviewsRoot = getReviewsRoot(repoRoot);
    fs.mkdirSync(reviewsRoot, { recursive: true });
    const planPath = path.join(reviewsRoot, taskId + '-task-plan.json');
    const preflightPath = path.join(reviewsRoot, taskId + '-preflight.json');
    const taskTestOnly = variant === 'task-test';
    const app = 'node app-check.cjs';
    const integration = taskTestOnly ? 'node --test tests/integration-check.test.cjs' : 'node integration-check.cjs';
    const selected = 'node integration-check.cjs --selected';
    const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
    seedTaskQueue(repoRoot, taskId);
    seedInitAnswers(repoRoot);
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n');
    const skillPath = path.join(repoRoot, 'garda-agent-orchestrator/live/skills/code-review/SKILL.md');
    fs.mkdirSync(path.dirname(skillPath), { recursive: true });
    fs.writeFileSync(skillPath, '# code-review fixture\n');
    const failureMarker = 'garda-agent-orchestrator/runtime/app-check-fails';
    const pauseMarker = 'garda-agent-orchestrator/runtime/app-check-pause';
    const startedMarker = 'garda-agent-orchestrator/runtime/app-check-paused';
    const calls = 'garda-agent-orchestrator/runtime/fixture-validation-calls.log';
    if (variant === 'required') fs.appendFileSync(path.join(repoRoot, TEST_COMPILE_FIXTURE_PATH), [
        "const fs = require('node:fs');",
        "const pause = " + JSON.stringify(pauseMarker) + ";",
        "if (fs.existsSync(" + JSON.stringify(failureMarker) + ")) process.exitCode = 1;",
        "else if (fs.existsSync(pause) && !fs.existsSync(" + JSON.stringify(startedMarker) + ")) {",
        " fs.writeFileSync(" + JSON.stringify(startedMarker) + ", '');",
        " const deadline = Date.now() + 20000;",
        " const wait = setInterval(() => {",
        "  if (!fs.existsSync(pause)) clearInterval(wait);",
        "  else if (Date.now() >= deadline) { clearInterval(wait); process.exitCode = 1; }",
        " }, 20);",
        "}",
        ""
    ].join('\n'));
    const withPausedCheck = async <T>(runCheck: () => Promise<T>, during: () => void | Promise<void>): Promise<T> => {
        const pausePath = path.join(repoRoot, pauseMarker);
        const startedPath = path.join(repoRoot, startedMarker);
        fs.rmSync(startedPath, { force: true });
        fs.writeFileSync(pausePath, '');
        const pending = runCheck();
        let result: T;
        try {
            const deadline = Date.now() + 10000;
            while (!fs.existsSync(startedPath) && Date.now() < deadline) await delay(20);
            assert.ok(fs.existsSync(startedPath), 'Fixture did not reach the paused native execution');
            await during();
        } finally {
            fs.unlinkSync(pausePath);
            result = await pending;
        }
        return result;
    };
    const appendClockRollback = () => {
        // Only this unrelated event observes the changed clock; executions use the real clock.
        t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 60_000 });
        try {
            appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'FIXTURE_CLOCK_ROLLBACK', 'INFO',
                'Synthetic unrelated clock change.', {}, { actor: 'gate' });
        } finally {
            t.mock.timers.reset();
        }
    };
    fs.writeFileSync(path.join(repoRoot, 'app-check.cjs'), [
        "const fs = require('node:fs');",
        "const assert = require('node:assert/strict');",
        "const delay = require('node:timers/promises').setTimeout;",
        "const pause = " + JSON.stringify(pauseMarker) + ";",
        "async function check() {",
        " if (fs.existsSync(pause)) {",
        "  fs.writeFileSync(" + JSON.stringify(startedMarker) + ", '');",
        "  const deadline = Date.now() + 10000;",
        "  while (fs.existsSync(pause) && Date.now() < deadline) await delay(20);",
        "  assert.ok(!fs.existsSync(pause), 'Fixture did not release its paused check');",
        " }",
        " fs.appendFileSync(" + JSON.stringify(calls) + ", 'app\\n');",
        " assert.ok(fs.existsSync('src/app.ts') && !fs.existsSync(" + JSON.stringify(failureMarker) + "));",
        "}",
        "check().catch(error => { console.error(error); process.exitCode = 1; });"
    ].join('\n'));
    fs.writeFileSync(path.join(repoRoot, 'integration-check.cjs'), [
        "const fs = require('node:fs');",
        "const assert = require('node:assert/strict');",
        "fs.appendFileSync(" + JSON.stringify(calls) + ", 'integration\\n');",
        "if (!process.argv.includes('--selected')) assert.match(fs.readFileSync('src/app.ts', 'utf8'), /UPDATED/);"
    ].join('\n'));
    if (taskTestOnly) {
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests/integration-check.test.cjs'), [
            "const fs = require('node:fs');",
            "const delay = require('node:timers/promises').setTimeout;",
            "const pause = " + JSON.stringify(pauseMarker) + ";",
            "require('node:test').test('checks the integrated fixture', async () => {",
            " if (fs.existsSync(pause)) {",
            "  fs.writeFileSync(" + JSON.stringify(startedMarker) + ", '');",
            "  const deadline = Date.now() + 10000;",
            "  while (fs.existsSync(pause) && Date.now() < deadline) await delay(20);",
            "  require('node:assert/strict').ok(!fs.existsSync(pause), 'Fixture did not release its paused task test');",
            " }",
            " require('../integration-check.cjs');",
            "});"
        ].join('\n'));
    }
    if (variant === 'required' || taskTestOnly) {
        const fixtureConfig = path.join(repoRoot, 'garda-agent-orchestrator/live/config/workflow-config.json');
        const config = JSON.parse(fs.readFileSync(fixtureConfig, 'utf8'));
        if (taskTestOnly) {
            Object.assign(config.full_suite_validation, { enabled: true, command: integration, placement: 'after_compile_before_reviews' });
        } else {
            // Model a project that declares its compile command per task instead of pinning a workspace command.
            config.compile_gate.command = '';
        }
        fs.writeFileSync(fixtureConfig, JSON.stringify(config));
        writeProtectedControlPlaneManifest(repoRoot);
    }
    const plan = {
        schema_version: 1, task_id: taskId, status: 'approved', goal: 'Update app flow',
        scope_files: ['src/app.ts'], risk_level: 'low', steps: [{ id: 'app', title: 'Update app flow' }],
        ...(variant !== 'advisory' ? { required_validation_commands: taskTestOnly ? [integration] : [TEST_COMPILE_GATE_COMMAND, app, integration, `${app} && ${integration}`] } : {}),
        ...(variant === 'inputs' ? { required_validation_commands: [integration], required_validation_inputs: [['integration-check.cjs', 'src/app.ts']] } : {}),
        validation_strategy: { approach: 'Use only current task evidence', commands: [app, integration] }
    };
    fs.writeFileSync(planPath, JSON.stringify(plan));
    if (variant === 'inputs') {
        seedRemediationRepoBase(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
    }
    initializeGitRepo(repoRoot);
    const entry = runEnterTaskMode({ repoRoot, taskId, taskSummary: variant === 'inputs' ? 'Update app flow with an integration check' : 'Update app flow', planPath });
    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
    loadTaskEntryRulePack(repoRoot, taskId);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    const sourcePath = path.join(repoRoot, 'src/app.ts');
    fs.appendFileSync(sourcePath, '\n// UPDATED\n');
    const classify = runClassifyChangeCommand({ repoRoot, taskId, taskIntent: 'Update app flow',
        changedFiles: ['src/app.ts'], outputPath: preflightPath, emitMetrics: false });
    assert.equal(classify.preflightPath, preflightPath, classify.outputText);
    loadPostPreflightRulePack(repoRoot, taskId, preflightPath, false, '', '', { synchronizeScope: false });
    const runCompile = (command = variant === 'required' ? TEST_COMPILE_GATE_COMMAND : undefined) =>
        runCompileGateCommand({ repoRoot, taskId, preflightPath, outputFiltersPath, emitMetrics: false, compileCommand: command });
    if (variant === 'inputs') {
        const missing = () => runCompletionGate({ repoRoot, taskId, preflightPath }).violations
            .some(line => line.includes('Required task validation') && line.includes(integration));
        const compiled = await runCompile();
        assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
        assert.ok(missing());
        const executed = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath,
            command: integration, commandSource: 'validation' });
        assert.equal(executed.exitCode, 0, executed.outputLines.join('\n'));
        assert.equal(missing(), false);
        const expanded = await runCliWithCapturedOutput(['gate', 'restart-coherent-cycle', '--task-id', taskId,
            '--planned-changed-file', 'app-check.cjs', '--repo-root', '.'], { cwd: repoRoot });
        assert.equal(expanded.exitCode, 0, [...expanded.logs, ...expanded.errors].join('\n'));
        const timeline = readImmutableValidationEventSnapshot(repoRoot, taskId).events;
        const builds = timeline.filter(event => event.event_type === 'COMPILE_GATE_PASSED');
        assert.equal(builds.length, 2);
        assert.ok(builds[1].details?.carried_from, 'a scope-only restart reuses the successful build');
        assert.equal(missing(), false, 'a scope-only restart keeps independent required validation');
        const refresh = () => {
            const result = runClassifyChangeCommand({ repoRoot, taskId, taskIntent: 'Update app flow',
                changedFiles: ['src/app.ts', 'src/other.ts'], outputPath: preflightPath, emitMetrics: false });
            assert.equal(result.preflightPath, preflightPath, result.outputText);
        };
        fs.writeFileSync(path.join(repoRoot, 'src/other.ts'), 'export const other = 1;\n');
        refresh();
        assert.equal(missing(), false, 'unrelated source files do not invalidate an independent check');
        fs.appendFileSync(sourcePath, '\n// more changes\n');
        refresh();
        assert.ok(missing(), 'the approved input changed');
        return;
    }
    if (variant === 'required') {
        await t.test('bound plan integrity is required before compile starts', async () => {
            const originalPlan = fs.readFileSync(planPath);
            try {
                fs.writeFileSync(planPath, JSON.stringify({ ...plan, goal: 'Changed before gate admission' }));
                const denied = await runCompile();
                assert.notEqual(denied.exitCode, 0);
                assert.match(denied.outputLines.join('\n'), /Plan integrity mismatch/u);
                const beforeStart = readImmutableValidationEventSnapshot(repoRoot, taskId);
                assert.ok(beforeStart.events.some(event => event.event_type === 'COMPILE_GATE_FAILED'));
                assert.ok(!beforeStart.events.some(event => event.event_type === 'IMPLEMENTATION_STARTED'));
            } finally {
                fs.writeFileSync(planPath, originalPlan);
            }
        });
    }
    const compile = await runCompile();
    assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
    if (variant === 'required') {
        const lacksCompileProof = () => runCompletionGate({ repoRoot, taskId, preflightPath }).violations
            .some(line => line.includes('Required task validation') && line.includes(TEST_COMPILE_GATE_COMMAND));
        const previousIntermediate = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath,
            command: TEST_COMPILE_GATE_COMMAND, commandSource: 'validation' });
        assert.equal(previousIntermediate.exitCode, 0, 'Fixture must hold a genuinely successful older intermediate for the same compile command');
        const lateCompilePass = await withPausedCheck(runCompile, async () => {
            assert.ok(lacksCompileProof(), 'An unfinished newer native compile must not leave the previous proof current');
            const duringCompile = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath,
                command: TEST_COMPILE_GATE_COMMAND, commandSource: 'validation' });
            assert.equal(duringCompile.exitCode, 0, duringCompile.outputLines.join('\n'));
            assert.ok(lacksCompileProof(), 'A later successful check cannot clear a pending native compile');
            fs.writeFileSync(path.join(repoRoot, failureMarker), '');
            try {
                const newerCompileFail = await runCompile();
                assert.notEqual(newerCompileFail.exitCode, 0, 'The independently launched overlapping compile must fail');
            } finally {
                fs.unlinkSync(path.join(repoRoot, failureMarker));
            }
        });
        assert.equal(lateCompilePass.exitCode, 0, lateCompilePass.outputLines.join('\n'));
        assert.ok(lacksCompileProof(), 'An older passing terminal must not hide an overlapping failed compile');
        const legacyScope = readImmutableValidationEventSnapshot(repoRoot, taskId);
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'IMPLEMENTATION_STARTED', 'INFO',
            'Legacy compile started.', { preflight_path: legacyScope.preflight_path }, { actor: 'gate' });
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'COMPILE_GATE_FAILED', 'FAIL',
            'Legacy compile finished but post-execution validation failed.', {
                preflight_hash_sha256: legacyScope.preflight_sha256,
                scope_content_sha256: legacyScope.scope_content_sha256,
                compile_commands: [TEST_COMPILE_GATE_COMMAND],
                status: 'FAILED',
                exit_code: 3,
                invocation_executions: [{ command_index: 1, invocation_index: 1, exit_code: 0 }]
            }, { actor: 'gate' });
        assert.ok(lacksCompileProof(), 'A completed legacy gate failure is not proof of success');
        const freshCompile = await runCompile();
        assert.equal(freshCompile.exitCode, 0, freshCompile.outputLines.join('\n'));
        assert.ok(!lacksCompileProof(), 'A linked retry can recover after a completed legacy post-execution failure');
        await t.test('bound plan integrity refusal preserves a completed compile', async () => {
            const frozenPlan = fs.readFileSync(planPath);
            try {
                fs.writeFileSync(planPath, JSON.stringify({ ...plan, goal: 'Denied after a successful retry' }));
                const denied = await runCompile();
                assert.notEqual(denied.exitCode, 0);
                assert.match(denied.outputLines.join('\n'), /Plan integrity mismatch/u);
            } finally {
                fs.writeFileSync(planPath, frozenPlan);
            }
            assert.ok(!lacksCompileProof(), 'A later refusal before launch does not erase the last real successful command');
        });

        fs.writeFileSync(path.join(repoRoot, failureMarker), '');
        const failed = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath,
            command: TEST_COMPILE_GATE_COMMAND, commandSource: 'validation' });
        assert.notEqual(failed.exitCode, 0, 'Fixture must record the exact failed compile command');
        assert.ok(lacksCompileProof(), 'The older compile proof must not mask a later failure');
        const launchedFailure = await runCompileGateCommand({ repoRoot, taskId, preflightPath, outputFiltersPath, emitMetrics: false });
        assert.notEqual(launchedFailure.exitCode, 0, 'Fixture must also record a failure after compile actually started');
        fs.unlinkSync(path.join(repoRoot, failureMarker));
        const retry = await runCompileGateCommand({ repoRoot, taskId, preflightPath, outputFiltersPath, emitMetrics: false });
        assert.equal(retry.exitCode, 0, retry.outputLines.join('\n'));
        assert.ok(!lacksCompileProof(), 'A later authenticated compile retry must clear that earlier failure');
        const unrelated = await runCompile(TEST_COMPILE_GATE_COMMAND + ' --unrelated');
        assert.equal(unrelated.exitCode, 0, unrelated.outputLines.join('\n'));
        assert.ok(!lacksCompileProof(), 'An unrelated successful compile terminal must not replace the required compile proof');
    }

    const sourceCli = (argv: string[]) => runCliWithCapturedOutput([...argv, '--repo-root', '.'], { cwd: repoRoot });
    const output = (invocation: Awaited<ReturnType<typeof sourceCli>>) => [...invocation.logs, ...invocation.errors].join('\n');
    const navigateCli = async () => {
        const result = await sourceCli(['next-step', taskId, '--as-json']);
        assert.equal(result.exitCode, 0, output(result));
        return JSON.parse(result.logs.join('\n')) as ReturnType<typeof resolveNextStep>;
    };
    const assertOffersOnlyRequiredCheck = (answer: ReturnType<typeof resolveNextStep>, command: string) => {
        assert.equal(answer.commands.length, 1, 'One ready command, and no reset');
        assert.match(answer.commands[0].command, / gate run-intermediate-command .*--command-source "?validation"?/u);
        assert.ok(answer.commands[0].command.includes(`--command "${command}"`), answer.commands[0].command);
    };
    const run = async (command: string) => {
        const executed = await sourceCli(['gate', 'run-intermediate-command', '--task-id', taskId,
            '--preflight-path', preflightPath, '--command', command, '--command-source', 'validation']);
        assert.equal(executed.exitCode, 0, output(executed));
        assert.match(output(executed), /INTERMEDIATE_COMMAND_PASSED/u);
    };
    if (taskTestOnly) {
        // Start an independent nested Node test runner instead of inheriting this test worker's context.
        const nodeTestContext = process.env.NODE_TEST_CONTEXT;
        try {
            delete process.env.NODE_TEST_CONTEXT;
            const runTaskTest = () => runFullSuiteValidationWithSelection({ repoRoot, taskId, preflightPath });
            const olderSuite = await withPausedCheck(runTaskTest, () => {
                appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'INTERMEDIATE_COMMAND_STARTED', 'STARTED',
                    'Synthetic unfinished intermediate attempt.', { command: integration, execution_id: 'paused-fixture-overlap' }, { actor: 'gate' });
            });
            assert.equal(olderSuite.exitCode, 0, olderSuite.outputText);
            const incomplete = runCompletionGate({ repoRoot, taskId, preflightPath });
            assert.ok(incomplete.violations.some(line => line.includes('Required task validation') && line.includes(integration)),
                incomplete.violations.join('\n'));
            const unchangedSelection = await runTaskTest();
            assert.equal(unchangedSelection.exitCode, 0, unchangedSelection.outputText);
            assert.ok(runCompletionGate({ repoRoot, taskId, preflightPath }).violations
                .some(line => line.includes('Required task validation') && line.includes(integration)),
                'A later wall-clock run without a newer native selection cannot resolve competing evidence.');
            appendClockRollback();
            const reselection = await runCliWithCapturedOutput(['workflow', 'set', '--task-id', taskId,
                '--task-test-command', integration, '--focused-required-test-path', 'tests/integration-check.test.cjs',
                '--reason', taskId + ': tests/integration-check.test.cjs verifies src/app.ts after the earlier fixture attempt.',
                '--target-root', repoRoot], { cwd: repoRoot });
            assert.equal(reselection.exitCode, 0, [...reselection.logs, ...reselection.errors].join('\n'));
            const currentSuite = await runTaskTest();
            assert.equal(currentSuite.exitCode, 0, currentSuite.outputText);
            const third = await withPausedCheck(runTaskTest, () => {
                const pending = runCompletionGate({ repoRoot, taskId, preflightPath });
                assert.ok(pending.violations.some(line => line.includes('Required task validation') && line.includes(integration)),
                    'A real pending native task test must not leave the older same-command proof current.');
            });
            assert.equal(third.exitCode, 0, third.outputText);
        } finally {
            if (nodeTestContext !== undefined) process.env.NODE_TEST_CONTEXT = nodeTestContext;
        }
        const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
        assert.ok(snapshot.events.some(event => event.event_type === 'FULL_SUITE_VALIDATION_PASSED' && event.details?.command === integration));
        assert.ok(!snapshot.events.some(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN' && event.details?.command === integration));
    } else await run(selected);
    if (variant === 'required') {
        const before = await navigateCli();
        assert.equal(before.next_gate, 'run-intermediate-command', before.reason);
        assert.equal(before.status, 'READY');
        assert.deepEqual(before.review.launchable_review_types, []);
        assert.equal(before.review.next_review_type, null);
        assertOffersOnlyRequiredCheck(before, app);
        assert.match(before.reason, /node app-check\.cjs/u);
        assert.match(before.reason, /node integration-check\.cjs/u);
        const direct = await sourceCli(['gate', 'build-review-context', '--review-type', 'code',
            '--depth', '2', '--preflight-path', preflightPath]);
        assert.notEqual(direct.exitCode, 0, output(direct));
        assert.match(output(direct), /Required task validation/u);
        assert.ok(!readImmutableValidationEventSnapshot(repoRoot, taskId).events
            .some(event => event.event_type === 'REVIEW_PHASE_STARTED'));
        const timedOutCheck = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath, command: app,
            commandSource: 'validation', timeoutMs: 1 });
        assert.notEqual(timedOutCheck.exitCode, 0);
        const afterTimeout = await navigateCli();
        assertOffersOnlyRequiredCheck(afterTimeout, app);
        assert.equal(afterTimeout.status, 'READY', afterTimeout.reason);
        assert.deepEqual(afterTimeout.commands[0].command.match(/--timeout-ms \d+/gu), ['--timeout-ms 3600000']);
        fs.writeFileSync(path.join(repoRoot, failureMarker), '');
        const failedCheck = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath, command: app, commandSource: 'validation' });
        assert.notEqual(failedCheck.exitCode, 0);
        fs.unlinkSync(path.join(repoRoot, failureMarker));
        const afterFailure = await navigateCli();
        assertOffersOnlyRequiredCheck(afterFailure, app);
        assert.equal(afterFailure.title, 'Repeat the failed required task validation.');
        assert.match(afterFailure.reason, /Its last run failed\. This is not a stop/u);
        assert.match(afterFailure.reason, /nothing to do with this task, run the check once more/u);
        assert.match(afterFailure.reason, /restart-coherent-cycle.*CAND-<number>/u);
        const repeated = await sourceCli(splitCommandLine(afterFailure.commands[0].command).slice(2));
        assert.equal(repeated.exitCode, 0, output(repeated));
        const partial = await navigateCli();
        assertOffersOnlyRequiredCheck(partial, integration);
        assert.equal(partial.title, 'Run the required task validation.');
        assert.doesNotMatch(partial.reason, /"node app-check\.cjs"/u);
        assert.match(partial.reason, /node integration-check\.cjs/u);
        await run(integration);
        const ready = await navigateCli();
        assert.equal(ready.next_gate, 'build-review-context', ready.reason);
    }
    writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED', undefined, {
        authenticatedNavigatorLaunch: true, nativeCadenceAdmission: true, nativeReviewPhaseTelemetry: true, caseResolutions: {}
    });
    const review = runRequiredReviewsCheckCommand({ repoRoot, taskId, preflightPath, codeReviewVerdict: 'REVIEW PASSED',
        outputFiltersPath, emitMetrics: false });
    assert.equal(review.exitCode, 0, review.outputLines.join('\n'));
    const docs = runDocImpactGateCommand({ repoRoot, taskId, preflightPath, decision: 'NO_DOC_UPDATES',
        behaviorChanged: false, changelogUpdated: false, rationale: 'Fixture has no user-facing behavior change.', emitMetrics: false });
    assert.equal(docs.exitCode, 0);

    const complete = () => runCompletionGate({ repoRoot, preflightPath, taskId });
    const navigate = () => resolveNextStep({ repoRoot, taskId });
    if (variant === 'required') {
        // A later failure must still invalidate the earlier proof at closeout.
        for (const command of [app, integration]) {
            appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL',
                'Failed validation after review.', { command, status: 'FAILED', exit_code: 1 }, { actor: 'gate' });
        }
        const before = await navigateCli();
        assert.equal(before.title, 'Run the required task validation.', before.reason);
        assert.equal(before.next_gate, 'run-intermediate-command');
        assert.equal(before.status, 'READY');
        assertOffersOnlyRequiredCheck(before, app);
        assert.match(before.reason, /node app-check\.cjs/u);
        assert.match(before.reason, /node integration-check\.cjs/u);
        const first = complete();
        assert.equal(first.outcome, 'FAIL');
        assert.equal(first.violations.filter(line => line.startsWith('Required task validation')).length, 3,
            first.violations.join('\n'));
        await run(app);
        assert.doesNotMatch(navigate().reason, /"node app-check\.cjs"/u);
        assert.match(navigate().reason, /node integration-check\.cjs/u);
        await run(integration);
        // No single run accepts `a && b`: after its failure every part has to pass again.
        assert.doesNotMatch(navigate().reason, /Required task validation/u);
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'The joined command failed.',
            { command: `${app} && ${integration}`, status: 'FAILED', exit_code: 1 }, { actor: 'gate' });
        for (const part of [app, integration]) {
            const offered = navigate();
            assertOffersOnlyRequiredCheck(offered, part);
            assert.match(offered.reason, /Required task validation #4 .*counts as done when every part passed/u);
            await run(part);
        }
        assert.doesNotMatch(navigate().reason, /Required task validation/u);
        // A later attempted task test warned before an earlier intermediate check finished successfully.
        const earlierPass = await withPausedCheck(
            () => runIntermediateCommandCommand({ repoRoot, taskId, preflightPath, command: app, commandSource: 'validation' }),
            () => {
                appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'FULL_SUITE_VALIDATION_WARNED', 'WARN', 'Synthetic task-test warning.',
                    { command: app, status: 'WARNED', exit_code: 1 }, { actor: 'gate' });
            }
        );
        assert.equal(earlierPass.exitCode, 0, earlierPass.outputLines.join('\n'));
        assert.match(navigate().reason, /node app-check\.cjs/u);
        assert.ok(complete().violations.some(line => line.includes('Required task validation') && line.includes(app)));
        fs.writeFileSync(path.join(repoRoot, failureMarker), '');
        const failed = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath, command: app, commandSource: 'validation' });
        assert.notEqual(failed.exitCode, 0, 'Fixture app check must really fail');
        assert.match(navigate().reason, /node app-check\.cjs/u);
        fs.unlinkSync(path.join(repoRoot, failureMarker));
        appendClockRollback();
        await run(app);
        assert.doesNotMatch(navigate().reason, /"node app-check\.cjs"/u,
            'Signed start sequence must let a nonoverlapping later intermediate recover after clock rollback');
        // The first part of `a && b` ran again, so its second part has to follow once more.
        assertOffersOnlyRequiredCheck(navigate(), integration);
        await run(integration);
        assert.doesNotMatch(navigate().reason, /Required task validation/u);
        await run(selected);
        const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
        const appRun = [...snapshot.events].reverse().find(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN'
            && event.details?.command === app)?.integrity?.task_sequence;
        assert.ok(appRun && appRun > 0);
        const chosen = readTaskOwnedIntermediateExecutionEvidence({
            repoRoot, taskId, reviewsRoot, eventsRoot: path.join(getOrchestratorRoot(repoRoot), 'runtime', 'task-events'),
            expectedPreflightPath: snapshot.preflight_path, expectedPreflightSha256: snapshot.preflight_sha256,
            expectedScopeContentSha256: snapshot.scope_content_sha256, eventTaskSequences: new Set([appRun]),
            maxIntermediateCandidatesScanned: 1
        });
        assert.deepEqual(chosen.entries.map(entry => entry.command), [app], chosen.warnings.join('\n'));
        const reviewedSource = fs.readFileSync(sourcePath);
        fs.appendFileSync(sourcePath, '\n// unclassified drift\n');
        assert.ok(complete().violations.some(line => line.includes('Required task validation') && line.includes(integration)),
            'A PASS from unchanged earlier bytes must not cover unclassified drift');
        const refused = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath, command: app, commandSource: 'validation' });
        assert.match(refused.outputLines.join('\n'),
            /The task's files changed after the last classification\. Run .+ next-step "/u);
        fs.writeFileSync(sourcePath, reviewedSource);

        const markerPath = resolveFullSuiteValidationRunMarkerPath(repoRoot, taskId);
        const readFile = fs.readFileSync;
        let journalUpdated = false;
        const markerRead = t.mock.method(require('node:fs') as typeof fs, 'readFileSync',
            (...args: Parameters<typeof fs.readFileSync>) => {
                if (!journalUpdated && typeof args[0] === 'string' && path.resolve(args[0]) === path.resolve(markerPath)) {
                    journalUpdated = true;
                    appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'FIXTURE_OBSERVATION', 'INFO',
                        'An ordinary event arrived while checking command evidence.', {}, { actor: 'gate' });
                }
                return readFile(...args);
            });
        try {
            const duringUpdate = complete();
            assert.ok(journalUpdated, 'Fixture must observe an ordinary journal update during the marker read');
            assert.ok(duringUpdate.violations.some(line => line.includes('Required task validation')),
                'Required command success must not be reported from an inconsistent observation');
        } finally {
            markerRead.mock.restore();
        }
        assert.ok(!complete().violations.some(line => line.includes('Required task validation')),
            'A new consistent read can recover without rerunning the required commands');

        await t.test('bound plan integrity remains enforced before closeout', () => {
            fs.writeFileSync(planPath, JSON.stringify({ ...plan, required_validation_commands: [app] }));
            assert.ok(complete().violations.some(line => line.includes('Restore the original task-entry attachment')));
            fs.writeFileSync(planPath, JSON.stringify(plan));
        });
    }
    const executions = fs.readFileSync(path.join(repoRoot, calls), 'utf8');
    if (taskTestOnly) assert.equal(executions, 'integration\n'.repeat(4));
    const ready = await navigateCli();
    assert.ok(ready.commands.some(item => item.command.includes('gate completion-gate')), ready.reason);
    const finish = await sourceCli(['gate', 'completion-gate', '--task-id', taskId, '--preflight-path', preflightPath]);
    assert.equal(finish.exitCode, 0, output(finish));
    assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE', output(finish));
    assert.equal(fs.readFileSync(path.join(repoRoot, calls), 'utf8'), executions, 'Closeout must not rerun checks.');
});

describe('completion gate stage order', () => {
    for (const variant of ['standard', 'legacy', 'custom'] as const) test({
        standard: 'passes completion gate only after task mode entry, review gate, and doc impact gate',
        legacy: 'upgrades a reviewed task with digestless rules, reruns startup through the navigator, and completes',
        custom: 'keeps a reloaded custom rule pack through navigator compile, required reviews and completion'
    }[variant], async t => {
        const repoRoot = createTempRepo();
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const taskId = 'T-903a';
        const customRulePackPath = 'garda-agent-orchestrator/runtime/reviews/custom rules for T-903a.json';
        const rulePackPath = variant === 'custom' ? customRulePackPath : undefined;
        const navigate = () => resolveNextStep({ repoRoot, taskId });
        const readRouteGate = (gate: string) => {
            const route = navigate();
            assert.equal(route.next_gate, gate, route.reason);
            const command = route.commands[0];
            assert.ok(command, route.reason);
            const argv = splitCommandLine(command.command.slice(command.command.indexOf(`gate ${gate}`)));
            return { argv, command };
        };
        const runRouteGate = async (gate: string) => {
            const { argv } = readRouteGate(gate);
            if (gate === 'handshake-diagnostics') {
                const index = argv.indexOf('--can-launch-subagents') + 1;
                assert.equal(argv[index], '<yes|no>');
                argv[index] = 'yes';
            }
            const result = await runCliWithCapturedOutput(argv, { cwd: repoRoot });
            assert.equal(result.exitCode, 0, [...result.logs, ...result.errors].join('\n'));
        };
        const assertCustomRoute = (gate: string) => {
            const { argv, command } = readRouteGate(gate);
            assert.ok(argv.includes('--rule-pack-path'), command.command);
            assert.equal(argv[argv.indexOf('--rule-pack-path') + 1], customRulePackPath);
            const args = readNextStepCommandExecution(command)?.operation?.arguments;
            assert.equal(args && 'rule_pack_path' in args ? args.rule_pack_path : null, customRulePackPath);
            return argv;
        };
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const preflightPath = variant === 'standard' ? writePreflight(repoRoot, taskId)
            : path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`);
        const commandsPath = path.join(repoRoot, 'commands.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');
        if (variant !== 'standard') {
            const bundle = getOrchestratorRoot(repoRoot);
            seedCompletedAgentInitialization(repoRoot);
            fs.mkdirSync(path.join(bundle, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(bundle, 'bin/garda.js'),
                `require(${JSON.stringify(path.join(process.cwd(), '.node-build/src/cli/main.js'))})`
                + `.runCliMainWithHandling(process.argv.slice(2), ${JSON.stringify(process.cwd())});\n`);
            fs.writeFileSync(path.join(bundle, 'VERSION'), fs.readFileSync('VERSION'));
            fs.mkdirSync(path.join(bundle, 'live/skills/code-review'), { recursive: true });
            fs.writeFileSync(path.join(bundle, 'live/skills/code-review/SKILL.md'), '# code-review fixture\n');
            fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# Codex fixture\n');
            fs.mkdirSync(path.join(repoRoot, '.agents/workflows'), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, '.agents/workflows/start-task.md'), buildSharedStartTaskWorkflowContent('AGENTS.md'));
            fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n');
            writeProtectedControlPlaneManifest(repoRoot);
        }

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Update app flow'
        });
        const rules = ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'];
        const append = taskEvents.appendMandatoryTaskEvent;
        const compare = rulePackTimeline.compareRulePackStageWithEvent;
        if (variant === 'legacy') {
            // Seed the pre-upgrade history through the ordinary gates with the original rule-pack format.
            t.mock.method(taskEvents, 'appendMandatoryTaskEvent', (
                ...args: Parameters<typeof append>
            ) => {
                if (args[2] === 'RULE_PACK_LOADED') {
                    const { stage_sha256: _omitted, ...legacyDetails } = args[5] as Record<string, unknown>;
                    args[5] = legacyDetails;
                }
                return append(...args);
            });
            t.mock.method(rulePackTimeline, 'compareRulePackStageWithEvent', (...args: Parameters<typeof compare>) => {
                const result = compare(...args);
                return result.recorded === null ? { ...result, matches: true } : result;
            });
        }
        if (rulePackPath) {
            const loaded = runLoadRulePackCommand({ repoRoot, taskId, stage: 'TASK_ENTRY', artifactPath: rulePackPath,
                loadedRuleFiles: rules, emitMetrics: false });
            assert.equal(loaded.exitCode, 0, loaded.outputLines.join('\n'));
        } else {
            loadTaskEntryRulePack(repoRoot, taskId);
        }
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        if (variant !== 'standard') {
            fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '\nexport const changed = 1;\n');
            runClassifyChangeCommand({ repoRoot, taskId, taskIntent: 'Update app flow', changedFiles: ['src/app.ts'],
                rulePackPath, outputPath: preflightPath, emitMetrics: false });
            assert.ok(fs.existsSync(preflightPath));
        }
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, variant === 'standard', rulePackPath, '',
            { synchronizeScope: variant === 'standard' });
        if (rulePackPath) {
            appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'RULE_PACK_LOADED', 'PASS', 'Legacy POST_PREFLIGHT rules.', {
                stage: 'POST_PREFLIGHT', artifact_path: path.resolve(repoRoot, rulePackPath).replace(/\\/gu, '/'),
                preflight_path: preflightPath.replace(/\\/gu, '/')
            }, { actor: 'gate' });
            await runRouteGate('load-rule-pack');
            assertCustomRoute('compile-gate');
        }

        const compile = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            rulePackPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );

        if (variant === 'standard') {
            writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');
        } else {
            writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED', undefined, {
                authenticatedNavigatorLaunch: true, nativeReviewPhaseTelemetry: true, skipReceipt: true, caseResolutions: {}
            });
            const launchPath = path.join(getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'code/reviewer-launch.json');
            const launch = JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string; reviewer_identity: string };
            const outputPath = path.resolve(repoRoot, launch.review_output_path);
            fs.copyFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code.md`), outputPath);
            const recorded = await runCliWithCapturedOutput(['gate', 'record-review-result', '--task-id', taskId, '--review-type', 'code',
                '--preflight-path', preflightPath, '--review-context-path', path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`),
                '--review-output-path', outputPath, '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', launch.reviewer_identity, '--repo-root', repoRoot], { cwd: repoRoot });
            assert.equal(recorded.exitCode, 0, [...recorded.logs, ...recorded.errors].join('\n'));
        }
        if (rulePackPath) assertCustomRoute('required-reviews-check');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            rulePackPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, reviewResult.outputLines.join('\n'));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Internal cleanup only, no public behavior change.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        if (variant === 'legacy') {
            t.mock.reset();
            await runRouteGate('load-rule-pack');
            loadPostPreflightRulePack(repoRoot, taskId, preflightPath, false, '', '', { synchronizeScope: false });
            const stale = runCompletionGate({ repoRoot, preflightPath, taskId });
            assert.equal(stale.outcome, 'FAIL');
            assert.match(stale.violations.join('\n'), /predates the latest RULE_PACK_LOADED for TASK_ENTRY/u);
            await runRouteGate('handshake-diagnostics');
            await runRouteGate('shell-smoke-preflight');
            await runRouteGate('completion-gate');
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
            return;
        }
        if (rulePackPath) assertCustomRoute('completion-gate');
        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            rulePackPath,
            taskId
        });
        assert.equal(completionResult.outcome, 'PASS');
        assert.equal(completionResult.status, 'PASSED');
        assert.match(String(completionResult.task_mode_path || ''), /T-903a-task-mode\.json$/);
        assert.ok(completionResult.stage_sequence_evidence);
        assert.equal(completionResult.stage_sequence_evidence.code_changed, true);
        assert.ok(completionResult.stage_sequence_evidence.observed_order.includes('PREFLIGHT_CLASSIFIED'));
        assert.ok(completionResult.stage_sequence_evidence.observed_order.includes('IMPLEMENTATION_STARTED'));
        assert.ok(completionResult.stage_sequence_evidence.observed_order.includes('REVIEW_PHASE_STARTED'));
        assert.ok(completionResult.stage_sequence_evidence.observed_order.includes('REVIEW_RECORDED'));
        assert.deepEqual(completionResult.stage_sequence_evidence.review_skill_ids, ['code-review']);
        assert.equal(completionResult.stage_sequence_evidence.review_skill_reference_paths.length, 1);
        assert.equal(completionResult.stage_sequence_evidence.violations.length, 0);

    });

    test('passes completion gate when a later coherent cycle exists despite stale early task-entry ordering noise', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-recovery';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const commandsPath = path.join(repoRoot, 'commands-completion-recovery.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Record stale early startup ordering noise'
        });
        runHandshakeForTask(repoRoot, taskId);
        loadTaskEntryRulePack(repoRoot, taskId);

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Recover a later coherent completion cycle'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );

        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, reviewResult.outputLines.join('\n'));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Internal lifecycle recovery only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(completionResult.outcome, 'PASS');
        assert.equal(completionResult.status, 'PASSED');
        assert.equal(completionResult.stage_sequence_evidence.violations.length, 0);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('fails completion gate when the latest cycle is misordered and would need compile backfill from an older cycle', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-recovery-negative';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-completion-recovery-negative.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Reject cross-cycle compile backfill in completion gate'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Initial review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );

        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const firstReviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(firstReviewResult.exitCode, 0);

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'PREFLIGHT_CLASSIFIED',
            'INFO',
            'New preflight started for a later cycle.',
            { mode: 'FULL_PATH', changed_files_count: 1, changed_lines_total: 3, required_reviews: { code: true } }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'IMPLEMENTATION_STARTED',
            'INFO',
            'Implementation started for later cycle.',
            {}
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started too early for later cycle.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'COMPILE_GATE_PASSED',
            'PASS',
            'Compile gate passed too late in later cycle.',
            {}
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Later review gate appeared to pass.',
            {}
        );

        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(completionResult.outcome, 'FAIL');
        assert.ok(completionResult.stage_sequence_evidence.violations.some((item) => item.includes("Do not backfill 'COMPILE_GATE_PASSED' from an older execution cycle.")));
        const restartCommand = String((completionResult as Record<string, unknown>).coherent_cycle_restart_command || '');
        assert.match(restartCommand, /restart-coherent-cycle/);
        assert.match(restartCommand, new RegExp(escapeRegExp(taskId)));
        assert.match(restartCommand, new RegExp(escapeRegExp(outputFiltersPath.replace(/\\/g, '/'))));
        assert.ok(restartCommand.includes(`--task-intent 'Seed reusable review evidence for ${taskId}'`), restartCommand);
        assert.ok(!restartCommand.includes("--task-intent 'Recover a later coherent completion cycle'"), restartCommand);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('protected completion coherent-cycle recovery command includes operator placeholders once the entry approval is unusable', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-protected-recovery-command';
        fs.writeFileSync(
            path.join(repoRoot, 'package.json'),
            JSON.stringify({ name: 'garda-agent-orchestrator' }, null, 2),
            'utf8'
        );
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'src', 'gates', 'completion'), { recursive: true });
        fs.writeFileSync(
            path.join(repoRoot, 'src', 'gates', 'completion', 'completion.ts'),
            'export const protectedCompletionFixture = true;\n',
            'utf8'
        );
        fs.mkdirSync(path.dirname(path.join(repoRoot, TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH)), { recursive: true });
        writeCurrentReviewCycleValidationSource(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/gates/completion/completion.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Protected recovery command needs operator placeholders',
            plannedChangedFiles: ['src/gates/completion/completion.ts'],
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        writeCompilePassEvidence(repoRoot, taskId, preflightPath);
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );
        writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED', undefined, {
            caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId)
        });
        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, reviewResult.outputLines.join('\n'));
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'PREFLIGHT_CLASSIFIED',
            'INFO',
            'New preflight started for a later protected cycle.',
            { mode: 'FULL_PATH', changed_files_count: 1, changed_lines_total: 3, required_reviews: { code: true } }
        );

        // The entry approval still covers the unchanged protected scope, so no new one is requested.
        const approvedResult = runCompletionGate({ repoRoot, preflightPath, taskId });
        const approvedCommand = String((approvedResult as Record<string, unknown>).coherent_cycle_restart_command || '');
        assert.equal(approvedResult.outcome, 'FAIL');
        assert.match(approvedCommand, /restart-coherent-cycle/);
        assert.doesNotMatch(approvedCommand, /--operator-confirmed/);

        fs.unlinkSync(path.join(repoRoot, '.git', 'garda-private', 'protected-task-entry', `${taskId}.json`));
        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        const command = String((completionResult as Record<string, unknown>).coherent_cycle_restart_command || '');

        assert.equal(completionResult.outcome, 'FAIL');
        assert.match(command, /restart-coherent-cycle/);
        assert.match(command, /--operator-confirmed yes/);
        assert.match(command, /--operator-confirmed-at-utc '<ISO-8601 timestamp>'/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('fails completion gate when the latest cycle has review evidence but no same-cycle implementation or compile', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-recovery-missing-prereq';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-completion-recovery-missing-prereq.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Reject missing same-cycle compile backfill in completion gate'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Initial review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );

        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const firstReviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(firstReviewResult.exitCode, 0);

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'PREFLIGHT_CLASSIFIED',
            'INFO',
            'New preflight started for a later cycle.',
            { mode: 'FULL_PATH', changed_files_count: 1, changed_lines_total: 3, required_reviews: { code: true } }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Later review phase started without same-cycle implementation or compile.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_RECORDED',
            'PASS',
            'Later review recorded.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Later review gate appeared to pass.',
            {}
        );

        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(completionResult.outcome, 'FAIL');
        assert.ok(completionResult.stage_sequence_evidence.violations.some((item) => item.includes("Do not backfill 'IMPLEMENTATION_STARTED' from an older execution cycle.")));
        assert.ok(completionResult.stage_sequence_evidence.violations.some((item) => item.includes("Do not backfill 'COMPILE_GATE_PASSED' from an older execution cycle.")));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate rejects stale task-mode artifacts after review pass when runtime identity metadata is removed', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-904b-task-mode-identity-missing-at-completion';
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const preflightPath = writePreflight(repoRoot, taskId, {
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Reject completion when pinned task-mode identity metadata is removed after review pass',
            provider: 'Codex',
            routedTo: 'AGENTS.md'
        });
        assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);
        writeCompilePassEvidence(repoRoot, taskId, preflightPath);

        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Runtime identity regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        const tamperedTaskMode = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        delete tamperedTaskMode.canonical_source_of_truth;
        delete tamperedTaskMode.execution_provider_source;
        delete tamperedTaskMode.runtime_identity_status;
        fs.writeFileSync(taskModePath, JSON.stringify(tamperedTaskMode, null, 2) + '\n', 'utf8');

        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(completionResult.status, 'FAILED', JSON.stringify(completionResult, null, 2));
        assert.equal(completionResult.outcome, 'FAIL');
        assert.ok(completionResult.violations.some((entry) => entry.includes('missing canonical_source_of_truth')));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate fails when workspace canonical ownership drifts after task-mode identity was pinned', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-904b-completion-runtime-identity-drift';
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const preflightPath = writePreflight(repoRoot, taskId, {
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Fail completion when workspace canonical SourceOfTruth drifts after task-mode entry',
            provider: 'Antigravity',
            routedTo: '.antigravity/agents/orchestrator.md'
        });
        assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);
        writeCompilePassEvidence(repoRoot, taskId, preflightPath);

        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Runtime identity drift regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        seedInitAnswers(repoRoot, 'Qwen');

        const completionResult = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(completionResult.status, 'FAILED', JSON.stringify(completionResult, null, 2));
        assert.equal(completionResult.outcome, 'FAIL');
        assert.ok(completionResult.violations.some((entry) => entry.includes('contradicts task-mode canonical_source_of_truth')));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });
});
