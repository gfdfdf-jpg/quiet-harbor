import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fullSuiteReportIdentity } from '../../../../src/gates/review-context/full-suite-report-identity';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import {
    runCliWithCapturedOutput, createTempRepo, seedTaskQueue, seedInitAnswers, runEnterTaskMode,
    loadTaskEntryRulePack, runHandshakeForTask, runShellSmokeForTask, runExplicitPreflight,
    loadPostPreflightRulePack, writeBudgetOutputFilters
} from '../../cli/commands/gate-test-helpers';
import { runCompileGateCommand, runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { selectConfiguredTaskTests } from '../../task-test-selection-fixtures';
import { DEFAULT_FULL_SUITE_VALIDATION_CONFIG } from '../../../../src/core/full-suite-validation-config';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { taskTestProcessEvidenceViolations } from '../../../../src/gates/full-suite/task-test-execution-proof';

const TARGET = 'tests/intermediate-reuse.test.cjs';
const OTHER = 'tests/second-stack.test.cjs';
const COMMAND = `node ${TARGET}`;
const MARKER = 'executions.txt';

interface Fixture {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    artifactPath: string;
    executions: () => number;
    intermediate: (command?: string) => Promise<string>;
    validate: () => Promise<{ exitCode: number; text: string; artifact: Record<string, unknown> }>;
}

async function fixture(taskId: string, options: { selectAfterIntermediate?: boolean; multiple?: boolean; maven?: boolean } = {}): Promise<Fixture> {
    const files = options.multiple ? ['FirstTest', 'LastTest'] : ['LastTest'];
    const targets = options.maven ? files.map(name => 'src/test/java/example/' + name + '.java')
        : options.multiple ? [TARGET, OTHER] : [TARGET];
    const command = options.maven ? files.map(name => 'mvn test -Dtest=example.' + name).join(' && ')
        : targets.map(file => 'node ' + file).join(' && ');
    const repoRoot = createTempRepo();
    seedTaskQueue(repoRoot, taskId);
    seedInitAnswers(repoRoot);
    const configDir = path.join(repoRoot, 'garda-agent-orchestrator/live/config');
    const reviewsDir = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews');
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(configDir, 'workflow-config.json'), JSON.stringify({
        compile_gate: { command: 'node --version' },
        project_memory_maintenance: { enabled: false },
        full_suite_validation: { ...DEFAULT_FULL_SUITE_VALIDATION_CONFIG, enabled: true, command, timeout_ms: 30000 }
    }));
    writeBudgetOutputFilters(repoRoot);
    assert.equal(runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Reuse a green intermediate task test run',
        provider: 'Codex', plannedChangedFiles: targets }).exitCode, 0);
    assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    if (options.maven) {
        fs.mkdirSync(path.join(repoRoot, 'src/test/java/example'), { recursive: true });
        for (const file of targets) fs.writeFileSync(path.join(repoRoot, file), 'package example; class ' + path.basename(file, '.java') + ' {}');
    } else for (const file of targets) fs.writeFileSync(path.join(repoRoot, file), [
        "const fs = require('node:fs');",
        `fs.appendFileSync(${JSON.stringify(MARKER)}, 'executed\\n');`,
        "if (fs.existsSync('fail.flag')) { console.log('red run'); process.exit(1); }",
        "if (fs.existsSync('long.flag')) { process.stdout.write('ok\\n'.repeat(200000)); process.exitCode = Number(fs.readFileSync('long.flag', 'utf8')); }",
        "console.log('green run');"
    ].join('\n'));
    const preflightPath = runExplicitPreflight(repoRoot, taskId, 'Reuse a green intermediate task test run', targets);
    assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);
    const intermediate = async (command = COMMAND): Promise<string> => {
        const run = await runIntermediateCommandCommand({ repoRoot, taskId, commandSource: 'targeted-test',
            command, preflightPath });
        const artifact = run.outputLines.find(line => line.startsWith('ArtifactPath: '))?.slice('ArtifactPath: '.length);
        assert.ok(artifact, run.outputLines.join('\n'));
        return artifact;
    };
    if (options.multiple) {
        const selected = await runCliWithCapturedOutput(['workflow', 'set', '--task-id', taskId,
            '--task-test-command', command,
            '--reason', taskId + ' verifies separate invocations of ' + targets.join(', '),
            ...targets.flatMap(file => ['--focused-required-test-path', file]), '--target-root', '.'], { cwd: repoRoot });
        assert.equal(selected.exitCode, 0, selected.logs.concat(selected.errors).join('\n'));
    } else if (!options.selectAfterIntermediate) selectConfiguredTaskTests(repoRoot, taskId, preflightPath);
    const compile = await runCompileGateCommand({ repoRoot, taskId, preflightPath, emitMetrics: false });
    assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
    const artifactPath = path.join(reviewsDir, `${taskId}-full-suite-validation.json`);
    return {
        repoRoot, taskId, preflightPath, artifactPath, intermediate,
        executions: () => fs.existsSync(path.join(repoRoot, MARKER))
            ? fs.readFileSync(path.join(repoRoot, MARKER), 'utf8').split('\n').filter(Boolean).length : 0,
        validate: async () => {
            const result = await runCliWithCapturedOutput(['gate', 'task-test-validation', '--task-id', taskId,
                '--preflight-path', preflightPath, '--repo-root', repoRoot], { cwd: process.cwd() });
            return { exitCode: result.exitCode, text: result.logs.concat(result.errors).join('\n'),
                artifact: JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as Record<string, unknown> };
        }
    };
}

