import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { EXIT_GATE_FAILURE } from '../../../../src/cli/exit-codes';
import { withFilesystemLockAsync } from '../../../../src/gate-runtime/timeline/task-events-locking';
import { resolveReviewScratchRoot } from '../../../../src/gates/review/review-scratch-paths';
import { runTaskComposite } from '../../../../src/cli/commands/task-composite/task-composite-runner';
import {
    attachNextStepCommandExecution, type NextStepReviewerBookkeepingOperation
} from '../../../../src/gates/next-step/next-step-command-execution';
import type { TaskCompositeReviewerInputs } from '../../../../src/gates/next-step/next-step-composite-action';
import { resolveNextStep, type NextStepResult } from '../../../../src/gates/next-step/next-step';
import { selectNextStepRecommendedAction } from '../../../../src/gates/next-step/next-step-recommended-action';
import { splitCommandLine } from '../../../../src/core/command-line';
import { projectTaskContinuation } from '../../../../src/cli/commands/preprompt/preprompt-task-commands';
import { handleTaskComposite } from '../../../../src/cli/commands/task-composite/task-composite-command';
import {
    cli, createCompositeFixture, countEvents, PROVIDER_ARGS, readPreparedLaunch, runPrintedCommand, TASK_ID, writeTaskEdit
} from './task-composite-test-fixture';
import { buildFailedJsonReviewReport, buildNoFindingsJsonReviewReport } from './gates/review-result/gates-command-review-result-fixtures';
import type { TaskCompositeRunResult } from '../../../../src/cli/commands/task-composite/task-composite-runner';

const taskId = 'T-409-3';
const inputSha256 = 'a'.repeat(64);
const started: TaskCompositeReviewerInputs = {
    phase: 'started', reviewType: 'code', reviewerIdentity: 'agent:fixture',
    providerInvocationId: 'provider-launch-fixture', controllerInvocationId: null, attestationSource: 'test_provider_controller',
    launchInputMode: 'launch_artifact_path', launchInputSha256: inputSha256,
    launchInputArtifactPath: 'launch-input.json', reviewOutputPath: null, forkContext: false
};
const returned: TaskCompositeReviewerInputs = { ...started, phase: 'returned', reviewOutputPath: 'review.md' };

function reviewRoute(operationId: NextStepReviewerBookkeepingOperation['operation_id'], reviewType = 'code'): NextStepResult {
    const operation: NextStepReviewerBookkeepingOperation = { operation_id: operationId, arguments: {
        task_id: taskId, preflight_path: 'preflight.json', task_mode_path: null, review_type: reviewType,
        launch_artifact_path: 'launch.json', reviewer_identity: started.reviewerIdentity,
        provider_invocation_id: started.providerInvocationId, controller_invocation_id: null,
        launch_input_mode: started.launchInputMode, launch_input_sha256: inputSha256,
        launch_input_artifact_path: started.launchInputArtifactPath, review_output_path: returned.reviewOutputPath
    } };
    const boundary = operationId === 'prepare-reviewer-launch' ? 'mechanical' : 'agent';
    return { task_id: taskId, status: 'READY', next_gate: operationId,
        navigator_command: `garda next-step "${taskId}" --repo-root "."`,
        commands: [attachNextStepCommandExecution({ label: operationId, command: 'display only' }, boundary, operation)]
    } as NextStepResult;
}

async function advance(repoRoot: string, args: string[] = []): Promise<TaskCompositeRunResult> {
    const result = await cli(repoRoot, ['task', TASK_ID, 'advance', '--as-json', ...args]);
    const parsed = JSON.parse(result.text) as TaskCompositeRunResult;
    assert.equal(result.exitCode, parsed.outcome === 'FAILED' ? EXIT_GATE_FAILURE : 0, result.text);
    return parsed;
}

