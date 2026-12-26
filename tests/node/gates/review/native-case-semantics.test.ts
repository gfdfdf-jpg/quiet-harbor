import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runClassifyChangeCommand, runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { readValidationFile, validationDigest } from '../../../../src/core/project-validation-identity';
import { canRetainNativeReport, omitsNamedCase, readNativeCaseObligations, getNativeCaseResolutionViolations } from '../../../../src/gates/review/native-case-semantics';
import { withoutElapsedTimes } from '../../../../src/gates/review/native-case-output';
import { runIntermediateGroups } from '../../../../src/cli/commands/gate-flows/command-run/intermediate-groups';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../../../src/core/trust-boundary-source-evidence';
import { inspectQualityValidationPhases } from '../../../../src/gates/quality-checklist/quality-checklist-validation-phases';
import { resolveFocusedRunBeforeChecklistRoute } from '../../../../src/gates/next-step/next-step-validation-routes';
import { readRecordedCaseInvocation } from '../../../../src/gates/next-step/next-step-test-first-routing';
import { unresolvedTerminalCases } from '../../../../src/gates/next-step/next-step-case-evidence-recovery';
import { buildNextStepInstruction } from '../../../../src/gates/next-step/next-step-command-formatters';
import { readExpectedRedVerdict, readFocusedCommandHints } from '../../../../src/gates/test-first/expected-red-evidence';
import { buildNativeCaseReviewCoverageContract } from '../../../../src/gates/review-context/review-context-coverage';
import { classifyReviewOutputCorrectionDiagnostics } from '../../../../src/gates/review/review-output-correction';
import { validateReviewFindingsContract } from '../../../../src/gates/review/review-findings-artifact-verdict';
import { inspectReviewerFocusedValidationCommand, validateReviewFindingsReport } from '../../../../src/gates/review/review-findings-schema';
import { buildReviewerFindingsOutputTemplateJson } from '../../../../src/gates/review/reviewer-findings-prompt-contract';
import { buildReviewRemediationReviewContract } from '../../../../src/gates/review-remediation/review-remediation-review-contract';
import { captureIntermediateSelection, completeIntermediateSelection,
    assertCurrentIntermediateSelection } from '../../../../src/core/intermediate-selected-cases';
import { inspectValidationCommand } from '../../../../src/core/validation-command-contract';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { capturePolicyValidationCarry, readPolicyValidationCarry } from '../../../../src/gates/review/policy-validation-carry';
import { readCurrentNativeFocusedCommand } from '../../../../src/gates/review/focused-intermediate-evidence';
import { readReviewPolicyAdoption } from '../../../../src/gates/required-reviews/required-reviews-check-contracts';
import { classifiedContentFingerprint, readImmutableValidationEventSnapshot } from '../../../../src/gates/project-validation/attempt-evidence';
import { pathListSha256 } from '../../../../src/gates/shared/canonical-path-list';
import { runCliWithCapturedOutput } from '../../cli/commands/gate-test-cli-capture';
import { createTempRepo, initializeGitRepo, loadTaskEntryRulePack, runEnterTaskMode,
    runHandshakeForTask, runShellSmokeForTask, seedInitAnswers, seedTaskQueue } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';

const TASK = 'T-NATIVE-CASE', SOURCE = 'custom/Кейс.case', CASE = 'Оплата::rejectsEmptyPayment';
const XML = `<результат случай="${CASE}">успех</результат>`;
const SECOND_SOURCE = 'custom/Другой.case', SECOND_CASE = 'Возврат::rejectsInvalidRefund';
const SECOND_XML = `<результат случай="${SECOND_CASE}">успех</результат>`;

function prepareFixture(missingCase = false, withSecondCase = false, symbolic = false, concurrent = false) {
    const repoRoot = createTempRepo();
    const config = path.join(repoRoot, 'garda-agent-orchestrator/live/config');
    fs.mkdirSync(config, { recursive: true });
    fs.copyFileSync(path.resolve('template/config/profiles.json'), path.join(config, 'profiles.json'));
    seedTaskQueue(repoRoot, TASK); seedInitAnswers(repoRoot); initializeGitRepo(repoRoot);
    const entry = runEnterTaskMode({ repoRoot, taskId: TASK, entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2, taskSummary: 'Native case source and report', provider: 'Codex' });
    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
    loadTaskEntryRulePack(repoRoot, TASK); runHandshakeForTask(repoRoot, TASK); runShellSmokeForTask(repoRoot, TASK);
    fs.mkdirSync(path.join(repoRoot, 'custom'));
    fs.writeFileSync(path.join(repoRoot, SOURCE), [
        "const assert = require('node:assert/strict');",
        ...(concurrent ? [
            "const fs = require('node:fs');",
            "const hold = process.argv.find(value => value === '--hold-a' || value === '--hold-b');",
            "if (hold) {",
            "  const root = 'garda-agent-orchestrator/runtime/tmp/case-overlap/';",
            "  fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(root + hold + '.ready', 'ready');",
            "  const deadline = Date.now() + 30000;",
            "  while (!fs.existsSync(root + hold + '.release')) {",
            "    if (Date.now() > deadline) throw new Error('release timed out');",
            "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);",
            "  }",
            "}",
            "const report = process.argv.find(value => value.startsWith('--report='));",
            `if (report && !process.argv.includes('--skip-report')) { fs.writeFileSync(report.slice(9), ${JSON.stringify(XML)}`
                + " + (process.argv.includes('--large-report') ? ' '.repeat(9 * 1024 * 1024) : ''));",
            "  if (process.argv.includes('--delete-report')) fs.unlinkSync(report.slice(9)); }"
        ] : []),
        "function pay(value) { if (!value) throw new Error('empty payment'); return value; }",
        "function rejectsEmptyPayment() { assert.throws(() => pay(''), /empty payment/); }",
        // The source declares a case label even when the retained output only reports readiness.
        ...(missingCase ? [`// case ${CASE}`, "console.log('runner ready');"] : [
            `assert.equal(process.argv.at(-1), ${JSON.stringify(CASE)});`,
            'rejectsEmptyPayment();', `console.log(process.argv.includes('--file-only') ? 'runner ready' : ${JSON.stringify(XML)});`
        ]), ''
    ].join('\n'));
    if (withSecondCase) fs.writeFileSync(path.join(repoRoot, SECOND_SOURCE), [
        "const assert = require('node:assert/strict');",
        `assert.equal(process.argv.at(-1), ${JSON.stringify(SECOND_CASE)});`,
        "assert.throws(() => { throw new Error('invalid refund'); }, /invalid refund/);",
        `console.log(${JSON.stringify(SECOND_XML)});`, ''
    ].join('\n'));
    const helper = 'custom/Runner.unfamiliar';
    if (symbolic) fs.writeFileSync(path.join(repoRoot, helper), [
        "const assert = require('node:assert/strict');",
        `assert.equal(process.argv[2], ${JSON.stringify(`--история=${CASE}`)});`,
        `process.argv.push(${JSON.stringify(CASE)});`, "require('./Кейс.case');", ''
    ].join('\n'));
    const preflightPath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews',
        symbolic ? 'native-preflight.json' : `${TASK}-preflight.json`);
    const classified = runClassifyChangeCommand({ repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [SOURCE, ...(withSecondCase ? [SECOND_SOURCE] : []), ...(symbolic ? [helper] : [])], outputPath: preflightPath });
    assert.ok(fs.existsSync(preflightPath), classified.outputText);
    const preflightFile = fs.readFileSync(preflightPath);
    const preflight = JSON.parse(preflightFile.toString('utf8'));
    const command = symbolic ? `node ${helper} --история=${CASE}` : `node ${SOURCE} --select ${CASE}`;
    const selectedCases = symbolic ? [{ source: SOURCE, case_id: CASE, selector: CASE }] : undefined;
    return { repoRoot, preflightPath, preflight, preflightFile, command, selectedCases };
}

async function fixture(missingCase = false, withSecondCase = false, symbolic = false, concurrent = false) {
    const { repoRoot, preflightPath, preflight, preflightFile, command, selectedCases } =
        prepareFixture(missingCase, withSecondCase, symbolic, concurrent);
    const result = await runIntermediateCommandCommand({ repoRoot, taskId: TASK, commandSource: 'targeted-test',
        command, selectedCases, preflightPath });
    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
    const sources = [{ source_identity: readValidationFile(repoRoot, SOURCE).identity,
        case_id: CASE, selector: CASE, syntax_status: 'UNRESOLVED' as const }];
    const obligations = readNativeCaseObligations({ repoRoot, taskId: TASK, preflightPath,
        preflightSha256: validationDigest(preflightFile), scopeContentSha256: preflight.metrics.scope_content_sha256, sources });
    return { repoRoot, obligations, preflightPath, preflight, preflightSha256: validationDigest(preflightFile), sources,
        command, selectedCases };
}

