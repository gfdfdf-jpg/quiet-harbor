import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    fullSuiteFailureExecuted, readRecordedOutOfScopeFailures, recordedFailureTestNames, recordedOutOfScopeNotice
} from '../../../../src/gates/full-suite/recorded-out-of-scope-failures';
import {
    readRecordedFailureRecheck, recordedOutOfScopeFollowUpViolations
} from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { appendMandatoryTaskEvent, readTaskTimelineJsonlEntries } from '../../../../src/gate-runtime/task-events';
import { loadPostPreflightRulePack, runGit } from './gate-test-helpers';
import { runCompileGateCommand } from '../../../../src/cli/commands/gates';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { fileSha256, stringSha256 } from '../../../../src/gate-runtime/hash';
import { collectFullSuiteValidationEvidence } from '../../../../src/gates/completion/completion-full-suite-evidence';
import { collectOrderedTimelineEvents } from '../../../../src/gates/completion/completion-evidence';
import { parseCanonicalActiveTaskQueue, replaceTaskMdTableCell } from '../../../../src/core/task-md-table';
import {
    TASK_ID, TARGET, SECOND_TARGET, SOURCE, HELD_TARGET, PACKAGE_JSON, capture, fixture,
    prepareChangedTestPreflight, classifyCurrent, selector, select, nativeSuite, materialize, runBroadFailure
} from './workflow-task-test-selection-fixtures';

