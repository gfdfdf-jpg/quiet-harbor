import { onlyAuthorizationChanged } from '../../../../src/cli/commands/gate-flows/compile/compile-flow-carried-pass';
import * as orderGuard from '../../../../src/cli/commands/gate-flows/support/out-of-order-gate-guard';
import { recordFieldDecision } from '../../synthetic/engine/walk-routes';
import { NativeWalkOwner, waitForOwner, writeOwnerBlocker } from '../../synthetic/engine/walk-native-owner';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { formatNextStepCompactText, formatNextStepText } from '../../../../src/gates/next-step/next-step-command-formatters';
import { projectNextStepJson } from '../../../../src/gates/next-step/next-step-recommended-action';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { DEFAULT_BUNDLE_NAME } from '../../../../src/core/constants';
import { resolveNextStep, type NextStepResult } from '../../../../src/gates/next-step';
import {
    attachNextStepCommandExecution,
    readNextStepCommandExecution,
    type NextStepCommandOperation
} from '../../../../src/gates/next-step/next-step-command-execution';
import { buildCommand, quoteCommandValue } from '../../../../src/gates/next-step/next-step-command-formatters';
import {
    buildCompileGateInvocation,
    buildPostPreflightRulePackBindInvocation,
    buildQualityChecklistInvocation,
    buildReviewContextArguments
} from '../../../../src/gates/next-step/next-step-lifecycle-command-builders';
import {
    resolveNextStepCompileGateRoute,
    resolveNextStepQualityChecklistRoute,
    type NextStepCompileGateRoutingOptions
} from '../../../../src/gates/next-step/next-step-pre-review-routing';
import { selectTaskCompositeAction } from '../../../../src/cli/commands/task-composite/task-composite-actions';
import { TASK_TEST_SELECTION_STOP_REASON } from '../../../../src/gates/next-step/next-step-composite-action';
import { resolveDeclaredValidationDecisionRoute } from '../../../../src/gates/next-step/next-step-validation-routes';
import { resolveTestSelectionRoute } from '../../../../src/gates/next-step/next-step-full-suite-routing';
import { splitCommandLine } from '../../../../src/core/command-line';
import { normalizePlannedChangedFiles } from '../../../../src/gates/task-mode/task-mode-plan-protection';
import { readTaskFileClaims } from '../../../../src/gates/workspace/task-file-claims';
import { fileSha256 } from '../../../../src/gates/shared/helpers';
import { savePlan } from '../../gates/workspace/unfinished-tasks-fixtures';
import { runCliWithCapturedOutput, runGit } from './gate-test-helpers';
import {
    PROVIDER_ARGS,
    TASK_ID,
    cli,
    createCompositeFixture,
    readPreparedLaunch,
    runPrintedCommand,
    timelineEvents,
    writeTaskEdit,
    type CompositeFixture
} from './task-composite-test-fixture';

const PREFLIGHT = `${DEFAULT_BUNDLE_NAME}/runtime/reviews/${TASK_ID}-preflight.json`;
const PREFLIGHT_GATE_ARGUMENTS = { task_id: TASK_ID, preflight_path: PREFLIGHT, task_mode_path: null };
const VALIDATION_TO_REVIEWER_GATES = [
    'task-test-validation', 'build-review-context', 'record-review-routing', 'prepare-reviewer-launch'
] as const;
const SELECTION_REASON = `${TASK_ID} verifies src/app.ts: regression tests/app.test.cjs covers the exported constants of src/app.ts`;

interface CompositeJson {
    outcome: string;
    completed: { gate: string; output_lines: string[] }[];
    failed: { gate: string } | null;
    stop: { kind: string; reason: string } | null;
    next: { next_gate: string; reason: string; reviewer_launch?: { launch_file: string } } | null;
    counters: Record<string, number>;
}

let fixture: CompositeFixture;

/** A clone with task tests enabled and a task test file, committed so task entry sees a clean workspace. */
async function cloneWithTaskTests(testSource = 'console.log("app ok");\n'): Promise<string> {
    const repoRoot = fixture.clone();
    fs.writeFileSync(path.join(repoRoot, 'scripts', 'suite-check.cjs'), 'console.log("suite ok");\n', 'utf8');
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.cjs'), testSource, 'utf8');
    const configured = await cli(repoRoot, ['workflow', 'set', '--target-root', '.', '--full-suite-command',
        'node scripts/suite-check.cjs', '--full-suite-enabled', 'true', '--operator-confirmed', 'yes',
        '--operator-confirmed-at-utc', new Date().toISOString()]);
    assert.equal(configured.exitCode, 0, configured.text);
    runGit(repoRoot, ['add', '-A']);
    runGit(repoRoot, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'task tests']);
    return repoRoot;
}

function fillQualityAnswers(repoRoot: string, fields: { actions_required?: string[] } = {}): void {
    const answersPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'tmp', `${TASK_ID}-quality-checklist-answers.json`);
    const template = JSON.parse(fs.readFileSync(answersPath, 'utf8')) as { answers: { status: string; answer: string }[] };
    for (const answer of template.answers) {
        answer.status = 'PASS';
        answer.answer = 'The fixture edit adds one exported constant without new structure or contracts.';
        Object.assign(answer, fields);
    }
    fs.writeFileSync(answersPath, `${JSON.stringify(template, null, 2)}\n`, 'utf8');
}

/** Task tests, a compile command that counts its own runs, and one passed compile of the task's edits. */
async function reachCompiledScope(writeOwnFiles: (repoRoot: string) => void = () => undefined): Promise<string> {
    const repoRoot = await cloneWithTaskTests();
    fs.writeFileSync(path.join(repoRoot, 'scripts', 'build-check.cjs'),
        'require("node:fs").appendFileSync(".git/compile-runs", "x");\nconsole.log("build ok\\nwarning: one unused constant");\n', 'utf8');
    runGit(repoRoot, ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-am', 'count compile runs']);
    assert.equal((await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS])).exitCode, 0);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    writeTaskEdit(repoRoot);
    writeOwnFiles(repoRoot);
    await advance(repoRoot, true);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    fillQualityAnswers(repoRoot);
    assert.deepEqual(gates(await advance(repoRoot)), ['quality-checklist', 'compile-gate']);
    assert.equal(countCompileRuns(repoRoot), 1);
    return repoRoot;
}

function countCompileRuns(repoRoot: string): number {
    return fs.readFileSync(path.join(repoRoot, '.git', 'compile-runs'), 'utf8').length;
}

function readEvents(repoRoot: string): { event_type: string; details: Record<string, unknown> }[] {
    return fs.readFileSync(path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'task-events', `${TASK_ID}.jsonl`), 'utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function writeSecondEdit(repoRoot: string): void {
    fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const again = "again";\n', 'utf8');
}

async function selectTaskTests(repoRoot: string): Promise<void> {
    const selected = await cli(repoRoot, ['workflow', 'set', '--task-test-command', 'node tests/app.test.cjs',
        '--focused-required-test-path', 'tests/app.test.cjs', '--task-id', TASK_ID, '--reason', SELECTION_REASON,
        '--target-root', '.']);
    assert.equal(selected.exitCode, 0, selected.text);
}

async function advance(repoRoot: string, startup = false): Promise<CompositeJson & { exitCode: number }> {
    const result = await runCliWithCapturedOutput(['task', TASK_ID, 'advance',
        ...(startup ? ['--can-launch-subagents', 'yes'] : []), '--as-json'], { cwd: repoRoot });
    return { ...(JSON.parse(result.logs.join('\n')) as CompositeJson), exitCode: result.exitCode };
}

