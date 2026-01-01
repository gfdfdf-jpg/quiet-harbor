import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    readTimedOutIntermediateAttempt,
    readIntermediateAttempt,
    resolveTimedOutIntermediateRoute,
    type TimedOutIntermediateAttempt
} from '../../../../src/gates/next-step/next-step-intermediate-timeout';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { quoteCommandValue } from '../../../../src/gates/next-step/next-step-command-formatters';
import {
    ALL_REVIEW_FLAGS,
    TASK_ID,
    appendEvent,
    fileSha256,
    makeTempRepo,
    normalizeForTimeline,
    reviewsRoot,
    seedStartedTask,
    writeJson,
    writePreflight
} from './next-step-full-suite-fixtures';

const SLOW_COMMAND = 'node scripts/node-foundation/build-scripts.cjs test.js tests/node/slow-suite.test.ts';
const PREFLIGHT = `garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json`;
const offeredCommand = `node bin/garda.js gate run-intermediate-command --task-id "${TASK_ID}" --command-source targeted-test `
    + `--command ${quoteCommandValue(SLOW_COMMAND)} --preflight-path "${PREFLIGHT}" --repo-root "."`;
const timedOut: TimedOutIntermediateAttempt = { command: SLOW_COMMAND, commandSource: 'targeted-test', durationMs: 120_743, suggestedTimeoutMs: 300_000 };

function route(commands: string[], nextGate = 'run-intermediate-command') {
    return { status: 'BLOCKED' as const, nextGate, title: 'Run current validation.', reason: 'Validation is pending.',
        commands: commands.map(command => ({ label: 'Execute current project check', command })) };
}

let tempRoots: string[] = [];
afterEach(() => {
    for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
    tempRoots = [];
});

function recordAttempt(repoRoot: string, record: Record<string, unknown>, outcome: string): void {
    const preflightPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-preflight.json`);
    const artifactPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-intermediate-command-targeted-test-slow.json`);
    writeJson(artifactPath, { schema_version: 1, task_id: TASK_ID, command_source: 'targeted-test', command: SLOW_COMMAND,
        cancelled: false, output_truncated: false, ...record });
    appendEvent(repoRoot, TASK_ID, 'INTERMEDIATE_COMMAND_RUN', outcome, {
        command_source: 'targeted-test', command: SLOW_COMMAND,
        artifact_path: normalizeForTimeline(artifactPath), artifact_sha256: fileSha256(artifactPath),
        preflight_path: normalizeForTimeline(preflightPath), preflight_sha256: fileSha256(preflightPath),
        exit_code: record.exit_code, duration_ms: record.duration_ms
    });
}