async function interruptCompletion(repoRoot: string, launchPath: string, args: string[]): Promise<string> {
    const lockPath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events', `.${TASK_ID}.lock`);
    const transition = await withFilesystemLockAsync(lockPath, {
        timeoutMs: 5_000, retryMs: 10, staleMs: 60_000, ownerLabel: 'composite-completion-test'
    }, async () => {
        const child = spawn(process.execPath, ['--input-type=commonjs', '-e',
            'require(process.argv[1]).runCliMainWithHandling(JSON.parse(process.argv[2]), process.argv[3])',
            require.resolve('../../../../src/cli/main'), JSON.stringify(['task', TASK_ID, 'advance', ...args]),
            path.resolve(__dirname, '../../../../..')
        ], { cwd: repoRoot, stdio: 'ignore' });
        const exited = once(child, 'exit');
        try {
            const deadline = Date.now() + 25_000;
            while (Date.now() < deadline && child.exitCode === null) {
                try {
                    const text = fs.readFileSync(launchPath, 'utf8');
                    if ((JSON.parse(text) as { attestation_state: string }).attestation_state === 'launched') return text;
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
                await delay(20);
            }
            throw new Error('Expected a persisted completion while timeline append is locked.');
        } finally {
            child.kill();
            await exited;
        }
    });
    return transition.result;
}

interface InterruptedReturn {
    repoRoot: string; launchPath: string; outputPath: string; resultArgs: string[];
    report: unknown; reportBytes: string; persisted: string; cacheDirectory: string;
}

/** Prepares the code review, starts it and interrupts its return after the completion artifact is persisted. */
async function persistInterruptedReturn(fixture: Awaited<ReturnType<typeof createCompositeFixture>>): Promise<InterruptedReturn> {
    const repoRoot = fixture.clone();
    const bundle = path.join(repoRoot, 'garda-agent-orchestrator');
    const apiSkill = path.join(bundle, 'live', 'skills', 'api-contract-review', 'SKILL.md');
    fs.mkdirSync(path.dirname(apiSkill), { recursive: true });
    fs.copyFileSync(path.join(bundle, 'template', 'skills', 'api-contract-review', 'SKILL.md'), apiSkill);
    const enabled = await cli(repoRoot, ['review-capabilities', 'enable', 'api']);
    assert.equal(enabled.exitCode, 0, enabled.text);
    const taskQueue = path.join(repoRoot, 'TASK.md');
    const queue = fs.readFileSync(taskQueue, 'utf8');
    fs.writeFileSync(taskQueue, queue.replace('Composite fixture.', 'Required reviews: code, api, test.'), 'utf8');
    const quality = await cli(repoRoot, ['workflow', 'set', '--optional-checks', 'off', '--task-tests', 'off',
        '--review-execution-policy', 'strict_sequential',
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
    assert.equal(quality.exitCode, 0, quality.text);
    const entry = await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS]);
    assert.equal(entry.exitCode, 0, entry.text);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    writeTaskEdit(repoRoot);
    await advance(repoRoot, ['--can-launch-subagents', 'yes']);
    await runPrintedCommand(repoRoot, 'load-rule-pack');

    const prepared = await advance(repoRoot);
    assert.deepEqual(prepared.completed.slice(-2).map(({ gate }) => gate),
        ['record-review-routing', 'prepare-reviewer-launch'], 'routing derives the planned identity mechanically');
    assert.equal(prepared.next?.next_gate, 'record-reviewer-delegation-started');
    assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 0);
    const { inputPath, outputPath, launchPath, contextPath, inputSha256 } = readPreparedLaunch(repoRoot, prepared.next);
    const launchHash = inputSha256.toUpperCase();
    const alternateSpelling = (value: string) => process.platform === 'win32'
        ? value.replace(/^[a-z]:/iu, (drive) => drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase())
        : value;
    const shared = [
        '--review-type', 'code', '--reviewer-identity', 'agent:composite-fixture',
        '--provider-invocation-id', 'composite-fixture-launch', '--attestation-source', 'test_provider_controller',
        '--launch-input-mode', 'launch_artifact_path', '--launch-input-artifact-path', alternateSpelling(inputPath),
        '--launch-input-sha256', launchHash, '--fork-context', 'false'
    ];
    const wrongInput = [...shared];
    wrongInput[wrongInput.indexOf('--launch-input-artifact-path') + 1] = path.join(path.dirname(inputPath), 'different.json');
    const rejectedStart = await advance(repoRoot, ['--reviewer-phase', 'started', ...wrongInput]);
    assert.match(rejectedStart.failed?.error || '', /input or output path does not match/u);
    assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 0);
    const start = await cli(repoRoot, ['task', TASK_ID, 'advance', '--reviewer-phase', 'started', ...shared]);
    assert.equal(start.exitCode, 0, start.text);
    assert.match(start.text, /1\. record-reviewer-delegation-started: PASS/u);
    assert.match(start.text, /RecordReviewerLaunchFailedCommand: .*gate record-reviewer-launch-failed/u);
    assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 1);
    const substituted = await advance(repoRoot, [
        '--reviewer-phase', 'returned', '--review-output-path', path.join(path.dirname(outputPath), 'different.md'), ...shared
    ]);
    assert.match(substituted.failed?.error || '', /output path does not match/u);
    const resultArgs = ['--reviewer-phase', 'returned', '--review-output-path', alternateSpelling(outputPath), ...shared];
    const missing = await advance(repoRoot, resultArgs);
    assert.match(missing.failed?.error || '', /requires the report returned/u);

    const report = buildNoFindingsJsonReviewReport(contextPath, TASK_ID);
    const reportBytes = JSON.stringify(report);
    const startedArtifact = fs.readFileSync(launchPath, 'utf8');
    const { delegation_started_at_utc: delegationStartedAt, launch_prepared_at_utc: launchPreparedAt } = JSON.parse(startedArtifact) as {
        delegation_started_at_utc: string;
        launch_prepared_at_utc: string;
    };
    const cacheDirectory = path.join(resolveReviewScratchRoot(repoRoot), '..', '.reviewer-output-cache', TASK_ID);
    fs.writeFileSync(outputPath, reportBytes, 'utf8');
    // The returned report is anchored on this attempt's launch preparation, not on the recorded delegation start.
    const staleMtimeSeconds = (Date.parse(launchPreparedAt) - 0.25) / 1000;
    fs.utimesSync(outputPath, staleMtimeSeconds, staleMtimeSeconds);
    assert.ok(fs.statSync(outputPath).mtimeMs < Date.parse(launchPreparedAt));
    const stale = await advance(repoRoot, resultArgs);
    assert.match(stale.failed?.error || '', /requires the report returned/u);
    assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
    assert.equal(fs.readFileSync(launchPath, 'utf8'), startedArtifact);
    assert.equal(fs.existsSync(cacheDirectory), false);

    fs.writeFileSync(outputPath, reportBytes, 'utf8');
    const contextBytes = fs.readFileSync(contextPath);
    fs.appendFileSync(contextPath, '\n');
    const staleContext = await advance(repoRoot, resultArgs);
    assert.equal(staleContext.completed.length, 0);
    assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
    assert.equal(fs.readFileSync(launchPath, 'utf8'), startedArtifact);
    assert.equal(fs.existsSync(cacheDirectory), false);
    fs.writeFileSync(contextPath, contextBytes);
    // Garda distrusts a delegated review whose launch completes less than 10 s after delegation start
    // (MIN_DELEGATED_WORK_WINDOW_MS in review-timing-trust.ts). A fast host reaches this point sooner,
    // so wait out a real reviewer work window instead of depending on host speed.
    await delay(Math.max(0, Date.parse(delegationStartedAt) + 10_500 - Date.now()));
    const persisted = await interruptCompletion(repoRoot, launchPath, resultArgs);
    return { repoRoot, launchPath, outputPath, resultArgs, report, reportBytes, persisted, cacheDirectory };
}

