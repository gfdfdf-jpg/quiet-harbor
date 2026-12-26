import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import '../../../../src/bin/garda/derivation-source-receipts';
import { runClassifyChangeCommand, runIntermediateCommandCommand, runQualityChecklistCommand } from '../../../../src/cli/commands/gates';
import { handleRecordReviewResult } from '../../../../src/cli/commands/gate-review-handlers';
import { runTaskComposite } from '../../../../src/cli/commands/task-composite/task-composite-runner';
import { buildDefaultWorkflowConfig } from '../../../../src/core/workflow-config';
import { TRUST_BOUNDARY_ANALYSIS_RULE_ID } from '../../../../src/core/trust-boundary-analysis';
import { buildQualityChecklistAnswersTemplate, resolveDefaultQualityChecklistArtifactPath } from '../../../../src/gates/quality-checklist';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { splitCommandLine } from '../../../../src/core/command-line';
import { runCliWithCapturedOutput } from '../../cli/commands/gate-test-cli-capture';
import * as cycle from '../../cli/commands/gates/review-cycle/gates-review-cycle-fixtures';
import { readValidationFile, validationDigest } from '../../../../src/core/project-validation-identity';
import { getNativeCaseResolutionViolations, retainedNativeCaseOutput } from '../../../../src/gates/review/native-case-semantics';
import { buildNativeCaseReviewCoverageContract } from '../../../../src/gates/review-context/review-context-coverage';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { resolveFailedReviewRemediationRoute } from '../../../../src/gates/next-step/next-step-review-reuse-routing';
import { resolveCaseEvidenceRecovery, unresolvedTerminalCases } from '../../../../src/gates/next-step/next-step-case-evidence-recovery';
import { createTempRepo, initializeGitRepo, loadTaskEntryRulePack, runEnterTaskMode, runHandshakeForTask,
    runShellSmokeForTask, seedInitAnswers, seedTaskQueue } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';

const taskId = 'T-556';
const kotlin = { source: 'kotlin-gradle/src/test/kotlin/lab/PaginationTest.kt', case_id: 'invalidArguments', selector: 'lab.PaginationTest' };
const scala = { source: 'scala/src/test/scala/lab/ClockTest.scala', case_id: 'reject out-of-range fields', selector: 'lab.ClockTest' };
const xml = 'kotlin-gradle/build/test-results/test/TEST-lab.PaginationTest.xml';
const result = '<testsuite><testcase name="invalid&#65;rguments()"/></testsuite>';
const omitted = '<testsuite><!-- <testcase name="invalidArguments"/> --><testcase name="other"/>'
    + '<system-out><![CDATA[<testcase name="invalidArguments()"/>]]></system-out></testsuite>';