test('a preflight refresh that changes only its timestamp keeps the recorded case run', async t => {
    const f = await fixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const original = f.obligations[0].case_execution!;
    const record = fs.readFileSync(original.record_path), output = fs.readFileSync(original.output_path);
    const before = structuredClone(f.preflight);
    runClassifyChangeCommand({ repoRoot: f.repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [SOURCE], outputPath: f.preflightPath });
    const currentBytes = fs.readFileSync(f.preflightPath), current = JSON.parse(currentBytes.toString('utf8'));
    const currentSha256 = validationDigest(currentBytes);
    assert.notEqual(currentSha256, f.preflightSha256);
    delete before.budget_forecast.timestamp_utc;
    const comparable = structuredClone(current);
    delete comparable.budget_forecast.timestamp_utc;
    assert.deepEqual(comparable, before, 'The native producer changes only the permitted timestamp.');
    let obligations: ReturnType<typeof readNativeCaseObligations> = [];
    assert.doesNotThrow(() => {
        obligations = readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
            preflightPath: f.preflightPath, preflightSha256: currentSha256,
            scopeContentSha256: current.metrics.scope_content_sha256, sources: f.sources });
    }, 'A timestamp-only authenticated refresh must retain the original selected-case execution.');
    assert.equal(obligations.length, 1);
    assert.equal(obligations[0].snapshot_sha256, currentSha256);
    assert.equal(obligations[0].case_execution?.record_sha256, original.record_sha256);
    assert.deepEqual(fs.readFileSync(original.record_path), record);
    assert.deepEqual(fs.readFileSync(original.output_path), output);
});

test('retained outputs of the same result differ only in elapsed times', () => {
    const output = (elapsed: string, count = 1) => `\u001b[90m✔ case (${elapsed}ms)\u001b[39m\nℹ pass ${count}\nℹ duration_ms ${elapsed}\n`
        + `ok   example/case ${elapsed}s\n3 passed in ${elapsed}s\nTime elapsed: ${elapsed} s\n<testcase name="case" time="${elapsed}"/>`;
    assert.equal(withoutElapsedTimes(output('0.51')), withoutElapsedTimes(output('12.4')));
    assert.notEqual(withoutElapsedTimes(output('0.51')), withoutElapsedTimes(output('0.51', 2)));
    assert.notEqual(withoutElapsedTimes('# token lives 60s'), withoutElapsedTimes('# token lives 3600s'), 'A value the project prints itself still counts.');
});

test('a run of a whole file does not count as a run of a case that the file does not name', async t => {
    const f = await fixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    assert.equal(f.obligations[0].execution, 'OBSERVED');
    assert.equal(fs.readFileSync(path.join(f.repoRoot, SOURCE), 'utf8').includes(SOURCE), false);
    const forged = { repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath,
        preflightSha256: f.preflightSha256, scopeContentSha256: f.preflight.metrics.scope_content_sha256,
        sources: [{ ...f.sources[0], case_id: SOURCE, selector: SOURCE }], allowImplicitFileSelection: true };
    assert.throws(() => readNativeCaseObligations(forged), /Cannot bind source.+custom/u);
    // A passing file-only run is no RED: the one TDD verdict derives no RED/GREEN obligation from it.
    assert.equal(readExpectedRedVerdict(forged).state, 'missing');
});

function rebindCycle(f: Awaited<ReturnType<typeof fixture>>, adopt: boolean, retainCarry = true) {
    const snapshot = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
    const previousMode = snapshot.events.filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1)!;
    const bundle = path.join(f.repoRoot, 'garda-agent-orchestrator');
    const mode = JSON.parse(fs.readFileSync(path.resolve(f.repoRoot, String(previousMode.details?.artifact_path)), 'utf8'));
    let approvedDigest: string | undefined;
    if (adopt) {
        const file = path.join(bundle, 'live/config/profiles.json');
        const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
        const policy = profiles.built_in_profiles[mode.profile_policy_snapshot.source.effective_profile].review_policy;
        policy.code = policy.code === 'auto' ? true : 'auto';
        fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
        const proposal = readReviewPolicyAdoption(bundle, mode.profile_policy_snapshot);
        assert.deepEqual(proposal.unadoptableChanges, []);
        assert.ok(proposal.digest);
        approvedDigest = proposal.digest;
    }
    if (adopt && !retainCarry) fs.unlinkSync(f.preflightPath);
    const result = runEnterTaskMode({ repoRoot: f.repoRoot, taskId: TASK, entryMode: 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: 2, taskSummary: 'Native case source and report', provider: 'Codex',
        plannedChangedFiles: f.preflight.changed_files,
        ...(adopt ? { adoptChangedReviewPolicy: approvedDigest, operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString() } : {})
    });
    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
    loadTaskEntryRulePack(f.repoRoot, TASK);
    runHandshakeForTask(f.repoRoot, TASK); runShellSmokeForTask(f.repoRoot, TASK);
    runClassifyChangeCommand({ repoRoot: f.repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: f.preflight.changed_files, outputPath: f.preflightPath });
    if (adopt && retainCarry) {
        const current = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
        assert.ok(readPolicyValidationCarry(f.repoRoot, TASK, current));
        assert.equal(current.events.filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1)!
            .details?.review_policy_adoption && approvedDigest?.length, 64);
    }
}

function currentObligations(f: Awaited<ReturnType<typeof fixture>>) {
    const snapshot = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
    return readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath,
        preflightSha256: snapshot.preflight_sha256, scopeContentSha256: snapshot.scope_content_sha256, sources: f.sources });
}

for (const selected of [false, true]) test(`an approved policy change keeps the ${selected ? 'selected' : 'opaque'} run and its review obligations after a restart`, async t => {
    const f = await fixture(false, false, selected);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    rebindCycle(f, true);
    assert.deepEqual(currentObligations(f), f.obligations);
    assert.equal(readCurrentNativeFocusedCommand(f.repoRoot, TASK, f.command)?.command, f.command);
    assert.deepEqual(inspectReviewerFocusedValidationCommand(f.command, f.repoRoot, TASK), {
        syntax_supported: true, target: SOURCE, violations: [] });
    rebindCycle(f, false);
    assert.deepEqual(currentObligations(f), f.obligations, 'coherent re-entry keeps the original review binding');
    const rerun = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `node ${SOURCE} --select invalid`, preflightPath: f.preflightPath });
    assert.notEqual(rerun.exitCode, 0);
    assert.throws(() => currentObligations(f), /latest matching command/iu,
        'a newer failed attempt supersedes carried PASS even with another preflight binding');
});

test('without a carried run the policy change needs one new run, which later restarts keep', async t => {
    const f = await fixture(false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    rebindCycle(f, true, false);
    assert.throws(() => currentObligations(f));
    const rerun = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: f.command, selectedCases: f.selectedCases, preflightPath: f.preflightPath });
    assert.equal(rerun.exitCode, 0, rerun.outputLines.join('\n'));
    const fresh = currentObligations(f);
    assert.notEqual(fresh[0].case_execution!.record_sha256, f.obligations[0].case_execution!.record_sha256);
    rebindCycle(f, false);
    assert.deepEqual(currentObligations(f), fresh);
    const snapshot = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
    const carry = readPolicyValidationCarry(f.repoRoot, TASK, snapshot)!;
    assert.ok(carry.source_mode_sequence > 1, 'no pre-adoption execution can be revived');
});

test('a run is not carried over a policy change when the task criteria changed first', async t => {
    const f = await fixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const queue = path.join(f.repoRoot, 'TASK.md');
    fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('Update app flow', 'Changed task criteria'));
    assert.equal(capturePolicyValidationCarry(f.repoRoot, TASK), null);
    assert.equal(capturePolicyValidationCarry(f.repoRoot, TASK, true), null);
});

for (const symbolic of [false, true]) test(`a successful ${symbolic ? 'symbolic/custom-preflight' : 'native'} rerun after an approved policy change survives a restart and a second policy change`, async t => {
    const f = await fixture(false, false, symbolic);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    rebindCycle(f, true);
    const run = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: f.command, selectedCases: f.selectedCases, preflightPath: f.preflightPath });
    assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
    const rerun = currentObligations(f);
    assert.notEqual(rerun[0].case_execution!.record_sha256, f.obligations[0].case_execution!.record_sha256);
    const semantic = () => {
        const current = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
        return readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath,
            preflightSha256: current.preflight_sha256, scopeContentSha256: current.scope_content_sha256,
            sources: f.sources, preserveSemanticBinding: true });
    };
    assert.deepEqual(semantic(), f.obligations, 'successful reruns do not invalidate the carried semantic evidence');
    rebindCycle(f, false);
    assert.deepEqual(currentObligations(f), rerun);
    assert.deepEqual(semantic(), f.obligations);
    rebindCycle(f, true);
    assert.deepEqual(currentObligations(f), rerun);
    assert.equal(readCurrentNativeFocusedCommand(f.repoRoot, TASK, f.command)?.artifact_sha256, rerun[0].case_execution!.record_sha256);
    assert.deepEqual(inspectReviewerFocusedValidationCommand(f.command, f.repoRoot, TASK).violations, []);
});

test('a carried run names its preflight relative to the repository and needs its original hash', async t => {
    const f = await fixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const captured = capturePolicyValidationCarry(f.repoRoot, TASK)!;
    assert.ok(captured);
    assert.equal(path.isAbsolute(captured.source_preflight_path), false);
    rebindCycle(f, true);
    const snapshot = structuredClone(readImmutableValidationEventSnapshot(f.repoRoot, TASK));
    const original = snapshot.events.find(event => event.integrity?.task_sequence === captured.source_preflight_sequence)!;
    // The reader must resolve a relative classification against repoRoot, regardless of process.cwd().
    original.details!.output_path = captured.source_preflight_path;
    assert.ok(readPolicyValidationCarry(f.repoRoot, TASK, snapshot));
    const legacy = structuredClone(snapshot);
    const adoption = legacy.events.find(event => event.details?.review_policy_adoption)!.details!.review_policy_adoption as Record<string, unknown>;
    delete adoption.validation_carry;
    assert.equal(readPolicyValidationCarry(f.repoRoot, TASK, legacy), null, 'older records grant no implicit carry authority');
    delete original.details!.output_sha256;
    assert.equal(readPolicyValidationCarry(f.repoRoot, TASK, snapshot), null);
});