async function prepareCodeReview(repoRoot: string) {
    const quality = await cli(repoRoot, ['workflow', 'set', '--optional-checks', 'off', '--task-tests', 'off',
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
    assert.equal(quality.exitCode, 0, quality.text);
    const entry = await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS]);
    assert.equal(entry.exitCode, 0, entry.text);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    writeTaskEdit(repoRoot);
    await advance(repoRoot, ['--can-launch-subagents', 'yes']);
    await runPrintedCommand(repoRoot, 'load-rule-pack');
    const launch = readPreparedLaunch(repoRoot, (await advance(repoRoot)).next);
    const shared = ['--review-type', 'code', '--reviewer-identity', 'agent:one-command-fixture',
        '--provider-invocation-id', 'one-command-launch', '--attestation-source', 'test_provider_controller',
        '--launch-input-mode', 'launch_artifact_path', '--launch-input-artifact-path', launch.inputPath,
        '--launch-input-sha256', launch.inputSha256, '--fork-context', 'false'];
    return { launch, shared };
}

describe('composite reviewer boundaries', () => {
    it('recovers damaged early submission without recording a start or accepting a changed report', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const { launch, shared } = await prepareCodeReview(repoRoot);
            const input = JSON.parse(fs.readFileSync(launch.inputPath, 'utf8'));
            const report = JSON.stringify(buildNoFindingsJsonReviewReport(launch.contextPath, TASK_ID));
            const submitted = spawnSync(process.execPath, [require.resolve('../../../../src/cli/main'),
                'gate', 'record-review-result', '--task-id', TASK_ID, '--review-type', 'code', '--submit-attempt',
                input.reviewer_launch_attempt_id, '--review-output-stdin', '--repo-root', '.'], { cwd: repoRoot, input: report, encoding: 'utf8' });
            assert.match(submitted.stdout, /AWAITING_START/u, submitted.stderr);
            fs.appendFileSync(launch.outputPath, ' ');
            const start = await cli(repoRoot, ['gate', 'record-reviewer-delegation-started', '--task-id', TASK_ID,
                '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-launch-artifact-path', launch.launchPath, ...shared]);
            assert.notEqual(start.exitCode, 0);
            assert.match(start.text, /Submitted review output changed/u);
            const next = () => resolveNextStep({ repoRoot, taskId: TASK_ID });
            const changed = next();
            assert.equal(changed.next_gate, 'restart-review-cycle', changed.reason);
            assert.match(changed.commands[0].command, /--review-evidence-only/u);
            assert.equal(changed.commands[0].reviewer_launch, undefined);
            fs.unlinkSync(launch.outputPath);
            assert.match(next().commands[0].command, /--review-evidence-only/u);
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 0);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 0);
            const builds = countEvents(repoRoot, 'COMPILE_GATE_PASSED');
            await runPrintedCommand(repoRoot, 'restart-review-cycle');
            assert.equal(countEvents(repoRoot, 'COMPILE_GATE_PASSED'), builds);
            assert.notEqual(next().next_gate, 'restart-review-cycle');
        } finally { fixture.dispose(); }
    });

    it('receives the blocking reviewer before its id, then records exactly its submitted bytes on start', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const { launch, shared } = await prepareCodeReview(repoRoot);
            const input = JSON.parse(fs.readFileSync(launch.inputPath, 'utf8'));
            const send = (json: string) => spawnSync(process.execPath, [require.resolve('../../../../src/cli/main'),
                'gate', 'record-review-result', '--task-id', TASK_ID, '--review-type', 'code', '--submit-attempt',
                input.reviewer_launch_attempt_id, '--review-output-stdin', '--repo-root', '.'], { cwd: repoRoot, input: json, encoding: 'utf8' });
            const invalid = send('{}');
            assert.notEqual(invalid.status, 0);
            assert.match(invalid.stderr + invalid.stdout, /schema|task_id|coverage|review_type|validation_notes/iu);
            assert.equal(fs.existsSync(launch.outputPath), false);
            const report = JSON.stringify(buildNoFindingsJsonReviewReport(launch.contextPath, TASK_ID));
            const accepted = send(report);
            assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
            assert.match(accepted.stdout, /REVIEW_SUBMITTED .* AWAITING_START/u);
            assert.equal(send(report).status, 0);
            assert.notEqual(send(report + ' ').status, 0);
            assert.equal(fs.readFileSync(launch.outputPath, 'utf8'), report);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 0);
            const next = resolveNextStep({ repoRoot, taskId: TASK_ID });
            assert.equal(next.next_gate, 'record-reviewer-delegation-started');
            assert.equal(next.commands[0].reviewer_launch, undefined);
            assert.match(next.commands[0].command, /record-reviewer-delegation-started/u);
            assert.match(next.commands.at(-1)!.command, /--review-evidence-only/u);
            await delay(10_500);
            const start = await advance(repoRoot, ['--reviewer-phase', 'started', ...shared]);
            assert.ok(!start.failed, JSON.stringify(start.failed));
            for (const event of ['REVIEWER_DELEGATION_STARTED', 'REVIEWER_LAUNCH_COMPLETED', 'REVIEWER_INVOCATION_ATTESTED', 'REVIEW_RECORDED']) {
                assert.equal(countEvents(repoRoot, event), 1, event);
            }
        } finally { fixture.dispose(); }
    });

    it('accepts direct reviewer submission only for the open attempt and retries validation without a launcher relay', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const { launch, shared } = await prepareCodeReview(repoRoot);
            const input = JSON.parse(fs.readFileSync(launch.inputPath, 'utf8'));
            const printed = input.copy_paste_reviewer_launch_prompt.split('\n').find((line: string) => line.includes('gate record-review-result --submit-attempt'));
            assert.ok(printed?.includes(input.reviewer_launch_attempt_id), printed);
            assert.ok(input.copy_paste_reviewer_launch_prompt.includes('$OutputEncoding = [System.Text.UTF8Encoding]::new($false)'));
            const args = splitCommandLine(printed);
            const submit = args.slice(args.indexOf('gate'));
            const pending = spawnSync(process.execPath, [require.resolve('../../../../src/cli/main'), ...submit], {
                cwd: repoRoot, input: '', encoding: 'utf8'
            });
            assert.match(pending.stderr + pending.stdout, /REVIEW_SUBMISSION_UNAVAILABLE/u);
            const start = await advance(repoRoot, ['--reviewer-phase', 'started', ...shared]);
            assert.ok(!start.failed, JSON.stringify(start.failed));
            const stale = submit.map(arg => arg === input.reviewer_launch_attempt_id ? 'stale-attempt' : arg);
            assert.match((await cli(repoRoot, stale)).text, /no longer current/u);
            await delay(10_500);
            // Run the CLI under test, without the launcher delegating to an older installed fixture bundle.
            const send = (json: string) => spawnSync(process.execPath, [require.resolve('../../../../src/cli/main'), ...submit], {
                cwd: repoRoot, input: json, encoding: 'utf8'
            });
            const rejected = send('{}');
            assert.ifError(rejected.error);
            assert.notEqual(rejected.status, 0);
            assert.match(rejected.stderr + rejected.stdout, /schema|task_id|coverage|review_type|validation_notes/iu);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 0);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
            assert.equal(fs.existsSync(launch.outputPath), false);
            // A valid report with findings is accepted even though the implementation needs changes.
            const report = buildFailedJsonReviewReport(launch.contextPath, TASK_ID, 'code');
            const accepted = send(JSON.stringify(report));
            assert.ifError(accepted.error);
            assert.equal(accepted.status, 0, accepted.stderr + accepted.stdout);
            assert.ok(accepted.stdout.includes(`REVIEW_SUBMITTED ${TASK_ID} code ${input.reviewer_launch_attempt_id}`));
            const saved = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews', `${TASK_ID}-code-review-output.md`);
            assert.deepEqual(JSON.parse(fs.readFileSync(saved, 'utf8')), report);
            const duplicate = await cli(repoRoot, submit);
            assert.notEqual(duplicate.exitCode, 0);
            assert.match(duplicate.text, /REVIEW_SUBMISSION_CHECK_RECEIPT/u);
            for (const event of ['REVIEWER_LAUNCH_COMPLETED', 'REVIEWER_INVOCATION_ATTESTED', 'REVIEW_RECORDED']) {
                assert.equal(countEvents(repoRoot, event), 1, event);
            }
        } finally { fixture.dispose(); }
    });

    it('prints one working command to record the returned review after the launch is completed', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const { launch, shared } = await prepareCodeReview(repoRoot);
            const start = await advance(repoRoot, ['--reviewer-phase', 'started', ...shared]);
            assert.ok(!start.failed, JSON.stringify(start.failed));
            fs.writeFileSync(launch.outputPath, JSON.stringify(buildNoFindingsJsonReviewReport(launch.contextPath, TASK_ID)), 'utf8');
            await delay(10_500);

            const completed = await cli(repoRoot, ['gate', 'complete-reviewer-launch', '--task-id', TASK_ID, ...shared,
                '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-launch-artifact-path', launch.launchPath,
                '--record-invocation', '--repo-root', '.']);
            assert.equal(completed.exitCode, 0, completed.text);
            const printed = /^RecordReviewResultCommand: (.+)$/mu.exec(completed.text)?.[1] ?? '';
            assert.match(printed, / advance --reviewer-phase returned /u);
            assert.ok(completed.text.includes(`  Command: ${printed}`), completed.text);
            assert.doesNotMatch(completed.text, /gate record-review-result|RecordInvocationCommand:/u);

            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.equal(next.next_gate, 'record-review-result', next.reason);
            const stated = selectNextStepRecommendedAction(next);
            assert.equal(stated?.kind, 'reviewer-returned');
            assert.equal(projectTaskContinuation(next).action?.command, stated?.command);

            const argv = splitCommandLine(printed);
            const recorded = await cli(repoRoot, argv.slice(argv.indexOf('task')));
            assert.equal(recorded.exitCode, 0, recorded.text);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 1);
        } finally {
            fixture.dispose();
        }
    });

    it('prepares, starts and returns independent parallel reviews through the task composite', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const bundle = path.join(repoRoot, 'garda-agent-orchestrator');
            fs.cpSync(path.join(bundle, 'template/skills/security-review'), path.join(bundle, 'live/skills/security-review'),
                { recursive: true });
            const queue = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8')
                .replace('Composite fixture.', 'Required reviews: code, security, test.'), 'utf8');
            const policy = await cli(repoRoot, ['workflow', 'set', '--optional-checks', 'off', '--task-tests', 'off',
                '--review-execution-policy', 'parallel_all',
                '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
            assert.equal(policy.exitCode, 0, policy.text);
            const entry = await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS]);
            assert.equal(entry.exitCode, 0, entry.text);
            await runPrintedCommand(repoRoot, 'load-rule-pack');
            writeTaskEdit(repoRoot);
            await advance(repoRoot, ['--can-launch-subagents', 'yes']);
            await runPrintedCommand(repoRoot, 'load-rule-pack');

            const attempts = new Map<string, { args: string[]; output: string; context: string }>();
            for (const reviewType of ['code', 'security', 'test']) {
                const preparation = await advance(repoRoot);
                assert.equal(preparation.next?.next_gate, 'record-reviewer-delegation-started');
                const launch = readPreparedLaunch(repoRoot, preparation.next);
                if (reviewType === 'security') {
                    assert.ok(preparation.completed.some(({ gate }) => gate === 'build-scoped-diff'));
                    const metadata = JSON.parse(fs.readFileSync(path.join(bundle, 'runtime/reviews',
                        `${TASK_ID}-security-scoped.json`), 'utf8'));
                    assert.equal(metadata.fallback_to_full_diff, true, 'the scoped diff works with zero matching files');
                }
                const args = ['--review-type', reviewType, '--reviewer-identity', `agent:parallel-${reviewType}`,
                    '--provider-invocation-id', `parallel-${reviewType}-invocation`, '--attestation-source', 'test_provider_controller',
                    '--launch-input-mode', 'launch_artifact_path',
                    '--launch-input-artifact-path', launch.inputPath,
                    '--launch-input-sha256', launch.inputSha256, '--fork-context', 'false'];
                if (reviewType === 'security') {
                    const mismatched = [...args];
                    mismatched[mismatched.indexOf('--launch-input-sha256') + 1] = 'a'.repeat(64);
                    const refused = await advance(repoRoot, ['--reviewer-phase', 'started', ...mismatched]);
                    assert.equal(refused.counters.subgates_attempted, 0);
                }
                const launched = await advance(repoRoot, ['--reviewer-phase', 'started', ...args]);
                assert.deepEqual(launched.completed.map(({ gate }) => gate), ['record-reviewer-delegation-started']);
                attempts.set(reviewType, { args, output: launch.outputPath,
                    context: launch.contextPath });
            }
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 3);
            await delay(10_500);

            const publish = (reviewType: string, failed = false) => {
                const attempt = attempts.get(reviewType)!;
                const buildReport = failed ? buildFailedJsonReviewReport : buildNoFindingsJsonReviewReport;
                fs.writeFileSync(attempt.output, `${JSON.stringify(buildReport(attempt.context, TASK_ID, reviewType), null, 2)}\n`);
            };
            const record = async (reviewType: string, piped = false) => {
                const attempt = attempts.get(reviewType)!;
                const recorded = await advance(repoRoot, ['--reviewer-phase', 'returned',
                    ...(piped ? ['--review-output-stdin'] : []),
                    '--review-output-path', attempt.output, ...attempt.args]);
                assert.deepEqual(recorded.completed.map(({ gate }) => gate), [
                    'complete-reviewer-launch', 'record-review-invocation', 'record-review-result'
                ], JSON.stringify(recorded.next));
            };
            publish('code', true);
            publish('test');
            assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).review.next_review_type, 'code');
            await record('test');
            await record('code');
            const security = attempts.get('security')!;
            assert.equal(fs.existsSync(security.output), false);
            const noReply = await advance(repoRoot, ['--reviewer-phase', 'returned',
                '--review-output-path', security.output, ...security.args]);
            assert.equal(noReply.counters.subgates_attempted, 0);
            assert.equal(noReply.next?.next_gate, 'implementation');
            const handlers = require('../../../../src/cli/commands/gate-review-handlers') as { readReviewOutputFromStdin: () => Promise<string> };
            const original = handlers.readReviewOutputFromStdin;
            let reads = 0;
            handlers.readReviewOutputFromStdin = async () => {
                reads++;
                return JSON.stringify(buildNoFindingsJsonReviewReport(security.context, TASK_ID, 'security'));
            };
            try {
                const foreign = security.args.slice();
                foreign[foreign.indexOf('--provider-invocation-id') + 1] = 'unrelated-invocation';
                const refused = await advance(repoRoot, ['--reviewer-phase', 'returned', '--review-output-stdin',
                    '--review-output-path', security.output, ...foreign]);
                assert.equal(refused.counters.subgates_attempted, 0);
                assert.equal(reads, 0);
                await record('security', true);
            }
            finally { handlers.readReviewOutputFromStdin = original; }
            assert.equal(reads, 1);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 3);
            assert.equal(resolveNextStep({ taskId: TASK_ID, repoRoot }).next_gate, 'implementation');
        } finally {
            fixture.dispose();
        }
    });

    it('runs code first, then starts every specialist lane in parallel, then test under the default policy', async () => {
        const fixture = await createCompositeFixture();
        try {
            const repoRoot = fixture.clone();
            const bundle = path.join(repoRoot, 'garda-agent-orchestrator');
            for (const skill of ['db-review', 'security-review', 'refactor-review']) {
                fs.cpSync(path.join(bundle, 'template/skills', skill), path.join(bundle, 'live/skills', skill), { recursive: true });
            }
            const queue = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8')
                .replace('Composite fixture.', 'Required reviews: code, db, security, refactor, test.'), 'utf8');
            const workflowConfig = JSON.parse(fs.readFileSync(path.join(bundle, 'live/config/workflow-config.json'), 'utf8'));
            assert.equal(workflowConfig.review_execution_policy.mode, 'code_first_optional');
            const policy = await cli(repoRoot, ['workflow', 'set', '--optional-checks', 'off', '--task-tests', 'off',
                '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
            assert.equal(policy.exitCode, 0, policy.text);
            const entry = await cli(repoRoot, ['task', TASK_ID, 'start', ...PROVIDER_ARGS]);
            assert.equal(entry.exitCode, 0, entry.text);
            await runPrintedCommand(repoRoot, 'load-rule-pack');
            writeTaskEdit(repoRoot);
            await advance(repoRoot, ['--can-launch-subagents', 'yes']);
            await runPrintedCommand(repoRoot, 'load-rule-pack');

            const attempts = new Map<string, { args: string[]; output: string; context: string; startedAt: number }>();
            const prepareAndStart = async (reviewType: string) => {
                const preparation = await advance(repoRoot);
                assert.equal(preparation.next?.next_gate, 'record-reviewer-delegation-started', JSON.stringify(preparation.next));
                const launch = readPreparedLaunch(repoRoot, preparation.next);
                const args = ['--review-type', reviewType, '--reviewer-identity', `agent:batch-${reviewType}`,
                    '--provider-invocation-id', `batch-${reviewType}-invocation`, '--attestation-source', 'test_provider_controller',
                    '--launch-input-mode', 'launch_artifact_path',
                    '--launch-input-artifact-path', launch.inputPath,
                    '--launch-input-sha256', launch.inputSha256, '--fork-context', 'false'];
                const launched = await advance(repoRoot, ['--reviewer-phase', 'started', ...args]);
                assert.deepEqual(launched.completed.map(({ gate }) => gate), ['record-reviewer-delegation-started'],
                    JSON.stringify(launched.next));
                attempts.set(reviewType, { args, output: launch.outputPath,
                    context: launch.contextPath, startedAt: Date.now() });
            };
            const returnReport = async (reviewType: string) => {
                const attempt = attempts.get(reviewType)!;
                await delay(Math.max(0, attempt.startedAt + 10_500 - Date.now()));
                fs.writeFileSync(attempt.output,
                    `${JSON.stringify(buildNoFindingsJsonReviewReport(attempt.context, TASK_ID, reviewType), null, 2)}\n`);
                const recorded = await advance(repoRoot, ['--reviewer-phase', 'returned',
                    '--review-output-path', attempt.output, ...attempt.args]);
                assert.deepEqual(recorded.completed.map(({ gate }) => gate), [
                    'complete-reviewer-launch', 'record-review-invocation', 'record-review-result'
                ], JSON.stringify(recorded.next));
            };
            const review = () => resolveNextStep({ taskId: TASK_ID, repoRoot }).review;

            // Batch 1: code runs alone; every specialist lane and test wait for its PASS.
            assert.equal(review().review_execution_policy_mode, 'code_first_optional');
            assert.deepEqual(review().launchable_review_types, ['code']);
            await prepareAndStart('code');
            assert.deepEqual(review().blocked_review_lanes.map(lane => [lane.review_type, lane.blocked_by]), [
                ['db', ['code']], ['security', ['code']], ['refactor', ['code']], ['test', ['code', 'db', 'security', 'refactor']]
            ]);
            await returnReport('code');

            // Batch 2: each specialist start is recorded while the others are still running and none has returned.
            assert.deepEqual(review().launchable_review_types, ['db', 'security', 'refactor']);
            for (const reviewType of ['db', 'security', 'refactor']) await prepareAndStart(reviewType);
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 4);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 1);

            // A returned batch-2 report is recorded before the remaining batch-2 lanes return; test stays blocked.
            await returnReport('refactor');
            assert.deepEqual(review().blocked_review_lanes.map(lane => [lane.review_type, lane.blocked_by]), [
                ['test', ['db', 'security']]
            ]);
            await returnReport('db');
            assert.deepEqual(review().blocked_review_lanes.map(lane => [lane.review_type, lane.blocked_by]), [
                ['test', ['security']]
            ]);
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 4);
            await returnReport('security');
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 4);

            // Batch 3: test is launchable only now.
            assert.deepEqual(review().launchable_review_types, ['test']);
            assert.deepEqual(review().blocked_review_lanes, []);
            await prepareAndStart('test');
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 5);
        } finally {
            fixture.dispose();
        }
    });

    it('does not complete a reviewer merely because launch metadata has been prepared', async () => {
        const result = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: returned,
            resolve: () => reviewRoute('record-reviewer-delegation-started'),
            execute: async () => assert.fail('Prepared metadata is not evidence of a launch.')
        });
        assert.equal(result.counters.subgates_attempted, 0);
    });

    it('stops after prepare and after start even when the next resolution offers more work', async () => {
        for (const phase of ['prepare-reviewer-launch', 'record-reviewer-delegation-started'] as const) {
            const routes = [reviewRoute(phase), reviewRoute('complete-reviewer-launch')];
            const result = await runTaskComposite({
                taskId, repoRoot: '.', mode: 'advance', entryInputs: null,
                reviewerInputs: phase === 'record-reviewer-delegation-started' ? started : null,
                resolve: () => routes.shift()!,
                execute: async () => ({ passed: true, outputLines: [] })
            });
            assert.deepEqual(result.completed.map(({ gate }) => gate), [phase]);
            assert.equal(result.counters.navigator_resolutions, 2);
        }
    });

    it('stops before running unbound review output or a substituted launch input', async () => {
        const substituted = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null,
            reviewerInputs: { ...started, launchInputSha256: 'b'.repeat(64) },
            resolve: () => reviewRoute('record-reviewer-delegation-started'),
            execute: async () => assert.fail('A substituted input digest must stop before dispatch.')
        });
        assert.equal(substituted.counters.subgates_attempted, 0);
        const staleRoute = reviewRoute('record-reviewer-delegation-started');
        staleRoute.commands[0].command = 'stale navigation';
        const stale = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: started,
            resolve: () => staleRoute,
            execute: async () => assert.fail('Stale routes must lose their execution binding.')
        });
        assert.equal(stale.counters.subgates_attempted, 0);
    });

    it('requires a real invocation id before reading or changing task state', async () => {
        await assert.rejects(handleTaskComposite(taskId, 'advance', [
            '--reviewer-phase', 'started', '--review-type', 'code', '--reviewer-identity', 'agent:fixture',
            '--attestation-source', 'test_provider_controller', '--fork-context', 'false',
            '--launch-input-mode', 'copy_paste_prompt', '--launch-input-sha256', inputSha256
        ]), /exactly one provider or controller invocation id/u);
    });

    it('requires a review output path when the reviewer phase is returned', async () => {
        await assert.rejects(handleTaskComposite(taskId, 'advance', [
            '--reviewer-phase', 'returned', '--review-type', 'code', '--reviewer-identity', 'agent:fixture',
            '--provider-invocation-id', 'provider-launch-fixture', '--attestation-source', 'test_provider_controller',
            '--fork-context', 'false', '--launch-input-mode', 'copy_paste_prompt', '--launch-input-sha256', inputSha256
        ]), /--reviewer-phase returned requires --review-output-path/u);
    });

    it('re-resolves completion, invocation and result in order and stops before another lane', async () => {
        const routes = [
            reviewRoute('complete-reviewer-launch'), reviewRoute('record-review-invocation'),
            reviewRoute('record-review-result'), reviewRoute('prepare-reviewer-launch', 'test')
        ];
        const result = await runTaskComposite({
            taskId, repoRoot: '.', mode: 'advance', entryInputs: null, reviewerInputs: returned,
            resolve: () => routes.shift()!,
            execute: async () => ({ passed: true, outputLines: [] })
        });
        assert.deepEqual(result.completed.map(({ gate }) => gate), [
            'complete-reviewer-launch', 'record-review-invocation', 'record-review-result'
        ]);
        assert.equal(result.next?.next_gate, 'prepare-reviewer-launch');
    });

    it('records one native receipt after recovering the composite return without rewriting the attempt', async () => {
        const fixture = await createCompositeFixture();
        try {
            const { repoRoot, launchPath, outputPath, resultArgs, report, reportBytes, persisted, cacheDirectory } = await persistInterruptedReturn(fixture);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
            const { review_output_sha256: outputDigest } = JSON.parse(persisted) as { review_output_sha256: string };
            assert.match(outputDigest, /^[a-f0-9]{64}$/u);
            fs.unlinkSync(path.join(cacheDirectory, outputDigest));

            fs.unlinkSync(outputPath);
            const fallback = await advance(repoRoot);
            assert.equal(fallback.completed.length, 0);
            assert.match(fallback.next?.commands[0]?.command || '', /gate complete-reviewer-launch .*--recover-publication-sha256/u);
            assert.equal(fallback.next?.stated_action, undefined);
            const missingRecovery = await advance(repoRoot, resultArgs);
            assert.equal(missingRecovery.failed?.gate, 'complete-reviewer-launch');
            assert.match(missingRecovery.failed?.error || '', /recovery requires the report bound to the persisted completion/u);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
            assert.equal(fs.readFileSync(launchPath, 'utf8'), persisted);

            fs.writeFileSync(outputPath, `${reportBytes}\n`, 'utf8');
            const changedRecovery = await advance(repoRoot, resultArgs);
            assert.equal(changedRecovery.failed?.gate, 'complete-reviewer-launch');
            assert.match(changedRecovery.failed?.error || '', /recovery requires the report bound to the persisted completion/u);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
            assert.equal(fs.readFileSync(launchPath, 'utf8'), persisted);

            fs.writeFileSync(outputPath, reportBytes, 'utf8');
            const recorded = await advance(repoRoot, resultArgs);
            // The stated recovery command records the invocation inside the completion, so agent-supplied inputs
            // send the same argv and no separate invocation step remains.
            assert.deepEqual(recorded.completed.map(({ gate }) => gate), [
                'complete-reviewer-launch', 'record-review-result'
            ]);
            assert.equal(countEvents(repoRoot, 'REVIEWER_INVOCATION_ATTESTED'), 1);
            assert.equal(fs.readFileSync(launchPath, 'utf8'), persisted);
            const acceptedOutputPath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews',
                `${TASK_ID}-code-review-output.md`);
            assert.deepEqual(JSON.parse(fs.readFileSync(acceptedOutputPath, 'utf8')), report);
            assert.equal((await advance(repoRoot, resultArgs)).completed.length, 0);
            assert.equal(countEvents(repoRoot, 'REVIEWER_DELEGATION_STARTED'), 1);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 1);
            assert.equal(countEvents(repoRoot, 'REVIEW_RECORDED'), 1);
            const next = resolveNextStep({ taskId: TASK_ID, repoRoot });
            assert.deepEqual(next.review.launchable_review_types, ['api']);
            assert.deepEqual(next.review.blocked_review_lanes.find(lane => lane.review_type === 'test')?.blocked_by, ['api']);
            assert.equal(next.review.next_review_type, 'api');
        } finally {
            fixture.dispose();
        }
    });

    it('recovers the persisted return without inputs and attests the invocation in the same step', async () => {
        const fixture = await createCompositeFixture();
        try {
            const { repoRoot, launchPath, persisted } = await persistInterruptedReturn(fixture);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 0);
            assert.equal(countEvents(repoRoot, 'REVIEWER_INVOCATION_ATTESTED'), 0);
            const recovered = await advance(repoRoot);
            assert.equal(recovered.completed[0]?.gate, 'complete-reviewer-launch');
            assert.equal(recovered.completed.some(({ gate }) => gate === 'record-review-invocation'), false);
            assert.equal(countEvents(repoRoot, 'REVIEWER_LAUNCH_COMPLETED'), 1);
            assert.equal(countEvents(repoRoot, 'REVIEWER_INVOCATION_ATTESTED'), 1);
            assert.equal(fs.readFileSync(launchPath, 'utf8'), persisted);
        } finally {
            fixture.dispose();
        }
    });
});
