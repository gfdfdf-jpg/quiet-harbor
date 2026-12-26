import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { buildTaskValidationPlan, type TaskValidationProcess } from '../../../../src/core/task-validation-plan';
import { hasJUnitCase, taskCaseReports, observeTaskCaseReports } from '../../../../src/gates/full-suite/task-test-case-reports';
import { fullSuiteReportIdentity } from '../../../../src/gates/review-context/full-suite-report-identity';
import { buildFullSuiteValidationEvidenceMarkdown } from '../../../../src/gates/review-context/review-context-validation-evidence';
import { DEFAULT_FULL_SUITE_VALIDATION_CONFIG } from '../../../../src/core/full-suite-validation-config';
import { executeTaskTestAttempts } from '../../../../src/cli/commands/gate-flows/full-suite/full-suite-validation-execution';
import { runCompileGateCommand, runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { writeProtectedControlPlaneManifest } from '../../../../src/gates/shared/helpers';
import { runCliWithCapturedOutput, createTempRepo, seedTaskQueue, seedInitAnswers, runEnterTaskMode, loadTaskEntryRulePack,
    initializeGitRepo, writeBalancedProfilesConfig, runClassifyChangeCommand,
    runHandshakeForTask, runShellSmokeForTask, loadPostPreflightRulePack, writeBudgetOutputFilters
} from '../../cli/commands/gate-test-helpers';

const command = 'ctest --test-dir cpp-cmake/build -R segment_length --output-on-failure --no-tests=error --output-junit garda-T-554-1.xml'
    + ' && kotlin-gradle\\gradlew.bat -p kotlin-gradle test --rerun --tests lab.PaginationTest && mvn -B -f scala/pom.xml test -Dtest=lab.ClockTest';
const targets = ['cpp-cmake/tests/segment_test.cpp', 'kotlin-gradle/src/test/kotlin/lab/PaginationTest.kt', 'scala/src/test/scala/lab/ClockTest.scala'];
const hash = 'a'.repeat(64);
const plan = buildTaskValidationPlan(command, targets.map(path => ({ path, sha256: hash })),
    { targets: [{ path: targets[0], invocation: 0, entrypoint: 'segment_length', reason: 'CMake registers the segment_length executable.' }] });
const files = taskCaseReports(plan, 'T-554').map(item => item.report_files);
const expected = ['cpp-cmake/build/garda-T-554-1.xml', 'kotlin-gradle/build/test-results/test/TEST-lab.PaginationTest.xml',
    'scala/target/surefire-reports/TEST-lab.ClockTest.xml'];

test('JUnit case names reject broken nesting and keep unrelated valid names readable', () => {
    const xml = '<testsuite><testcase name="&#xD800;"/><testcase name="works&#x1F600;"/></testsuite>';
    assert.equal(hasJUnitCase(xml, String.fromCodePoint(0xd800)), false);
    assert.equal(hasJUnitCase(xml, 'works' + String.fromCodePoint(0x1f600)), true);
    assert.equal(hasJUnitCase(xml.slice(0, -12)), false);
    assert.equal(hasJUnitCase(xml + xml), false);
    assert.equal(hasJUnitCase(xml + 'truncated'), false);
    assert.equal(hasJUnitCase('<testsuites>' + xml + '</testsuites>'), true);
    const nodeCase = '<testcase name="works" time="0.0004" classname="test"/>';
    assert.equal(hasJUnitCase('<testsuites>' + nodeCase + '<!-- tests 1 --></testsuites>', 'works'), true, 'The Node reporter writes no suite');
    assert.equal(hasJUnitCase(nodeCase, 'works'), false, 'A case needs its report root');
    assert.equal(hasJUnitCase('<testsuite></testsuite>'), false);
});

test('excludes unavailable CTest reports and duplicate Java adapters from live observation', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-filter-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const selected = (runner: string, file = 'tests/example.cpp', taskId = 'T-554') =>
        taskCaseReports(buildTaskValidationPlan(runner, [{ path: file, sha256: hash }]), taskId)[0];
    const original = selected('ctest -R example');
    assert.ok(original.report_files.length);
    assert.deepEqual(original.observed, []);
    assert.deepEqual(selected('mvn test -Dtest=lab.WidgetTest', 'src/test/java/lab/WidgetTest.java').observed, []);
    for (const invalid of ['../foreign.xml', 'sub/../report.xml', '/tmp/report.xml', 'file.txt'])
        assert.deepEqual(selected('ctest -R example --output-junit ' + invalid).observed, []);
    const runner = 'ctest -R example --output-junit results.xml';
    assert.deepEqual(selected(runner, 'tests/example.cpp', '../invalid').report_files, []);
    assert.throws(() => observeTaskCaseReports(root, '../invalid', [], []), /Invalid task ID/u);
    const collision = observeTaskCaseReports(root, 'T-554', selected(runner).observed, ['results.xml'])('run');
    assert.deepEqual(collision.reports, []);
    assert.match(collision.violations.join(' '), /results\.xml: could not establish/u);
});

