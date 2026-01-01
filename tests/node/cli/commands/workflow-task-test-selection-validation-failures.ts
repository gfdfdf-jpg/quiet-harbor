import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED, readRecordedOutOfScopeFailures, recordedOutOfScopeNotice
} from '../../../../src/gates/full-suite/recorded-out-of-scope-failures';
import { recordedOutOfScopeFollowUpViolations } from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { formatCompletionGateResult } from '../../../../src/gates/completion/completion-reporting';
import { buildGuardedCommandHelpText } from '../../../../src/cli/commands/cli-help-output';
import { appendMandatoryTaskEvent, inspectTaskEventFile, readTaskTimelineJsonlEntries } from '../../../../src/gate-runtime/task-events';
import { loadPostPreflightRulePack, runGit } from './gate-test-helpers';
import { runCompileGateCommand } from '../../../../src/cli/commands/gates';
import { validationDigest } from '../../../../src/core/project-validation-identity';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { taskTestExecutionProofSatisfied } from '../../../../src/gates/full-suite/task-test-execution-proof';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { buildFullSuiteValidationEvidence } from '../../../../src/gates/review-context/review-context-validation-evidence';
import { fileSha256, stringSha256 } from '../../../../src/gate-runtime/hash';
import { assertGenericTaskEventAdmission } from '../../../../src/gate-runtime/timeline/task-event-generic-admission';
import { fullSuiteArtifactSnapshotPath } from '../../../../src/gates/full-suite/full-suite-report-evidence';
import { parseCanonicalActiveTaskQueue } from '../../../../src/core/task-md-table';
import {
    TASK_ID, TARGET, SECOND_TARGET, capture, fixture, prepareChangedTestPreflight, classifyCurrent, select,
    nativeSuite, materialize, runBroadFailure
} from './workflow-task-test-selection-fixtures';