async function fixture(t: test.TestContext, mode: 'fresh' | 'stale' | 'missing' | 'mixed') {
    const repoRoot = createTempRepo();
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const write = (file: string, value: string) => {
        fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, file), value, { mode: 0o755 });
    };
    write('garda-agent-orchestrator/live/config/profiles.json', fs.readFileSync(path.resolve('template/config/profiles.json'), 'utf8'));
    seedTaskQueue(repoRoot, taskId);
    seedInitAnswers(repoRoot);
    const windows = process.platform === 'win32';
    const gradle = windows ? 'kotlin-gradle\\gradlew.bat' : 'kotlin-gradle/gradlew';
    const maven = windows ? 'scala/mvnw.cmd' : 'scala/mvnw';
    write(gradle, windows ? '@echo off\r\nnode runner.cjs %*\r\n' : '#!/bin/sh\nexec node runner.cjs "$@"\n');
    write(maven, windows ? '@echo off\r\necho reject out-of-range fields passed\r\n' : '#!/bin/sh\necho reject out-of-range fields passed\n');
    write('scala/pom.xml', '<project/>');
    write('runner.cjs', [
        "console.log('> Task :test');",
        "if (process.argv.includes('lab.ClockTest')) console.log('ok 1 - reject out-of-range fieldsExtended');",
        "if (process.argv.includes('--rerun')) {",
        "  console.log('filter invalidArguments');",
        mode === 'stale' ? '' : "  require('node:fs').writeFileSync('" + xml + "', '" +
            (mode === 'missing' ? omitted : result) + "');",
        "}"
    ].join('\n'));
    write('.gitignore', 'kotlin-gradle/build/\n');
    write(xml, '<!-- earlier run -->' + result); // Matching workspace XML alone must not count.
    initializeGitRepo(repoRoot);
    const taskIntent = 'Recover a selected case after grouped validation';
    const entry = runEnterTaskMode({ repoRoot, taskId, entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2, taskSummary: taskIntent, provider: 'Codex' });
    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
    loadTaskEntryRulePack(repoRoot, taskId);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    write(kotlin.source, '@Test fun invalidArguments() {}');
    write(scala.source, 'test("reject out-of-range fields") {}');
    const preflightPath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-556-preflight.json');
    const options = { repoRoot, taskId, preflightPath };
    runClassifyChangeCommand({ repoRoot, taskId, taskIntent, changedFiles: [kotlin.source, scala.source], outputPath: preflightPath });
    const first = await runIntermediateCommandCommand({ ...options, groups: [
        { command: gradle + ' -p kotlin-gradle test --tests lab.PaginationTest', selected_cases: [kotlin] },
        { command: mode === 'mixed' ? 'node runner.cjs lab.ClockTest' : maven + ' -B -f scala/pom.xml test -Dtest=lab.ClockTest',
            selected_cases: [scala] }
    ] });
    assert.equal(first.exitCode, 0, first.outputLines.join('\n'));
    const bytes = fs.readFileSync(preflightPath);
    const preflightSha256 = validationDigest(bytes);
    const project = () => buildNativeCaseReviewCoverageContract({ ...options, preflightSha256, reviewType: 'test',
        preflight: JSON.parse(bytes.toString('utf8')), sources: [kotlin, scala].map(({ source, case_id }) => ({
            source_identity: readValidationFile(repoRoot, source).identity, case_id, selector: case_id, syntax_status: 'UNRESOLVED' as const
        })) });
    const prior = project();
    const [binding] = prior.validationObligations;
    const rejected = unresolvedTerminalCases(getNativeCaseResolutionViolations({ repoRoot, obligations: [binding],
        requirePassed: true, entries: [{ obligation_id: 'VALIDATION-' + binding.id.toUpperCase(), case_resolution: {
            binding_sha256: validationDigest(binding), execution_sha256: binding.attempt_id, output_sha256: binding.case_execution!.output_sha256,
            outcome: 'UNRESOLVED', evidence_quote: '', reasoning: 'Gradle did not identify this case.'
        } }] }), prior.contract);
    const recover = (selected = mode === 'mixed' ? prior.validationObligations : rejected) => resolveCaseEvidenceRecovery({ ...options, preflightSha256,
        preflightCommandPath: preflightPath, cliPrefix: 'node bin/garda.js',
        rejected: selected });
    const initial = recover();
    assert.ok(initial && initial !== 'refreshed');
    assert.match(initial.reason, /invalidArguments/u);
    assert.ok(initial.reason.includes(path.basename(binding.case_execution!.record_path)));
    if (mode === 'mixed') assert.match(initial.reason, /No automatic report mapping for reject out-of-range fields/u);
    assert.equal(initial.nextGate, 'run-intermediate-command');
    const action = readNextStepCommandExecution(initial.commands[0]);
    assert.ok(action?.boundary === 'mechanical' && action.operation?.operation_id === 'run-intermediate-command', initial.reason);
    const groups = action.operation.arguments.groups;
    assert.ok(groups);
    assert.equal(groups.length, 1);
    const group = JSON.parse(groups[0]);
    assert.deepEqual(group.selected_cases, [kotlin]);
    assert.match(group.command, /test --rerun --tests lab\.PaginationTest/u);
    assert.equal(group.report_files[0].path, xml);
    const rerun = await runIntermediateCommandCommand({ ...options, groups });
    return { repoRoot, prior, project, recover, rerun };
}