for (const mode of ['fresh', 'stale', 'explicit', 'retry'] as const) {
    test('quiet runner gate preserves command and report policy for ' + mode, async t => {
        const stale = mode === 'stale';
        const taskId = 'T-554';
        const target = 'tests/segment.test.cjs';
        const runner = process.platform === 'win32' ? 'tools/ctest.cmd' : 'tools/ctest';
        const selected = runner + ' -R ' + target;
        const repoRoot = createTempRepo();
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        writeBalancedProfilesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/\nexecutions.txt\ncases.xml\n');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# Selected test fixture\n');
        const bundle = path.join(repoRoot, 'garda-agent-orchestrator');
        for (const dir of ['tools', 'tests']) fs.mkdirSync(path.join(repoRoot, dir), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, runner), process.platform === 'win32'
            ? '@echo off\r\nnode tests/segment.test.cjs\r\n' : '#!/bin/sh\nexec node tests/segment.test.cjs\n', { mode: 0o755 });
        fs.writeFileSync(path.join(bundle, 'live/config/workflow-config.json'), JSON.stringify({
            compile_gate: { command: 'node --version' }, project_memory_maintenance: { enabled: false },
            optional_quality_checks: { enabled: false },
            full_suite_validation: { ...DEFAULT_FULL_SUITE_VALIDATION_CONFIG, enabled: true, command: 'node ' + target,
                ...(mode === 'explicit' ? { report_files: [{ path: 'cases.xml', max_bytes: 4096 }] } : {}) }
        }));
        writeBudgetOutputFilters(repoRoot);
        initializeGitRepo(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        const taskSummary = 'Bind fresh results to selected tests';
        assert.equal(runEnterTaskMode({ repoRoot, taskId, taskSummary, provider: 'Codex', plannedChangedFiles: [target] }).exitCode, 0);
        assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        fs.writeFileSync(path.join(repoRoot, target), [
            "const fs = require('node:fs');",
            "fs.appendFileSync('executions.txt', 'x');",
            "const n = fs.statSync('executions.txt').size;",
            `if (n === 1 && ${mode === 'retry'}) process.exit(1);`,
            `if (n === 1 || !${stale}) fs.writeFileSync('cases.xml', '<testsuite><testcase name="case' + n + '"/></testsuite>');`
        ].join('\n'));
        const preflightPath = path.join(bundle, 'runtime/reviews/T-554-preflight.json');
        assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        runClassifyChangeCommand({ repoRoot, taskId, taskIntent: taskSummary, includeUntracked: true,
            outputPath: preflightPath, emitMetrics: false });
        assert.equal(loadPostPreflightRulePack(repoRoot, taskId, preflightPath).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot, taskId, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const select = async (value: string) => {
            const result = await runCliWithCapturedOutput(['workflow', 'set', '--task-id', taskId, '--task-test-command', value,
                '--reason', taskId + ' verifies selected segment results', '--focused-required-test-path', target, '--target-root', '.'],
            { cwd: repoRoot });
            assert.equal(result.exitCode, 0, result.logs.concat(result.errors).join('\n'));
        };
        await select(selected);
        const offer = resolveNextStep({ repoRoot, taskId });
        if (mode === 'explicit' || mode === 'retry') {
            if (mode === 'explicit') {
                assert.equal(offer.next_gate, 'full-suite-validation', offer.reason);
                assert.doesNotMatch(JSON.stringify(offer.commands), /--output-junit/u);
            } else assert.match(offer.commands[0].command, /--output-junit/u);
            const first = await runCliWithCapturedOutput(['gate', 'task-test-validation', '--task-id', taskId,
                '--preflight-path', preflightPath, '--repo-root', repoRoot], { cwd: process.cwd() });
            assert.equal(first.exitCode === 0, mode === 'explicit', first.logs.concat(first.errors).join('\n'));
            const record = JSON.parse(fs.readFileSync(path.join(bundle, 'runtime/reviews/T-554-full-suite-validation.json'), 'utf8'));
            assert.equal(record.command, selected);
            if (mode === 'retry') {
                const retry = resolveNextStep({ repoRoot, taskId });
                assert.doesNotMatch(JSON.stringify(retry.commands), /--output-junit/u);
                assert.equal(record.exit_code, 1);
            }
            return;
        }
        assert.equal(offer.next_gate, 'task-test-selection', offer.reason);
        assert.match(offer.commands[0].command, /--output-junit/u);
        const command = selected + ' --output-junit cases.xml';
        await select(command);
        const ready = resolveNextStep({ repoRoot, taskId });
        assert.equal(ready.next_gate, 'full-suite-validation', ready.reason);
        assert.match(ready.reason, /report_files.*cases\.xml/u);
        const intermediate = await runIntermediateCommandCommand({ repoRoot, taskId, commandSource: 'targeted-test', command, preflightPath });
        assert.equal(intermediate.exitCode, 0, intermediate.outputLines.join('\n'));
        const result = await runCliWithCapturedOutput(['gate', 'task-test-validation', '--task-id', taskId,
            '--preflight-path', preflightPath, '--repo-root', repoRoot], { cwd: process.cwd() });
        assert.equal(result.exitCode, 0, result.logs.concat(result.errors).join('\n'));
        const artifact = JSON.parse(fs.readFileSync(path.join(bundle, 'runtime/reviews/T-554-full-suite-validation.json'), 'utf8'));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'executions.txt'), 'utf8'), 'xx');
        assert.equal(artifact.reused_intermediate_execution, undefined);
        if (stale) {
            assert.equal(artifact.task_test_execution_proof, undefined);
            assert.match(artifact.warnings.join(' '), /cases\.xml: .*not freshly written/u);
        } else {
            const [proof] = artifact.task_test_execution_proof;
            assert.deepEqual(proof.execution_ids, [artifact.task_test_process_evidence.invocations[0].execution_id]);
            assert.match(Buffer.from(proof.reports[0].content_base64, 'base64').toString(), /name="case2"/u);
        }
    });
}

