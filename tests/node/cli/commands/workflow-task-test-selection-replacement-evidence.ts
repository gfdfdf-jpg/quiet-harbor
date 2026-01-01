import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    readRecordedOutOfScopeFailures, readSupersededRecordedFailures, recordedFailureAwaitsCorrectedRun,
    recordedFailureTestNames, recordedOutOfScopeNotice
} from '../../../../src/gates/full-suite/recorded-out-of-scope-failures';
import { recordedOutOfScopeFollowUpViolations } from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { appendMandatoryTaskEvent, readTaskTimelineJsonlEntries } from '../../../../src/gate-runtime/task-events';
import { loadPostPreflightRulePack } from './gate-test-helpers';
import { runCompileGateCommand } from '../../../../src/cli/commands/gates';
import { buildTaskValidationPlan, type TaskValidationPlan } from '../../../../src/core/task-validation-plan';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { resolvePostReviewLifecycleDecisionRouteFromState } from '../../../../src/gates/next-step/next-step-post-review-routes';
import { fileSha256, stringSha256 } from '../../../../src/gate-runtime/hash';
import { parseCanonicalActiveTaskQueue } from '../../../../src/core/task-md-table';
import { buildFullSuiteTimeoutRepairTaskProposal, reportsZeroTests } from '../../../../src/gates/full-suite/full-suite-validation-results';
import {
    TASK_ID, TARGET, SECOND_TARGET, capture, fixture, prepareChangedTestPreflight, select, nativeSuite,
    materialize
} from './workflow-task-test-selection-fixtures';