function latestValidationEvent(f: Fixture): Record<string, unknown> {
    const timeline = path.join(f.repoRoot, 'garda-agent-orchestrator/runtime/task-events', `${f.taskId}.jsonl`);
    const events = fs.readFileSync(timeline, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
    return [...events].reverse().find(event => String(event.event_type).startsWith('FULL_SUITE_VALIDATION_'))!;
}

for (const scenario of ['retry', 'retry after a successful prefix', 'nonzero exit']) {
    it('keeps only the retained Maven execution proof on ' + scenario, async t => {
        const multiple = scenario.includes('prefix');
        const failed = scenario === 'nonzero exit';
        const f = await fixture('T-MAVEN-RETRY', { maven: true, multiple });
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        const runner = require('../../../../src/cli/gate-cli/gates-subprocess') as typeof import('../../../../src/cli/gate-cli/gates-subprocess');
        const dir = path.join(f.repoRoot, 'target/surefire-reports');
        fs.mkdirSync(dir, { recursive: true });
        const calls: string[] = [];
        t.mock.method(runner, 'executeCommandAsync', async (command: string, options: Parameters<typeof runner.executeCommandAsync>[1]) => {
            const name = command.includes('FirstTest') ? 'FirstTest' : 'LastTest';
            const timeout = !failed && name === 'LastTest' && !calls.includes(name);
            calls.push(name);
            const started = new Date().toISOString();
            await delay(30);
            const xml = '<testsuite><testcase classname="example.' + name + '" name="run' + calls.length + '">'
                + (timeout || failed ? '<failure/>' : '') + '</testcase></testsuite>';
            fs.writeFileSync(path.join(dir, 'TEST-example.' + name + '.xml'), xml);
            await delay(30);
            options?.onExit?.(started, new Date().toISOString());
            return { exitCode: timeout || failed ? 1 : 0, timedOut: timeout, cancelled: false, outputLines: ['test'] };
        });
        const result = await f.validate();
        assert.deepEqual(calls, multiple ? ['FirstTest', 'LastTest', 'LastTest'] : failed ? ['LastTest'] : ['LastTest', 'LastTest'], result.text);
        assert.equal(result.exitCode === 0, !failed, result.text);
        const artifact = JSON.parse(fs.readFileSync(f.artifactPath, 'utf8'));
        const captures = artifact.task_test_execution_proof;
        const processEvidence = artifact.task_test_process_evidence;
        assert.deepEqual(captures.flatMap((capture: { execution_ids: string[] }) => capture.execution_ids),
            processEvidence.invocations.map((item: { execution_id: string }) => item.execution_id));
        assert.equal(artifact.warnings.some((warning: string) => warning.includes('Maven adapter finding')), failed);
        if (!failed) {
            const identity = fullSuiteReportIdentity(f.repoRoot, { command: artifact.command, reportFiles: [],
                targets: artifact.task_test_validation_plan.targets.map((target: { path: string }) => target.path) },
            { adapterCaptures: captures, process: processEvidence });
            assert.equal(identity?.size, multiple ? 2 : 1);
        }
    });
}

describe('gates/full-suite-validation intermediate run reuse', () => {
    it('accepts the latest green intermediate run of exactly the selected command as task test execution', async t => {
        const f = await fixture('T-INTERMEDIATE-REUSE');
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        const intermediateArtifact = await f.intermediate();
        assert.equal(f.executions(), 1);
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 1, 'task-test-validation must not execute the selected command again');
        assert.match(result.text, /Reused the passing intermediate run/u);
        const reuse = result.artifact.reused_intermediate_execution as Record<string, unknown>;
        assert.equal(path.resolve(String(reuse.artifact_path)), path.resolve(intermediateArtifact));
        assert.equal(reuse.artifact_sha256, createHash('sha256').update(fs.readFileSync(intermediateArtifact)).digest('hex'));
        assert.equal(reuse.command, COMMAND);
        assert.equal(result.artifact.status, 'PASSED');
        const selection = loadTaskFullSuiteConfig(f.repoRoot, f.taskId).selection;
        assert.deepEqual(taskTestProcessEvidenceViolations(selection.plan, result.artifact), []);
        const process = (result.artifact.task_test_process_evidence as { invocations: Array<Record<string, unknown>> }).invocations;
        assert.equal(process.length, 1);
        assert.equal(process[0].execution_id, reuse.execution_id);
        const event = latestValidationEvent(f);
        assert.equal(event.event_type, 'FULL_SUITE_VALIDATION_PASSED');
        assert.deepEqual((event.details as Record<string, unknown>).reused_intermediate_execution, reuse);
    });

    it('reuses separate sequential groups in the selected order and executes only the missing suffix', async t => {
        for (const count of [1, 2]) {
            const f = await fixture('T-REUSE-GROUPS', { multiple: true });
            t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
            const run = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: f.taskId,
                preflightPath: f.preflightPath, groups: [TARGET, OTHER].slice(0, count)
                    .map(file => JSON.stringify({ command: 'node ' + file, selected_cases: [file] })) });
            assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
            assert.equal(f.executions(), count);
            const result = await f.validate();
            assert.equal(result.exitCode, 0, result.text);
            assert.equal(f.executions(), 2);
            assert.equal(result.artifact.status, 'PASSED');
            const processes = result.artifact.task_test_process_evidence as { invocations: Array<{ invocation: number; execution_id: string }> };
            assert.deepEqual(processes.invocations.map(item => item.invocation), [0, 1]);
            const reused = result.artifact.reused_intermediate_executions as { execution_id: string }[];
            assert.deepEqual(reused.map(run => run.execution_id),
                processes.invocations.slice(0, count).map(item => item.execution_id));
            assert.deepEqual((latestValidationEvent(f).details as Record<string, unknown>).reused_intermediate_executions, reused);
        }
    });

    it('reuses only the first execution when two selected invocations overlap', async t => {
        const f = await fixture('T-REUSE-OVERLAP', { multiple: true });
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        const runs = await Promise.all([TARGET, OTHER].map(file => runIntermediateCommandCommand({
            repoRoot: f.repoRoot, taskId: f.taskId, preflightPath: f.preflightPath,
            groups: [{ command: 'node ' + file, selected_cases: [file] }]
        })));
        for (const run of runs) assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
        assert.equal(f.executions(), 2);
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 3, 'the second invocation must run again after the first completed');
    });

    it('keeps the exit code of task tests that print hundreds of thousands of lines', async t => {
        const runner = require('../../../../src/cli/gate-cli/gates-subprocess') as typeof import('../../../../src/cli/gate-cli/gates-subprocess');
        const execute = runner.executeCommandAsync;
        for (const exitCode of [0, 3]) {
            const f = await fixture('T-LONG-OUTPUT');
            // Pretend that the capture limit was reached, so that the test itself stays small.
            const command = t.mock.method(runner, 'executeCommandAsync', async (...args: Parameters<typeof execute>) =>
                ({ ...await execute(...args), outputTruncated: true }));
            t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
            fs.writeFileSync(path.join(f.repoRoot, 'long.flag'), String(exitCode));
            const result = await f.validate();
            command.mock.restore();
            assert.equal(result.exitCode === 0, exitCode === 0, result.text.slice(0, 2000));
            if (exitCode === 0) assert.equal((latestValidationEvent(f).details as Record<string, unknown>).output_truncated, true);
            assert.equal(result.artifact.status, exitCode ? 'FAILED' : 'PASSED');
            assert.equal(result.artifact.exit_code, exitCode);
            assert.equal(f.executions(), 1);
        }
    });

    it('reuses a green intermediate run that printed hundreds of thousands of lines', async t => {
        const f = await fixture('T-LONG-OUTPUT-REUSE');
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        fs.writeFileSync(path.join(f.repoRoot, 'long.flag'), '0');
        await f.intermediate();
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text.slice(0, 2000));
        assert.equal(result.artifact.status, 'PASSED');
        assert.ok(result.artifact.reused_intermediate_execution);
        assert.equal(f.executions(), 1);
    });

    it('executes the command when a later attempt of the same command failed', async t => {
        const f = await fixture('T-INTERMEDIATE-REUSE-LATER-RED');
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        await f.intermediate();
        fs.writeFileSync(path.join(f.repoRoot, 'fail.flag'), '');
        await f.intermediate();
        fs.rmSync(path.join(f.repoRoot, 'fail.flag'));
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 3);
        assert.equal(result.artifact.reused_intermediate_execution, undefined);
    });

    it('executes the command when the green run used a different selection', async t => {
        const f = await fixture('T-INTERMEDIATE-REUSE-OTHER-COMMAND');
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        await f.intermediate(`node ${TARGET} --other`);
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 2);
        assert.equal(result.artifact.reused_intermediate_execution, undefined);
    });

    it('executes the command when the retained intermediate artifact was tampered with', async t => {
        const f = await fixture('T-INTERMEDIATE-REUSE-TAMPERED');
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        const artifact = await f.intermediate();
        fs.appendFileSync(artifact, ' ');
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 2);
        assert.equal(result.artifact.reused_intermediate_execution, undefined);
    });

    it('executes the command when the green run predates the task test selection', async t => {
        const f = await fixture('T-INTERMEDIATE-REUSE-BEFORE-SELECTION', { selectAfterIntermediate: true });
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        await f.intermediate();
        selectConfiguredTaskTests(f.repoRoot, f.taskId, f.preflightPath);
        const compile = await runCompileGateCommand({ repoRoot: f.repoRoot, taskId: f.taskId,
            preflightPath: f.preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const result = await f.validate();
        assert.equal(result.exitCode, 0, result.text);
        assert.equal(f.executions(), 2);
        assert.equal(result.artifact.reused_intermediate_execution, undefined);
    });
});