for (const mutation of ['ordinary-reentry', 'source', 'input', 'scope', 'output', 'criteria', 'unfinished'] as const)
    test(`a carried run is refused after ${mutation}`, async t => {
        const f = await fixture(false, false, true);
        t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
        rebindCycle(f, mutation !== 'ordinary-reentry');
        if (mutation === 'source') fs.appendFileSync(path.join(f.repoRoot, SOURCE), '// changed\n');
        if (mutation === 'input') fs.appendFileSync(path.join(f.repoRoot, 'custom/Runner.unfamiliar'), '// changed\n');
        if (mutation === 'scope') {
            const snapshot = readImmutableValidationEventSnapshot(f.repoRoot, TASK);
            const preflight = JSON.parse(fs.readFileSync(f.preflightPath, 'utf8'));
            preflight.changed_files.push('src/app.ts');
            preflight.metrics.changed_files_sha256 = pathListSha256(preflight.changed_files);
            preflight.metrics.scope_content_sha256 = classifiedContentFingerprint(f.repoRoot, preflight.detection_source, preflight.changed_files);
            preflight.metrics.scope_sha256 = validationDigest(preflight.changed_files);
            fs.writeFileSync(f.preflightPath, JSON.stringify(preflight));
            appendTaskEvent(path.join(f.repoRoot, 'garda-agent-orchestrator'), TASK, 'PREFLIGHT_CLASSIFIED', 'INFO', 'Expanded fixture scope.', {
                ...snapshot.events.filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED').at(-1)!.details,
                scope_sha256: preflight.metrics.scope_sha256, scope_content_sha256: preflight.metrics.scope_content_sha256,
                output_sha256: validationDigest(fs.readFileSync(f.preflightPath))
            });
        }
        if (mutation === 'output') fs.appendFileSync(f.obligations[0].case_execution!.output_path, 'tampered');
        if (mutation === 'criteria') {
            const queue = path.join(f.repoRoot, 'TASK.md');
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('Update app flow', 'Changed task criteria'));
        }
        if (mutation === 'unfinished') appendTaskEvent(path.join(f.repoRoot, 'garda-agent-orchestrator'), TASK,
            'INTERMEDIATE_COMMAND_STARTED', 'INFO', 'New unfinished attempt.', {
                command_source: 'targeted-test', command: f.command, execution_id: 'later-unfinished',
                preflight_sha256: validationDigest(fs.readFileSync(f.preflightPath))
            });
        assert.throws(() => currentObligations(f));
    });

for (const large of [false, true]) test(`ordinary command file reports ${large ? 'above 8 MiB' : 'small'} retain case quotations and reject stale or missing reports`, async t => {
    const f = await fixture(false, false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const report = 'garda-agent-orchestrator/runtime/tmp/ordinary-case-report.xml';
    fs.mkdirSync(path.dirname(path.join(f.repoRoot, report)), { recursive: true });
    const run = async (extra = '') => {
        const result = await runCliWithCapturedOutput(['gate', 'run-intermediate-command', '--repo-root', f.repoRoot,
            '--task-id', TASK, '--command-source', 'targeted-test', '--preflight-path', f.preflightPath,
            '--command', `node ${SOURCE} --file-only --report=${report} ${large ? '--large-report ' : ''}${extra} ${CASE}`,
            '--report-file', JSON.stringify({ path: report, max_bytes: large ? 10 * 1024 * 1024 : 4096 })]);
        return { exitCode: result.exitCode, outputLines: [...result.logs, ...result.errors] };
    };
    const inspect = () => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
        scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources });
    const result = await run();
    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
    const obligations = inspect(), binding = obligations[0], execution = binding.case_execution!;
    assert.equal(execution.output_encoding, 'base64-streams');
    const retained = JSON.parse(fs.readFileSync(execution.output_path, 'utf8'));
    assert.equal(Buffer.from(retained.stdout_base64, 'base64').toString().includes(XML), false);
    assert.equal(Buffer.from(retained.report_capture.reports[0].content_base64, 'base64').toString().trimEnd(), XML);
    if (large) assert.ok(execution.output_size_bytes > 8 * 1024 * 1024);
    const entries = [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: {
        binding_sha256: validationDigest(binding), execution_sha256: execution.record_sha256,
        output_sha256: execution.output_sha256, outcome: 'PASSED', evidence_quote: XML,
        reasoning: 'The selected assertion and its actual retained XML establish this case result.' } }];
    assert.deepEqual(getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations, entries, requirePassed: true }), []);
    fs.writeFileSync(path.join(f.repoRoot, report), 'unrelated subsequent report');
    assert.deepEqual(getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations, entries, requirePassed: true }), []);
    const refreshed = await run();
    assert.equal(refreshed.exitCode, 0, refreshed.outputLines.join('\n'));
    assert.equal(inspect().length, 1, 'A declared output operand may be overwritten without weakening captured input checks.');
    for (const extra of ['--skip-report', '--delete-report']) {
        const failed = await run(extra);
        assert.notEqual(failed.exitCode, 0, failed.outputLines.join('\n'));
        assert.match(failed.outputLines.join('\n'), /INTERMEDIATE_COMMAND_FAILED/);
        assert.throws(inspect, /latest matching|successful execution/u);
    }
});

test('newer overlapping failed or unfinished attempts supersede an older late successful completion', async t => {
    const f = await fixture(false, false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const root = path.join(f.repoRoot, 'garda-agent-orchestrator/runtime/tmp/case-overlap');
    const ready = async (name: string) => {
        const deadline = Date.now() + 15000;
        while (!fs.existsSync(path.join(root, name + '.ready'))) {
            assert.ok(Date.now() < deadline, 'Real child must publish readiness before overlap assertions.');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
    };
    const release = (name: string) => fs.writeFileSync(path.join(root, name + '.release'), 'release');
    const run = (argument: string) => runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `node ${SOURCE} ${argument} ${CASE}`, preflightPath: f.preflightPath });
    const inspect = () => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
        scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources });
    for (const scenario of ['failed', 'unfinished']) await t.test(scenario, async () => {
        fs.rmSync(root, { recursive: true, force: true });
        const earlier = run('--hold-a'); let later: ReturnType<typeof run> | undefined;
        try {
            await ready('--hold-a');
            if (scenario === 'failed') {
                const failed = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
                    commandSource: 'targeted-test', command: `node ${SOURCE} --select invalid`, preflightPath: f.preflightPath });
                assert.equal(failed.exitCode, 1);
            } else { later = run('--hold-b'); await ready('--hold-b'); }
            release('--hold-a');
            assert.equal((await earlier).exitCode, 0);
            assert.throws(inspect, /latest matching|successful execution/u);
            if (later) { release('--hold-b'); assert.equal((await later).exitCode, 0); assert.equal(inspect().length, 1); }
        } finally {
            fs.mkdirSync(root, { recursive: true }); release('--hold-a'); release('--hold-b');
            await Promise.allSettled([earlier, ...(later ? [later] : [])]);
        }
    });
});

test('rejects changed undeclared captured operands while retaining unobserved operand diagnostics', async t => {
    const f = await fixture(false, false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const report = 'garda-agent-orchestrator/runtime/tmp/generated-case-report.xml';
    fs.mkdirSync(path.dirname(path.join(f.repoRoot, report)), { recursive: true });
    for (const { explicit, large } of [{ explicit: false, large: false }, { explicit: true, large: false },
        { explicit: true, large: true }]) for (const remove of [false, true]) {
        fs.writeFileSync(path.join(f.repoRoot, report), large ? Buffer.alloc(8 * 1024 * 1024 + 1) : 'previous report');
        const result = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
            commandSource: 'targeted-test',
            command: `node ${SOURCE} --report=${report} ${remove ? '--delete-report ' : ''}--select ${CASE}`,
            selectedCases: explicit ? [{ source: SOURCE, case_id: CASE, selector: CASE }] : undefined,
            preflightPath: f.preflightPath });
        assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
        assert.equal(fs.existsSync(path.join(f.repoRoot, report)), !remove);
        if (!remove) assert.equal(fs.readFileSync(path.join(f.repoRoot, report), 'utf8'), XML);
        const inspect = () => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
            preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
            scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources });
        if (!large) {
            assert.throws(inspect, /latest matching|successful execution/u,
                'An undeclared changed captured operand cannot become an output merely because its option is named --report.');
            continue;
        }
        const obligations = inspect();
        assert.equal(obligations.length, 1);
        assert.equal(obligations[0].result_status, 'UNRESOLVED');
        assert.ok(fs.readFileSync(obligations[0].case_execution!.output_path, 'utf8').includes(XML));
        const record = JSON.parse(fs.readFileSync(obligations[0].case_execution!.record_path, 'utf8'));
        assert.ok(record.selected_case_binding.before.unobserved_operands.includes(report));
        assert.ok(!record.selected_case_binding.before.sources.some((source: { path: string }) => source.path === report));
    }
});