export function registerValidationFailureTests(): void {
    test('old selection requires fresh selection and execution without rewriting history', async () => {
        const f = fixture({ disableQuality: true, noPlanned: true, afterCompile: true });
        try {
            prepareChangedTestPreflight(f);
            select(f.root);
            const event = readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'TASK_TEST_SELECTION_RECORDED').at(-1)!;
            const authority = structuredClone((event.record!.details as Record<string, unknown>).task_test_selection_authority) as Record<string, unknown>;
            delete authority.validation_plan;
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'TASK_TEST_SELECTION_RECORDED', 'PASS', 'Historical selection fixture.',
                { task_test_selection_authority: authority }, { actor: 'task-selection-command' });
            const oldBytes = fs.readFileSync(f.timeline, 'utf8');
            const selected = loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
            assert.equal(selected.status, 'stale');
            assert.equal(selected.plan, undefined);
            assert.equal(selected.reviewedPreflight, undefined);
            select(f.root);
            const current = loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
            assert.equal(current.status, 'current');
            assert.ok(current.plan?.binding);
            const preflightPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const run = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(run.exitCode, 0, run.outputText);
            const artifact = JSON.parse(fs.readFileSync(path.join(f.bundle, `runtime/reviews/${TASK_ID}-full-suite-validation.json`), 'utf8'));
            assert.equal(artifact.task_test_process_evidence.selection_sha256, validationDigest(current.plan));
            assert.equal(artifact.task_test_process_evidence.invocations.length, 1);
            assert.ok(fs.readFileSync(f.timeline, 'utf8').startsWith(oldBytes));
            const review = buildFullSuiteValidationEvidence({ repoRoot: f.root, taskId: TASK_ID, reviewType: 'test', preflightPath,
                preflightSha256: fileSha256(preflightPath) });
            assert.equal(review?.cycle_binding_valid, true, JSON.stringify(review));
            assert.equal(review?.validation_plan_origin, 'task_selection');
        } finally { f.cleanup(); }
    });

    for (const failure of ['selected method', 'earlier reactor module'] as const) {
        test(`Maven ${failure} failure retains remediation without successful proof, then accepts the fixed rerun`,
            { skip: process.platform !== 'win32' }, async () => {
                const f = fixture({ noPlanned: true, disableQuality: true, afterCompile: true });
                try {
                    const target = 'backend/application/src/test/java/example/StatusTest.java';
                    const report = 'backend/application/target/surefire-reports/TEST-example.StatusTest.xml';
                    const outside = 'backend/upstream/src/test/java/example/DependencyTest.java';
                    fs.mkdirSync(path.dirname(path.join(f.root, target)), { recursive: true });
                    fs.mkdirSync(path.dirname(path.join(f.root, outside)), { recursive: true });
                    fs.writeFileSync(path.join(f.root, 'backend/pom.xml'), '<project><modules><module>upstream</module><module>application</module></modules></project>');
                    for (const module of ['application', 'upstream']) fs.writeFileSync(path.join(f.root, 'backend', module, 'pom.xml'), '<project/>');
                    fs.writeFileSync(path.join(f.root, outside), 'package example; class DependencyTest {}\n');
                    const runner = `const fs = require('node:fs');
const fixed = fs.readFileSync('${target}', 'utf8').includes('// fixed');
if (!fixed && ${failure === 'earlier reactor module'}) {
    console.error('FAIL ${outside}:1 DependencyTest: reactor stopped before application'); process.exitCode = 1;
} else {
    fs.mkdirSync('backend/application/target/surefire-reports', {recursive:true});
    fs.writeFileSync('${report}', '<testsuite><testcase classname="example.StatusTest" name="status" time="' + process.hrtime.bigint() + '">' + (fixed ? '' : '<failure message="wrong status"/>') + '</testcase></testsuite>');
    if (!fixed) { console.error('FAIL ${target}:1 StatusTest#status: wrong status'); process.exitCode = 1; }
}
`;
                    fs.writeFileSync(path.join(f.root, 'backend/check-status.cjs'), runner);
                    fs.writeFileSync(path.join(f.root, 'backend/mvnw.cmd'), '@echo off\r\nnode backend/check-status.cjs\r\n');
                    fs.appendFileSync(path.join(f.root, '.gitignore'), '\n**/target/\n');
                    assert.equal(runGit(f.root, ['add', 'backend', '.gitignore']).status, 0);
                    assert.equal(runGit(f.root, ['commit', '-qm', 'Seed disposable Maven reactor']).status, 0);
                    fs.writeFileSync(path.join(f.root, target), 'package example; class StatusTest {} // failing status\n');
                    let preflightPath = classifyCurrent(f);
                    const command = 'backend/mvnw.cmd -f backend/pom.xml -pl application -am -Dtest=StatusTest verify';
                    const choose = () => select(f.root, { command, targets: [target], reason: `${TASK_ID} verifies the changed StatusTest behavior` });
                    choose();
                    const compile = async () => {
                        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
                        const result = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
                        assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
                    };
                    await compile();
                    const suitePath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`);
                    const failed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
                    assert.notEqual(failed.exitCode, 0, failed.outputText);
                    const artifact = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
                    assert.equal(artifact.status, 'FAILED');
                    assert.equal(taskTestExecutionProofSatisfied(command, [target], artifact.task_test_execution_proof), false);
                    assert.equal(artifact.out_of_scope_failure_detected, failure === 'earlier reactor module');
                    const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                    assert.equal(route.next_gate, failure === 'selected method' ? 'implementation' : 'task-test-selection', route.reason);
                    if (failure === 'earlier reactor module') {
                        assert.match(route.reason, /DependencyTest.*entire failed run/su);
                        assert.ok(route.commands.some(item => item.command.includes('materialize-full-suite-repair-task')));
                    } else assert.match(route.reason, /already failed.*fix the failures in the selected task tests/su);
                    fs.appendFileSync(path.join(f.root, target), '// fixed\n');
                    preflightPath = classifyCurrent(f);
                    choose();
                    await compile();
                    const passed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
                    assert.equal(passed.exitCode, 0, passed.outputText);
                    const accepted = JSON.parse(fs.readFileSync(suitePath, 'utf8'));
                    assert.equal(accepted.status, 'PASSED');
                    assert.equal(taskTestExecutionProofSatisfied(command, [target], accepted.task_test_execution_proof), true);
                    const next = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                    assert.notEqual(next.next_gate, 'full-suite-validation', next.reason);
                    assert.notEqual(next.next_gate, 'implementation', next.reason);
                    assert.notEqual(next.next_gate, 'task-test-selection', next.reason);
                    delete accepted.task_test_process_evidence;
                    fs.writeFileSync(suitePath, JSON.stringify(accepted));
                    const withoutProof = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                    assert.equal(withoutProof.next_gate, 'full-suite-validation', withoutProof.reason);
                } finally { f.cleanup(); }
            });
    }

    for (const enabled of [true, false]) {
        test(`navigation probes 100 changed tests ${enabled ? 'once when required' : 'never when the gate is disabled'}`, async () => {
            const f = fixture({ noPlanned: true, disableQuality: true, afterCompile: true, enabled });
            const native = require('node:fs') as { existsSync: typeof fs.existsSync };
            const exists = native.existsSync;
            try {
                const targets = [TARGET, ...Array.from({ length: 99 }, (_, index) => `tests/status-${index}.test.js`)];
                fs.appendFileSync(path.join(f.root, TARGET), '// current task test change\n');
                for (const target of targets.slice(1)) fs.writeFileSync(path.join(f.root, target), "require('node:test').test('status', () => {});\n");
                const preflightPath = classifyCurrent(f);
                assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
                const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
                assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
                const absoluteTargets = new Set(targets.map(target => path.join(f.root, target)));
                const states = enabled ? ['missing', 'current'] as const : ['disabled'] as const;
                for (const state of states) {
                    if (state === 'current') select(f.root, { command: `node --test ${targets.join(' ')}`, targets, reason: `${TASK_ID} verifies all changed status regressions` });
                    const probes = new Map<string, number>();
                    native.existsSync = ((value: fs.PathLike) => {
                        const file = String(value);
                        // Count this selection walk; workspace freshness has its own pre-existing probes.
                        if (absoluteTargets.has(file) && new Error().stack?.includes('getChangedTestPaths')) {
                            probes.set(file, (probes.get(file) ?? 0) + 1);
                        }
                        return exists(value);
                    }) as typeof exists;
                    try {
                        const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                        if (state === 'disabled') {
                            assert.equal(route.full_suite_validation.enabled, false);
                            assert.notEqual(route.next_gate, 'task-test-selection', route.reason);
                            assert.notEqual(route.next_gate, 'full-suite-validation', route.reason);
                        } else assert.equal(route.next_gate, state === 'current' ? 'full-suite-validation' : 'task-test-selection', route.reason);
                        const expected = state === 'disabled' ? 0 : targets.length;
                        assert.equal(probes.size, expected);
                        assert.equal([...probes.values()].reduce((total, count) => total + count, 0), expected);
                    } finally { native.existsSync = exists; }
                }
            } finally { native.existsSync = exists; f.cleanup(); }
        });
    }

    test('post-run freshness rejection keeps outside failure evidence through a subsequent pre-run refusal', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true, mutateSelectionDuringFailure: true });
        try {
            const { preflightPath, command } = await runBroadFailure(f);
            const artifactPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`);
            const original = fs.readFileSync(artifactPath, 'utf8');
            const digest = fileSha256(artifactPath)!;
            const artifact = JSON.parse(original);
            assert.equal(artifact.exit_code, 1);
            assert.equal(artifact.command_executed, undefined);
            assert.deepEqual(artifact.out_of_scope_failure_refs, [SECOND_TARGET]);
            assert.match(artifact.violations.join('\n'), /changed after selection/u);
            assert.equal(artifact.task_test_validation_plan?.descriptor?.invocations?.[0]?.executable, 'node',
                'a follow-up of this executed run must still reconstruct its mappings');
            const refused = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.notEqual(refused.exitCode, 0);
            assert.equal(JSON.parse(fs.readFileSync(artifactPath, 'utf8')).command_executed, false);
            const failures = readTaskTimelineJsonlEntries(f.timeline)
                .filter(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED')
                .map(entry => entry.record!.details as Record<string, unknown>);
            assert.deepEqual(failures.map(details => [details?.exit_code, details?.command_executed]), [[1, undefined], [null, false]]);
            assert.deepEqual(failures[0]?.out_of_scope_failure_refs, [SECOND_TARGET]);
            const snapshot = fullSuiteArtifactSnapshotPath(artifactPath, digest);
            assert.equal(fs.readFileSync(snapshot, 'utf8'), original);
            classifyCurrent(f);
            fs.appendFileSync(snapshot, ' ');
            assert.throws(() => select(f.root), /differs from its authenticated event/u);
            fs.writeFileSync(snapshot, original);
            assert.ok(select(f.root));
            const records = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.deepEqual(records.map(record => [record.command, record.artifact_sha256, record.failing_tests]),
                [[command, digest, [SECOND_TARGET]]]);
        } finally { f.cleanup(); }
    });

    test('broad outside failure can be narrowed, remains authenticated after narrow PASS, and is visible in completion', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const { preflightPath, command } = await runBroadFailure(f);
            const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(route.next_gate, 'task-test-selection', route.reason);
            assert.ok(!route.commands[0].command.includes(command));
            assert.match(route.commands[0].command, /<command that runs only this task's tests and required regressions>/u);
            assert.ok(route.commands[0].command.includes(TARGET));
            assert.equal(route.commands.length, 4);
            assert.match(route.commands[1].command, /materialize-review-follow-up-tasks.*recorded-out-of-scope/u);
            assert.match(route.reason, /uses recorded timeout evidence without another run.*reruns the failed command once, and a pass needs no follow-up task/u);
            assert.ok(select(f.root));
            const records = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.equal(records.length, 1);
            assert.equal(records[0].command, command);
            assert.deepEqual(records[0].failing_tests, [SECOND_TARGET]);
            assert.equal(records[0].task_mode_entry_sha256.length, 64);
            assert.equal(records[0].artifact_sha256.length, 64);
            assert.equal(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).next_gate, 'materialize-review-follow-up-tasks');
            // A later unrelated row must not pull the child to the end of the queue.
            fs.appendFileSync(path.join(f.root, 'TASK.md'), '| T-LATER-1 | TODO | P2 | app | Unrelated later task | fixture | 2026-10-07 | balanced | Later row. |\n');
            // The materialize step reruns the recorded command once; the unrelated test still fails, so the row is created.
            const materialized = await materialize(f.root);
            assert.equal(materialized.exitCode, 0, materialized.outputLines.join('\n'));
            const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8')).rows;
            assert.equal(rows.find(row => row.notes.includes('out_of_scope_follow_up=grouped'))?.status, '⬜ DRAFT');
            assert.deepEqual(rows.map(row => row.taskId).slice(rows.findIndex(row => row.taskId === TASK_ID), rows.findIndex(row => row.taskId === TASK_ID) + 3),
                [TASK_ID, `${TASK_ID}-1`, 'T-LATER-1'], 'the follow-up row sits right under its parent');
            assert.match(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /; Recheck: it exited 1/u);
            const narrow = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(narrow.exitCode, 0, narrow.outputText);
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), records);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            assert.equal((await materialize(f.root)).exitCode, 0);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            const queuePath = path.join(f.root, 'TASK.md');
            const queue = fs.readFileSync(queuePath, 'utf8');
            assert.equal((queue.match(/Resolve recorded out-of-scope test failures/gu) ?? []).length, 1);
            fs.writeFileSync(queuePath, queue.replace(/out_of_scope_failure=[a-f0-9]{64}/u, 'removed_binding'));
            assert.equal(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID).length, 1);
            fs.writeFileSync(queuePath, queue);
            const text = formatCompletionGateResult({ outcome: 'PASS', task_id: TASK_ID, status: 'PASSED',
                recorded_out_of_scope_failures_notice: recordedOutOfScopeNotice(f.root, TASK_ID) });
            assert.match(text, /Task completed with recorded out-of-scope failures/);
            assert.ok(text.includes(SECOND_TARGET));
        } finally { f.cleanup(); }
    });

    test('a follow-up row needs a signed binding even when legacy-prefixed history is valid', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true, unsignedHistoryPrefix: true });
        try {
            await runBroadFailure(f);
            assert.ok(select(f.root));
            const before = fs.readFileSync(f.timeline, 'utf8');
            const materialized = await materialize(f.root);
            assert.equal(materialized.exitCode, 0, materialized.outputLines.join('\n'));
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            const event = readTaskTimelineJsonlEntries(f.timeline).find(({ record }) =>
                record?.event_type === OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED)?.record;
            assert.ok(event?.integrity);
            const { integrity, ...unsigned } = event;
            fs.writeFileSync(f.timeline, JSON.stringify(unsigned) + before.slice(before.indexOf('\n')));
            assert.equal(inspectTaskEventFile(f.timeline, TASK_ID).status, 'PASS_WITH_LEGACY_PREFIX');
            assert.match(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID).join('\n'), /requires its authenticated distinct grouped child/u);
        } finally { f.cleanup(); }
    });

    test('workflow help and CLI reference explain the single recorded-failure recheck after narrowing', () => {
        assert.match(buildGuardedCommandHelpText('workflow'), /uses recorded timeout evidence without another run.*rechecks the recorded failed command once.*only if the recheck fails/u);
        assert.match(fs.readFileSync('docs/cli-reference.md', 'utf8'),
            /uses recorded timeout evidence without another run.*reruns the recorded failed command once\. A pass resolves the failure without a follow-up row/u);
    });

    test('a recorded failure that passes when the materialize step reruns it needs no follow-up row', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, flakyUnrelated: true });
        try {
            fs.writeFileSync(path.join(f.root, '.git/flaky-once'), '');
            const { command } = await runBroadFailure(f);
            assert.ok(select(f.root));
            const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.deepEqual(record.failing_tests, [SECOND_TARGET]);
            // The unrelated test was flaky: it failed once and passes when the materialize step reruns its command.
            assert.ok(!fs.existsSync(path.join(f.root, '.git/flaky-once')));
            assert.equal(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).next_gate, 'materialize-review-follow-up-tasks');
            const materialized = await materialize(f.root);
            assert.equal(materialized.exitCode, 0, materialized.outputLines.join('\n'));
            assert.match(materialized.outputLines.join('\n'), /RECORDED_OUT_OF_SCOPE_FOLLOW_UP_NOT_REQUIRED[\s\S]*RECORDED_FAILURE_PASSED_ON_RECHECK .*failed, then passed on recheck/u);
            assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /Resolve recorded out-of-scope test failures/u);
            const event = readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED').at(-1)!;
            assert.deepEqual((event.record!.details as Record<string, unknown>).resolved_on_recheck,
                [{ failure_event_sha256: record.failure_event_sha256, command, exit_code: 0 }]);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            const notice = recordedOutOfScopeNotice(f.root, TASK_ID);
            assert.match(notice, /failed, then passed on recheck/u);
            assert.ok(notice.includes(command) && notice.includes(record.failure_event_sha256)
                && notice.includes(stringSha256(event.rawLine.trim())!), notice);
            assert.doesNotMatch(notice, /Task completed with recorded out-of-scope failures/u);
            assert.notEqual(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).next_gate, 'materialize-review-follow-up-tasks');
            // A rerun of the step finds the failure resolved; the generic logger cannot write that event.
            assert.deepEqual((await materialize(f.root)).outputLines, ['RECORDED_OUT_OF_SCOPE_FOLLOW_UP_NOT_REQUIRED']);
            assert.throws(() => assertGenericTaskEventAdmission('OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED'), /reserved/u);
        } finally { f.cleanup(); }
    });

    test('a later passing command covering the same targets resolves the failed command without rerunning it', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, flakyUnrelated: true });
        try {
            const flag = path.join(f.root, '.git/flaky-once');
            fs.writeFileSync(flag, '');
            const { preflightPath, command } = await runBroadFailure(f);
            const corrected = `node --test --test-reporter=tap ${TARGET} ${SECOND_TARGET}`;
            assert.ok(select(f.root, { command: corrected, targets: [TARGET, SECOND_TARGET],
                reason: `${TASK_ID} ${TARGET} covers ${TARGET}; ${SECOND_TARGET} guards ${TARGET}` }));
            const pass = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(pass.exitCode, 0, pass.outputText);
            // The original command would fail again and remove this flag if materialization reran it.
            fs.writeFileSync(flag, '');
            const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            assert.equal(record.command, command);
            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.match(result.outputLines.join('\n'), /RECORDED_FAILURE_PASSED_ON_RECHECK/u);
            assert.ok(recordedOutOfScopeNotice(f.root, TASK_ID).includes(`passed with '${corrected}'`));
            assert.ok(fs.existsSync(flag));
            assert.doesNotMatch(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8'), /out_of_scope_follow_up=grouped/u);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            assert.deepEqual((await materialize(f.root)).outputLines, ['RECORDED_OUT_OF_SCOPE_FOLLOW_UP_NOT_REQUIRED']);
        } finally { f.cleanup(); }
    });
}