function remediation(refreshed: boolean) {
    const command = { label: 'Record result', command: 'node bin/garda.js gate record-review-result' };
    return resolveFailedReviewRemediationRoute({
        taskId, reviewType: 'test', verdictToken: 'TEST_REVIEW_FAILED', failureKind: 'review-validation-rejected',
        failureReason: refreshed ? 'Selected case remains UNRESOLVED' : 'Malformed JSON', caseEvidenceRefreshed: refreshed,
        currentReviewRecordedEvidenceCurrent: false, focusedIntermediateEvidence: { available: false, reason: null },
        currentReviewContextPrepared: true, scopedDiffReadiness: { ready: true, reason: '' }, reviewerReadinessChain: '',
        reviewContextChain: '', downstreamReviewTypes: [], launchArtifactState: 'launched',
        reviewerResultRecoveryIdentity: { ready: true, reviewerIdentity: 'agent:/root/test', identitySource: 'explicit_resolved_attempt' },
        commands: { restartReviewCycle: { label: 'Restart', command: 'restart-review-cycle --review-evidence-only' }, rerunNavigator: command, compileGate: command,
            buildScopedDiff: command, buildReviewContext: command, recordResult: command }
    });
}

test('preserves runnable groups beside a native case without report mapping', async t => {
    const { repoRoot, recover, prior, rerun } = await fixture(t, 'mixed');
    assert.equal(rerun.exitCode, 0, rerun.outputLines.join('\n'));
    const next = recover();
    assert.ok(next && next !== 'refreshed');
    assert.match(next.reason, /Supply a focused selection/u);
    const manual = [prior.validationObligations[1]];
    const expectManual = () => {
        const only = recover(manual);
        assert.ok(only && only !== 'refreshed');
        assert.equal(only.nextGate, 'run-intermediate-command');
        assert.match(only.reason, /reject out-of-range fields.*Supply a focused selection/u);
        assert.ok(only.reason.includes(path.basename(manual[0].case_execution!.record_path)));
    };
    expectManual();
    const print = async (name: string) => {
        fs.writeFileSync(path.join(repoRoot, 'report.cjs'), 'console.log(' + JSON.stringify('ok 1 - ' + name) + ');');
        const run = await runIntermediateCommandCommand({ repoRoot, taskId,
            preflightPath: path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-556-preflight.json'),
            groups: [{ command: 'node report.cjs lab.ClockTest', selected_cases: [scala] }] });
        assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
    };
    await print(scala.case_id + 'Extended');
    expectManual();
    // The record of the reviewed attempt is lost: the run after it takes its place, without counting as a result.
    fs.rmSync(path.resolve(repoRoot, manual[0].case_execution!.record_path));
    expectManual();
    await print(scala.case_id);
    assert.equal(recover(manual), 'refreshed');
    const run = () => runIntermediateCommandCommand({ repoRoot, taskId,
        preflightPath: path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-556-preflight.json'),
        groups: [{ command: 'node report.cjs lab.ClockTest', selected_cases: [scala],
            report_files: [{ path: 'custom.xml', max_bytes: 4096 }] }] });
    fs.writeFileSync(path.join(repoRoot, 'report.cjs'),
        "require('node:fs').writeFileSync('custom.xml', '<testsuite><testcase name=\"other\"/></testsuite>');");
    const incomplete = await run();
    assert.equal(incomplete.exitCode, 0, incomplete.outputLines.join('\n'));
    expectManual();
    fs.writeFileSync(path.join(repoRoot, 'report.cjs'),
        "require('node:fs').writeFileSync('custom.xml', '<testsuite><testcase name=\"reject out-of-range fields\"/></testsuite>');");
    const capture = await run();
    assert.equal(capture.exitCode, 0, capture.outputLines.join('\n'));
    assert.equal(recover(manual), 'refreshed');
    assert.equal(recover(), 'refreshed');
});

test('accepts only an exact Node spec pass line for a printed native case', async t => {
    const { repoRoot, prior, rerun, recover: recoverSelected } = await fixture(t, 'mixed');
    assert.equal(rerun.exitCode, 0, rerun.outputLines.join('\n'));
    const recover = () => recoverSelected([prior.validationObligations[1]]);
    const print = async (line: string) => {
        fs.writeFileSync(path.join(repoRoot, 'report.cjs'), 'console.log(' + JSON.stringify(line) + ');');
        const run = await runIntermediateCommandCommand({ repoRoot, taskId,
            preflightPath: path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews/T-556-preflight.json'),
            groups: [{ command: 'node report.cjs lab.ClockTest', selected_cases: [scala] }] });
        assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
    };
    const name = scala.case_id;
    for (const line of [
        `✔ ${name}Extended (0.931ms)`, // sibling title
        `✔ ${name} (0.5ms) (0.931ms)`, // a title that itself ends with a duration
        `ok 1 - ${name} (0.931ms)`, // TAP titles remain literal
        `✔ ${name} (0.931ms) # TODO`,
        `﹣ ${name} (0.102ms) # SKIP`,
        `✖ ${name} (0.931ms)`,
        `▶ ${name} (0.931ms)`,
        `filter ✔ ${name} (0.931ms)` // echoed text
    ]) {
        await print(line);
        const next = recover();
        assert.ok(next && next !== 'refreshed', line);
        assert.match(next.reason, /No automatic report mapping for reject out-of-range fields/u, line);
    }
    for (const line of [`✔ ${name}`, `  ✔ ${name} (0.931ms)`, `✔ ${name} (1ms)`]) {
        await print(line);
        assert.equal(recover(), 'refreshed', line);
    }
});