test('retains stdout case evidence with an explicitly declared mutable side report and rejects its deletion', async t => {
    const f = await fixture(false, false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const report = 'garda-agent-orchestrator/runtime/tmp/declared-side-report.xml';
    fs.mkdirSync(path.dirname(path.join(f.repoRoot, report)), { recursive: true });
    const inspect = () => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
        scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources });
    for (const remove of [false, true]) {
        fs.writeFileSync(path.join(f.repoRoot, report), 'previous report');
        const result = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
            commandSource: 'targeted-test', preflightPath: f.preflightPath,
            command: `node ${SOURCE} --report=${report} ${remove ? '--delete-report ' : ''}--select ${CASE}`,
            reportFiles: [{ path: report, max_bytes: 4096 }] });
        if (remove) {
            assert.notEqual(result.exitCode, 0);
            assert.throws(inspect, /latest matching|successful execution/u);
        } else {
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            const obligations = inspect(), execution = obligations[0].case_execution!;
            assert.equal(obligations[0].result_status, 'UNRESOLVED');
            const retained = JSON.parse(fs.readFileSync(execution.output_path, 'utf8'));
            assert.ok(Buffer.from(retained.stdout_base64, 'base64').toString().includes(XML));
            assert.equal(Buffer.from(retained.report_capture.reports[0].content_base64, 'base64').toString(), XML);
        }
    }
});

test('binds a symbolic selector without runner, option or source-extension grammar and supersedes a metadata-omitting cancellation', async t => {
    const f = await fixture(false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const execution = f.obligations[0].case_execution!;
    const record = JSON.parse(fs.readFileSync(execution.record_path, 'utf8'));
    assert.equal(record.command, f.command);
    assert.equal(record.invocations[0].argv.at(-1), `--история=${CASE}`);
    assert.deepEqual(record.selected_case_binding.before.cases, f.selectedCases);
    assert.deepEqual(record.selected_case_binding.before.sources, record.selected_case_binding.after);
    const inspect = () => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
        scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources });
    const controller = new AbortController(); controller.abort();
    const repeatedCommand = `node  "custom/Runner.unfamiliar" "--история=${CASE}"`;
    assert.deepEqual(inspectValidationCommand(repeatedCommand, 'test').descriptor,
        inspectValidationCommand(f.command, 'test').descriptor);
    const cancelled = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: repeatedCommand, preflightPath: f.preflightPath, signal: controller.signal });
    assert.notEqual(cancelled.exitCode, 0);
    assert.throws(inspect, /latest matching|successful execution/u);
    const unavailable = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `garda-missing-runner-t3261 --история=${CASE}`,
        selectedCases: f.selectedCases, preflightPath: f.preflightPath });
    assert.notEqual(unavailable.exitCode, 0);
    const unavailableRecord = unavailable.outputLines.find(line => line.startsWith('ArtifactPath: '))!.slice(14);
    const retained = JSON.parse(fs.readFileSync(unavailableRecord, 'utf8'));
    assert.equal(retained.invocations[0].exitCode, null);
    assert.equal(typeof retained.invocations[0].executionError, 'string');
    assert.ok(fs.readFileSync(retained.output_artifact, 'utf8').trim());
    assert.throws(inspect, /latest matching|successful execution/u);
});

test('selected-source metadata rejects foreign, duplicate, oversized and linked inputs before any execution claim', t => {
    const repoRoot = createTempRepo(); t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    fs.mkdirSync(path.join(repoRoot, 'custom'));
    // Keep the valid control claim bound while testing the unrelated admission and freshness checks.
    fs.writeFileSync(path.join(repoRoot, SOURCE), CASE + '\n');
    const descriptor = inspectValidationCommand(`widget-check --чужая-опция=${CASE}`, 'test').descriptor!;
    const claim = { source: SOURCE, case_id: CASE, selector: CASE };
    const capture = (input: unknown) => captureIntermediateSelection(repoRoot, descriptor, input);
    const selection = capture([claim]);
    assert.equal(selection.sources[0].path, SOURCE);
    assertCurrentIntermediateSelection(repoRoot, completeIntermediateSelection(repoRoot, selection));
    // A partial selector stays rejected, and the error names the exact token that would satisfy it.
    assert.throws(() => capture([{ ...claim, selector: CASE.slice(1) }]), (error: Error) =>
        /selector is absent/u.test(error.message) && error.message.includes(`Use the full token instead: ${JSON.stringify(CASE)}`));
    assert.throws(() => capture([{ ...claim, selector: 'unrelated-selector' }]), /exactly as the selector value/u);
    assert.throws(() => capture([{ ...claim, source: '../outside.case' }]), /contained/u);
    assert.throws(() => capture([{ ...claim, source: 'custom/missing.case' }]));
    assert.throws(() => capture([{ ...claim, extra: true }]), /requires/u);
    assert.throws(() => capture([claim, claim]), /ambiguous/u);
    assert.throws(() => capture(Array.from({ length: 129 }, () => claim)), /bound/u);
    fs.appendFileSync(path.join(repoRoot, SOURCE), 'changed\n');
    assert.throws(() => assertCurrentIntermediateSelection(repoRoot,
        completeIntermediateSelection(repoRoot, selection)), /changed/u);
    const linked = path.join(repoRoot, 'custom/linked.case'); fs.linkSync(path.join(repoRoot, SOURCE), linked);
    assert.throws(() => capture([claim]), /identity|regular|link/u);
});

test('rejects absent selectors and replaced symbolic source identities while preserving actual successful process facts', async t => {
    const f = await fixture(false, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    await assert.rejects(runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: f.command, preflightPath: f.preflightPath,
        selectedCases: [{ source: SOURCE, case_id: CASE, selector: 'not-in-argv' }] }), /selector.*absent/u);
    const execution = f.obligations[0].case_execution!;
    const before = fs.readFileSync(path.join(f.repoRoot, SOURCE));
    fs.unlinkSync(path.join(f.repoRoot, SOURCE)); fs.writeFileSync(path.join(f.repoRoot, SOURCE), before);
    assert.throws(() => readNativeCaseObligations({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, preflightSha256: f.preflightSha256,
        scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources: f.sources }), /execution|source|identity/u);
    const record = JSON.parse(fs.readFileSync(execution.record_path, 'utf8'));
    assert.equal(record.exit_code, 0);
    assert.equal(record.status, 'PASSED');
    assert.ok(fs.readFileSync(execution.output_path, 'utf8').includes(XML));
});

test('distinct Gradle and Maven roots overlap while shared roots run sequentially', async t => {
    const repoRoot = createTempRepo();
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    for (const root of ['kotlin', 'scala']) {
        fs.mkdirSync(path.join(repoRoot, root));
        fs.writeFileSync(path.join(repoRoot, root, 'Check.kt'), 'class Check');
        fs.writeFileSync(path.join(repoRoot, root, 'Price.scala'), 'class Price');
        fs.writeFileSync(path.join(repoRoot, root, 'pom.xml'), '<project/>');
    }
    for (const other of ['scala', 'kotlin', 'forwarded', 'shared-report']) {
        const project = other === 'kotlin' ? other : 'scala';
        let active = 0, peak = 0;
        const groups = [{ command: 'gradle -p kotlin test --tests Check',
            selected_cases: [{ source: 'kotlin/Check.kt', case_id: 'Check', selector: 'Check' }] },
        { command: 'mvn -f ' + project + '/pom.xml -Dtest=Price test',
            selected_cases: [{ source: project + '/Price.scala', case_id: 'Price', selector: 'Price' }] }];
        if (other === 'forwarded') {
            groups[0].command = 'npm test -- --prefix kotlin Check';
            groups[1].command = 'npm test -- --prefix scala Price';
        }
        if (other === 'shared-report') for (const group of groups)
            Object.assign(group, { report_files: [{ path: 'report.xml', max_bytes: 4096 }] });
        const result = await runIntermediateGroups({ repoRoot, groups, preflightPath: 'preflight.json' }, async args => {
            peak = Math.max(peak, ++active);
            await Promise.resolve();
            active--;
            return { exitCode: 0, outputLines: [String(args.command)] };
        });
        assert.equal(result.exitCode, 0);
        assert.equal(peak, other === 'scala' ? 2 : 1);
        assert.equal(active, 0);
    }
});

test('distinct npm roots execute both real groups before either completes', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const groups = ['cart', 'price'].map(root => {
        const dir = path.join(f.repoRoot, root);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node check.cjs' } }));
        fs.writeFileSync(path.join(dir, 'check.cjs'), 'console.log("checked");');
        return { command: 'npm --prefix ' + root + ' test', selected_cases: [root + '/check.cjs'] };
    });
    const run = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath, groups });
    assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
    const events = readImmutableValidationEventSnapshot(f.repoRoot, TASK).events.map(event => event.event_type);
    assert.deepEqual(events.filter(type => type.startsWith('INTERMEDIATE_COMMAND_')), [
        'INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_RUN', 'INTERMEDIATE_COMMAND_RUN'
    ]);
});