function gates(result: CompositeJson): string[] {
    return result.completed.map((step) => step.gate);
}

async function assertRetryStaysSingleStep(repoRoot: string): Promise<void> {
    const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
    assert.equal(projectNextStepJson(result).recommended_action, undefined);
    const compact = formatNextStepCompactText(result);
    const verbose = formatNextStepText(result);
    assert.doesNotMatch(compact + verbose, /Run mechanical steps|Single-step alternative:/u);
    for (const command of result.commands) {
        assert.ok(compact.includes(command.command));
        assert.ok(verbose.includes(command.command), 'the retry or recovery command is still reachable');
    }
    const json = await cli(repoRoot, ['next-step', TASK_ID, '--as-json']);
    assert.equal(JSON.parse(json.text).recommended_action, undefined);
}

/** Starts the task and runs the startup to the POST_PREFLIGHT rules, recording the rules like the agent would. */
async function reachImplementedScope(repoRoot: string): Promise<void> {
    assert.equal((await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS])).exitCode, 0);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    writeTaskEdit(repoRoot);
    const startup = await advance(repoRoot, true);
    assert.equal(startup.next?.next_gate, 'load-rule-pack');
    await runPrintedCommand(repoRoot, 'load-rule-pack');
}

function readJson(repoRoot: string, name: string): Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', name), 'utf8')) as Record<string, unknown>;
}

function navigatorResult(commands: NextStepResult['commands']): NextStepResult {
    return {
        status: 'READY', next_gate: 'gate', title: 'title', reason: 'reason', commands,
        navigator_command: `node bin/garda.js next-step "${TASK_ID}" --repo-root "."`
    } as NextStepResult;
}

function compileOptions(overrides: Partial<NextStepCompileGateRoutingOptions> = {}): NextStepCompileGateRoutingOptions {
    return {
        ready: false, reason: 'Compile evidence is missing.', compileGatePassed: false,
        restartTaskModeCommand: 'restart', refreshPreflightCommand: 'refresh', compileCommand: 'compile',
        compileArguments: PREFLIGHT_GATE_ARGUMENTS, ...overrides
    };
}