test('malformed reviewer JSON keeps the original correction route', async t => {
    await recordedRejection(t, true);
    const route = remediation(false);
    assert.equal(route?.nextGate, 'record-review-result');
    assert.match(route.reason, /Malformed JSON/u);
});

test('recovers only Kotlin after a grouped Kotlin and Scala validation without closing the case', async t => {
    const { repoRoot, prior, project, recover, rerun } = await fixture(t, 'fresh');
    assert.equal(rerun.exitCode, 0, rerun.outputLines.join('\n'));
    const recovery = recover();
    assert.equal(recovery, 'refreshed');
    const route = remediation(recovery === 'refreshed');
    assert.equal(route?.nextGate, 'restart-review-cycle');
    assert.match(route.reason, /FULL.*fresh independent reviewer/u);
    assert.match(route.title, /Rebuild the 'test' context with fresh case evidence/u);
    assert.equal(route.commands[0].command, 'restart-review-cycle --review-evidence-only');
    const updated = project();
    assert.notEqual(updated.contract.contract_sha256, prior.contract.contract_sha256);
    assert.deepEqual(updated.validationObligations[1], prior.validationObligations[1]);
    const [binding] = updated.validationObligations;
    assert.notEqual(binding.attempt_id, prior.validationObligations[0].attempt_id);
    assert.equal(binding.result_status, 'UNRESOLVED');
    const execution = binding.case_execution!;
    assert.ok(retainedNativeCaseOutput(repoRoot, execution).reports?.some(text => text.includes(result)));
    assert.throws(() => retainedNativeCaseOutput(repoRoot, { ...execution, report_evidence: undefined }), /undeclared/u);
});

test('stops automatic repetition when the report still lacks the selected case despite a printed filter', async t => {
    const { recover, rerun } = await fixture(t, 'missing');
    assert.equal(rerun.exitCode, 0, rerun.outputLines.join('\n'));
    const next = recover();
    assert.ok(next && next !== 'refreshed');
    assert.match(next.reason, /still lacks the case.*filter.*report path/u);
    assert.equal(readNextStepCommandExecution(next.commands[0])?.boundary, 'agent');
});

test('rejects stale Kotlin XML even if the old file names the selected case', async t => {
    const { recover, rerun } = await fixture(t, 'stale');
    assert.notEqual(rerun.exitCode, 0);
    assert.match(rerun.outputLines.join('\n'), /report/iu);
    const next = recover();
    assert.ok(next && next !== 'refreshed');
    assert.match(next.reason, /invalidArguments.*report path/u);
    assert.equal(readNextStepCommandExecution(next.commands[0])?.boundary, 'agent');
});

test('advances a recorded terminal rejection through the navigator to a fresh review', async t => {
    await recordedRejection(t, false);
});