test('group failure names the failing stack and retry retains successful native cases', async t => {
    const f = await fixture(false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const first = { source: SOURCE, case_id: CASE, selector: CASE };
    const second = { source: SECOND_SOURCE, case_id: SECOND_CASE, selector: SECOND_CASE };
    const matrix = [{ boundary_id: 'TB-GROUPS', boundary: 'Command to native case evidence',
        authority_source: 'Task preflight', mutable_inputs: ['source and output'], integrity_evidence: ['source hashes'],
        canonical_reconstruction: 'Read genuine command evidence.', toctou_replay: 'Reject superseded executions.',
        negative_paths: [{ kind: 'other', scenario: 'Separate failures', expected_behavior: 'Retain the valid case only.',
            evidence_files: [first, second].map(item => item.source + '#' + item.case_id) }] }];
    const phases = () => inspectQualityValidationPhases({ ...f, taskId: TASK, matrix, matrixRequired: true })!.phases;
    const fresh = prepareFixture(false, true);
    t.after(() => fs.rmSync(fresh.repoRoot, { recursive: true, force: true }));
    const current = () => inspectQualityValidationPhases({ ...fresh, taskId: TASK, matrix, matrixRequired: true,
        preflightSha256: validationDigest(fresh.preflightFile) })!.phases;
    const rejected = () => current().obligations.map(item => item.execution);
    const initial = current();
    const options = { cliPrefix: 'garda', taskId: TASK, preflightPath: fresh.preflightPath };
    const split = resolveFocusedRunBeforeChecklistRoute({ ...options, phases: initial })!;
    assert.match(buildNextStepInstruction({ task_id: TASK, navigator_command: 'garda next-step ' + TASK,
        status: 'READY', next_gate: 'run-intermediate-command', commands: split.commands, reason: split.reason })!, /--group /u);
    const fail = (claims: typeof first[]) => runIntermediateCommandCommand({ repoRoot: fresh.repoRoot,
        taskId: TASK, preflightPath: fresh.preflightPath, groups: claims.map(claim => ({
            command: 'node ' + claim.source + ' --select ' + claim.case_id + ' invalid', selected_cases: [claim] })) });
    assert.notEqual((await fail([first])).exitCode, 0);
    assert.deepEqual(rejected(), ['REJECTED', 'PENDING']);
    assert.notEqual((await fail([first, second])).exitCode, 0);
    assert.deepEqual(rejected(), ['REJECTED', 'REJECTED']);
    const recorded = resolveFocusedRunBeforeChecklistRoute({ ...options, phases: initial,
        readRecordedInvocation: cases => readRecordedCaseInvocation(fresh.repoRoot, TASK, fresh.preflightPath, cases) });
    assert.equal(recorded?.commands[0]?.command.match(/ --group /gu)?.length, 2);
    const pending = phases();
    assert.deepEqual(pending.obligations.map(item => item.execution), ['OBSERVED', 'PENDING']);
    const route = resolveFocusedRunBeforeChecklistRoute({ phases: pending, cliPrefix: 'garda', taskId: TASK,
        preflightPath: f.preflightPath });
    assert.ok(route?.reason.includes(SECOND_CASE) && !route.reason.includes(CASE));
    const one = { command: f.command, selected_cases: [first] };
    const two = { command: 'node ' + SECOND_SOURCE + ' --select ' + SECOND_CASE, selected_cases: [second] };
    const run = (groups: unknown[]) => runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        preflightPath: f.preflightPath, groups: groups.map(group => JSON.stringify(group)) });
    await assert.rejects(run([one, { ...two, command: two.command + ' && node invalid' }]), /literal/iu);
    await assert.rejects(run([one, one]), /Group 2.*repeated/iu);
    await assert.rejects(run([one, null]), /Group 2.*JSON object/u);
    await assert.rejects(run([]), /without single-command/u);
    await assert.rejects(run([{ ...one, unexpected: true }]), /Group 1.*requires/u);
    await assert.rejects(run([{ recipe_id: 'a' }, { recipe_id: 'a' }]), /Group 2.*repeated/iu);
    await assert.rejects(run([{ recipe_id: 'a' }, two]), /cannot be mixed/u);
    const failed = await run([one, { ...two, command: two.command + ' invalid' }]);
    assert.notEqual(failed.exitCode, 0);
    assert.ok(failed.outputLines.some(line => line.includes('Group 2') && line.includes(SECOND_SOURCE)));
    const after = phases();
    assert.deepEqual(after.obligations.map(item => item.execution), ['OBSERVED', 'REJECTED']);
    const retry = await run([two]);
    assert.equal(retry.exitCode, 0, retry.outputLines.join('\n'));
    const complete = phases();
    assert.equal(complete.execution, 'OBSERVED');
    assert.equal(complete.obligations[0].attempt_id, after.obligations[0].attempt_id);
    const hints = readFocusedCommandHints(f.repoRoot, TASK, { sources: [SOURCE, SECOND_SOURCE], cases: [first, second] });
    assert.deepEqual(hints?.map(item => item.command), [one.command, two.command]);
});

test('group options reject conflicts before dispatch and preserve a thrown runner error', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const group = { command: f.command, command_source: 'node-test', selected_cases: [SOURCE] };
    const options = { repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath, groups: [group] };
    for (const invalid of [{ expectFailure: true }, { command: f.command }, { preflightPath: undefined },
        { groups: Array(MAX_BOUNDARY_SOURCE_REFERENCES + 1).fill(group) }, { groups: [group, group] },
        { groups: [{ ...group, command_source: 'unknown' }] }]) {
        await assert.rejects(runIntermediateCommandCommand({ ...options, ...invalid }), /Group 2.*repeated|requires|without single-command/iu);
    }
    const result = await runIntermediateGroups(options, async args => {
        assert.equal(args.commandSource, 'node-test');
        throw new Error('runner unavailable');
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.outputLines[0], /Group 1 .*failed.*runner unavailable/u);
});

test('focused hints ignore timeouts, cancellations, partial file selections and selections with extra cases', async t => {
    const f = prepareFixture(false, true, false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const cases = [{ source: SOURCE, case_id: CASE, selector: CASE },
        { source: SECOND_SOURCE, case_id: SECOND_CASE, selector: SECOND_CASE }];
    const sources = cases.map(item => item.source);
    const commands = cases.map(item => 'node ' + item.source + ' --select ' + item.case_id);
    const run = (command: string, selectedCases: unknown[], limits: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
        runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath,
            commandSource: 'targeted-test', command, selectedCases, ...limits });
    for (const [index, command] of commands.entries()) assert.equal((await run(command, [cases[index]])).exitCode, 0);
    const combined = 'node ' + SOURCE + ' ' + SECOND_SOURCE + ' ' + SECOND_CASE + ' ' + CASE;
    assert.equal((await run(combined, cases)).exitCode, 0);
    const first = readFocusedCommandHints(f.repoRoot, TASK, { sources: [SOURCE], cases: [cases[0]] });
    assert.deepEqual(first?.map(item => item.command), [commands[0]]);
    assert.equal((await run(commands[0], [SOURCE])).exitCode, 0);
    const blocked = combined.replace('node ' + SOURCE, 'node ' + SOURCE + ' --hold-a');
    assert.notEqual((await run(blocked, cases, { timeoutMs: 500 })).exitCode, 0);
    assert.notEqual((await run(blocked, cases, { signal: AbortSignal.abort() })).exitCode, 0);
    const hints = readFocusedCommandHints(f.repoRoot, TASK, { sources, cases });
    assert.deepEqual(hints?.map(item => item.command), [combined]);
    assert.deepEqual(readFocusedCommandHints(f.repoRoot, TASK, { sources })?.map(item => item.command), [combined]);
    assert.equal((await run(commands[1], [cases[1]])).exitCode, 0);
    const grouped = readFocusedCommandHints(f.repoRoot, TASK, { sources, cases });
    assert.deepEqual(grouped?.map(item => item.command), commands);
    assert.deepEqual(grouped?.map(hint => hint.cases.map(item => item.case_id)), cases.map(item => [item.case_id]));
});

test('only a command that names sibling cases leaves an unnamed case out', () => {
    const file = 'tests/cart.test.js';
    const ids = ['adds', 'adds twice', 'removes (all)', 'cart'];
    const known = ids.map(case_id => ({ source: file, case_id }));
    const selection = { schema_version: 1 as const, cases: [],
        sources: [{ path: file, sha256: 'a'.repeat(64), size: 1, identity: 'file' }] };
    const omitted = (command: string, cases: Array<{ source: string; case_id: string; selector: string }> = []) =>
        ids.filter(id => omitsNamedCase({ ...selection, cases }, command, file, id, known));
    assert.deepEqual(omitted(`runner ${file} --only "^(adds|removes \\(all\\))$"`), ['adds twice']);
    assert.deepEqual(omitted(`runner ${file} --only "adds twice"`), ['adds', 'removes (all)']);
    assert.deepEqual(omitted('runner --only "^adds$"'), ['adds twice', 'removes (all)']);
    for (const filter of ['--test-skip-pattern=adds', '--test-skip-pattern=^adds$', '--deselect adds', '-k "not adds"']) {
        assert.deepEqual(omitted('runner ' + filter), ['adds'], filter);
    }
    assert.deepEqual(omitted(`runner ${file}::adds`), ['removes (all)'], 'a shorter name may select the longer case as well');
    assert.deepEqual(omitted(`runner ${file}`), []);
    assert.deepEqual(omitted('runner --suite cart'), [], 'a file-level name selects the whole file');
    assert.deepEqual(omitted(`runner ${file} --quiet other`), []);
    assert.deepEqual(omitted(`runner ${file} --only adds`, [{ source: file, case_id: 'adds', selector: 'adds' }]), [],
        'an explicit claim decides on its own');
});