export function registerFollowUpTests(): void {
    test('reuses an open grouped row from another parent only when it lists the failing tests', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const { preflightPath } = await runBroadFailure(f);
            assert.ok(select(f.root));
            const narrow = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(narrow.exitCode, 0, narrow.outputText);
            const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
            const tests = recordedFailureTestNames(record.artifact, record.failing_tests);
            assert.ok(tests.length, 'the fixture must authenticate a named failing test');
            const taskPath = path.join(f.root, 'TASK.md');
            const owner = 'T-PRIOR-1';
            const oldMark = `out_of_scope_parent=${owner} out_of_scope_failure=${'a'.repeat(64)}`;
            const row = (suffix: number, status: string, names: string) =>
                `| ${owner}-${suffix} | ${status} | P1 | tests | Prior failure | fixture | 2026-11-06 | balanced | Child of \`${owner}\`. out_of_scope_follow_up=grouped; ${oldMark}; Failing tests: ${names}; Operator note. |\n`;
            const done = row(1, 'DONE', tests.join(', '));
            const otherTest = row(2, 'TODO', `${SECOND_TARGET}#different-test`);
            const open = row(3, '⬜ DRAFT', tests.join(', '));
            fs.appendFileSync(taskPath, done + otherTest + open);
            const result = await materialize(f.root);
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
            assert.equal(result.outputLines[0], `RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED ${owner}-3`);
            const mark = `out_of_scope_parent=${TASK_ID} out_of_scope_failure=${record.failure_event_sha256}`;
            const queue = fs.readFileSync(taskPath, 'utf8');
            assert.ok(queue.endsWith(done + otherTest + open.replace('Operator note.', `Operator note.; ${mark}`)));
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            assert.equal((await materialize(f.root)).exitCode, 0);
            assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
            fs.writeFileSync(taskPath, queue.replace(open.slice(0, open.indexOf('| P1')), `| ${owner}-3 | DONE `));
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), [], 'closing the shared follow-up retains the binding');
        } finally { f.cleanup(); }
    });

    for (const scope of ['docs-only', 'task tests disabled'] as const) {
        test(`a recorded failure still becomes a row from its original evidence when the scope is ${scope}`, async () => {
            const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
            try {
                await runBroadFailure(f);
                assert.ok(select(f.root));
                const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
                if (scope === 'task tests disabled') {
                    const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
                    config.full_suite_validation.enabled = false;
                    fs.writeFileSync(f.configPath, JSON.stringify(config, null, 2) + '\n');
                } else {
                    // The code change was reverted; only documentation remains in the task scope.
                    fs.writeFileSync(path.join(f.root, 'README.md'), '# Docs only\n');
                }
                const materialized = await materialize(f.root);
                assert.equal(materialized.exitCode, 0, materialized.outputLines.join('\n'));
                assert.match(materialized.outputLines[0], /^RECORDED_OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED /u);
                const queue = fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8');
                assert.equal((queue.match(/Resolve recorded out-of-scope test failures/gu) ?? []).length, 1);
                assert.ok(queue.includes(record.artifact_sha256), 'the row keeps the original evidence');
                assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
                assert.equal((await materialize(f.root)).exitCode, 0, 'no loop');
                assert.equal((fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8').match(/Resolve recorded out-of-scope test failures/gu) ?? []).length, 1);
            } finally { f.cleanup(); }
        });
    }

    test('a refusal from an older build is not an executed failure and creates no record or carried target', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true });
        try {
            prepareChangedTestPreflight(f);
            const command = `node --test ${TARGET}`;
            assert.ok(select(f.root, { command }));
            // The older build refused before spawning: no exit code, no output and no command_executed field.
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Older Garda refusal.', {
                status: 'FAILED', enabled: true, command, exit_code: null, timed_out: false,
                artifact_path: path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`),
                violations: [`Selected target '${TARGET}' changed after selection. Refresh preflight and select current own tests again.`]
            }, { actor: 'gate' });
            assert.ok(select(f.root, { command: `node --test --test-reporter=tap ${TARGET}` }));
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    test('an existing signed selection that retained an older build refusal carries no recorded failure', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true });
        try {
            prepareChangedTestPreflight(f);
            const command = `node --test ${TARGET}`;
            assert.ok(select(f.root, { command }));
            const artifactPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`);
            const cycle_binding = { task_id: TASK_ID };
            const artifact = { status: 'FAILED', command, exit_code: null, timed_out: false, cycle_binding };
            const artifactBytes = JSON.stringify(artifact, null, 2) + '\n';
            fs.writeFileSync(artifactPath, artifactBytes);
            const artifact_sha256 = stringSha256(artifactBytes)!;
            // The older build refused before spawning: no exit code, no output and no command_executed field.
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Older Garda refusal.', {
                status: 'FAILED', enabled: true, command, exit_code: null, timed_out: false, cycle_binding,
                artifact_path: artifactPath, artifact_sha256 }, { actor: 'gate' });
            const entries = readTaskTimelineJsonlEntries(f.timeline);
            const entered = [...entries].reverse().find(entry => entry.record?.event_type === 'TASK_MODE_ENTERED')!;
            // A selection signed by that older build imported the refusal as a retained failure.
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'TASK_TEST_SELECTION_RECORDED', 'PASS', 'Older selection.', {
                task_test_selection_authority: { task_id: TASK_ID, workspace_root: path.resolve(f.root), recorded_out_of_scope_failures: [{
                    task_id: TASK_ID, task_mode_entry_sha256: stringSha256(entered.rawLine.trim()),
                    failure_event_sha256: stringSha256(entries.at(-1)!.rawLine.trim()), command, failing_tests: [],
                    attribution: 'not attributed', artifact_path: artifactPath, artifact_sha256, artifact }] } }, { actor: 'task-selection-command' });
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    test('a runner that cannot be started records no executed failure', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true });
        try {
            const preflightPath = prepareChangedTestPreflight(f);
            assert.ok(select(f.root));
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
            const savedPath = process.env[pathKey];
            const execPath = process.execPath;
            // Keep Git resolvable for Garda's own checks; only the test runner cannot be resolved.
            const exe = process.platform === 'win32' ? '.exe' : '';
            const gitDir = String(savedPath).split(path.delimiter)
                .find(dir => dir && fs.existsSync(path.join(dir, 'git' + exe)) && !fs.existsSync(path.join(dir, 'node' + exe)));
            assert.ok(gitDir, 'a PATH directory with Git and without Node is required');
            process.env[pathKey] = gitDir;
            let failed;
            try {
                Object.defineProperty(process, 'execPath', { value: path.join(f.root, 'no-runner-here', 'node'), configurable: true });
                failed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            } finally {
                Object.defineProperty(process, 'execPath', { value: execPath, configurable: true });
                process.env[pathKey] = savedPath;
            }
            assert.notEqual(failed.exitCode, 0, failed.outputText);
            const event = [...readTaskTimelineJsonlEntries(f.timeline)].reverse().find(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED')!;
            const details = event.record!.details as Record<string, unknown>;
            assert.equal(details.command_executed, false, failed.outputText);
            assert.equal(fullSuiteFailureExecuted(details), false);
            assert.ok(select(f.root, { command: `node --test --test-reporter=tap ${TARGET}` }));
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    for (const format of ['old-format', 'old event with artifact refs', 'Maven noise', 'legacy noisy refs'] as const) {
        test(`${format} broad failure narrows without attribution prerequisites and completes with a distinct follow-up`, async () => {
            const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true, afterCompile: true, broadConfigured: true });
            try {
                const { preflightPath, command } = await runBroadFailure(f);
                const failure = [...readTaskTimelineJsonlEntries(f.timeline)].reverse().find(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED')!;
                const details = { ...failure.record!.details as Record<string, unknown> };
                const artifactPath = String(details.artifact_path);
                const artifact = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
                for (const record of [artifact, details]) {
                    if (record === artifact && format === 'old event with artifact refs') continue;
                    delete record.out_of_scope_failure_refs;
                    delete record.out_of_scope_audit_verdict;
                    delete record.out_of_scope_failure_detected;
                }
                const noise = ['14:19:54.151 [main] WARN Consumer inbox processing failed',
                    'org.hibernate.tool.schema.spi.CommandAcceptanceException: Error executing DDL',
                    '[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.5.2:test'];
                if (format === 'Maven noise') artifact.failure_chunks = [noise];
                if (format === 'legacy noisy refs') {
                    artifact.out_of_scope_failure_refs = ['14:19:54.151', 'java.lang.RuntimeException', 'org.apache.maven.plugins'];
                    details.out_of_scope_failure_refs = artifact.out_of_scope_failure_refs;
                }
                fs.writeFileSync(artifactPath, JSON.stringify(artifact, null, 2) + '\n');
                details.artifact_sha256 = fileSha256(artifactPath)!;
                appendMandatoryTaskEvent(f.bundle, TASK_ID, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Older Garda failure evidence.', details, { actor: 'gate' });
                const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                assert.equal(route.next_gate, 'task-test-selection', route.reason);
                assert.match(route.commands[0].command, /<command that runs only this task's tests and required regressions>/u);
                assert.ok(route.commands[0].command.includes(TARGET));
                assert.ok(!route.commands[0].command.includes(command));
                assert.throws(() => select(f.root, { command: `node --test ${HELD_TARGET}`, targets: [HELD_TARGET],
                    reason: `${TASK_ID} ${HELD_TARGET} guards ${TARGET}` }), /declared test target|changed test|in-scope failing test|include|excludes/i);
                select(f.root);
                const [record] = readRecordedOutOfScopeFailures(f.root, TASK_ID);
                assert.equal(record.command, command);
                assert.equal(record.failure_event_sha256.length, 64);
                const attributed = format === 'legacy noisy refs' || format === 'old event with artifact refs';
                assert.equal(record.attribution, attributed ? 'attributed' : 'not attributed');
                assert.deepEqual(record.failing_tests, artifact.out_of_scope_failure_refs ?? []);
                assert.equal(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).next_gate, 'materialize-review-follow-up-tasks');
                if (format === 'old-format') {
                    // The authenticated replacement passes but never ran the unreported second file.
                    const replacement = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
                    assert.equal(replacement.exitCode, 0, replacement.outputText);
                }
                assert.equal((await materialize(f.root)).exitCode, 0);
                assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
                const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8')).rows;
                const followUp = rows.find(row => row.notes.includes('out_of_scope_follow_up=grouped'))!;
                assert.equal(followUp.taskId, TASK_ID + '-1');
                assert.ok(followUp.notes.includes(`Failed command: ${command}`));
                assert.ok(followUp.notes.includes(`Artifact: ${record.artifact_path}`));
                if (format === 'old-format') assert.match(followUp.notes, /; Recheck: it exited 1/u);
                if (!attributed || format === 'legacy noisy refs') assert.match(followUp.notes, /Tests: not attributed/u);
                if (format === 'legacy noisy refs') {
                    assert.doesNotMatch(followUp.notes, /Failing tests:|14:19:54|java\.lang\.RuntimeException|org\.apache\.maven\.plugins/u);
                    const taskPath = path.join(f.root, 'TASK.md');
                    const generated = fs.readFileSync(taskPath, 'utf8');
                    const display = 'Tests: not attributed; Original diagnostic references are retained in the authenticated failure artifact';
                    const legacyField = 'Failing tests: ' + record.failing_tests.join(', ');
                    assert.ok(generated.includes(display));
                    const legacyTask = generated.replace(display, legacyField).replace('authenticated selection records retain commands, failing tests and task-test artifacts).',
                        'authenticated selection records retain commands, failing tests and full-suite artifacts). Operator note: preserve café — 123.').replace(/\n/gu, '\r\n')
                        + '\n<!-- OP-035: preserve mixed line endings -->\n';
                    fs.writeFileSync(taskPath, legacyTask);
                    const retainedRecord = JSON.stringify(record);
                    const retainedFailureEvent = readTaskTimelineJsonlEntries(f.timeline).find(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED')!.rawLine;
                    assert.equal((await materialize(f.root)).exitCode, 0);
                    assert.equal(fs.readFileSync(taskPath, 'utf8'), legacyTask.replace(legacyField, display));
                    const repaired = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows;
                    const same = repaired.find(row => row.taskId === followUp.taskId)!;
                    assert.equal(repaired.filter(row => row.notes.includes('out_of_scope_follow_up=grouped')).length, 1);
                    assert.equal(same.status, followUp.status);
                    assert.equal(same.title, followUp.title);
                    assert.match(same.notes, /Tests: not attributed/u);
                    assert.match(same.notes, /Operator note: preserve café — 123\./u);
                    const repairedBytes = fs.readFileSync(taskPath);
                    assert.equal((await materialize(f.root)).exitCode, 0);
                    assert.deepEqual(fs.readFileSync(taskPath), repairedBytes);
                    // A user-edited legacy segment is left byte-identical with a warning.
                    const edited = repairedBytes.toString('utf8').replace(display,
                        legacyField + '; operator qualification: investigate first');
                    fs.writeFileSync(taskPath, edited);
                    const conservative = await materialize(f.root);
                    assert.equal(conservative.exitCode, 0);
                    assert.match(conservative.outputLines.join('\n'), /WARNING:.*kept unchanged/u);
                    assert.equal(fs.readFileSync(taskPath, 'utf8'), edited);
                    fs.writeFileSync(taskPath, repairedBytes);
                    assert.doesNotMatch(same.notes, /Failing tests:|14:19:54|java\.lang\.RuntimeException/u);
                    assert.equal(JSON.stringify(readRecordedOutOfScopeFailures(f.root, TASK_ID)[0]), retainedRecord);
                    assert.ok(readTaskTimelineJsonlEntries(f.timeline).some(entry => entry.rawLine === retainedFailureEvent));
                    assert.doesNotMatch(recordedOutOfScopeNotice(f.root, TASK_ID), /14:19:54|java\.lang\.RuntimeException/u);
                }
                if (format !== 'old-format') {
                    const narrowRoute = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                    assert.equal(narrowRoute.next_gate, 'full-suite-validation', narrowRoute.reason);
                    const run = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
                    assert.equal(run.exitCode, 0, run.outputText);
                }
                const passed = JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
                const errors: string[] = [];
                const evidence = collectFullSuiteValidationEvidence({ enabled: true, required: true,
                    reviewsRoot: path.join(f.bundle, 'runtime/reviews'), taskId: TASK_ID, repoRoot: f.root,
                    timelinePath: f.timeline, orderedEvents: collectOrderedTimelineEvents(f.timeline, errors),
                    expectedPreflightPath: preflightPath, expectedPreflightSha256: fileSha256(preflightPath)!,
                    expectedCompileGateTimestamp: passed.cycle_binding.compile_gate_timestamp,
                    expectedCommand: `node --test ${TARGET}`, fullSuiteNotRequiredForDocsOnly: false, errors });
                assert.equal(evidence.status, 'PASSED');
                assert.deepEqual(errors, []);
                assert.equal(readRecordedOutOfScopeFailures(f.root, TASK_ID).length, 1);
                assert.match(recordedOutOfScopeNotice(f.root, TASK_ID), /completed with recorded out-of-scope failures/u);
                assert.equal(readTaskTimelineJsonlEntries(f.timeline).filter(entry => entry.record?.event_type === 'FULL_SUITE_VALIDATION_FAILED').length, 2);
            } finally { f.cleanup(); }
        });
    }

    test('a narrowed failing run belongs to the task and cannot drop its required targets', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true, afterCompile: true });
        try {
            await runBroadFailure(f);
            select(f.root);
            assert.equal((await materialize(f.root)).exitCode, 0);
            fs.writeFileSync(path.join(f.root, TARGET), "require('node:test').test('own failure', () => { throw new Error('fix this task'); });\n");
            const preflightPath = classifyCurrent(f);
            select(f.root);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const failed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.notEqual(failed.exitCode, 0, failed.outputText);
            const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(route.next_gate, 'implementation', route.reason);
            assert.throws(() => select(f.root, { command: `node --test ${HELD_TARGET}`, targets: [HELD_TARGET],
                reason: `${TASK_ID} ${HELD_TARGET} guards ${TARGET}` }), /earlier failed selection.*no exact argv association/u);
            assert.equal(readRecordedOutOfScopeFailures(f.root, TASK_ID).length, 1);
        } finally { f.cleanup(); }
    });

    test('a recorded child receives opaque mappings and support from its authenticated parent run', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const runner = 'tests/project-tests.cjs';
            fs.writeFileSync(path.join(f.root, runner), `require('./widget.test.js');\nrequire('./widget-regression.test.js');\n`);
            assert.equal(runGit(f.root, ['add', runner]).status, 0);
            assert.equal(runGit(f.root, ['commit', '-qm', 'Track opaque test runner']).status, 0);
            const preflightPath = prepareChangedTestPreflight(f);
            const command = `node ${runner}`;
            const declaration = { targets: [{ path: TARGET, invocation: 0, entrypoint: runner, reason: 'Runner loads the widget test.' }],
                support: [{ path: runner, role: 'runner', targets: [TARGET] }] };
            capture(() => handleWorkflow(selector(f.root, { command, targets: [], extra: ['--task-test-plan', JSON.stringify(declaration)] }), PACKAGE_JSON));
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const suite = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.notEqual(suite.exitCode, 0, suite.outputText);
            select(f.root);
            assert.equal((await materialize(f.root)).exitCode, 0);
            assert.deepEqual(readRecordedFailureRecheck(f.root, TASK_ID + '-1'), { command, targets: [TARGET], declaration });
        } finally { f.cleanup(); }
    });

    test('workflow explain describes task-scoped selection and conditional confirmation', () => {
        const f = fixture();
        try {
            const result = capture(() => handleWorkflow(['explain', '--target-root', f.root, '--json'], PACKAGE_JSON));
            assert.ok(result && result.action === 'explain');
            const explanation = result.explanation.join('\n');
            assert.match(explanation, /selector records a task-scoped command/u);
            assert.match(explanation, /confirmation is required when task_test_selection.require_operator_confirmation is enabled/u);
            assert.doesNotMatch(explanation, /selector writes the shared/u);
        } finally { f.cleanup(); }
    });

    test('recorded outside failures refuse parent, unrelated, ambiguous and non-grouped follow-up bindings even with signed events', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            await runBroadFailure(f);
            select(f.root);
            const record = readRecordedOutOfScopeFailures(f.root, TASK_ID)[0];
            assert.ok(record);
            const taskPath = path.join(f.root, 'TASK.md');
            const original = fs.readFileSync(taskPath, 'utf8');
            const parent = parseCanonicalActiveTaskQueue(original).rows.find(row => row.taskId === TASK_ID)!;
            const marker = `out_of_scope_parent=${TASK_ID} out_of_scope_failure=${record.failure_event_sha256}`;
            const notes = `Child of \`${TASK_ID}\`. out_of_scope_follow_up=grouped; ${marker}`;
            const childId = `${TASK_ID}-1`;
            const row = (id: string, value: string) => `| ${id} | TODO | P1 | tests | Resolve recorded out-of-scope test failures | fixture | 2026-11-06 | balanced | ${value} |\n`;
            const variants = [
                { name: 'parent itself', id: TASK_ID,
                    queue: original.replace(parent.rawLine, replaceTaskMdTableCell(parent.rawLine, 8, notes)!) },
                { name: 'unrelated task', id: 'T-UNRELATED-1', queue: original + row('T-UNRELATED-1', notes) },
                { name: 'prefix sibling', id: `${TASK_ID}0-1`, queue: original + row(`${TASK_ID}0-1`, notes) },
                { name: 'grandchild', id: `${childId}-1`, queue: original + row(`${childId}-1`, notes) },
                { name: 'review follow-up type', id: `${TASK_ID}-F1`, queue: original + row(`${TASK_ID}-F1`, notes) },
                { name: 'missing grouped type', id: childId, queue: original + row(childId, notes.replace('out_of_scope_follow_up=grouped;', '')) },
                { name: 'wrong grouped type', id: childId, queue: original + row(childId, notes.replace('=grouped;', '=grouped-forged;')) },
                { name: 'wrong parent relation', id: childId, queue: original + row(childId, notes.replace(`Child of \`${TASK_ID}\`.`, 'Child of `T-OTHER`.')) },
                { name: 'duplicate task id', id: childId, queue: original + row(childId, notes) + row(childId, notes) },
                { name: 'duplicate claim on parent', id: childId,
                    queue: original.replace(parent.rawLine, replaceTaskMdTableCell(parent.rawLine, 8, marker)!) + row(childId, notes) }
            ];
            for (const variant of variants) {
                fs.writeFileSync(taskPath, variant.queue);
                const before = fs.readFileSync(f.timeline);
                const result = await materialize(f.root);
                assert.equal(result.exitCode, 1, variant.name);
                assert.match(result.outputLines.join('\n'), /(?:Invalid or ambiguous|queue is missing or ambiguous).*gate materialize-review-follow-up-tasks/u, variant.name);
                assert.deepEqual(fs.readFileSync(f.timeline), before, variant.name);
                assert.equal(fs.readFileSync(taskPath, 'utf8'), variant.queue, variant.name);
                appendMandatoryTaskEvent(f.bundle, TASK_ID, 'OUT_OF_SCOPE_FOLLOW_UP_MATERIALIZED', 'PASS', 'Old invalid binding.', {
                    bindings: [{ failure_event_sha256: record.failure_event_sha256, task_id: variant.id }]
                }, { actor: 'gate' });
                const violations = withInvocationReadObservation(() => recordedOutOfScopeFollowUpViolations(f.root, TASK_ID));
                assert.equal(violations.length, 1, variant.name);
                assert.match(violations[0], /gate materialize-review-follow-up-tasks.*--review-type recorded-out-of-scope/u);
            }
            fs.writeFileSync(taskPath, original);
            assert.equal((await materialize(f.root)).exitCode, 0);
            const created = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows.filter(task => task.notes.includes(marker));
            assert.equal(created.length, 1);
            assert.equal(created[0].taskId, childId);
            assert.match(created[0].notes, /out_of_scope_follow_up=grouped;/u);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(f.root, TASK_ID), []);
            assert.equal((await materialize(f.root)).exitCode, 0);
            assert.equal(parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows.length, 2);
        } finally { f.cleanup(); }
    });

    for (const mode of ['git_auto', 'explicit_changed_files']) {
        test(`a stale selected test outside the entry plan is repaired with the original task and targets (${mode})`, async () => {
            const regression = (input: number) => "require('node:test').test('widget accepts a valid input', () => { "
                + `const accepts = require('../${SOURCE}').widget === ${input}; `
                + "require('node:assert/strict').equal(accepts, true); });\n";
            const f = fixture({ disableQuality: true, afterCompile: true, regression: regression(1) });
            try {
                const queue = () => fs.readFileSync(path.join(f.root, 'TASK.md'), 'utf8');
                const before = queue();
                fs.writeFileSync(path.join(f.root, SOURCE), 'exports.widget = 2;\n');
                const initial = classifyCurrent(f, { changedFiles: mode === 'git_auto' ? undefined : [SOURCE, TARGET] });
                assert.equal(JSON.parse(fs.readFileSync(initial, 'utf8')).detection_source, mode);
                const { command } = await runBroadFailure(f, true, initial);
                const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                assert.equal(route.next_gate, 'implementation', route.reason);
                assert.equal(route.commands.length, 1);
                fs.writeFileSync(path.join(f.root, SECOND_TARGET), regression(2));
                const preflightPath = classifyCurrent(f, { expectRefreshTarget: SECOND_TARGET });
                assert.ok(JSON.parse(fs.readFileSync(preflightPath, 'utf8')).changed_files.includes(SECOND_TARGET));
                select(f.root, { command, targets: [TARGET, SECOND_TARGET],
                    reason: `${TASK_ID} ${TARGET} covers ${SOURCE}; ${SECOND_TARGET} verifies valid input for ${SOURCE}` });
                assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
                const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
                assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
                const passed = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
                assert.equal(passed.exitCode, 0, passed.outputText);
                assert.deepEqual(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.targets, [TARGET, SECOND_TARGET]);
                assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
                assert.equal(queue(), before);
            } finally { f.cleanup(); }
        });
    }

    test('a project command failing both a selected test and an outside test routes to the current task first', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true, afterCompile: true, broadConfigured: true });
        try {
            fs.writeFileSync(path.join(f.root, TARGET), "require('node:test').test('widget', () => { throw new Error('own regression'); });\n");
            await runBroadFailure(f);
            const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(route.next_gate, 'implementation', route.reason);
            assert.match(route.reason, /directly related test and fixtures in this task/u);
            assert.equal(route.commands.length, 1);
            assert.match(route.commands[0].command, /task-test-validation/u);
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    test('a selected regression failure is in task scope and cannot be dropped by narrowing', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            const { command, preflightPath } = await runBroadFailure(f, true);
            // Re-recording the same broad command cannot erase the failed regression relationship.
            assert.ok(select(f.root, { command, targets: [TARGET] }));
            assert.deepEqual(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.targets, [TARGET, SECOND_TARGET]);
            const repeat = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.notEqual(repeat.exitCode, 0, repeat.outputText);
            assert.throws(() => select(f.root), /every test target of the earlier failed selection must still run under the new command.*could not be shown to run.*no exact argv association/su);
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });
}