async function recordedRejection(t: test.TestContext, malformed: boolean) {
    const repoRoot = cycle.createTempRepo(t);
    const read = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
    cycle.seedRemediationRepoBase(repoRoot);
    cycle.writeReviewCapabilitiesConfig(repoRoot);
    const profilesPath = cycle.writeProfilesConfig(repoRoot);
    const profiles = read(profilesPath);
    profiles.built_in_profiles.balanced.review_policy = { code: true, security: false, test: true, refactor: false };
    fs.writeFileSync(profilesPath, JSON.stringify(profiles));
    const config = cycle.writeWorkflowConfig(repoRoot, 'strict_sequential');
    fs.writeFileSync(config, JSON.stringify({ ...read(config), optional_quality_checks: buildDefaultWorkflowConfig().optional_quality_checks }));
    cycle.writeSimpleCompileCommandsFile(repoRoot, 'case-recovery');
    const windows = process.platform === 'win32';
    const runner = windows ? 'kotlin-gradle/gradlew.bat' : 'kotlin-gradle/gradlew';
    const files = ['src/evidence.ts', kotlin.source, cycle.TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH];
    for (const file of [...files, xml]) fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, runner), windows ? '@echo off\r\nnode runner.cjs %*\r\n' : '#!/bin/sh\nexec node runner.cjs "$@"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(repoRoot, 'runner.cjs'), "console.log('> Task :test');\n"
        + "if (process.argv.includes('--rerun')) { const fs = require('node:fs'); const end = Date.now() + 30000;"
        + "fs.writeFileSync('kotlin-gradle/build/started', '1');"
        + "while (!fs.existsSync('kotlin-gradle/build/release') && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,50); }\n"
        + "if (process.argv.includes('--rerun')) require('node:fs').writeFileSync('" + xml + "', '" + result + "');\n");
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), 'kotlin-gradle/build/\n');
    cycle.initializeGitRepo(repoRoot);
    fs.writeFileSync(path.join(repoRoot, files[0]), 'export const value = 2;\n');
    fs.writeFileSync(path.join(repoRoot, kotlin.source), '@Test fun invalidArguments() {}\n');
    fs.appendFileSync(path.join(repoRoot, files[2]), '// recovery fixture\n');
    cycle.seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced');
    cycle.seedInitAnswers(repoRoot, 'Codex');
    const taskSummary = 'Recover missing native case results';
    const entered = cycle.runEnterTaskMode({ repoRoot, taskId, taskSummary, plannedChangedFiles: files });
    assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
    cycle.loadTaskEntryRulePack(repoRoot, taskId);
    cycle.runHandshakeForTask(repoRoot, taskId);
    cycle.runShellSmokeForTask(repoRoot, taskId);
    const preflightPath = cycle.runExplicitPreflight(repoRoot, taskId, taskSummary, files);
    const opts = { repoRoot, taskId, preflightPath };
    cycle.loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
    const first = await runIntermediateCommandCommand({ ...opts, groups: [
        { command: runner + ' -p kotlin-gradle test --tests lab.PaginationTest', selected_cases: [kotlin] }
    ] });
    assert.equal(first.exitCode, 0, first.outputLines.join('\n'));
    const checklist = resolveDefaultQualityChecklistArtifactPath(repoRoot, taskId);
    const matrix = read(checklist).answers.find((answer: {rule_id: string}) => answer.rule_id === TRUST_BOUNDARY_ANALYSIS_RULE_ID).trust_boundary_matrix;
    matrix[0].negative_paths[0].evidence_files = [kotlin.source + '#' + kotlin.case_id];
    const record = () => {
        const ids = buildQualityChecklistAnswersTemplate(opts).active_rule_ids;
        const quality = runQualityChecklistCommand({ ...opts, emitMetrics: false, answersJson: JSON.stringify(ids.map(rule_id => ({
            rule_id, status: 'PASS', answer: 'Verified the selected Kotlin execution against the retained test output.',
            evidence_files: [kotlin.source], actions_taken: [], actions_required: [],
            ...(rule_id === TRUST_BOUNDARY_ANALYSIS_RULE_ID ? { trust_boundary_matrix: matrix } : {})
        }))) });
        assert.equal(quality.exitCode, 0, quality.outputLines.join('\n'));
    };
    record();
    cycle.writeCompilePassEvidence(repoRoot, taskId, preflightPath);
    const binding = read(checklist).validation_phases.obligations[0];
    const resolution = { binding_sha256: validationDigest(binding), execution_sha256: binding.attempt_id,
        output_sha256: binding.case_execution.output_sha256, outcome: 'UNRESOLVED', evidence_quote: '',
        reasoning: 'Gradle reports test task execution but does not print individual case results.' };
    cycle.writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED', undefined, {
        authenticatedNavigatorLaunch: true, nativeCadenceAdmission: true, nativeReviewPhaseTelemetry: true
    });
    const upstream = path.join(cycle.getReviewsRoot(repoRoot), taskId + '-code-receipt.json');
    const codeHash = cycle.fileSha256(upstream);
    assert.ok(codeHash);
    cycle.writeReceiptBackedReviewArtifact(repoRoot, taskId, 'test', 'TEST REVIEW PASSED', undefined, {
        authenticatedNavigatorLaunch: true, nativeCadenceAdmission: true, nativeReviewPhaseTelemetry: true, skipReceipt: true,
        caseResolutions: { ['VALIDATION-' + binding.id.toUpperCase()]: resolution }
    });
    const prefix = path.join(cycle.getReviewsRoot(repoRoot), taskId + '-test');
    const output = path.join(cycle.getOrchestratorRoot(repoRoot), 'runtime/tmp/reviews', taskId, 'test/review-output.md');
    if (malformed) fs.writeFileSync(output, JSON.stringify({ ...read(prefix + '.md'), unexpected: 'invalid field' }));
    else fs.copyFileSync(prefix + '.md', output);
    const invocation = cycle.readTaskTimelineEvents(repoRoot, taskId).reverse()
        .find(event => event.event_type === 'REVIEWER_INVOCATION_ATTESTED')!.details as Record<string, string>;
    const completed = new Date(invocation.launch_completed_at_utc);
    fs.utimesSync(output, completed, completed);
    await assert.rejects(() => handleRecordReviewResult(['--repo-root', repoRoot, '--task-id', taskId, '--review-type', 'test',
        '--preflight-path', preflightPath, '--review-context-path', prefix + '-review-context.json', '--review-output-path', output,
        '--reviewer-execution-mode', 'delegated_subagent', '--reviewer-identity', invocation.reviewer_identity]),
    malformed ? /findings JSON report is invalid/u : /UNRESOLVED/u);
    const initial = resolveNextStep(opts);
    if (malformed) {
        assert.equal(initial.next_gate, 'record-review-result', initial.reason);
        assert.ok(initial.commands.every(item => !item.command.includes('run-intermediate-command')));
        return;
    }
    assert.equal(initial.next_gate, 'run-intermediate-command', initial.reason);
    assert.match(initial.reason, /invalidArguments/u);
    const advance = () => runTaskComposite({ ...opts, mode: 'advance', entryInputs: null });
    const executing = advance();
    const marker = path.join(repoRoot, 'kotlin-gradle/build/started');
    try {
        for (let i = 0; i < 500 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(fs.existsSync(marker));
        const waiting = resolveNextStep(opts);
        assert.equal(waiting.next_gate, 'await-project-validation', waiting.reason);
        assert.deepEqual(waiting.commands, []);
        const duplicate = await advance();
        assert.equal(duplicate.next?.next_gate, 'await-project-validation');
        assert.equal(duplicate.completed.length, 0);
    } finally {
        fs.writeFileSync(path.join(repoRoot, 'kotlin-gradle/build/release'), '1');
        await executing;
    }
    const advanced = await executing;
    assert.equal(advanced.completed[0]?.operation_id, 'run-intermediate-command', JSON.stringify(advanced.failed));
    if (advanced.next?.next_gate === 'quality-checklist') record();
    const next = resolveNextStep(opts);
    assert.equal(next.next_gate, 'restart-review-cycle', next.reason);
    assert.match(next.reason, /fresh independent reviewer/u);
    const args = splitCommandLine(next.commands[0].command).slice(2);
    assert.ok(args.includes('--review-evidence-only'), next.commands[0].command);
    const restart = await runCliWithCapturedOutput(args, { cwd: repoRoot });
    assert.equal(restart.exitCode, 0, [...restart.logs, ...restart.errors].join('\n'));
    const rebuilt = await runTaskComposite({ ...opts, mode: 'advance', entryInputs: null });
    assert.equal(rebuilt.next?.next_gate, 'record-reviewer-delegation-started', JSON.stringify(rebuilt.failed ?? rebuilt.next));
    assert.equal(cycle.fileSha256(upstream), codeHash);
    const context = read(prefix + '-review-context.json');
    const fresh = context.coverage_contract.obligations.find((item: { validation_binding?: unknown }) => item.validation_binding).validation_binding;
    assert.notEqual(fresh.attempt_id, binding.attempt_id);
    assert.ok(retainedNativeCaseOutput(repoRoot, fresh.case_execution).text.includes(result));
    assert.equal(fresh.result_status, 'UNRESOLVED');
}