test('a passing named filter covers only the cases it names; the rest are requested before review', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const ids = ['addsItem', 'removesItem', 'clearsCart', 'keepsTotal'];
    fs.writeFileSync(path.join(f.repoRoot, SOURCE), `// ${ids.join(', ')}\nprocess.exitCode = process.argv.includes('--fail') ? 1 : 0;\n`);
    runClassifyChangeCommand({ repoRoot: f.repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [SOURCE], outputPath: f.preflightPath });
    const bytes = fs.readFileSync(f.preflightPath);
    const matrix = [{ boundary_id: 'TB-FILTER', boundary: 'Command to native case evidence',
        authority_source: 'Task preflight', mutable_inputs: ['source and output'], integrity_evidence: ['source hashes'],
        canonical_reconstruction: 'Read genuine command evidence.', toctou_replay: 'Reject superseded executions.',
        negative_paths: [{ kind: 'other', scenario: 'Partial filter', expected_behavior: 'Request the missing cases.',
            evidence_files: ids.map(id => `${SOURCE}#${id}`) }] }];
    const phases = () => inspectQualityValidationPhases({ repoRoot: f.repoRoot, taskId: TASK, matrix, matrixRequired: true,
        preflight: JSON.parse(bytes.toString('utf8')), preflightSha256: validationDigest(bytes) })!.phases;
    const states = () => Object.fromEntries(phases().obligations.map(item => [item.target_id, item.execution]));
    const run = async (command: string, cases?: string[]) => (await runIntermediateCommandCommand({ repoRoot: f.repoRoot,
        taskId: TASK, commandSource: 'targeted-test', command, preflightPath: f.preflightPath,
        selectedCases: cases?.map(id => ({ source: SOURCE, case_id: id, selector: id })) })).exitCode;
    const hints = () => readFocusedCommandHints(f.repoRoot, TASK, { sources: [SOURCE],
        cases: ids.map(case_id => ({ source: SOURCE, case_id })) });

    assert.equal(await run(`node ${SOURCE} --only "^(addsItem|removesItem)$"`), 0);
    const partial = phases();
    assert.equal(partial.execution, 'PENDING');
    assert.deepEqual(states(), { addsItem: 'OBSERVED', removesItem: 'OBSERVED', clearsCart: 'PENDING', keepsTotal: 'PENDING' });
    const route = resolveFocusedRunBeforeChecklistRoute({ phases: partial, cliPrefix: 'garda', taskId: TASK,
        preflightPath: f.preflightPath });
    assert.ok(route?.reason.includes('clearsCart') && route.reason.includes('keepsTotal') && !route.reason.includes('addsItem'));
    assert.equal(hints(), null, 'the partial filter is not offered again');

    assert.equal(await run(`node ${SOURCE} --only clearsCart,keepsTotal`, ['clearsCart', 'keepsTotal']), 0);
    assert.equal(phases().execution, 'OBSERVED');

    const whole = `node ${SOURCE}`;
    assert.equal(await run(whole), 0);
    assert.equal(phases().execution, 'OBSERVED', 'a silent whole-file command still covers every case');
    assert.deepEqual(hints()?.map(item => item.command), [whole]);

    assert.notEqual(await run(`node ${SOURCE} --fail --only addsItem`), 0);
    assert.deepEqual([...new Set(Object.values(states()))], ['REJECTED'], 'a failed implicit run still supersedes every case');
});

test('a filter attached to one suite speaks only for the cases of that suite', () => {
    const cart = 'app/src/test/java/shop/CartTest.java', order = 'app/src/test/java/shop/OrderTest.java';
    const known = [[cart, 'addsItem'], [cart, 'rejectsEmpty'], [order, 'rejectsEmpty'], [order, 'cancels'], [order, 'late cancel']]
        .map(([source, case_id]) => ({ source, case_id }));
    const selection = { schema_version: 1 as const, cases: [],
        sources: [cart, order].map(path => ({ path, sha256: 'a'.repeat(64), size: 1, identity: path })) };
    const omitted = (command: string) => known.filter(item => omitsNamedCase(selection, command, item.source, item.case_id, known))
        .map(item => `${item.source === cart ? 'cart' : 'order'} ${item.case_id}`);
    // The command names an order case the checklist does not cite: the cited order cases still did not run.
    // A free-form title cannot be compared with a method name, so it is left to the review.
    for (const command of ['mvn -Dtest=CartTest#addsItem+rejectsEmpty,OrderTest#ships test',
        'gradle test --tests shop.CartTest --tests shop.OrderTest.ships'])
        assert.deepEqual(omitted(command), ['order rejectsEmpty', 'order cancels'], command);
    // The same case name in another suite is a different case.
    assert.deepEqual(omitted('mvn -Dtest=CartTest#rejectsEmpty,OrderTest#cancels test'), ['cart addsItem', 'order rejectsEmpty', 'order late cancel']);
    assert.deepEqual(omitted('gradle test --tests shop.CartTest.rejectsEmpty --tests shop.OrderTest.cancels'),
        ['cart addsItem', 'order rejectsEmpty', 'order late cancel']);
    assert.deepEqual(omitted('mvn -Dtest=CartTest#rejectsEmpty,OrderTest test'), ['cart addsItem'], 'a bare suite runs all its cases');
    assert.deepEqual(omitted('mvn -Dtest=CartTest,OrderTest test'), []);
    assert.deepEqual(omitted('mvn -Dtest=CartTest#*Item,OrderTest test'), [], 'a pattern can select any case');
    assert.deepEqual(omitted(`pytest ${cart}::addsItem ${order}::rejectsEmpty`), ['cart rejectsEmpty', 'order cancels', 'order late cancel']);
    assert.deepEqual(omitted(`pytest ${cart}::Nested ${order}`), [], 'a nested container can hold any case');
});

test('a suite filter keeps the selection rules of its own runner', () => {
    const omitted = (command: string, source: string, ids: string[], others: string[] = []) => {
        const known = [...ids.map(case_id => ({ source, case_id })), ...others.map(case_id => ({ source: 'tests/test_order.py', case_id }))];
        const selection = { schema_version: 1 as const, cases: [], sources: [...new Set(known.map(item => item.source))]
            .map(path => ({ path, sha256: 'a'.repeat(64), size: 1, identity: path })) };
        return ids.filter(id => omitsNamedCase(selection, command, source, id, known));
    };
    // Cargo takes the case filter as a separate argument.
    assert.deepEqual(omitted('cargo test --test cart adds', 'tests/cart.rs', ['adds', 'removes']), ['removes']);
    assert.deepEqual(omitted('cargo test --test cart', 'tests/cart.rs', ['adds', 'removes']), []);
    // Gradle repeats --tests, and a pattern can select further cases of the same suite.
    const cart = 'src/test/java/shop/CartTest.java';
    for (const pattern of ['*.CartTest.removes', 'shop.CartTest.rem*', '*.removes', '*removes', '*Cart*removes'])
        assert.deepEqual(omitted(`gradle test --tests shop.CartTest.adds --tests "${pattern}"`, cart, ['adds', 'removes', 'ships']), ['ships'], pattern);
    assert.deepEqual(omitted('gradle test --tests shop.CartTest.adds --tests "*.OrderTest.rem*"', cart, ['adds', 'removes']), ['removes']);
    assert.deepEqual(omitted('gradle test --tests shop.CartTest.adds --tests "shop.*"', cart, ['adds', 'removes']), []);
    assert.deepEqual(omitted('gradle test --tests shop.CartTest.adds', cart, ['addsItem']), ['addsItem'], 'a literal method is exact');
    // A pytest function is one case; a class holds any number of them.
    const python = 'tests/test_cart.py';
    assert.deepEqual(omitted(`pytest ${python}::test_add tests/test_order.py::test_remove`, python, ['test_remove', 'test_clear'], ['test_remove']),
        ['test_remove', 'test_clear']);
    assert.deepEqual(omitted(`pytest ${python}::TestCart::test_add[zero]`, python, ['test_add', 'test_clear']), ['test_clear']);
    assert.deepEqual(omitted(`pytest ${python}::TestCart tests/test_order.py::test_remove`, python, ['test_remove', 'test_clear'], ['test_remove']), []);
    assert.deepEqual(omitted('swift test --filter CartTests/testAdds', 'Tests/CartTests.swift', ['testAddsItem', 'testClears']), ['testClears']);
    // .NET filters ignore case, and their contains operator also selects longer names.
    assert.deepEqual(omitted('dotnet test --filter FullyQualifiedName~CartTests.adds', 'tests/CartTests.cs', ['AddsItem', 'Cancels']), ['Cancels']);
    assert.deepEqual(omitted('dotnet test --filter FullyQualifiedName=CartTests.adds', 'tests/CartTests.cs', ['AddsItem']), ['AddsItem']);
    assert.deepEqual(omitted('dotnet test --filter FullyQualifiedName~CartTests.addsitem', 'tests/CartTests.cs', ['AddsItem', 'Cancels']), ['Cancels']);
});