test('binds each quiet runner to its own retained XML before the next process replaces it', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-cases-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.deepEqual(files.flat().map(item => item.path), expected);
    const reports = [];
    const invocations: TaskValidationProcess[] = [];
    for (const [index, file] of expected.entries()) {
        const absolute = path.join(root, file);
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        const collect = observeTaskCaseReports(root, 'T-554', files[index], targets);
        // Separate start, write and exit across Windows filesystem timestamp ticks.
        await delay(25);
        const started_at = new Date().toISOString();
        await delay(25);
        const cases = ['segment_length', 'invalidArguments', 'clockTicks'];
        const xml = `<testsuite><testcase name="${cases[index]}"/><testcase name="alsoChecked"/></testsuite>`;
        fs.writeFileSync(absolute, xml);
        await delay(25);
        const completed_at = new Date().toISOString();
        const execution_id = 'run-' + index;
        invocations.push({ ...plan.descriptor.invocations[index], invocation: index, execution_id, started_at, completed_at, cwd: root,
            exit_code: 0, timed_out: false, cancelled: false, scope_before: hash, scope_after: hash, output_sha256: hash });
        const proof = collect(execution_id);
        assert.deepEqual(proof.violations, []);
        fs.writeFileSync(absolute, 'later results');
        const capture = proof.reports[0];
        assert.deepEqual(capture.execution_ids, [execution_id]);
        assert.equal(Buffer.from(capture.reports[0].content_base64, 'base64').toString(), xml);
        reports.push(capture);
    }
    const process = { schema_version: 1 as const, selection_sha256: hash, invocations };
    const declarations = { command, targets, reportFiles: [] };
    assert.equal(fullSuiteReportIdentity(root, declarations, { adapterCaptures: reports, process })?.size, 3);
    const lines = buildFullSuiteValidationEvidenceMarkdown({
        review_type: 'test', required_for_review: true, placement: 'before_test_review', available: true, status: 'PASSED',
        enabled: true, command, exit_code: 0, timed_out: false, duration_ms: null, duration_human: null, artifact_path: null,
        artifact_freshness: 'current', artifact_sha256: hash, output_artifact_path: null, output_retention: { raw_output_retained: false },
        validation_plan: plan, task_test_process_evidence: process, task_test_adapter_reports: reports, warnings: [], violations: [],
        compact_summary: [], cycle_binding: null, cycle_binding_valid: true, matches_current_preflight: true, compile_gate_artifact_path: null,
        compile_gate_timestamp_utc: null, compile_gate_status: null, matches_current_compile_gate: true, mismatch_reason: null
    });
    for (const [index, file] of expected.entries())
        assert.ok(lines.some(line => line.includes(file) && line.includes('run-' + index)));
    reports[1].execution_ids = ['run-0'];
    assert.equal(fullSuiteReportIdentity(root, declarations, { adapterCaptures: reports, process }), null);
});