function appendReplacementEvidence(f: ReturnType<typeof fixture>, command: string, plan: TaskValidationPlan,
    replacement: string, passActor = 'gate', timeoutProposal?: ReturnType<typeof buildFullSuiteTimeoutRepairTaskProposal>,
    failedTest?: { file: string; name: string }, failureLine?: string, failureKind?: string, failedInvocation = 1, zeroTests = false, truncated = false): void {
    const entered = readTaskTimelineJsonlEntries(f.timeline).find(entry => entry.record?.event_type === 'TASK_MODE_ENTERED')!;
    const entryHash = stringSha256(entered.rawLine.trim())!;
    const preflightHash = 'a'.repeat(64);
    const cycleBinding = { task_id: TASK_ID, preflight_sha256: preflightHash };
    const outcome = timeoutProposal ? { timed_out: true, exit_code: null, timeout_policy: {
        timeout_blocker: true, timeout_retry_count: 1, max_attempts: 2, attempts_exhausted: true,
        attempts: [1, 2].map(attempt => ({ attempt, timed_out: true, exit_code: null })),
        repair_task_proposal: timeoutProposal
    } } : { exit_code: 1 };
    const refs = failedTest ? [failedTest.file] : [];
    const artifact = { status: 'FAILED', command, cycle_binding: cycleBinding, task_test_validation_plan: plan, ...outcome,
        ...(failureLine ? { failure_chunks: [[failureLine]], task_test_process_evidence: {
            invocations: Array.from({ length: failedInvocation + 1 }, (_, invocation) => ({
                invocation, exit_code: invocation === failedInvocation ? 1 : 0
            }))
        } } : {}),
        ...(failureKind ? { failure_evidence: { failure_kind: failureKind } } : {}),
        ...(failedTest ? { out_of_scope_failure_refs: refs, out_of_scope_failed_tests: [failedTest] } : {}) };
    const artifactPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`);
    const artifactSha = stringSha256(JSON.stringify(artifact, null, 2) + '\n')!;
    appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Failed test command fixture.', {
        command, ...outcome, command_executed: true, cycle_binding: cycleBinding,
        artifact_path: artifactPath, artifact_sha256: artifactSha
    }, { actor: 'gate' });
    const failure = readTaskTimelineJsonlEntries(f.timeline).at(-1)!;
    appendMandatoryTaskEvent(f.bundle, TASK_ID, 'TASK_TEST_SELECTION_RECORDED', 'PASS', 'Changed test selection fixture.', {
        task_test_selection_authority: { task_id: TASK_ID, workspace_root: f.root, task_mode_entry_sha256: entryHash,
            preflight_sha256: preflightHash, command: replacement, targets: plan.targets,
            recorded_out_of_scope_failures: [{ task_id: TASK_ID, task_mode_entry_sha256: entryHash,
                failure_event_sha256: stringSha256(failure.rawLine.trim()), command, failing_tests: refs, attribution: failedTest ? 'attributed' : 'not attributed',
                artifact_path: artifactPath, artifact_sha256: artifactSha, artifact }] }
    }, { actor: 'task-selection-command' });
    if (timeoutProposal) return;
    appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_PASSED', 'PASS', 'Replacement test result fixture.', {
        command: replacement, exit_code: 0, cycle_binding: cycleBinding, reported_zero_tests: reportsZeroTests(zeroTests ? ['0 tests executed'] : ['10 tests executed']),
        ...(truncated ? { output_truncated: true } : {})
    }, { actor: passActor });
}

export function registerReplacementEvidenceTests(): void {
    test('two recorded timeouts create the proposed child without launching the failed command again', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, flakyUnrelated: true });
        try {
            const queue = path.join(f.root, 'TASK.md');
            fs.appendFileSync(queue, `| ${TASK_ID}-1 | TODO | P2 | app | Other child | fixture | 2026-10-07 | balanced | Already allocated. |\n`);
            const flag = path.join(f.root, '.git/flaky-once');
            fs.writeFileSync(flag, '');
            const proposal = buildFullSuiteTimeoutRepairTaskProposal(TASK_ID, f.root);
            const command = `node --test ${SECOND_TARGET}`;
            const plan = buildTaskValidationPlan(command, [{ path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! }]);
            appendReplacementEvidence(f, command, plan, `node --test ${TARGET}`, 'gate', proposal);
            const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.equal(record.artifact.timed_out, true);
            for (let attempt = 0; attempt < 2; attempt++) {
                const result = await materialize(f.root);
                assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
                assert.ok(fs.existsSync(flag), 'a third launch would consume the flag');
                const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(queue, 'utf8')).rows;
                const grouped = rows.filter(row => row.notes.includes('out_of_scope_follow_up=grouped'));
                assert.deepEqual(grouped.map(row => row.taskId), [proposal.suggested_task_id]);
                assert.equal(proposal.suggested_task_id, `${TASK_ID}-2`);
                assert.ok(grouped[0].notes.includes(record.failure_event_sha256));
                assert.doesNotMatch(grouped[0].notes, /; Recheck:/u);
                assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            }
        } finally { f.cleanup(); }
    });

    for (const unavailable of [true, false]) {
        test('a timeout preview reports its live binding when ' + (unavailable ? 'unavailable' : 'occupied'), async () => {
            const f = fixture({ noPlanned: true, disableQuality: true, flakyUnrelated: true });
            try {
                const queue = path.join(f.root, 'TASK.md');
                const proposal = buildFullSuiteTimeoutRepairTaskProposal(TASK_ID, f.root);
                if (unavailable) proposal.preview_unavailable = true;
                const command = 'node --test ' + SECOND_TARGET;
                const plan = buildTaskValidationPlan(command, [{ path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! }]);
                appendReplacementEvidence(f, command, plan, 'node --test ' + TARGET, 'gate', proposal);
                fs.appendFileSync(queue, '| ' + proposal.suggested_task_id + ' | TODO | P2 | app | Other child | fixture | 2026-10-07 | balanced | Already allocated. |\n');
                const result = await materialize(f.root);
                assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
                assert.match(result.outputLines.join('\n'), unavailable ? /preview was unavailable.*-2/u : /preview changed from .*-1 to .*-2/u);
                const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(queue, 'utf8')).rows;
                assert.equal(rows.filter(row => row.taskId === proposal.suggested_task_id && row.notes.includes('Already allocated')).length, 1);
                assert.deepEqual(rows.filter(row => row.notes.includes('out_of_scope_follow_up=grouped')).map(row => row.taskId), [TASK_ID + '-2']);
            } finally { f.cleanup(); }
        });
    }

    test('a named failure before timeout keeps its proposed child despite another open matching row', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, flakyUnrelated: true });
        try {
            const queue = path.join(f.root, 'TASK.md');
            const test = { file: SECOND_TARGET, name: 'ModuleBoundaryTest' };
            const name = `${test.file}#${test.name}`;
            const prior = 'Child of `T-PRIOR-1`. out_of_scope_follow_up=grouped; '
                + `out_of_scope_parent=T-PRIOR-1 out_of_scope_failure=${'a'.repeat(64)}; Failing tests: ${name}; Prior issue.`;
            fs.appendFileSync(queue, `| T-PRIOR-1-3 | TODO | P1 | tests | Prior failure | fixture | 2026-11-06 | balanced | ${prior} |\n`);
            const proposal = buildFullSuiteTimeoutRepairTaskProposal(TASK_ID, f.root);
            const command = `node --test ${SECOND_TARGET}`;
            const plan = buildTaskValidationPlan(command, [{ path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! }]);
            appendReplacementEvidence(f, command, plan, `node --test ${TARGET}`, 'gate', proposal, test);
            const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.deepEqual(recordedFailureTestNames(record.artifact, record.failing_tests), [name]);
            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.deepEqual(result.outputLines, [`RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED ${proposal.suggested_task_id}`]);
            const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(queue, 'utf8')).rows;
            assert.equal(rows.find(row => row.taskId === 'T-PRIOR-1-3')?.notes, prior);
            assert.ok(rows.find(row => row.taskId === proposal.suggested_task_id)?.notes.includes(record.failure_event_sha256));
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    for (const scenario of ['whole suite', 'unauthenticated replacement'] as const) {
        test(`a ${scenario} still requires the original failure recheck`, async () => {
            const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
            try {
                const broad = scenario === 'whole suite';
                const command = broad ? 'node --test' : `node --test ${SECOND_TARGET}`;
                const target = { path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! };
                const declaration = broad ? { targets: [{ path: target.path, entrypoint: '--test', reason: 'Discover all tests.' }] } : {};
                const plan = buildTaskValidationPlan(command, [target], declaration);
                appendReplacementEvidence(f, command, plan, `node --test --test-reporter=tap ${target.path}`,
                    broad ? 'gate' : 'agent');

                const result = await materialize(f.root);
                assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
                assert.deepEqual(result.outputLines, [`RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED ${TASK_ID}-1`]);
                assert.match(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /; Recheck: it exited 1/u);
            } finally { f.cleanup(); }
        });
    }

    test('a covering replacement PASS followed by a later test run still requires the original failure recheck', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const command = `node --test ${SECOND_TARGET}`;
            const target = { path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! };
            appendReplacementEvidence(f, command, buildTaskValidationPlan(command, [target]), `node --test --test-reporter=tap ${target.path}`);
            // A later run may describe other code: the covering PASS is no longer the latest test evidence.
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_PASSED', 'PASS', 'Later narrower run fixture.', {
                command: 'node --test other.test.js', exit_code: 0, cycle_binding: { task_id: TASK_ID, preflight_sha256: 'a'.repeat(64) }
            }, { actor: 'gate' });

            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.deepEqual(result.outputLines, [`RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED ${TASK_ID}-1`]);
            assert.match(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /; Recheck: it exited 1/u);
        } finally { f.cleanup(); }
    });

    test('a second covering selection with its own PASS still settles the recorded failure without a rerun', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const command = `node --test ${SECOND_TARGET}`;
            const target = { path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! };
            const replacement = `node --test --test-reporter=tap ${target.path}`;
            appendReplacementEvidence(f, command, buildTaskValidationPlan(command, [target]), replacement);
            // The agent records the same covering selection again and its PASS is again the latest test evidence.
            const selection = readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'TASK_TEST_SELECTION_RECORDED').at(-1)!;
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'TASK_TEST_SELECTION_RECORDED', 'PASS', 'Second covering selection fixture.',
                selection.record!.details as Record<string, unknown>, { actor: 'task-selection-command' });
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_PASSED', 'PASS', 'Second replacement result fixture.', {
                command: replacement, exit_code: 0, cycle_binding: { task_id: TASK_ID, preflight_sha256: 'a'.repeat(64) }
            }, { actor: 'gate' });

            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.doesNotMatch(result.outputLines.join('\n'), /RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED/u);
            assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /out_of_scope_follow_up=grouped/u);
        } finally { f.cleanup(); }
    });

    test('only an explicit empty test summary invalidates replacement evidence', () => {
        for (const summary of ['# tests 0', 'Tests run: 0', 'No tests found.', '0 tests executed']) {
            assert.equal(reportsZeroTests([summary]), true, summary);
        }
        assert.equal(reportsZeroTests([]), false);
        assert.equal(reportsZeroTests(['ok 1 - handles no tests found', 'Tests run: 10', '0 tests failed']), false);
    });

    for (const scenario of ['path only', 'other invocation failed', 'zero tests', 'incomplete output', 'changed flag', 'actual failure', 'assertion', 'removed target'] as const) {
        test('corrected test selection with a relative path: ' + scenario, () => {
            const f = fixture({ noPlanned: true, disableQuality: true });
            try {
                const relative = 'test/total.case', file = 'module/' + relative;
                const command = 'runner first.case && runner --all ' + relative;
                const plan = buildTaskValidationPlan(command, ['first.case', file].map(path => ({ path, sha256: 'b'.repeat(64) })),
                    { targets: [{ path: file, entrypoint: relative, reason: 'Relative to module' }] });
                const replacement = (scenario === 'removed target' ? '' : 'runner first.case && ')
                    + (scenario === 'changed flag' ? 'runner --skip ' : 'runner --all ') + file;
                appendReplacementEvidence(f, command, plan, replacement, 'gate', undefined, undefined,
                    scenario === 'actual failure' ? 'AssertionError: entry not found in test/total.case'
                        : 'Failed to load "test/total.case": Does not exist.', scenario === 'assertion' ? 'assertion' : undefined,
                    scenario === 'other invocation failed' ? 0 : 1, scenario === 'zero tests', scenario === 'incomplete output');
                const records = readRecordedOutOfScopeFailures(f.root, TASK_ID);
                assert.equal(records.length, 1);
                const resolved = readSupersededRecordedFailures(f.root, TASK_ID, records);
                assert.equal(resolved.get(records[0].failure_event_sha256), scenario === 'path only' ? replacement : undefined);

                const awaits = () => recordedFailureAwaitsCorrectedRun(f.root, TASK_ID, records);
                const selection = readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'TASK_TEST_SELECTION_RECORDED').at(-1)!;
                const selectAgain = () => appendMandatoryTaskEvent(f.bundle, TASK_ID, 'TASK_TEST_SELECTION_RECORDED', 'PASS', 'Repeated selection fixture.',
                    selection.record!.details as Record<string, unknown>, { actor: 'task-selection-command' });
                const fail = (executed: boolean) => appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Corrected run fixture.',
                    { command: replacement, exit_code: executed ? 1 : null, command_executed: executed }, { actor: 'gate' });
                const corrected = scenario === 'path only' || scenario === 'zero tests' || scenario === 'incomplete output';
                assert.equal(awaits(), false, 'the corrected selection already ran');
                selectAgain();
                assert.equal(awaits(), corrected);
                fail(false);
                assert.equal(awaits(), corrected, 'a refusal before the process started is not a run');
                fail(true);
                assert.equal(awaits(), false, 'a failed corrected run ends the wait');
                selectAgain();
                assert.equal(awaits(), corrected);
                appendMandatoryTaskEvent(f.bundle, TASK_ID, 'COHERENT_CYCLE_RESTARTED', 'PASS', 'Cycle boundary fixture.', {}, { actor: 'gate' });
                assert.equal(awaits(), false, 'a new cycle never inherits the wait');
            } finally { f.cleanup(); }
        });
    }

    test('next-step runs a corrected test path before it offers a follow-up for the missing path', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, afterCompile: true });
        try {
            const relative = 'tests/total.test.js', file = 'module/' + relative;
            fs.mkdirSync(path.join(f.root, 'module/tests'), { recursive: true });
            const preflightPath = prepareChangedTestPreflight(f, file);
            const reason = `${TASK_ID} verifies ${file}`;
            assert.ok(select(f.root, { command: `node --test ${relative}`, targets: [], reason, extra: ['--task-test-plan',
                JSON.stringify({ targets: [{ path: file, entrypoint: relative, reason: 'Path relative to the module.' }] })] }));
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const missing = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.notEqual(missing.exitCode, 0, missing.outputText);

            // Runner wording differs between versions: keep the real process evidence and use one neutral missing-file line.
            const failure = readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED').at(-1)!;
            const details = { ...failure.record!.details as Record<string, unknown> };
            const artifactPath = String(details.artifact_path);
            const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
            artifact.failure_chunks = [[`ENOENT: no such file or directory, open '${relative}'`]];
            for (const record of [artifact, details]) {
                record.in_scope_failure_detected = false;
                for (const key of ['failure_evidence', 'out_of_scope_failure_refs', 'out_of_scope_audit_verdict', 'out_of_scope_failure_detected']) delete record[key];
            }
            fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2) + '\n');
            details.artifact_sha256 = fileSha256(artifactPath)!;
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Missing test path fixture.', details, { actor: 'gate' });

            assert.ok(select(f.root, { command: `node --test ${file}`, targets: [file], reason }));
            const records = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.equal(records.length, 1);
            assert.equal(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID).length, 1, 'the recorded failure stays tracked');
            const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(route.next_gate, 'full-suite-validation', route.reason);

            const passed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(passed.exitCode, 0, passed.outputText);
            assert.equal(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).next_gate, 'materialize-review-follow-up-tasks');
            const result = await materialize(f.root);
            assert.match(result.outputLines.join('\n'), /RECORDED_FAILURE_PASSED_ON_RECHECK/u);
            assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /out_of_scope_follow_up=grouped/u);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    test('the closeout follow-up waits only while the corrected test run is pending', () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const command = `node --test ${SECOND_TARGET}`;
            const target = { path: SECOND_TARGET, sha256: fileSha256(path.join(f.root, SECOND_TARGET))! };
            appendReplacementEvidence(f, command, buildTaskValidationPlan(command, [target]), `node --test ${TARGET}`);
            const reviewsRoot = path.join(f.bundle, 'runtime/reviews');
            const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
            const route = (correctedTestRunPending: boolean) => resolvePostReviewLifecycleDecisionRouteFromState({
                repoRoot: f.root, eventsRoot: path.join(f.bundle, 'runtime/task-events'), reviewsRoot, taskId: TASK_ID, cliPrefix: 'garda',
                preflight: null, preflightPath, preflightCommandPath: preflightPath, preflightSha256: null, taskMode: null, taskModePath: null,
                reviewGateAlreadyPassed: true, requiredReviewTypes: [], requiredReviews: {}, reviewPolicyMode: 'strict_sequential',
                reviewStates: [], correctedTestRunPending,
                closeoutState: { requiredReviewsGatePassed: true, zeroDiffNoReviewCloseout: false, docImpactGatePassed: true,
                    docImpactCompatibilityHint: '', docImpactCommand: 'doc-impact', fullSuiteEnabled: true, fullSuiteGatePassed: false,
                    fullSuiteNotRequiredForDocsOnly: false, fullSuitePlacement: 'before_completion', fullSuiteConfigPath: 'workflow-config.json',
                    fullSuiteCommandText: command, fullSuiteTimeoutForecastLine: null, fullSuiteCommand: 'task-test-validation',
                    projectMemoryRequired: false, projectMemoryEvidenceCurrent: false, projectMemoryVisibleSummaryLine: '',
                    projectMemoryAffectedMemoryFiles: [], projectMemoryViolations: [], projectMemoryCommand: 'project-memory',
                    completionGatePassed: false, completionCommand: 'completion' }
            });
            assert.equal(route(true).nextGate, 'full-suite-validation');
            assert.equal(route(false).nextGate, 'materialize-review-follow-up-tasks');
        } finally { f.cleanup(); }
    });

    test('adding Maven -am with the same module and test selector needs no follow-up', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true });
        try {
            const target = { path: 'backend/application/src/test/java/example/WidgetTest.java', sha256: 'b'.repeat(64) };
            const command = 'mvn -f backend/pom.xml -pl application -Dtest=WidgetTest verify';
            const replacement = command.replace('-Dtest', '-am -Dtest');
            appendReplacementEvidence(f, command, buildTaskValidationPlan(command, [target]), replacement);

            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.match(result.outputLines.join('\n'), /RECORDED_FAILURE_PASSED_ON_RECHECK/u);
            assert.ok(recordedOutOfScopeNotice(f.root, TASK_ID).includes(`passed with '${replacement}'`));
            assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /out_of_scope_follow_up=grouped/u);
        } finally { f.cleanup(); }
    });
}