test('a reused suite filter that never selected the cited cases stops before the review is prepared', async t => {
    const f = prepareFixture();
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const suites = { 'tests/CartTest.java': ['addsItem', 'removesItem'], 'tests/OrderTest.java': ['cancels', 'refunds', 'ships'] };
    const runner = 'custom/suite-runner.js';
    fs.mkdirSync(path.join(f.repoRoot, 'tests'), { recursive: true });
    for (const [file, ids] of Object.entries(suites)) fs.writeFileSync(path.join(f.repoRoot, file), `// ${ids.join(', ')}\n`);
    fs.writeFileSync(path.join(f.repoRoot, runner), "console.log('selected cases passed');\n");
    runClassifyChangeCommand({ repoRoot: f.repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [SOURCE, runner, ...Object.keys(suites)], outputPath: f.preflightPath });
    const bytes = fs.readFileSync(f.preflightPath);
    const preflight = JSON.parse(bytes.toString('utf8'));
    const cited = Object.entries(suites).flatMap(([source, ids]) => ids.filter(id => id !== 'ships').map(case_id => ({ source, case_id })));
    const matrix = [{ boundary_id: 'TB-SUITE', boundary: 'Command to native case evidence',
        authority_source: 'Task preflight', mutable_inputs: ['source and output'], integrity_evidence: ['source hashes'],
        canonical_reconstruction: 'Read genuine command evidence.', toctou_replay: 'Reject superseded executions.',
        negative_paths: [{ kind: 'other', scenario: 'Partial suite filter', expected_behavior: 'Request the missing cases.',
            evidence_files: cited.map(item => `${item.source}#${item.case_id}`) }] }];
    const phases = () => inspectQualityValidationPhases({ repoRoot: f.repoRoot, taskId: TASK, matrix, matrixRequired: true,
        preflight, preflightSha256: validationDigest(bytes) })!.phases;
    const run = async (filter: string) => (await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `node ${runner} ${filter}`, preflightPath: f.preflightPath })).exitCode;
    const prepare = () => buildNativeCaseReviewCoverageContract({ repoRoot: f.repoRoot, reviewType: 'test', preflight,
        preflightPath: f.preflightPath, preflightSha256: validationDigest(bytes), sources: cited.map(item => ({
            source_identity: readValidationFile(f.repoRoot, item.source).identity, case_id: item.case_id,
            selector: item.case_id, syntax_status: 'UNRESOLVED' as const })) });

    assert.equal(await run('CartTest#addsItem+removesItem,OrderTest#ships'), 0);
    const partial = phases();
    assert.deepEqual(partial.obligations.map(item => [item.target_id, item.execution]),
        [['addsItem', 'OBSERVED'], ['removesItem', 'OBSERVED'], ['cancels', 'PENDING'], ['refunds', 'PENDING']]);
    const route = resolveFocusedRunBeforeChecklistRoute({ phases: partial, cliPrefix: 'garda', taskId: TASK,
        preflightPath: f.preflightPath });
    assert.equal(route?.nextGate, 'run-intermediate-command');
    assert.ok(route.reason.includes('OrderTest.java#cancels') && route.reason.includes('OrderTest.java#refunds')
        && !route.reason.includes('CartTest.java#'), route.reason);
    assert.throws(prepare, /cancels is not an authenticated successful execution/u);
    assert.equal(readFocusedCommandHints(f.repoRoot, TASK, { sources: Object.keys(suites), cases: cited }), null);

    assert.equal(await run('CartTest,OrderTest'), 0);
    const complete = phases();
    assert.equal(complete.execution, 'OBSERVED');
    assert.equal(new Set(complete.obligations.map(item => item.attempt_id)).size, 1, 'one complete run is reused for every case');
    assert.equal(prepare().validationObligations.length, cited.length);
});

test('binds each case to its latest matching native execution and preserves unrelated successful cases after failure', async t => {
    const f = await fixture(false, true);
    t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const firstRecord = f.obligations[0].case_execution!.record_path;
    const second = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `node ${SECOND_SOURCE} --select ${SECOND_CASE}`,
        preflightPath: f.preflightPath });
    assert.equal(second.exitCode, 0, second.outputLines.join('\n'));
    const secondSource = { source_identity: readValidationFile(f.repoRoot, SECOND_SOURCE).identity,
        case_id: SECOND_CASE, selector: SECOND_CASE, syntax_status: 'UNRESOLVED' as const };
    const read = (sources = [...f.sources, secondSource]) => readNativeCaseObligations({
        repoRoot: f.repoRoot, taskId: TASK, preflightPath: f.preflightPath,
        preflightSha256: f.preflightSha256, scopeContentSha256: f.preflight.metrics.scope_content_sha256, sources });
    const obligations = read();
    assert.equal(obligations[0].case_execution!.record_path, firstRecord);
    assert.notEqual(obligations[1].case_execution!.record_path, firstRecord);
    const entries = obligations.map((binding, index) => ({
        obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: {
            binding_sha256: validationDigest(binding), execution_sha256: binding.case_execution!.record_sha256,
            output_sha256: binding.case_execution!.output_sha256, outcome: 'PASSED',
            evidence_quote: index === 0 ? XML : SECOND_XML,
            reasoning: 'The exact selected source and case assertion completed in its own retained native invocation.'
        }
    }));
    assert.deepEqual(getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations, entries,
        requirePassed: true }), []);
    const failed = await runIntermediateCommandCommand({ repoRoot: f.repoRoot, taskId: TASK,
        commandSource: 'targeted-test', command: `node ${SOURCE} --select invalid-selection`,
        preflightPath: f.preflightPath });
    assert.notEqual(failed.exitCode, 0);
    const timeline = fs.readFileSync(path.join(f.repoRoot,
        `garda-agent-orchestrator/runtime/task-events/${TASK}.jsonl`), 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line));
    const failure = timeline.at(-1);
    assert.equal(failure.event_type, 'INTERMEDIATE_COMMAND_RUN');
    assert.equal(failure.details.exit_code, 1);
    assert.equal(failure.details.command, `node ${SOURCE} --select invalid-selection`);
    assert.equal(read([secondSource])[0].case_execution!.record_path, obligations[1].case_execution!.record_path);
    assert.throws(() => read(f.sources), /latest|failed|successful|execution/iu);
});