for (const mode of ['known modules', 'unknown modules', 'Java sources', 'both tools in one module', 'missing report'] as const) {
    test('one class name in a Gradle and a Maven module yields only real report findings with ' + mode, async t => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-cross-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const sources = mode === 'Java sources'
            ? ['kotlin-gradle/src/test/java/lab/ProgressTest.java', 'scala/src/test/java/lab/ProgressTest.java']
            : ['kotlin-gradle/src/test/kotlin/lab/ProgressTest.kt', 'scala/src/test/scala/lab/ProgressTest.scala'];
        const written = ['kotlin-gradle/build/test-results/test/TEST-lab.ProgressTest.xml', 'scala/target/surefire-reports/TEST-lab.ProgressTest.xml'];
        for (const file of [...sources, ...written]) fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
        for (const file of sources) fs.writeFileSync(path.join(root, file), 'package lab;\n');
        if (mode !== 'unknown modules') {
            fs.writeFileSync(path.join(root, 'kotlin-gradle/build.gradle.kts'), '');
            fs.writeFileSync(path.join(root, 'scala/pom.xml'), '<project/>');
        }
        if (mode === 'both tools in one module') fs.writeFileSync(path.join(root, 'kotlin-gradle/pom.xml'), '<project/>');
        const mixedCommand = 'kotlin-gradle\\gradlew.bat -p kotlin-gradle test --rerun --tests lab.ProgressTest'
            + ' && mvn -B -f scala/pom.xml test -Dtest=lab.ProgressTest';
        const mixed = buildTaskValidationPlan(mixedCommand, sources.map(file => ({ path: file, sha256: hash })));
        assert.deepEqual(mixed.targets.map(target => target.invocation).sort(), [0, 0, 1, 1]);
        const runner = require('../../../../src/cli/gate-cli/gates-subprocess') as typeof import('../../../../src/cli/gate-cli/gates-subprocess');
        t.mock.method(runner, 'executeCommandAsync', async (value: string, options: Parameters<typeof runner.executeCommandAsync>[1]) => {
            const started = new Date().toISOString();
            await delay(25);
            const index = value.includes('gradlew') ? 0 : 1;
            if (mode !== 'missing report' || index === 0)
                fs.writeFileSync(path.join(root, written[index]), '<testsuite><testcase classname="lab.ProgressTest" name="advances"/></testsuite>');
            await delay(25);
            options?.onExit?.(started, new Date().toISOString());
            return { exitCode: 0, timedOut: false, cancelled: false, outputLines: [] };
        });
        const execution = await executeTaskTestAttempts({
            target: { repoRoot: root, taskId: 'T-554', reviewsRoot: root, eventsRoot: root, cycleBinding: { scope_binding: hash } },
            config: { ...DEFAULT_FULL_SUITE_VALIDATION_CONFIG, command: mixedCommand }, plan: mixed, changedFiles: sources, selectedTargets: [],
            reused: { processes: [], outputLines: [], runs: [] }
        } as unknown as Parameters<typeof executeTaskTestAttempts>[0]);
        assert.equal(execution.exitCode, 0, execution.outputLines.join('\n'));
        const captured = execution.proofs.flatMap(proof => proof.reports).flatMap(item => item.reports.map(report => report.observation.identity.path));
        const findings = execution.proofs.flatMap(proof => proof.violations);
        if (mode === 'missing report') {
            assert.deepEqual(captured, [written[0]]);
            assert.equal(findings.length, 1, findings.join('\n'));
            assert.ok(findings[0].startsWith('Report ' + written[1] + ': '));
        } else {
            assert.deepEqual(captured, written);
            assert.deepEqual(findings.map(finding => finding.split(': ')[0]), mode === 'both tools in one module'
                ? ['Report kotlin-gradle/target/surefire-reports/TEST-lab.ProgressTest.xml'] : []);
        }
    });
}

test('refuses stale Kotlin XML by name even when an earlier runner just wrote it', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-stale-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, expected[1]);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<testsuite><testcase name="invalidArguments"/></testsuite>');
    const stale = observeTaskCaseReports(root, 'T-554', files[1], targets)('gradle');
    assert.deepEqual(stale.reports, []);
    assert.match(stale.violations.join(' '), /TEST-lab\.PaginationTest\.xml: .*not freshly written/u);
    const observe = observeTaskCaseReports(root, 'T-554', files[1], targets);
    // The malformed XML must first pass freshness on filesystems with coarse timestamp ticks.
    await delay(25);
    fs.writeFileSync(file, '<testsuite><testcase name="first"/></testsuite><testsuite>');
    await delay(25);
    const partial = observe('gradle');
    assert.deepEqual(partial.reports, []);
    assert.match(partial.violations.join(' '), /incomplete or malformed/u);
    const missing = observeTaskCaseReports(root, 'T-554', files[2], targets)('maven');
    assert.deepEqual(missing.reports, []);
    assert.match(missing.violations.join(' '), /TEST-lab\.ClockTest\.xml/u);
});