describe('gates/next-step intermediate command timeout', () => {
    it('does not re-offer a timed-out check unchanged: operator-confirmed longer limit or --selected-case split', () => {
        const result = resolveTimedOutIntermediateRoute({ route: route([offeredCommand]), readAttempt: () => timedOut,
            cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightCommandPath: PREFLIGHT });

        assert.equal(result.nextGate, 'run-intermediate-command');
        assert.equal(result.commands.length, 1);
        assert.notEqual(result.commands[0].command, offeredCommand);
        assert.ok(result.commands[0].command.endsWith(' --timeout-ms 300000 --repo-root "."'), result.commands[0].command);
        assert.ok(result.commands[0].command.startsWith(offeredCommand.replace(/ --repo-root "\."$/u, '')));
        assert.equal(readNextStepCommandExecution(result.commands[0])?.boundary, 'operator');
        assert.match(result.reason, /timed out after 121 s/u);
        assert.match(result.reason, /--selected-case/u);
    });

    it('keeps other routes, other commands and explicit limits unchanged', () => {
        const options = { readAttempt: () => timedOut, cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightCommandPath: PREFLIGHT };
        const other = route([offeredCommand.replace('slow-suite', 'other-suite')]);
        assert.equal(resolveTimedOutIntermediateRoute({ ...options, route: other }), other);
        const explicit = route([offeredCommand.replace(' --repo-root', ' --timeout-ms 600000 --repo-root')]);
        assert.equal(resolveTimedOutIntermediateRoute({ ...options, route: explicit }), explicit);
        const compile = route(['node bin/garda.js gate compile-gate --task-id "T"'], 'compile-gate');
        assert.equal(resolveTimedOutIntermediateRoute({ ...options, route: compile }), compile);
        const noAttempt = route([offeredCommand]);
        assert.equal(resolveTimedOutIntermediateRoute({ ...options, readAttempt: () => null, route: noAttempt }), noAttempt);
    });

    it('reruns a printed longer limit and asks the operator only when that limit ran out too', () => {
        const printed = offeredCommand.replace(' --repo-root', ' --timeout-ms 3600000 --repo-root');
        const current = route([printed]);
        const resolve = (timeoutMs: number, durationMs: number, suggestedTimeoutMs: number) => resolveTimedOutIntermediateRoute({
            route: current, cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightCommandPath: PREFLIGHT,
            readAttempt: () => ({ ...timedOut, timeoutMs, durationMs, suggestedTimeoutMs }) });
        assert.equal(resolve(120_000, 120_743, 300_000), current);
        const result = resolve(3_600_000, 3_600_500, 7_260_000);
        assert.equal(readNextStepCommandExecution(result.commands[0])?.boundary, 'operator');
        assert.equal(result.commands[0].command.match(/--timeout-ms/gu)?.length, 1);
        assert.equal(result.commands[0].command, printed.replace('3600000', '7260000'));
    });

    it('offers complete smaller groups first and reports the recorded timeout and progress', () => {
        const groups = ['one', 'two'].map(name => ({ command: 'node ' + name, reports: [],
            cases: [{ source: name, case_id: name, selector: name }] }));
        const result = resolveTimedOutIntermediateRoute({ route: route([offeredCommand]), cliPrefix: 'node bin/garda.js',
            taskId: TASK_ID, preflightCommandPath: PREFLIGHT,
            readAttempt: () => ({ ...timedOut, groups, timeoutMs: 120000, outputLines: 14 }) });
        assert.equal(result.status, 'READY');
        assert.equal(result.commands[0].command.match(/--group /gu)?.length, 2);
        assert.doesNotMatch(result.commands[0].command, /--timeout-ms/u);
        assert.match(result.reason, /120000 ms.*14 output lines.*task-test-validation/u);
    });

    it('waits only for an active matching run and releases it on completion, expiry or owner exit', () => {
        const root = makeTempRepo();
        tempRoots.push(root);
        seedStartedTask(root, TASK_ID);
        writePreflight(root, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        const details = { command_source: 'targeted-test', command: SLOW_COMMAND, owner_pid: process.pid,
            deadline_ms: Date.now() + 120000, preflight_sha256: fileSha256(path.join(root, PREFLIGHT)) };
        const check = (command = offeredCommand) => {
            const current = route([command]);
            return resolveTimedOutIntermediateRoute({ route: current, readAttempt: () => readIntermediateAttempt(root, TASK_ID, current),
                cliPrefix: 'node bin/garda.js', taskId: TASK_ID, preflightCommandPath: PREFLIGHT });
        };
        for (const outcome of ['PASSED', 'FAILED']) {
            const run = { ...details, execution_id: 'active-' + outcome };
            appendEvent(root, TASK_ID, 'INTERMEDIATE_COMMAND_STARTED', 'STARTED', run);
            const waiting = check();
            assert.equal(waiting.nextGate, 'await-project-validation');
            assert.ok(waiting.reason.includes(run.execution_id));
            assert.deepEqual(waiting.commands, []);
            assert.equal(check(offeredCommand.replace('slow-suite', 'other')).nextGate, 'run-intermediate-command');
            appendEvent(root, TASK_ID, 'INTERMEDIATE_COMMAND_RUN', outcome, run);
            assert.equal(check().nextGate, 'run-intermediate-command');
        }
        appendEvent(root, TASK_ID, 'INTERMEDIATE_COMMAND_STARTED', 'STARTED', { ...details, execution_id: 'old', deadline_ms: 1 });
        appendEvent(root, TASK_ID, 'INTERMEDIATE_COMMAND_STARTED', 'STARTED', { ...details, execution_id: 'gone', owner_pid: 2147483647 });
        assert.equal(check().nextGate, 'run-intermediate-command');
    });

    it('reads only an authenticated timed-out latest attempt of the current preflight', () => {
        const repoRoot = makeTempRepo();
        tempRoots.push(repoRoot);
        seedStartedTask(repoRoot, TASK_ID);
        writePreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS, code: true });
        assert.equal(readTimedOutIntermediateAttempt(repoRoot, TASK_ID), null);

        recordAttempt(repoRoot, { status: 'FAILED', exit_code: 1, timed_out: false, duration_ms: 5_000 }, 'FAILED');
        assert.equal(readTimedOutIntermediateAttempt(repoRoot, TASK_ID), null, 'an ordinary failure is not a timeout');

        recordAttempt(repoRoot, { status: 'FAILED', exit_code: 1, timed_out: true, duration_ms: 120_743 }, 'FAILED');
        assert.deepEqual(readTimedOutIntermediateAttempt(repoRoot, TASK_ID),
            { command: SLOW_COMMAND, commandSource: 'targeted-test', durationMs: 120_743, suggestedTimeoutMs: 300_000 });

        const artifactPath = path.join(reviewsRoot(repoRoot), `${TASK_ID}-intermediate-command-targeted-test-slow.json`);
        fs.appendFileSync(artifactPath, ' ');
        assert.equal(readTimedOutIntermediateAttempt(repoRoot, TASK_ID), null, 'a changed artifact grants nothing');

        recordAttempt(repoRoot, { status: 'PASSED', exit_code: 0, timed_out: false, duration_ms: 137_000 }, 'PASSED');
        assert.equal(readTimedOutIntermediateAttempt(repoRoot, TASK_ID), null, 'a later run replaces the timeout');
    });
});