test('rejects forged and changed native case evidence for opaque XML and Unicode sources', async t => {
    const f = await fixture(); t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    assert.equal(f.obligations.length, 1);
    const binding = f.obligations[0], execution = binding.case_execution!;
    assert.equal(binding.result_status, 'UNRESOLVED');
    const projected = buildNativeCaseReviewCoverageContract({ ...f, reviewType: 'test' });
    assert.deepEqual(projected.contract.obligations.find(item => item.kind === 'validation')?.validation_binding, binding);
    assert.throws(() => buildNativeCaseReviewCoverageContract({ ...f, reviewType: 'test',
        preflight: { ...f.preflight, changed_files: [] } }), /actual retained classification/u);
    // In-memory resolution input only; this is not a delegated review or accepted task receipt.
    const resolution = { binding_sha256: validationDigest(binding), execution_sha256: execution.record_sha256,
        output_sha256: execution.output_sha256, outcome: 'PASSED', evidence_quote: XML,
        reasoning: 'The retained XML identifies the exact selected case after its actual empty-payment assertion ran.' };
    const inspect = (case_resolution: unknown) => getNativeCaseResolutionViolations({ repoRoot: f.repoRoot,
        obligations: f.obligations, entries: [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution }], requirePassed: true });
    assert.deepEqual(inspect(resolution), []);
    for (const outcome of [['PASSED'], { toString: null }]) {
        assert.notEqual(getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations: f.obligations,
            entries: [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`,
                case_resolution: { ...resolution, outcome } }] }).length, 0);
    }
    const hash = 'e'.repeat(64), contract = projected.contract;
    const reviewExecution = buildReviewRemediationReviewContract({ taskId: TASK, reviewType: 'test',
        preflightSha256: f.preflightSha256, fullReviewScope: projected.changedFiles });
    // A complete validator input backed by the actual process, not a reviewer receipt.
    const report = JSON.parse(buildReviewerFindingsOutputTemplateJson({ taskId: TASK, reviewType: 'test',
        reviewContextSha256: hash, treeStateSha256: hash, coverageContract: contract,
        reviewExecutionContract: reviewExecution }));
    const evidence = [{ location: `${SOURCE}:1`, observation: 'Inspected the selected empty-payment assertion and actual retained XML.' }];
    report.validation_notes = [{ id: 'N-001', topic: 'complete-scope-sweep',
        note: 'Complete native-case report validator input; no delegated acceptance is claimed.', evidence }];
    report.coverage_ledger.entries = contract.obligations.map(item => ({ obligation_id: item.id, evidence,
        finding_ids: [], ...(item.kind === 'validation' ? { case_resolution: resolution } : {}) }));
    report.reviewer_notes = ['Validator input only; no task verdict or native receipt.'];
    const validateReport = (value: unknown) => validateReviewFindingsReport(value, { repoRoot: f.repoRoot,
        expectedTaskId: TASK, expectedReviewType: 'test', expectedCoverageContract: contract,
        expectedCoverageObligationIds: contract.obligations.map(item => item.id),
        expectedChangedFilePaths: projected.changedFiles, expectedReviewContextSha256: hash,
        expectedTreeStateSha256: hash, expectedReviewExecutionContract: reviewExecution });
    const accepted = validateReport(report);
    assert.equal(accepted.valid, true, accepted.violations.join('\n'));
    for (const quote of ['invented result', 'x'.repeat(4097), '😀'.repeat(4097)]) {
        const rejectedReport = structuredClone(report);
        const entry = rejectedReport.coverage_ledger.entries.find((item: { case_resolution?: unknown }) => item.case_resolution);
        entry.case_resolution.evidence_quote = quote;
        const rejected = validateReviewFindingsContract({ content: JSON.stringify(rejectedReport), repoRoot: f.repoRoot,
            expectedTaskId: TASK, expectedReviewType: 'test', coverageContract: contract,
            expectedReviewContextSha256: hash, expectedTreeStateSha256: hash,
            expectedReviewExecutionContract: reviewExecution });
        assert.equal(rejected.valid, false);
        if (quote === 'invented result') {
            const violations = rejected.violations.filter(item => item.includes('quotation is absent'));
            assert.equal(violations.length, 1, rejected.violations.join('\n'));
            const diagnostic = classifyReviewOutputCorrectionDiagnostics(violations)[0];
            assert.equal(diagnostic.code, 'EVIDENCE_QUOTE_NOT_FOUND');
            assert.match(diagnostic.message, /one contiguous excerpt/u);
            assert.equal(diagnostic.mechanically_correctable, false);
            assert.equal(diagnostic.category, 'semantic');
        } else {
            assert.ok(rejected.violations.some(item => /evidence_quote.*4097.*4096/u.test(item)), rejected.violations.join('\n'));
        }
    }
    assert.equal(validateReport({ ...report, outcome: 'PASSED' }).valid, false);
    assert.equal(validateReport({ ...report, reviewer_notes: [{ outcome: 'PASSED' }] }).valid, false);
    const foreignResolution = structuredClone(report);
    foreignResolution.coverage_ledger.entries[0].case_resolution = resolution;
    assert.equal(validateReport(foreignResolution).valid, false);
    assert.notEqual(getNativeCaseResolutionViolations({ obligations: f.obligations,
        entries: [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: resolution }],
        requirePassed: true }).length, 0);
    const nativeFs = require('node:fs') as typeof fs;
    const originalRead = nativeFs.readSync;
    let reads = 0;
    const spy = t.mock.method(nativeFs, 'readSync', (...args: unknown[]) => {
        reads += 1; return Reflect.apply(originalRead, nativeFs, args);
    });
    inspect(resolution); const singleReads = reads; reads = 0;
    // Replicated constructor bindings measure batch I/O only, not twenty native cases or reviews.
    const replicas = Array.from({ length: 20 }, (_, index) => ({ ...binding, id: validationDigest([binding.id, index]) }));
    assert.deepEqual(getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations: replicas,
        entries: replicas.map(item => ({ obligation_id: `VALIDATION-${item.id.toUpperCase()}`,
            case_resolution: { ...resolution, binding_sha256: validationDigest(item) } })), requirePassed: true }), []);
    assert.ok(singleReads > 0); assert.equal(reads, singleReads);
    spy.mock.restore();
    assert.notEqual(inspect({ ...resolution, evidence_quote: 'invented result' }).length, 0);
    assert.notEqual(inspect({ ...resolution, binding_sha256: 'a'.repeat(64) }).length, 0);
    assert.notEqual(inspect({ ...resolution, outcome: 'SKIPPED' }).length, 0);
    const record = fs.readFileSync(execution.record_path);
    fs.appendFileSync(execution.record_path, '\nchanged record');
    assert.notEqual(inspect(resolution).length, 0);
    fs.writeFileSync(execution.record_path, record);
    fs.appendFileSync(path.join(f.repoRoot, SOURCE), '// changed source\n');
    assert.notEqual(inspect(resolution).length, 0);
});

test('preserves reviewed and carried reports only when the capture binding is unchanged', () => {
    const report = { declarations: [{ path: 'report.xml', max_bytes: 4096 }], start_sha256: 'a'.repeat(64), evidence_directory: 'retained' };
    assert.ok(canRetainNativeReport(report, undefined));
    assert.ok(canRetainNativeReport(report, structuredClone(report)));
    assert.equal(canRetainNativeReport(undefined, report), false);
    assert.equal(canRetainNativeReport(report, { ...report, start_sha256: 'b'.repeat(64) }), false);
    assert.equal(canRetainNativeReport(report, { ...report, declarations: [{ path: 'new.xml', max_bytes: 4096 }] }), false);
});

test('rejects missing selected-case execution despite exit zero', async t => {
    const f = await fixture(true); t.after(() => fs.rmSync(f.repoRoot, { recursive: true, force: true }));
    const binding = f.obligations[0], execution = binding.case_execution!;
    const result = getNativeCaseResolutionViolations({ repoRoot: f.repoRoot, obligations: f.obligations,
        entries: [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: {
            binding_sha256: validationDigest(binding), execution_sha256: execution.record_sha256,
            output_sha256: execution.output_sha256, outcome: 'UNRESOLVED', evidence_quote: '',
            reasoning: 'The process printed readiness only; the selected assertion was not executed.'
        } }], requirePassed: true });
    assert.ok(result.some(item => item.includes('UNRESOLVED')));
    assert.equal(binding.result_status, 'UNRESOLVED');
    const { contract } = buildNativeCaseReviewCoverageContract({ ...f, reviewType: 'test' });
    assert.deepEqual(unresolvedTerminalCases(result, contract), [binding]);
    assert.deepEqual(unresolvedTerminalCases([...result, 'Malformed JSON'], contract), []);
    assert.deepEqual(unresolvedTerminalCases([result[0].replace(binding.id.toUpperCase(), '0'.repeat(64))], contract), []);
    assert.deepEqual(unresolvedTerminalCases([result[0].replace('UNRESOLVED', 'FAILED')], contract), []);
});

test('a passing run of one command that did not bind a case neither proves nor hides it; a newer failed run still does', async t => {
    // One class-level command serves the RED/GREEN class case and the checklist method cases.
    const SHARED = 'custom/Набор.case', X = 'Набор::acceptsCard', Y = 'Набор::rejectsCard', RUNNER = 'custom/Набор.runner';
    const repoRoot = createTempRepo(); t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const config = path.join(repoRoot, 'garda-agent-orchestrator/live/config');
    fs.mkdirSync(config, { recursive: true });
    fs.copyFileSync(path.resolve('template/config/profiles.json'), path.join(config, 'profiles.json'));
    seedTaskQueue(repoRoot, TASK); seedInitAnswers(repoRoot); initializeGitRepo(repoRoot);
    assert.equal(runEnterTaskMode({ repoRoot, taskId: TASK, entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2,
        taskSummary: 'Shared command cases', provider: 'Codex' }).exitCode, 0);
    loadTaskEntryRulePack(repoRoot, TASK); runHandshakeForTask(repoRoot, TASK); runShellSmokeForTask(repoRoot, TASK);
    fs.mkdirSync(path.join(repoRoot, 'custom'));
    fs.writeFileSync(path.join(repoRoot, SHARED), `// ${X}\n// ${Y}\n`);
    // The case source is not an operand: only an explicit --selected-case binds it, as with a Maven -Dtest class.
    fs.writeFileSync(path.join(repoRoot, RUNNER), "process.exitCode = require('node:fs').existsSync('shared-fails') ? 3 : 0;\n");
    const preflightPath = path.join(repoRoot, 'garda-agent-orchestrator/runtime/reviews', `${TASK}-preflight.json`);
    runClassifyChangeCommand({ repoRoot, taskId: TASK, taskIntent: 'Shared command cases', changedFiles: [SHARED, RUNNER], outputPath: preflightPath });
    const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    const command = `node ${RUNNER} ${X} ${Y}`;
    const run = (caseId?: string) => runIntermediateCommandCommand({ repoRoot, taskId: TASK, commandSource: 'targeted-test', command,
        selectedCases: caseId ? [{ source: SHARED, case_id: caseId, selector: caseId }] : undefined, preflightPath });
    const read = (caseIds: string[]) => readNativeCaseObligations({ repoRoot, taskId: TASK, preflightPath,
        preflightSha256: validationDigest(fs.readFileSync(preflightPath)), scopeContentSha256: preflight.metrics.scope_content_sha256,
        sources: caseIds.map(case_id => ({ source_identity: readValidationFile(repoRoot, SHARED).identity, case_id, selector: case_id,
            syntax_status: 'UNRESOLVED' as const })) });
    const records: string[] = [];
    for (const caseId of [X, Y, undefined]) {
        const result = await run(caseId);
        assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
        records.push(result.outputLines.find(line => line.startsWith('ArtifactPath: '))!.slice(14));
    }
    const [forX, forY] = read([X, Y]);
    assert.equal(path.resolve(forX.case_execution!.record_path), path.resolve(records[0]), 'X keeps its own passing run');
    assert.equal(path.resolve(forY.case_execution!.record_path), path.resolve(records[1]), 'Y keeps its own passing run');
    fs.writeFileSync(path.join(repoRoot, 'shared-fails'), 'fail');
    assert.notEqual((await run(Y)).exitCode, 0);
    assert.throws(() => read([X]), /latest matching command.+not an authenticated successful execution/u,
        'a newer failed run of the same command supersedes the older PASS even when it selected another case');
    assert.throws(() => read([Y]), /latest matching command.+not an authenticated successful execution/u);
});