describe('task <id> advance from an implemented scope to the reviewer boundary', { concurrency: false }, () => {
    before(async () => { fixture = await createCompositeFixture(); });
    after(() => fixture.dispose());

    it('leads modified and untracked files that the approved plan names past classification and compile without a question', async () => {
        const repoRoot = await cloneWithTaskTests();
        writeTaskEdit(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'added.ts'), 'export const added = 1;\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'left-out.md'), 'operator notes\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'b.ts'), 'export const other = 1;\n', 'utf8');
        // One name with a comma stays one path and never brings the unnamed b.ts into the task.
        const planned = ['src/a,b.ts', 'src/added.ts', 'src/app.ts', 'src/later.ts'];
        savePlan(repoRoot, TASK_ID, planned);
        assert.deepEqual(normalizePlannedChangedFiles(repoRoot, ['src/a,b.ts', 'src/c.ts,src/d.ts'], () => planned),
            ['src/a,b.ts', 'src/c.ts', 'src/d.ts'], 'the printed entry command may repeat the name');
        const started = await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS]);
        assert.equal(started.exitCode, 0, started.text);
        assert.deepEqual(readJson(repoRoot, `${TASK_ID}-task-mode.json`).planned_changed_files, planned);
        assert.deepEqual(readTaskFileClaims(repoRoot, TASK_ID).claims.map(claim => [claim.path, claim.kind, claim.proven]),
            planned.map(file => [file, 'declared', true]));
        await runPrintedCommand(repoRoot, 'load-rule-pack');
        const classified = await advance(repoRoot, true);
        assert.ok(gates(classified).includes('classify-change'), JSON.stringify(classified.failed));
        const preflight = readJson(repoRoot, `${TASK_ID}-preflight.json`) as { changed_files: string[]; triggers: Record<string, unknown> };
        assert.deepEqual(preflight.changed_files, ['src/added.ts', 'src/app.ts']);
        assert.deepEqual(preflight.triggers.dirty_workspace_protected_files, ['b.ts', 'left-out.md']);
        await runPrintedCommand(repoRoot, 'load-rule-pack');
        fillQualityAnswers(repoRoot);
        const compiled = await advance(repoRoot);
        assert.deepEqual(gates(compiled), ['quality-checklist', 'compile-gate'], JSON.stringify(compiled.failed ?? compiled.stop));
        assert.equal(compiled.next?.next_gate, 'task-test-selection');
        assert.equal(timelineEvents(repoRoot).some(event => event.startsWith('PREFLIGHT_FAILED')), false);
    });

    const PLAN_CHECK = 'node tests/app.test.cjs';

    async function recordOpenAction(repoRoot: string, action: string): Promise<void> {
        fillQualityAnswers(repoRoot);
        const answersPath = `${DEFAULT_BUNDLE_NAME}/runtime/tmp/${TASK_ID}-quality-checklist-answers.json`;
        const template = JSON.parse(fs.readFileSync(path.join(repoRoot, answersPath), 'utf8')) as { answers: Record<string, unknown>[] };
        Object.assign(template.answers.find(entry => entry.rule_id === 'test_verification_scope')!, {
            status: 'ACTION_REQUIRED', answer: 'One check has no result yet.', actions_required: [action] });
        fs.writeFileSync(path.join(repoRoot, answersPath), `${JSON.stringify(template, null, 2)}\n`, 'utf8');
        const recorded = await cli(repoRoot, ['gate', 'quality-checklist', '--task-id', TASK_ID, '--preflight-path', PREFLIGHT,
            '--answers-path', answersPath, '--repo-root', '.']);
        assert.match(recorded.text, /^QUALITY_CHECKLIST_ACTION_REQUIRED/mu);
    }

    it('refuses an unrunnable plan check without running a partial command', async () => {
        const repoRoot = await cloneWithTaskTests();
        savePlan(repoRoot, TASK_ID, ['src/app.ts'], ['npm run lint | tee lint.log']);
        await reachImplementedScope(repoRoot);
        await recordOpenAction(repoRoot, 'Run the integration tests.');
        const refused = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.deepEqual([refused.status, refused.next_gate], ['WAITING_FOR_OPERATOR', 'task-reset'], refused.reason);
        assert.match(refused.reason, /Garda refuses to run it: .*reopen the task with a corrected plan/u);
        assert.match(refused.commands[0].command, /task-reset .*--dry-run/u);
        assert.ok(!refused.commands.some(entry => entry.command.includes('run-intermediate-command')));
        recordFieldDecision(refused);
    });

    it('waits for the running plan check without offering a duplicate', async () => {
        const repoRoot = await cloneWithTaskTests('require("../.git/walk-owner/block.cjs");\n');
        writeOwnerBlocker(repoRoot);
        savePlan(repoRoot, TASK_ID, ['src/app.ts'], [PLAN_CHECK]);
        await reachImplementedScope(repoRoot);
        await recordOpenAction(repoRoot, 'Run the integration tests.');
        const missing = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(missing.next_gate, 'run-intermediate-command', missing.reason);
        const argv = splitCommandLine(missing.commands[0].command);
        const owner = new NativeWalkOwner(repoRoot, argv.slice(argv.indexOf('gate') + 1));
        try {
            await waitForOwner('the plan check to start', () => {
                owner.assertRunning();
                return fs.existsSync(path.join(repoRoot, '.git/walk-owner/ready'));
            });
            const waiting = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.equal(waiting.next_gate, 'await-project-validation', waiting.reason);
            assert.match(waiting.reason, /is running.*Do not start a duplicate/u);
            assert.deepEqual(waiting.commands, []);
            recordFieldDecision(waiting);
        } finally {
            fs.writeFileSync(path.join(repoRoot, '.git/walk-owner/release'), '');
            try { await owner.finish(); } finally { await owner.killTree(); }
        }
        const resumed = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(resumed.next_gate, 'implementation', resumed.reason);
        assert.equal(readEvents(repoRoot).filter(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED').length, 1);
    });

    it('runs the missing check of the approved plan beside open checklist actions and never answers for the agent', async () => {
        const repoRoot = await cloneWithTaskTests();
        savePlan(repoRoot, TASK_ID, ['src/app.ts'], [PLAN_CHECK]);
        await reachImplementedScope(repoRoot);
        await recordOpenAction(repoRoot, 'Run the integration tests.');
        const missing = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(missing.status, 'READY');
        assert.ok(missing.commands[0]?.command.includes(`--command "${PLAN_CHECK}"`), missing.commands[0]?.command);
        assert.match(missing.reason, /The open checklist actions come after it: .*Run the integration tests/u);
        await runPrintedCommand(repoRoot, 'run-intermediate-command');
        const open = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.deepEqual([open.next_gate, open.commands.length], ['implementation', 0], 'another check that ran settles no action');
        assert.match(open.reason, /Run the integration tests.*have passed meanwhile: "node tests\/app\.test\.cjs"\. .*quality-checklist-answers\.json/u);
        assert.equal(readJson(repoRoot, `${TASK_ID}-quality-checklist.json`).status, 'ACTION_REQUIRED');
        fillQualityAnswers(repoRoot, { actions_required: [] });
        assert.deepEqual(gates(await advance(repoRoot)), ['quality-checklist', 'compile-gate'], 'the new answer of the agent leads on');
    });

    it('takes a passed task test as the same check of the approved plan beside open checklist actions', async () => {
        const repoRoot = await cloneWithTaskTests();
        savePlan(repoRoot, TASK_ID, ['src/app.ts'], [PLAN_CHECK]);
        await reachImplementedScope(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);
        assert.ok(gates(await advance(repoRoot)).includes('task-test-validation'));
        await recordOpenAction(repoRoot, 'Run the integration tests.');
        const open = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(open.next_gate, 'implementation', open.reason);
        assert.match(open.reason, /have passed meanwhile: "node tests\/app\.test\.cjs"/u);
    });

    it('shows selected reviews before compile and picks up a missing specialist review from Notes', async () => {
        const repoRoot = fixture.clone();
        const disabled = await cli(repoRoot, ['workflow', 'set', '--target-root', '.', '--optional-checks', 'off',
            '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
        assert.equal(disabled.exitCode, 0, disabled.text);
        const queue = path.join(repoRoot, 'TASK.md');
        const fresh = resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.doesNotMatch(formatNextStepCompactText(fresh), /assess specialist reviews|Selected reviews:/u);
        assert.equal((await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS])).exitCode, 0);
        await runPrintedCommand(repoRoot, 'load-rule-pack');
        writeTaskEdit(repoRoot);
        const initial = fs.readFileSync(queue, 'utf8');
        const stop = await advance(repoRoot, true);
        assert.equal(stop.next?.next_gate, 'load-rule-pack');
        const current = resolveNextStep({ repoRoot, taskId: TASK_ID });
        const selected = current.review.required_reviews;
        assert.ok(selected.includes('code') && !selected.includes('security'));
        for (const text of [stop.next.reason, formatNextStepCompactText(current), formatNextStepText(current),
            projectNextStepJson(current).reason]) {
            assert.ok(text.includes('Selected reviews: ' + (selected.join(', ') || 'none')), text);
            assert.match(text, /task diff.*TASK\.md Notes.*Required reviews:.*next-step/u);
        }
        assert.equal(fs.readFileSync(queue, 'utf8'), initial);
        fs.writeFileSync(queue, initial.replace('Composite fixture.', 'Composite fixture. Required reviews: security (session expiry).'));
        const refresh = resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.equal(refresh.next_gate, 'classify-change', refresh.reason);
        await runPrintedCommand(repoRoot, 'classify-change');
        const updated = resolveNextStep({ repoRoot, taskId: TASK_ID });
        assert.deepEqual([...updated.review.required_reviews].sort(), [...selected, 'security'].sort());
        assert.equal(updated.next_gate, 'load-rule-pack', updated.reason);
        assert.equal(timelineEvents(repoRoot).filter(e => e === 'TASK_MODE_ENTERED:PASS').length, 1);
        assert.ok(!timelineEvents(repoRoot).some(e => /COMPILE_GATE|REVIEWER_LAUNCH|TASK_RESET/u.test(e)));
    });

    it('runs only Garda-derived steps and stops at every agent input before the reviewer launch', async () => {
        const repoRoot = await cloneWithTaskTests();
        await reachImplementedScope(repoRoot);

        writeSecondEdit(repoRoot);
        const refreshed = await advance(repoRoot);
        assert.deepEqual(gates(refreshed), ['classify-change', 'next-step-effect'],
            'the unchanged rule pack is rebound inside the classify-change step, not as a separate step');
        assert.ok(refreshed.completed[0].output_lines.includes('RULE_PACK_BOUND'));
        assert.equal(refreshed.next?.next_gate, 'quality-checklist');
        assert.match(refreshed.next.reason, /Selected reviews: .*task diff.*TASK\.md Notes/u);
        assert.equal(refreshed.stop?.kind, 'agent', 'the quality answers stay with the agent');
        assert.equal((await advance(repoRoot)).completed.length, 0, 'unanswered checklist: nothing runs');

        fillQualityAnswers(repoRoot);
        const compiled = await advance(repoRoot);
        assert.deepEqual(gates(compiled), ['quality-checklist', 'compile-gate']);
        assert.equal(compiled.next?.next_gate, 'task-test-selection', 'choosing the tests is never filled in');
        assert.equal(compiled.stop?.kind, 'agent', 'test selection is a classified agent decision');
        assert.match(compiled.stop?.reason || '', /Select the task tests first.*While fixing, run only narrow tests.*Run the full selected set once at the task-test step/su);
        assert.match(compiled.stop?.reason || '', /same selected command already passed through gate run-intermediate-command after the latest compile, task-test-validation reuses that run/u);
        assert.match(resolveNextStep({ taskId: TASK_ID, repoRoot }).reason,
            /While fixing, run only narrow tests\. Run the full selected set once at the task-test step\./u);

        await selectTaskTests(repoRoot);
        const prepared = await advance(repoRoot);
        assert.equal(prepared.exitCode, 0);
        assert.deepEqual(gates(prepared), [...VALIDATION_TO_REVIEWER_GATES]);
        assert.equal(prepared.next?.next_gate, 'record-reviewer-delegation-started');
        assert.equal(prepared.stop?.kind, 'agent', JSON.stringify(prepared.stop));
        const launchText = formatNextStepCompactText(resolveNextStep({ taskId: TASK_ID, repoRoot }));
        const handedOver = /^Read the UTF-8 file "([^"]+)" in full and follow its copy_paste_reviewer_launch_prompt exactly\.$/mu.exec(launchText);
        assert.ok(handedOver && fs.existsSync(handedOver[1]), launchText);
        const { artifact, launchPath } = readPreparedLaunch(repoRoot, prepared.next);
        const composite = (await cli(repoRoot, ['task', TASK_ID, 'advance'])).text;
        assert.deepEqual(composite.trim().split('\n').slice(4, -2), [
            'Completed: none', 'StopKind: agent',
            'StopReason: Use the exact prepared launch input to launch one fresh delegated reviewer.',
            'NextGate: record-reviewer-delegation-started',
            "Next: Launch a new 'code' reviewer now, no operator decision is needed. Only the designated launcher delegates. Verify the receipt after direct submission. Relay JSON only as fallback. "
                + 'Hand the reviewer exactly the one line between the markers, then run the command below.',
            '--- BEGIN LINE FOR THE REVIEWER ---', handedOver[0], '--- END LINE FOR THE REVIEWER ---',
            'Use a fresh independent reviewer in this client. Use the actual returned ID or canonical session path as --provider-invocation-id, agent:<id> as --reviewer-identity and the actual launch source as --attestation-source. Never invent an ID. If the reply says AWAITING_START, run the start command below once and check the receipt.',
            `Details: ${path.relative(repoRoot, launchPath).replace(/\\/gu, '/')}. Only if this client cannot give the reviewer a file `
                + 'path, paste its copy_paste_reviewer_launch_prompt instead and run its '
                + 'record_reviewer_delegation_started_copy_paste_prompt_command.'
        ]);
        assert.match(composite.trim().split('\n').at(-1) || '', /^Next action: .* task "[^"]+" advance --reviewer-phase started /u);
        assert.ok(composite.length < 3_000, `${composite.length} characters`);
        assert.match(String(artifact.copy_paste_reviewer_launch_prompt), /Required review JSON template:/u);
        assert.match(String(artifact.record_reviewer_delegation_started_copy_paste_prompt_command), /'copy_paste_prompt'/u);
        assert.match(launchText, /advance --reviewer-phase started .*--reviewer-provider "<client that runs the reviewer>" /u);
        assert.match(String(artifact.record_reviewer_delegation_started_copy_paste_prompt_command),
            /--reviewer-provider '<client that runs the reviewer>'/u);
        assert.deepEqual(prepared.counters, {
            agent_invocations: 1, navigator_resolutions: 5, subgates_attempted: 4, subgates_succeeded: 4, effects_executed: 0
        });
        const events = timelineEvents(repoRoot);
        assert.ok(events.includes('FULL_SUITE_VALIDATION_PASSED:PASS'));
        assert.ok(events.includes('REVIEW_PHASE_STARTED:INFO'));
        assert.equal(events.some((entry) => entry.startsWith('REVIEWER_DELEGATION_STARTED')), false, 'no reviewer launch');
        assert.equal((await advance(repoRoot)).completed.length, 0, 'the boundary is stable: nothing reruns');
    });

    it('only carries authorization changes for the same source, checkout, files and index mode', () => {
        const workspace = { detection_source: 'explicit_changed_files', use_staged: false, include_untracked: true,
            changed_files_sha256: 'files', scope_content_sha256: 'content', authorized_files_sha256: 'expanded' } as Parameters<typeof onlyAuthorizationChanged>[1];
        const details = { scope_detection_source: 'explicit_changed_files', scope_use_staged: false, scope_include_untracked: true,
            scope_changed_files_sha256: 'files', scope_content_sha256: 'content', scope_authorized_files_sha256: 'initial',
            compile_inputs_sha256: 'workspace' };
        assert.ok(onlyAuthorizationChanged(details, workspace, 'workspace'));
        assert.equal(onlyAuthorizationChanged(details, workspace, 'new-head'), false);
        for (const change of [{ scope_changed_files_sha256: 'other' }, { scope_content_sha256: 'other' },
            { scope_authorized_files_sha256: 'expanded' }, { scope_use_staged: true }, { compile_inputs_sha256: undefined }]) {
            assert.equal(onlyAuthorizationChanged({ ...details, ...change }, workspace, 'workspace'), false);
        }
    });

    it('declaring a changed file as a test refreshes its role alone; the compile and the answers for the same bytes stay', async () => {
        const check = 'checks/app-check.cjs', added = 'export const again = "again";\n';
        const repoRoot = await reachCompiledScope(root => {
            fs.mkdirSync(path.join(root, 'checks'));
            fs.writeFileSync(path.join(root, check), 'console.log("app ok");\n', 'utf8');
        });
        const selected = await cli(repoRoot, ['workflow', 'set', '--task-test-command', `node ${check}`,
            '--focused-required-test-path', check, '--task-id', TASK_ID, '--reason', `${TASK_ID} verifies src/app.ts through ${check}`,
            '--task-test-plan', JSON.stringify({ targets: [{ path: check, entrypoint: check, reason: 'The script checks the constants.' }] }),
            '--target-root', '.']);
        assert.equal(selected.exitCode, 0, selected.text);
        const before = readEvents(repoRoot), compiled = before.filter(event => event.event_type === 'COMPILE_GATE_PASSED').at(-1)!;
        const checklist = readJson(repoRoot, `${TASK_ID}-quality-checklist.json`);

        // Any other byte repeats the whole preparation, as before.
        const source = path.join(repoRoot, 'src', 'app.ts'), bytes = fs.readFileSync(source);
        fs.appendFileSync(source, added);
        assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'load-rule-pack');
        fs.writeFileSync(source, bytes);

        const refresh = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(refresh.next_gate, 'classify-change', refresh.reason);
        await runPrintedCommand(repoRoot, 'classify-change');
        const preflight = readJson(repoRoot, `${TASK_ID}-preflight.json`);
        assert.deepEqual(preflight.declared_test_paths, [check]);
        assert.deepEqual((preflight.declared_test_role_refresh as Record<string, unknown>).source_preflight_sha256,
            compiled.details.preflight_hash_sha256);
        const checked = await advance(repoRoot);
        assert.equal(checked.failed, null, JSON.stringify(checked.failed));
        assert.ok(gates(checked).includes('task-test-validation'), JSON.stringify([gates(checked), checked.stop, checked.next]));

        const repeated = readEvents(repoRoot).slice(before.length).map(event => event.event_type);
        for (const type of ['HANDSHAKE_DIAGNOSTICS_RECORDED', 'SHELL_SMOKE_PREFLIGHT_RECORDED', 'TASK_MODE_ENTERED'])
            assert.equal(repeated.includes(type), false, repeated.join(' '));
        assert.equal(repeated.filter(type => type === 'PREFLIGHT_CLASSIFIED').length, 1);
        assert.equal(readEvents(repoRoot).slice(before.length).some(event => event.event_type === 'RULE_PACK_LOADED'
            && event.details.stage === 'TASK_ENTRY'), false);
        assert.equal(countCompileRuns(repoRoot), 1, 'the same bytes are not compiled again');
        const carried = readEvents(repoRoot).filter(event => event.event_type === 'COMPILE_GATE_PASSED').at(-1)!.details;
        assert.equal(carried.scope_content_sha256, compiled.details.scope_content_sha256);
        const origin = carried.carried_from as Record<string, unknown>;
        assert.deepEqual([origin.duration_ms, origin.compiled_at_utc, origin.preflight_sha256],
            [compiled.details.duration_ms, compiled.details.timestamp_utc, compiled.details.preflight_hash_sha256],
            'the carried pass names the run it stands on');
        const printed = checked.completed.find(step => step.gate === 'compile-gate')!.output_lines.join('\n');
        assert.match(printed, /^CompileSummary: PASSED \|.*\| errors=0 \| warnings=1$/mu);
        assert.match(printed, /^CompileCarried: /mu);
        const retention = compiled.details.compile_output_retention as Record<string, unknown>;
        assert.equal(retention.raw_output_retained, true);
        assert.ok(printed.includes(`CompileOutputRetention: retained=true reason=FULL_OUTPUT_RETAINED sha256=${retention.raw_output_sha256} `), printed);
        assert.match(printed, new RegExp(`^CompileOutputPath: .*${TASK_ID}-compile-output\\.log$`, 'mu'));
        for (const field of ['compile_output_retention', 'compile_output_path', 'compile_output_warning_lines'])
            assert.deepEqual(carried[field], compiled.details[field], field);
        assert.match(fs.readFileSync(String(compiled.details.compile_output_path), 'utf8'), /warning: one unused constant/u);
        const answers = readJson(repoRoot, `${TASK_ID}-quality-checklist.json`);
        assert.equal(answers.timestamp_utc, checklist.timestamp_utc);
        assert.notEqual(answers.preflight_sha256, checklist.preflight_sha256);
    });

    for (const reworked of [false, true]) it('asks for the new test role right after the selection beside an older passed result, reworked=' + reworked, async () => {
        const check = 'checks/app-check.cjs';
        const repoRoot = await reachCompiledScope(root => {
            fs.mkdirSync(path.join(root, 'checks'));
            fs.writeFileSync(path.join(root, check), 'console.log("app ok");\n', 'utf8');
        });
        const taken: string[] = [];
        const step = async (next: NextStepResult) => {
            taken.push(String(next.next_gate));
            if (next.next_gate === 'quality-checklist') fillQualityAnswers(repoRoot);
            await runPrintedCommand(repoRoot, String(next.next_gate));
        };
        await selectTaskTests(repoRoot);
        await step(resolveNextStep({ taskId: TASK_ID, repoRoot }));
        assert.deepEqual(taken, ['full-suite-validation']);
        const passed = readJson(repoRoot, `${TASK_ID}-full-suite-validation.json`);
        assert.equal(passed.status, 'PASSED');
        if (reworked) {
            writeSecondEdit(repoRoot);
            for (let count = 0; count < 12; count++) {
                const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
                if (['task-test-selection', 'full-suite-validation'].includes(String(next.next_gate))) break;
                await step(next);
            }
        }
        const selected = await cli(repoRoot, ['workflow', 'set', '--task-test-command', `node ${check}`,
            '--focused-required-test-path', check, '--task-id', TASK_ID, '--reason', `${TASK_ID} verifies src/app.ts through ${check}`,
            '--task-test-plan', JSON.stringify({ targets: [{ path: check, entrypoint: check, reason: 'The script checks the constants.' }] }),
            '--target-root', '.']);
        assert.equal(selected.exitCode, 0, selected.text);

        const refresh = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(refresh.next_gate, 'classify-change', `${taken.join(' > ')}: ${refresh.next_gate}: ${refresh.reason}`);
        assert.match(refresh.reason, /Refresh classification/u);
        await runPrintedCommand(repoRoot, 'classify-change');
        assert.deepEqual(readJson(repoRoot, `${TASK_ID}-preflight.json`).declared_test_paths, [check]);
        const after: string[] = [];
        for (let count = 0; count < 8 && after.at(-1) !== 'full-suite-validation'; count++) {
            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            after.push(String(next.next_gate));
            await step(next);
        }
        assert.equal(after.at(-1), 'full-suite-validation', after.join(' > '));
        assert.equal(after.includes('classify-change'), false, 'one refresh is enough: ' + after.join(' > '));
        assert.equal(readJson(repoRoot, `${TASK_ID}-full-suite-validation.json`).status, 'PASSED');
    });

    it('a staged classification compiles again for a new test role, because its hash does not see the compiled files', async () => {
        const check = 'checks/app-check.cjs';
        const repoRoot = await reachCompiledScope(root => {
            fs.mkdirSync(path.join(root, 'checks'));
            fs.writeFileSync(path.join(root, check), 'console.log("app ok");\n', 'utf8');
            runGit(root, ['add', '--', 'src/app.ts', check]);
        });
        assert.match(String(readJson(repoRoot, `${TASK_ID}-preflight.json`).detection_source), /^git_staged_/u);
        const selected = await cli(repoRoot, ['workflow', 'set', '--task-test-command', `node ${check}`,
            '--focused-required-test-path', check, '--task-id', TASK_ID, '--reason', `${TASK_ID} verifies src/app.ts through ${check}`,
            '--task-test-plan', JSON.stringify({ targets: [{ path: check, entrypoint: check, reason: 'The script checks the constants.' }] }),
            '--target-root', '.']);
        assert.equal(selected.exitCode, 0, selected.text);
        const taken: string[] = [];
        for (let step = 0; step < 12 && countCompileRuns(repoRoot) === 1; step++) {
            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            taken.push(String(next.next_gate));
            if (next.next_gate === 'quality-checklist') fillQualityAnswers(repoRoot);
            if (['load-rule-pack', 'classify-change'].includes(String(next.next_gate))) await runPrintedCommand(repoRoot, String(next.next_gate));
            else assert.equal((await advance(repoRoot, true)).failed, null, next.reason);
            // The staged content and its hash stay the same, but the compiler reads this copy.
            if (next.next_gate === 'classify-change') fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const unstaged = 1;\n', 'utf8');
        }
        assert.equal(countCompileRuns(repoRoot), 2, taken.join(' > '));
        const preflight = readJson(repoRoot, `${TASK_ID}-preflight.json`);
        assert.deepEqual([preflight.declared_test_paths, preflight.declared_test_role_refresh], [[check], undefined], taken.join(' > '));
        assert.equal(readEvents(repoRoot).some(event => event.details?.carried_from), false);
    });

    for (const tracked of [false, true]) it('adding a ' + (tracked ? 'tracked' : 'new')
        + ' file defers compile until the edit and includes the changed path once', async () => {
        const repoRoot = await reachCompiledScope();
        const file = tracked ? 'tests/app.test.cjs' : 'tests/added.test.cjs', before = readEvents(repoRoot).length;
        // The existing test may turn out not to need an edit once the new test is in place.
        const files = tracked ? [file] : [file, 'tests/app.test.cjs'];
        const restarted = await cli(repoRoot, ['gate', 'restart-coherent-cycle', '--task-id', TASK_ID,
            ...files.flatMap(item => ['--planned-changed-file', item]), '--allow-plan-drift-reason',
            JSON.stringify(Object.fromEntries(files.map(item => [item, { preflight: fileSha256(path.join(repoRoot, PREFLIGHT)),
                reason: 'The new constant needs a test', change: 'Cover the constant' }]))), '--repo-root', '.']);
        assert.equal(restarted.exitCode, 0, restarted.text);
        assert.match(restarted.text, /Compilation waits for the task edits\./u);
        const recorded = readEvents(repoRoot).slice(before);
        assert.deepEqual(recorded.filter(event => /^(?:COMPILE_GATE|IMPLEMENTATION_STARTED)/u.test(event.event_type)), []);
        const restart = recorded.find(event => event.event_type === 'COHERENT_CYCLE_RESTARTED')!.details;
        assert.deepEqual(restart.compile_deferred_for_files, files);
        assert.equal(Object.keys(restart).some(key => key.startsWith('compile_evidence')), false, 'no compile result is claimed');
        await advance(repoRoot);
        const waiting = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.deepEqual([waiting.next_gate, waiting.commands.filter(command => !command.label.includes('reopen')).length],
            ['materialize-planned-scope', 0], waiting.reason);
        assert.ok(waiting.reason.includes(file), waiting.reason);
        recordFieldDecision(waiting);
        assert.equal(countCompileRuns(repoRoot), 1);

        fs.writeFileSync(path.join(repoRoot, file), 'console.log("added ok");\n', 'utf8');
        const taken: string[] = [];
        for (let step = 0; step < 12; step++) {
            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            if (next.next_gate === 'task-test-selection') break;
            assert.notEqual(next.next_gate, 'materialize-planned-scope', next.reason);
            taken.push(String(next.next_gate));
            if (next.next_gate === 'quality-checklist') fillQualityAnswers(repoRoot);
            if (['load-rule-pack', 'restart-coherent-cycle', 'classify-change'].includes(String(next.next_gate)))
                await runPrintedCommand(repoRoot, String(next.next_gate));
            else assert.equal((await advance(repoRoot, true)).failed, null, next.reason);
        }
        const ready = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(ready.next_gate, 'task-test-selection', `${taken.join(' > ')}: ${ready.reason}`);
        assert.equal(countCompileRuns(repoRoot), 2, `the finished files are compiled once: ${taken.join(' > ')}`);
        assert.deepEqual((readJson(repoRoot, `${TASK_ID}-preflight.json`) as { changed_files: string[] }).changed_files, ['src/app.ts', file]);
    });

    it('expands ordinary files including a README or settings file and classifies their edits', async () => {
        const repoRoot = await reachCompiledScope();
        const expand = (files: string[]) => cli(repoRoot, ['gate', 'restart-coherent-cycle', '--task-id', TASK_ID,
            ...files.flatMap(file => ['--planned-changed-file', file]), '--allow-plan-drift-reason',
            JSON.stringify(Object.fromEntries(files.map(file => [file, { preflight: fileSha256(path.join(repoRoot, PREFLIGHT)),
                reason: 'The new constant is described there', change: 'Describe the constant' }]))), '--repo-root', '.']);
        const files = ['README.md', 'settings/app.json', 'docker-compose.yml'];
        const restricted = await expand(['AGENTS.md']);
        assert.notEqual(restricted.exitCode, 0);
        assert.match(restricted.text, /protected files and protected work/u);
        const accepted = await expand(files);
        assert.equal(accepted.exitCode, 0, accepted.text);

        fs.mkdirSync(path.join(repoRoot, 'settings'));
        fs.writeFileSync(path.join(repoRoot, files[0]), '# App\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, files[1]), '{ "again": true }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, files[2]), 'services: {}\n', 'utf8');
        for (let step = 0; step < 8; step++) {
            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            if (next.next_gate === 'quality-checklist') fillQualityAnswers(repoRoot);
            if (next.commands.length === 1) await runPrintedCommand(repoRoot, String(next.next_gate));
            else assert.equal((await advance(repoRoot, true)).failed, null, next.reason);
            const changed = readJson(repoRoot, `${TASK_ID}-preflight.json`).changed_files;
            if (Array.isArray(changed) && files.every(file => changed.includes(file))) break;
            assert.notEqual(step, 7, next.next_gate + ': ' + next.reason);
        }
        assert.deepEqual((readJson(repoRoot, `${TASK_ID}-preflight.json`) as { changed_files: string[] }).changed_files.sort(),
            [...files, 'src/app.ts'].sort());
    });

    it('advance and finish wait for the active background task-test owner without starting another run', async () => {
        const repoRoot = await cloneWithTaskTests([
            'const fs = require("node:fs");',
            'fs.appendFileSync(".git/task-test-starts", "started\\n");',
            'const wait = setInterval(() => {',
            '  if (fs.existsSync(".git/release-task-tests")) clearInterval(wait);',
            '}, 25);'
        ].join('\n'));
        const starts = path.join(repoRoot, '.git', 'task-test-starts');
        const release = path.join(repoRoot, '.git', 'release-task-tests');
        await reachImplementedScope(repoRoot);
        writeSecondEdit(repoRoot);
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);

        const child = spawn(process.execPath, [path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'bin', 'garda.js'),
            'gate', 'task-test-validation', '--task-id', TASK_ID, '--preflight-path', PREFLIGHT, '--repo-root', '.'],
        { cwd: repoRoot, windowsHide: true });
        const closed = once(child, 'close');
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        try {
            const deadline = Date.now() + 10_000;
            while (!fs.existsSync(starts) && child.exitCode === null && Date.now() < deadline) await delay(25);
            assert.ok(fs.existsSync(starts), output);
            for (const mode of ['advance', 'finish'] as const) {
                const result = await cli(repoRoot, ['task', TASK_ID, mode, '--as-json']);
                const data = JSON.parse(result.text) as CompositeJson;
                assert.equal(data.next?.next_gate, 'full-suite-validation', result.text);
                assert.equal(data.stop?.kind, 'agent', result.text);
                assert.deepEqual(data.completed, []);
                assert.equal(data.failed, null);
            }
            assert.equal(fs.readFileSync(starts, 'utf8'), 'started\n');
        } finally {
            fs.writeFileSync(release, '');
            const [exitCode] = await closed;
            assert.equal(exitCode, 0, output);
        }
        assert.deepEqual(gates(await advance(repoRoot)), VALIDATION_TO_REVIEWER_GATES.slice(1));
        assert.equal(fs.readFileSync(starts, 'utf8'), 'started\n');
    });

    it('the first task test run of a rework cycle stays mechanical beside the artifact of the earlier cycle', async (t) => {
        const repoRoot = await cloneWithTaskTests();
        await reachImplementedScope(repoRoot);
        writeSecondEdit(repoRoot);
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);
        assert.deepEqual(gates(await advance(repoRoot)), [...VALIDATION_TO_REVIEWER_GATES]);

        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const rework = "rework";\n', 'utf8');
        await runPrintedCommand(repoRoot, 'restart-coherent-cycle');
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);
        const route = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(route.next_gate, 'full-suite-validation', JSON.stringify(route.reason));
        assert.deepEqual(readNextStepCommandExecution(route.commands[0])?.operation,
            { operation_id: 'task-test-validation', arguments: { task_id: TASK_ID, preflight_path: PREFLIGHT } },
            'an earlier cycle artifact is no run of this cycle');
        const guard = t.mock.method(orderGuard, 'readOutOfOrderTaskTestRefusal');
        assert.deepEqual(gates(await advance(repoRoot)).slice(0, 1), ['task-test-validation']);
        assert.equal(guard.mock.callCount(), 0, 'advance already has the current task test route');
        const refused = await cli(repoRoot, ['gate', 'task-test-validation', '--task-id', TASK_ID, '--preflight-path', PREFLIGHT]);
        assert.notEqual(refused.exitCode, 0, 'a standalone validation must reconsider the current route');
        assert.equal(guard.mock.callCount(), 1);
        assert.equal(timelineEvents(repoRoot).filter((entry) => entry.startsWith('FULL_SUITE_VALIDATION_')).length, 2);
    });

    it('advance repeats the diagnostics and the classification after the TASK_ENTRY rules were loaded again', async () => {
        const repoRoot = await cloneWithTaskTests();
        assert.equal((await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS])).exitCode, 0);
        const argv = splitCommandLine(resolveNextStep({ taskId: TASK_ID, repoRoot }).commands[0].command);
        const loadEntryRules = argv.slice(argv.indexOf('gate'));
        assert.equal((await cli(repoRoot, loadEntryRules)).exitCode, 0);
        writeTaskEdit(repoRoot);
        assert.equal((await advance(repoRoot, true)).next?.next_gate, 'load-rule-pack');
        await runPrintedCommand(repoRoot, 'load-rule-pack');

        assert.equal((await cli(repoRoot, loadEntryRules)).exitCode, 0);
        const repeated = await advance(repoRoot, true);
        assert.deepEqual(gates(repeated).slice(0, 3), ['handshake-diagnostics', 'shell-smoke-preflight', 'classify-change'],
            JSON.stringify(repeated.stop));
        assert.equal(repeated.stop?.kind, 'agent', repeated.stop?.reason);
    });

    it('a task test artifact rejected for process evidence is rerun by the agent, never by advance', async () => {
        const repoRoot = await cloneWithTaskTests();
        await reachImplementedScope(repoRoot);
        writeSecondEdit(repoRoot);
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);
        const selected = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.deepEqual(readNextStepCommandExecution(selected.commands[0])?.operation,
            { operation_id: 'task-test-validation', arguments: { task_id: TASK_ID, preflight_path: PREFLIGHT } },
            'the first run of the recorded selection is mechanical');
        assert.deepEqual(gates(await advance(repoRoot)), [...VALIDATION_TO_REVIEWER_GATES]);

        const artifactPath = path.join(repoRoot, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', `${TASK_ID}-full-suite-validation.json`);
        const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as Record<string, unknown>;
        const damaged = { ...artifact, task_test_process_evidence: { invocations: [] } };
        fs.writeFileSync(artifactPath, `${JSON.stringify(damaged, null, 2)}\n`, 'utf8');
        const rejected = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(rejected.next_gate, 'full-suite-validation');
        assert.match(rejected.commands[0].command, /gate task-test-validation/u);
        assert.equal(readNextStepCommandExecution(rejected.commands[0]), null, 'a rejected current-cycle artifact is no first run');
        const stopped = await advance(repoRoot);
        assert.deepEqual(gates(stopped), []);
        assert.equal(stopped.stop?.kind, 'agent');
        assert.match(stopped.stop?.reason ?? '', /'full-suite-validation' step .*run the printed command yourself/u);
        assert.equal(timelineEvents(repoRoot).filter((entry) => entry.startsWith('FULL_SUITE_VALIDATION_')).length, 1);
    });

    it('records the same ordered events and evidence bindings as the individual commands', async () => {
        const individual = await cloneWithTaskTests();
        await reachImplementedScope(individual);
        writeSecondEdit(individual);
        for (const gate of ['classify-change', 'next-step-effect']) {
            await runPrintedCommand(individual, gate);
        }
        fillQualityAnswers(individual);
        await runPrintedCommand(individual, 'quality-checklist');
        await runPrintedCommand(individual, 'compile-gate');
        await selectTaskTests(individual);
        await runPrintedCommand(individual, 'full-suite-validation');
        await runPrintedCommand(individual, 'build-review-context');
        await runPrintedCommand(individual, 'record-review-routing');
        await runPrintedCommand(individual, 'prepare-reviewer-launch');

        const composite = await cloneWithTaskTests();
        await reachImplementedScope(composite);
        writeSecondEdit(composite);
        await advance(composite);
        fillQualityAnswers(composite);
        await advance(composite);
        await selectTaskTests(composite);
        await advance(composite);

        assert.deepEqual(timelineEvents(composite), timelineEvents(individual));
        const preflight = (root: string) => readJson(root, `${TASK_ID}-preflight.json`);
        for (const key of ['changed_files', 'required_reviews', 'path_mode', 'detection_source']) {
            assert.deepEqual(preflight(composite)[key], preflight(individual)[key], key);
        }
        // Only the temporary workspace root may differ.
        const context = (root: string): Record<string, unknown> => {
            const payload = readJson(root, `${TASK_ID}-code-review-context.json`);
            return { ...payload, preflight_path: path.relative(root, String(payload.preflight_path)) };
        };
        for (const key of ['review_type', 'preflight_path', 'schema_version']) {
            assert.deepEqual(context(composite)[key], context(individual)[key], key);
        }
        assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot: composite }).next_gate,
            resolveNextStep({ taskId: TASK_ID, repoRoot: individual }).next_gate);
    });

    it('a failed compile stops the chain and is never retried by advance for the same preflight', async () => {
        const repoRoot = await cloneWithTaskTests();
        await reachImplementedScope(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'scripts', 'build-check.cjs'), 'process.exit(1);\n', 'utf8');
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        const failed = await advance(repoRoot);
        assert.equal(failed.outcome, 'FAILED');
        assert.equal(failed.failed?.gate, 'compile-gate');
        assert.deepEqual(gates(failed), ['quality-checklist']);
        const resumed = await advance(repoRoot);
        assert.equal(resumed.outcome, 'STOPPED');
        assert.equal(resumed.next?.next_gate, 'compile-gate');
        assert.equal(resumed.completed.length, 0, 'the agent fixes the failure or reruns the printed command itself');
        await assertRetryStaysSingleStep(repoRoot);
        assert.equal(timelineEvents(repoRoot).filter((entry) => entry.startsWith('COMPILE_GATE_FAILED')).length, 1);
    });

    it('a failing task test run stops the chain and is never retried by advance', async () => {
        const repoRoot = await cloneWithTaskTests();
        await reachImplementedScope(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.cjs'), 'process.exit(1);\n', 'utf8');
        await advance(repoRoot);
        fillQualityAnswers(repoRoot);
        await advance(repoRoot);
        await selectTaskTests(repoRoot);
        const failed = await advance(repoRoot);
        assert.equal(failed.outcome, 'FAILED');
        assert.equal(failed.failed?.gate, 'task-test-validation');
        assert.equal(failed.completed.length, 0);
        assert.notEqual(failed.exitCode, 0);
        const resumed = await advance(repoRoot);
        assert.equal(resumed.outcome, 'STOPPED');
        assert.equal(resumed.completed.length, 0, 'a failed run needs the agent: repair, reselect or materialize');
        await assertRetryStaysSingleStep(repoRoot);
        assert.equal(timelineEvents(repoRoot).filter((entry) => entry.startsWith('FULL_SUITE_VALIDATION_')).length, 1);
        assert.equal(timelineEvents(repoRoot).includes('REVIEW_PHASE_STARTED:INFO'), false);
    });
});

describe('typed validation descriptors', () => {
    it('command builders derive the typed arguments from the values they render', () => {
        const repoRoot = path.resolve('.');
        const compile = buildCompileGateInvocation(repoRoot, 'node bin/garda.js', TASK_ID, PREFLIGHT, null);
        assert.equal(compile.command, `node bin/garda.js gate compile-gate --task-id "${TASK_ID}" --preflight-path "${PREFLIGHT}" --repo-root "."`);
        assert.deepEqual(compile.arguments, PREFLIGHT_GATE_ARGUMENTS);
        const bind = buildPostPreflightRulePackBindInvocation(repoRoot, 'node bin/garda.js', TASK_ID, null);
        assert.match(bind.command, /gate bind-rule-pack-to-preflight --task-id "T-COMPOSITE-1" --preflight-path "[^"]+-preflight\.json"/u);
        assert.equal(bind.arguments.task_id, TASK_ID);
        assert.ok(bind.command.includes(`--preflight-path "${bind.arguments.preflight_path}"`));
        assert.deepEqual(buildReviewContextArguments(repoRoot, TASK_ID, 'code', 2, PREFLIGHT, null),
            { ...PREFLIGHT_GATE_ARGUMENTS, review_type: 'code', depth: 2 });
        assert.deepEqual(buildQualityChecklistInvocation(repoRoot, 'node bin/garda.js', TASK_ID, PREFLIGHT, null,
            path.join(repoRoot, 'missing-answers.json')), { command: '', arguments: null }, 'no answers: no command, no operation');
    });

    it('only the plain compile route is mechanical; routes that need agent input stay stops', () => {
        const plain = resolveNextStepCompileGateRoute(compileOptions());
        assert.deepEqual(readNextStepCommandExecution(plain!.commands[0])?.operation,
            { operation_id: 'compile-gate', arguments: PREFLIGHT_GATE_ARGUMENTS });
        for (const overrides of [
            { planDriftExtraFiles: ['src/extra.ts'] },
            { compileCommandUnconfigured: true },
            { compileCommandUnconfigured: true, retryStoredCompileCommand: true },
            { recoveryGate: 'classify-change' as const },
            { recoveryGate: 'enter-task-mode' as const },
            { compileArguments: null }
        ]) {
            const route = resolveNextStepCompileGateRoute(compileOptions(overrides));
            assert.ok(route, JSON.stringify(overrides));
            assert.ok(route.commands.every((command) => readNextStepCommandExecution(command) === null), JSON.stringify(overrides));
        }
    });

    it('a quality checklist is mechanical only after the agent completed valid answers', () => {
        const commandArguments = { task_id: TASK_ID, preflight_path: PREFLIGHT, answers_path: 'answers.json' };
        const base = {
            enabled: true, required: true, ready: false, reason: 'Missing.', status: null,
            answersTemplatePath: 'answers.json', command: 'quality', commandArguments
        };
        const complete = resolveNextStepQualityChecklistRoute(base);
        assert.deepEqual(readNextStepCommandExecution(complete!.commands[0])?.operation,
            { operation_id: 'quality-checklist', arguments: commandArguments });
        assert.deepEqual(resolveNextStepQualityChecklistRoute({ ...base, command: '', commandArguments: null })?.commands, []);
        const repair = resolveNextStepQualityChecklistRoute({ ...base, ready: true, status: 'CONFIG_ERROR' });
        assert.equal(readNextStepCommandExecution(repair!.commands[0]), null);
        const actionRequired = resolveNextStepQualityChecklistRoute({ ...base, ready: true, status: 'ACTION_REQUIRED' });
        assert.deepEqual([actionRequired?.nextGate, actionRequired?.commands], ['implementation', []]);
    });

    it('a fresh run of rejected validation evidence carries the bound check; a commandless rejection stays a stop', () => {
        const rejection = 'Foreign or stale execution facts.';
        const hint = { command: 'node tests/app.test.cjs', cases: [{ source: 'tests/app.test.cjs', case_id: 'c1', selector: 'c1' }],
            reports: [] };
        const native = resolveDeclaredValidationDecisionRoute({ cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightPath: PREFLIGHT,
            readiness: { validationRejection: rejection, validationRecovery: { kind: 'native', hint, preflightPath: PREFLIGHT } } as never });
        assert.equal(native?.nextGate, 'project-validation-evidence');
        const hints = [hint, { command: 'mvn -f scala/pom.xml -Dtest=Check test',
            cases: [{ source: 'scala/Check.scala', case_id: 'Check', selector: 'Check' }], reports: [] }];
        const grouped = resolveDeclaredValidationDecisionRoute({ cliPrefix: 'garda', taskId: TASK_ID, preflightPath: PREFLIGHT,
            readiness: { validationRejection: rejection, validationRecovery: { kind: 'groups', hints, preflightPath: PREFLIGHT } } as never });
        const operation = readNextStepCommandExecution(grouped!.commands[0])?.operation;
        assert.ok(operation?.operation_id === 'run-intermediate-command');
        assert.deepEqual(operation.arguments.groups, hints.map(item => JSON.stringify({ command: item.command,
            selected_cases: item.cases, report_files: item.reports })));
        assert.equal(grouped!.commands[0].command.match(/ --group /gu)?.length, 2);
        const nativeOperation = readNextStepCommandExecution(native!.commands![0])?.operation;
        assert.deepEqual(nativeOperation, { operation_id: 'run-intermediate-command', arguments: {
            task_id: TASK_ID, recipe_id: null, command: hint.command, command_source: 'targeted-test', preflight_path: PREFLIGHT,
            selected_cases: [JSON.stringify(hint.cases[0])], report_files: [] } });
        assert.ok(native!.commands![0].command.includes(`--selected-case ${quoteCommandValue(JSON.stringify(hint.cases[0]))}`));
        const recipe = resolveDeclaredValidationDecisionRoute({ cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightPath: PREFLIGHT,
            readiness: { validationRejection: rejection, validationRecovery: { kind: 'recipe', recipeId: 'unit' } } as never });
        assert.deepEqual(readNextStepCommandExecution(recipe!.commands![0])?.operation?.arguments,
            { task_id: TASK_ID, recipe_id: 'unit', command: null, command_source: null, preflight_path: null,
                selected_cases: [], report_files: [] });
        const bare = resolveDeclaredValidationDecisionRoute({ cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightPath: PREFLIGHT,
            readiness: { validationRejection: rejection } as never });
        // Without structural facts no run is guessed: an explicit operator decision, never an unmarked stop.
        assert.deepEqual([bare?.nextGate, bare?.commands, bare?.decision], ['project-validation-evidence', [], 'operator']);
        assert.equal(selectTaskCompositeAction(navigatorResult(native!.commands!), 'advance', null).kind, 'execute');
    });

    it('task test selection is a typed agent stop that names the reuse of the selected run', () => {
        const route = resolveTestSelectionRoute({ testSelectionViolations: ['No selection.'], testSelectionCommand: 'select',
            testSelectionRequiresConfirmation: false, testSelectionReconfirmsPrevious: false });
        assert.deepEqual(readNextStepCommandExecution(route!.commands[0]), { boundary: 'agent', operation: null, rendered_command: 'select' });
        const action = selectTaskCompositeAction({ ...navigatorResult(route!.commands), next_gate: 'task-test-selection' }, 'advance', null);
        assert.deepEqual(action, { kind: 'stop', stop: 'agent', reason: TASK_TEST_SELECTION_STOP_REASON });
    });

    it('the runner executes each validation operation only under a mechanical descriptor', () => {
        const operations: NextStepCommandOperation[] = [
            { operation_id: 'bind-rule-pack-to-preflight', arguments: PREFLIGHT_GATE_ARGUMENTS },
            { operation_id: 'quality-checklist', arguments: { task_id: TASK_ID, preflight_path: PREFLIGHT, answers_path: 'a.json' } },
            { operation_id: 'compile-gate', arguments: PREFLIGHT_GATE_ARGUMENTS },
            { operation_id: 'task-test-validation', arguments: { task_id: TASK_ID, preflight_path: PREFLIGHT } },
            { operation_id: 'build-review-context', arguments: { ...PREFLIGHT_GATE_ARGUMENTS, review_type: 'code', depth: 2 } },
            { operation_id: 'record-review-routing', arguments: { task_id: TASK_ID, review_type: 'code', task_mode_path: null } },
            { operation_id: 'run-intermediate-command', arguments: { task_id: TASK_ID, recipe_id: 'unit', command: null,
                command_source: null, preflight_path: null, selected_cases: [], report_files: [] } }
        ];
        for (const operation of operations) {
            const mechanical = attachNextStepCommandExecution(buildCommand('m', `m ${operation.operation_id}`), 'mechanical', operation);
            assert.deepEqual(selectTaskCompositeAction(navigatorResult([mechanical]), 'advance', null),
                { kind: 'execute', gate: operation.operation_id, operation });
            for (const boundary of ['agent', 'operator'] as const) {
                const declared = attachNextStepCommandExecution(buildCommand('d', `d ${operation.operation_id}`), boundary, operation);
                assert.deepEqual(selectTaskCompositeAction(navigatorResult([declared]), 'advance', null).kind, 'stop', boundary);
            }
        }
    });
});
