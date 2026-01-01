import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { readNativeRealpath } from '../../../../src/core/paths';
import { resolveWorkflowRoots } from '../../../../src/cli/commands/workflow/workflow-command-state';
import {
    assertTaskTestSelectionCurrent, publishTaskTestSelection, readDeclaredTaskTestSelection,
    resolveTaskTestSelectionAuthority
} from '../../../../src/cli/commands/workflow/workflow-command-task-test-selection';
import { readEntries } from '../../gates/workspace/unfinished-tasks-fixtures';
import { writeWorkflowConfigAuditRecord } from '../../../../src/cli/commands/workflow/workflow-command-mutation';
import { appendMandatoryTaskEvent, readTaskTimelineJsonlEntries } from '../../../../src/gate-runtime/task-events';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode';
import {
    getCurrentWorkflowConfigChanges, getWorkflowConfigWorkViolations
} from '../../../../src/gates/workflow-config/workflow-config-work';
import { runEnterTaskMode } from './gate-test-helpers';
import { buildOperatorConfirmationArgs } from './operator-confirmation-test-helpers';
import { parseCommandChain } from '../../../../src/core/command-line';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { describeReasonProblem } from '../../../../src/cli/commands/workflow/workflow-command-test-selection-declaration';
import {
    TASK_ID, TARGET, SECOND_TARGET, SOURCE, HELD_TASK_ID, HELD_SOURCE, HELD_TARGET, PACKAGE_JSON, capture,
    fixture, prepareChangedTestPreflight, classifyCurrent, selector, select
} from './workflow-task-test-selection-fixtures';

export function registerSelectionAdmissionTests(): void {
    test('task selection defaults to autonomous for current and legacy configs and publishes an honest cycle-bound audit', () => {
        for (const legacy of [false, true]) {
            const f = fixture({ legacy });
            try {
                const mode = getTaskModeEvidence(f.root, TASK_ID);
                const before = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
                const entry = readTaskTimelineJsonlEntries(f.timeline).at(-2)
                    ?? readTaskTimelineJsonlEntries(f.timeline).at(-1);
                const result = select(f.root);
                assert.ok(result && result.action === 'set' && result.audit_path);
                assert.deepEqual(result.changed_fields, ['task_test_selection.command']);
                const after = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
                assert.deepEqual(after, before);
                const audit = JSON.parse(fs.readFileSync(result.audit_path, 'utf8').trim().split('\n').at(-1)!);
                assert.equal(audit.actor, 'task-selection-command');
                const authority = audit.details.task_test_selection_authority;
                assert.equal(authority.origin, 'task_scoped_test_selection');
                assert.equal(authority.require_operator_confirmation, false);
                assert.equal(authority.workspace_root, fs.realpathSync.native(f.root));
                assert.equal(authority.task_mode_artifact_sha256, mode.evidence_hash);
                assert.ok(authority.task_mode_entry_sha256.match(/^[a-f0-9]{64}$/u));
                assert.ok(authority.workspace_fingerprint.match(/^[a-f0-9]{64}$/u));
                assert.equal(authority.targets[0].path, TARGET);
                assert.ok(Date.parse(authority.decision_utc) <= Date.now());
                assert.equal(authority.operator_confirmed_at_utc, undefined);
                assert.ok(entry);
                const events = readTaskTimelineJsonlEntries(f.timeline);
                assert.equal(events.at(-1)?.record?.event_type, 'TASK_TEST_SELECTION_RECORDED');
                assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).config.command, `node --test ${TARGET}`);
                assert.equal(loadTaskFullSuiteConfig(f.root, HELD_TASK_ID).config.command, before.full_suite_validation.command);
                const changes = getCurrentWorkflowConfigChanges(f.root, mode.workflow_config_file_hashes);
                assert.deepEqual(getWorkflowConfigWorkViolations({
                    taskModeEvidence: mode, changedFiles: changes.changed_files, phaseLabel: 'selector compatibility',
                    repoRoot: f.root, currentFileHashes: changes.current_file_hashes,
                    baselineFileHashes: mode.workflow_config_file_hashes
                }), []);
            } finally { f.cleanup(); }
        }
    });

    test('current task selection preserves an approved disjoint held owner and binds both current cycles', () => {
        const f = fixture({ heldOwner: true });
        try {
            const heldSource = fs.readFileSync(path.join(f.root, HELD_SOURCE));
            const heldMode = getTaskModeEvidence(f.root, HELD_TASK_ID);
            const currentMode = getTaskModeEvidence(f.root, TASK_ID);
            const queue = fs.readFileSync(path.join(f.root, 'TASK.md'));
            const result = select(f.root);
            assert.ok(result && result.action === 'set' && result.changed);
            const audit = JSON.parse(fs.readFileSync(result.audit_path!, 'utf8').trim().split('\n').at(-1)!);
            assert.equal(audit.details.task_test_selection_authority.task_id, TASK_ID);
            for (const [id, mode] of [[TASK_ID, currentMode], [HELD_TASK_ID, heldMode]] as const) {
                const events = readTaskTimelineJsonlEntries(path.join(f.bundle, 'runtime/task-events', `${id}.jsonl`));
                assert.equal(events.some(item => item.record?.event_type === 'TASK_TEST_SELECTION_RECORDED'), id === TASK_ID);
                const changes = getCurrentWorkflowConfigChanges(f.root, mode.workflow_config_file_hashes);
                assert.deepEqual(getWorkflowConfigWorkViolations({ taskModeEvidence: mode, changedFiles: changes.changed_files,
                    phaseLabel: 'approved held-owner selection compatibility', repoRoot: f.root,
                    currentFileHashes: changes.current_file_hashes, baselineFileHashes: mode.workflow_config_file_hashes }), []);
            }
            assert.deepEqual(fs.readFileSync(path.join(f.root, HELD_SOURCE)), heldSource);
            assert.deepEqual(fs.readFileSync(path.join(f.root, 'TASK.md')), queue);
            assert.equal(getTaskModeEvidence(f.root, HELD_TASK_ID).evidence_hash, heldMode.evidence_hash);
            assert.equal(getTaskModeEvidence(f.root, TASK_ID).evidence_hash, currentMode.evidence_hash);
        } finally { f.cleanup(); }
    });

    test('selection ignores a sibling the operator closed in TASK.md while its timeline stays open', () => {
        const f = fixture({ noPlanned: true });
        try {
            prepareChangedTestPreflight(f);
            const taskPath = path.join(f.root, 'TASK.md');
            fs.appendFileSync(taskPath, `| ${HELD_TASK_ID} | TODO | P1 | app | Sibling task | fixture | 2026-10-07 | balanced | fixture |\n`);
            const sibling = capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: HELD_TASK_ID,
                entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Sibling task closed by the operator.',
                plannedChangedFiles: [HELD_SOURCE, HELD_TARGET] }));
            assert.equal(sibling.exitCode, 0, sibling.outputLines.join('\n'));
            const before = fs.readFileSync(f.configPath), timeline = fs.readFileSync(f.timeline);
            assert.throws(() => select(f.root), /selection rejected: the files of another unfinished task/u);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
            assert.deepEqual(fs.readFileSync(f.timeline), timeline);
            assert.equal(fs.existsSync(path.join(f.bundle, 'runtime/workflow-config-audit.jsonl')), false);
            fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').split('\n')
                .map(line => line.startsWith(`| ${HELD_TASK_ID} |`) ? line.replace(/\| [^|]* \| P1/u, '| 🟩 DONE | P1') : line).join('\n'));
            const result = select(f.root);
            assert.ok(result && result.action === 'set' && result.changed);
        } finally { f.cleanup(); }
    });

    test('held-owner selection rejects orphan runtime owners and physical scope overlap before writes', () => {
        for (const mutation of ['orphan', 'overlap'] as const) {
            const f = fixture({ heldOwner: true });
            try {
                const before = fs.readFileSync(f.configPath);
                if (mutation === 'orphan') {
                    const taskPath = path.join(f.root, 'TASK.md');
                    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').split('\n')
                        .filter(line => !line.startsWith(`| ${HELD_TASK_ID} |`)).join('\n'));
                } else {
                    fs.unlinkSync(path.join(f.root, SOURCE));
                    fs.linkSync(path.join(f.root, HELD_SOURCE), path.join(f.root, SOURCE));
                }
                assert.throws(() => select(f.root), /current active task|owner|scope/i, mutation);
                assert.deepEqual(fs.readFileSync(f.configPath), before);
            } finally { f.cleanup(); }
        }
    });

    test('restarting a held owner invalidates prepared selection and publication only for shared files', () => {
        for (const shared of [false, true]) {
            const f = fixture({ heldOwner: true });
            try {
                if (shared) {
                    fs.appendFileSync(path.join(f.root, SECOND_TARGET), '// work begun by the held owner\n');
                    const entry = capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: TASK_ID,
                        entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Update the widget and its shared regression test.',
                        plannedChangedFiles: [SOURCE, TARGET, SECOND_TARGET], allowedActiveTasks: [HELD_TASK_ID],
                        operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() }));
                    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
                    classifyCurrent(f, { changedFiles: [TARGET, SECOND_TARGET] });
                }
                assert.deepEqual(readEntries(f.root, TASK_ID).at(-1)?.active_task_approval?.shared_files,
                    shared ? { [HELD_TASK_ID]: [SECOND_TARGET] } : undefined);
                const roots = resolveWorkflowRoots({ targetRoot: f.root });
                const targets = shared ? [TARGET, SECOND_TARGET] : [TARGET];
                const next = JSON.parse(JSON.stringify(f.config)); next.full_suite_validation.command = `node --test ${targets.join(' ')}`;
                const authority = resolveTaskTestSelectionAuthority({ taskId: TASK_ID,
                    taskTestSelectionReason: `${TASK_ID} ${targets.join(' ')} covers ${SOURCE}`, focusedRequiredTestPath: targets },
                    roots, f.config, next, ['full_suite_validation.command']);
                assert.ok(authority);
                const before = fs.readFileSync(f.configPath);
                const timeline = fs.readFileSync(f.timeline);
                const receiverMode = fs.readFileSync(path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-task-mode.json`));
                const restarted = capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: HELD_TASK_ID,
                    entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Restart the held owner in a new cycle.',
                    plannedChangedFiles: [HELD_SOURCE, HELD_TARGET] }));
                assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
                const auditPath = path.join(f.bundle, 'runtime/workflow-config-audit.jsonl');
                const auditBefore = fs.existsSync(auditPath) ? fs.readFileSync(auditPath) : null;
                if (shared) {
                    const conflict = /the files of another unfinished task meet the scope of this one/u;
                    assert.throws(() => assertTaskTestSelectionCurrent(roots, authority), conflict);
                    assert.throws(() => publishTaskTestSelection(roots, authority), conflict);
                    assert.throws(() => writeWorkflowConfigAuditRecord(f.bundle, f.configPath,
                        ['full_suite_validation.command'], before.toString(), JSON.stringify(next),
                        { targetRoot: f.root, taskTestSelection: authority }), conflict);
                } else assertTaskTestSelectionCurrent(roots, authority);
                assert.deepEqual(fs.existsSync(auditPath) ? fs.readFileSync(auditPath) : null, auditBefore);
                assert.deepEqual(fs.readFileSync(f.timeline), timeline);
                assert.deepEqual(fs.readFileSync(f.configPath), before);
                assert.deepEqual(fs.readFileSync(path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-task-mode.json`)), receiverMode);
                if (!shared) {
                    publishTaskTestSelection(roots, authority);
                    assert.equal(readTaskTimelineJsonlEntries(f.timeline).at(-1)?.record?.event_type, 'TASK_TEST_SELECTION_RECORDED');
                }
            } finally { f.cleanup(); }
        }
    });

    test('rejects missing and stale prompt confirmation and preserves unrelated settings guard', () => {
        const f = fixture({ prompt: true });
        try {
            const before = fs.readFileSync(f.configPath);
            assert.throws(() => select(f.root), /operator/i);
            assert.throws(() => select(f.root, { extra: ['--operator-confirmed', 'yes', '--operator-confirmed-at-utc', '2000-01-01T00:00:00Z'] }), /fresh|old|expired|age/i);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
            const result = select(f.root, { extra: buildOperatorConfirmationArgs() });
            assert.ok(result && result.action === 'set' && result.changed);
            assert.throws(() => capture(() => handleWorkflow(['set', '--target-root', f.root,
                '--task-test-selection-require-operator-confirmation', 'false'], PACKAGE_JSON)), /operator/i);
            const off = capture(() => handleWorkflow(['set', '--target-root', f.root,
                '--task-test-selection-require-operator-confirmation', 'false', ...buildOperatorConfirmationArgs()], PACKAGE_JSON));
            assert.ok(off && off.action === 'set');
            assert.equal(off.task_test_selection.require_operator_confirmation, false);
            for (const [flag, value] of [['--full-suite-enabled', 'false'], ['--full-suite-timeout-ms', '1000'],
                ['--full-suite-timeout-retry-count', '0'], ['--review-execution-policy', 'parallel_all']]) {
                assert.throws(() => capture(() => handleWorkflow(['set', '--target-root', f.root, flag, value], PACKAGE_JSON)), /operator/i);
            }
        } finally { f.cleanup(); }
    });

    test('selector rejects gate-disable and no-op piggyback requests before all writes', () => {
        const f = fixture();
        try {
            const before = fs.readFileSync(f.configPath);
            const timeline = fs.readFileSync(f.timeline);
            for (const extra of [['--full-suite-enabled', 'false'], ['--full-suite-enabled', 'true'],
                ['--full-suite-timeout-ms', String(f.config.full_suite_validation.timeout_ms)],
                ['--task-test-selection-require-operator-confirmation', 'false'], ['--garda-self-guard', 'on'],
                ['--optional-check-rule-id', 'code_simplification', '--optional-check-rule-enabled', 'true'],
                ['--optional-check-rule-id', 'code_simplification'], ['--optional-check-rule-enabled', 'true']]) {
                assert.throws(() => select(f.root, { extra }), /only full_suite_validation.command/i);
            }
            assert.deepEqual(fs.readFileSync(f.configPath), before);
            assert.deepEqual(fs.readFileSync(f.timeline), timeline);
            assert.equal(fs.existsSync(path.join(f.bundle, 'runtime/workflow-config-audit.jsonl')), false);
        } finally { f.cleanup(); }
    });

    test('inline tests in an in-scope source file use an explicit symbolic mapping and retain semantic review', () => {
        const f = fixture({ suppressTestReview: true });
        try {
            fs.writeFileSync(path.join(f.root, SOURCE),
                "const assert = require('node:assert/strict'); const widget = 2; require('node:test').test('widget', () => assert.equal(widget, 2));\n");
            classifyCurrent(f);
            const command = `node --test ${SOURCE} ${TARGET}`;
            const reason = `${TASK_ID}: ${SOURCE} verifies widget behavior; ${TARGET} covers ${SOURCE}`;
            assert.throws(() => select(f.root, { command, targets: [SOURCE, TARGET], reason }), /product code.*test target/i);
            assert.throws(() => select(f.root, {
                command: `node --test ${HELD_SOURCE} ${TARGET}`, targets: [HELD_SOURCE, TARGET], reason: `${TASK_ID}: ${HELD_SOURCE} covers ${SOURCE}`,
                extra: ['--task-test-plan', JSON.stringify({ targets: [{ path: HELD_SOURCE, entrypoint: HELD_SOURCE, reason: 'Attempts to bind unrelated source.' }] })]
            }), /product code.*test target/i);
            const mapping = { targets: [{ path: SOURCE, entrypoint: SOURCE, reason: 'Executes the inline widget test in the source file.' }] };
            select(f.root, { command, targets: [SOURCE, TARGET], reason, extra: ['--task-test-plan', JSON.stringify(mapping)] });
            const plan = loadTaskFullSuiteConfig(f.root, TASK_ID).selection.plan;
            assert.equal(plan?.requires_semantic_review, true);
            assert.equal(plan?.targets.find(target => target.path === SOURCE)?.association, 'symbolic');
            const preflightPath = classifyCurrent(f);
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
            assert.notEqual(preflight.scope_category, 'test-only');
            assert.equal(preflight.required_reviews.test, true);
        } finally { f.cleanup(); }
    });

    test('selector rejects empty authority, unrelated and linked targets, no-op interpreters and foreign commands', () => {
        const f = fixture();
        try {
            const before = fs.readFileSync(f.configPath);
            for (const command of ['true', `node -e "console.log('${TARGET}')"`,
                `node --test ${TARGET} && true`, `bash -c "node --test ${TARGET}"`,
                `node --test /tmp/${TARGET}`, `node --test ../${TARGET}`]) {
                assert.throws(() => select(f.root, { command }), /rejected/i, command);
            }
            // The refusal must say how to fix the reason, not only that it is wrong.
            for (const reason of ['tests', '', TASK_ID])
                assert.throws(() => select(f.root, { reason }), /--reason must say in at least 20 characters.*Corrected command: .*workflow set /su);
            assert.throws(() => select(f.root, { reason: `${TASK_ID} verifies <task behavior and regression relationships>` }), /--reason/i);
            assert.throws(() => select(f.root, { command: `node --test ${SECOND_TARGET}`, targets: [SECOND_TARGET] }),
                (error: Error) => /explicit relationship/i.test(error.message) && /one clause/u.test(error.message)
                    && error.message.includes(`; ${SECOND_TARGET} covers <changed file path>"`));
            assert.throws(() => select(f.root, { targets: [TARGET, TARGET] }), /duplicate/i);
            assert.throws(() => select(f.root, { targets: [SOURCE], command: `node --test ${SOURCE}` }), /product code.*test target/i);
            const link = path.join(f.root, 'tests/linked.test.js');
            fs.linkSync(path.join(f.root, TARGET), link);
            assert.throws(() => select(f.root), /without links/i);
            fs.unlinkSync(link);
            fs.symlinkSync(path.join(f.root, TARGET), link);
            assert.throws(() => select(f.root, { targets: ['tests/linked.test.js'], command: 'node --test tests/linked.test.js',
                reason: `${TASK_ID} tests/linked.test.js covers ${SOURCE}` }), /without links/i);
            fs.unlinkSync(link);
            const partial = selector(f.root).filter((_, i, args) => i !== args.indexOf('--reason') && i !== args.indexOf('--reason') + 1);
            assert.throws(() => capture(() => handleWorkflow(partial, PACKAGE_JSON)), /--task-id and --reason are required/i);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
        } finally { f.cleanup(); }
    });

    test('explicit multiple targets use native validation and broader commands keep their declared task targets', () => {
        const f = fixture();
        try {
            const result = select(f.root, { command: `node --test ${TARGET} ${SECOND_TARGET}`, targets: [TARGET, SECOND_TARGET],
                reason: `${TASK_ID} ${TARGET} covers ${SOURCE}; ${SECOND_TARGET} guards ${SOURCE} regression` });
            assert.ok(result && result.action === 'set' && result.audit_path);
            const audit = JSON.parse(fs.readFileSync(result.audit_path, 'utf8').trim().split('\n').at(-1)!).details;
            assert.deepEqual(audit.task_test_selection_authority.targets.map((item: { path: string }) => item.path), [TARGET, SECOND_TARGET]);
            assert.ok(select(f.root, { command: `node --test ${TARGET} ${SECOND_TARGET}` }));
            assert.deepEqual(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.targets, [TARGET]);
        } finally { f.cleanup(); }
    });

    test('one refusal names every missing relationship and prints the corrected command', () => {
        const f = fixture();
        try {
            const command = `node --test ${TARGET} ${SECOND_TARGET} ${HELD_TARGET}`;
            const targets = [TARGET, SECOND_TARGET, HELD_TARGET];
            const before = fs.readFileSync(f.configPath);
            const refusal = (options: Parameters<typeof select>[1]) => {
                try { select(f.root, options); } catch (error) { return (error as Error).message; }
                throw new Error('The selection must be refused.');
            };
            const given = `${TASK_ID} ${TARGET} covers ${SOURCE}`;
            const both = refusal({ command, targets, reason: given });
            assert.match(both, /unchanged regression targets .*need an explicit relationship/u);
            // No changed file is guessed for a regression test; only that fact is left open in the corrected command.
            assert.ok(both.includes(`--reason "${given}; ${SECOND_TARGET} covers <changed file path>; ${HELD_TARGET} covers <changed file path>"`), both);
            assert.ok(both.includes(`--task-test-command "${command}"`), both);
            for (const target of targets) assert.ok(both.includes(`--focused-required-test-path "${target}"`), both);
            assert.ok(both.includes(`Changed task files: ${SOURCE}`), both);
            const one = refusal({ command, targets, reason: `${given}; ${SECOND_TARGET} guards ${SOURCE}` });
            assert.ok(one.includes(`unchanged regression target '${HELD_TARGET}' needs`), one);
            assert.ok(!one.includes(`'${SECOND_TARGET}'`), one);
            // An unusable reason, missing relationships and an unbound target arrive together.
            const all = refusal({ command: `node --test ${TARGET} ${SECOND_TARGET}`, targets, reason: 'tests' });
            assert.match(all, /--reason must say.*explicit relationship.*no exact argv association.*Corrected command, still without that change/su);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
        } finally { f.cleanup(); }
    });

    test('a check script of the task is refused once, with a corrected command that works', () => {
        const f = fixture();
        try {
            const script = 'scripts/check-widget.ps1';
            fs.mkdirSync(path.join(f.root, 'scripts'), { recursive: true });
            fs.writeFileSync(path.join(f.root, script), "if ((node --version) -notmatch '^v') { throw 'node is missing' }\n");
            classifyCurrent(f);
            const refusal = (options: Parameters<typeof select>[1]) => {
                try { select(f.root, options); } catch (error) { return (error as Error).message; }
                throw new Error('The selection must be refused.');
            };
            const command = `node --test ${TARGET} && node --test ${SECOND_TARGET} && pwsh -NoProfile -File ${script}`;
            const reason = `${TASK_ID}: ${TARGET} covers ${SOURCE}; ${SECOND_TARGET} guards ${SOURCE}`;
            const tests = [TARGET, SECOND_TARGET];
            // The script named as a target and the script only started by a command lead to the same complete command.
            for (const targets of [[...tests, script], tests]) {
                const message = refusal({ command, targets, reason });
                assert.match(message, targets === tests ? /command that runs 'scripts\/check-widget\.ps1' has no test target/u
                    : /product code 'scripts\/check-widget\.ps1' cannot be selected as a test target/u);
                const printed = /Corrected command: (.*)$/su.exec(message)![1];
                const args = parseCommandChain(printed)[0];
                assert.ok(capture(() => handleWorkflow(args.slice(args.indexOf('set')), PACKAGE_JSON)));
                const plan = loadTaskFullSuiteConfig(f.root, TASK_ID).selection.plan!;
                assert.deepEqual(plan.targets.map(({ path: file, invocation, association }) => [file, invocation, association]),
                    [[TARGET, 0, 'literal'], [SECOND_TARGET, 1, 'literal'], [script, 2, 'symbolic']]);
                assert.equal(plan.requires_semantic_review, true, 'A script mapping keeps the independent test review');
            }
            // An incomplete reason is named in the same refusal.
            const all = refusal({ command, targets: [...tests, script], reason: 'tests' });
            assert.match(all, /product code .*--reason must say.*explicit relationship.*Corrected command: /su);
            const foreign = refusal({ command: `node --test ${TARGET} && node ${HELD_SOURCE}`, targets: [TARGET, HELD_SOURCE], reason });
            assert.match(foreign, /product code 'src\/held-widget\.js' .*test target.*not a file of this task/u);
            assert.match(foreign, /related check script.*--planned-changed-file on gate restart-coherent-cycle/u);
            assert.doesNotMatch(foreign, /--task-test-plan/u);
            // Several commands could run this inline test and none names it: the choice stays with the agent.
            const open = refusal({ command: `node --test ${TARGET} && make check`, targets: [TARGET, SOURCE], reason });
            assert.match(open, /Name the command that runs 'src\/widget\.js'.*1: make check.*Corrected command, still without that change: /su);
        } finally { f.cleanup(); }
    });

    test('the wording of the reason is free: no task id, no fixed verb, relationships also from the test plan', () => {
        const f = fixture();
        try {
            assert.ok(select(f.root, { reason: 'Widget suite reruns unchanged after the refactoring.' }));
            const command = `node --test ${TARGET} ${SECOND_TARGET}`;
            assert.ok(select(f.root, { command, targets: [TARGET, SECOND_TARGET],
                reason: `Widget suite; ${SECOND_TARGET.replaceAll('/', '\\')} reruns against ${SOURCE}` }));
            const plan = (reason: string) => ['--task-test-plan', JSON.stringify({ targets: [{ path: SECOND_TARGET, selector: SECOND_TARGET, reason }] })];
            assert.ok(select(f.root, { command, reason: 'Widget suite and its neighbour regression.', extra: plan(`Neighbour of ${SOURCE}.`) }));
            assert.throws(() => select(f.root, { command, reason: 'Widget suite and its neighbour regression.', extra: plan('Neighbour regression.') }),
                /explicit relationship/u);
        } finally { f.cleanup(); }
    });

    test('a changed file is only related by its whole path, not as a part of the test path', () => {
        const target = 'tests/test_main.py';
        const problem = (reason: string, mapped?: string) => describeReasonProblem(TASK_ID, reason, [target], ['main.py'],
            mapped === undefined ? {} : { targets: [{ path: target, reason: mapped }] });
        const unrelated = [`Rerun ${target} once again`, `Rerun ${target} for src/main.py`, `Rerun ${target} for main.py.bak`, `Rerun ${target} for ./src/main.py`];
        for (const reason of unrelated) {
            assert.match(problem(reason)?.message ?? '', /explicit relationship/u, reason);
            assert.match(problem('Rerun the main regression suite', reason)?.message ?? '', /explicit relationship/u, reason);
        }
        for (const named of ['main.py', './main.py', '`main.py`', 'main.py:12', 'main.py.']) {
            assert.equal(problem(`Rerun ${target} for ${named}`), null, named);
            assert.equal(problem('Rerun the main regression suite', `Covers ${named}`), null, named);
        }
    });

    test('a correct per-target reason is accepted on the very first selection attempt', () => {
        const f = fixture();
        try {
            const targets = [TARGET, SECOND_TARGET, HELD_TARGET];
            const result = select(f.root, { command: `node --test ${targets.join(' ')}`, targets,
                reason: `${TASK_ID}: ${TARGET} covers ${SOURCE}; ${SECOND_TARGET} verifies ${SOURCE}; ${HELD_TARGET} guards ${SOURCE}` });
            assert.ok(result && result.action === 'set' && result.changed);
            assert.deepEqual(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.targets, targets);
        } finally { f.cleanup(); }
    });

    test('missing, tampered, terminal and foreign task evidence never authorizes selector writes', () => {
        const f = fixture();
        try {
            const before = fs.readFileSync(f.configPath);
            const artifact = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-task-mode.json`);
            const mode = fs.readFileSync(artifact);
            fs.unlinkSync(artifact);
            assert.throws(() => select(f.root), /task-mode evidence/i);
            fs.writeFileSync(artifact, mode);
            const timeline = fs.readFileSync(f.timeline);
            fs.appendFileSync(f.timeline, '{invalid}\n');
            assert.throws(() => select(f.root), /native task timeline/i);
            fs.writeFileSync(f.timeline, timeline);
            const raw = JSON.parse(mode.toString()); raw.task_id = 'T-FOREIGN';
            fs.writeFileSync(artifact, JSON.stringify(raw));
            assert.throws(() => select(f.root), /task-mode evidence/i);
            fs.writeFileSync(artifact, mode);
            const foreign = { ...resolveWorkflowRoots({ targetRoot: f.root }), bundleRoot: path.dirname(f.bundle) };
            assert.throws(() => resolveTaskTestSelectionAuthority({ taskId: TASK_ID, taskTestSelectionReason: `${TASK_ID} covers ${SOURCE}`,
                focusedRequiredTestPath: [TARGET] }, foreign, f.config, f.config, ['full_suite_validation.command']), /canonical worktree/i);
            appendMandatoryTaskEvent(f.bundle, TASK_ID, 'STATUS_CHANGED', 'PASS', 'Terminal fixture.',
                { old_status: 'IN_PROGRESS', new_status: 'DONE' });
            assert.throws(() => select(f.root), /current active task/i);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
        } finally { f.cleanup(); }
    });

    test('rejects stale prepared authority after independent target, source and task changes', () => {
        const f = fixture();
        try {
            const roots = resolveWorkflowRoots({ targetRoot: f.root });
            const next = JSON.parse(JSON.stringify(f.config)); next.full_suite_validation.command = `node --test ${TARGET}`;
            const prepare = () => resolveTaskTestSelectionAuthority({ taskId: TASK_ID,
                taskTestSelectionReason: `${TASK_ID} covers ${SOURCE}`, focusedRequiredTestPath: [TARGET] },
                roots, f.config, next, ['full_suite_validation.command']);
            const targetAuthority = prepare();
            assert.ok(targetAuthority);
            fs.appendFileSync(path.join(f.root, TARGET), '// changed\n');
            assert.throws(() => assertTaskTestSelectionCurrent(roots, targetAuthority), /changed before publication|preflight.*stale/i);
            classifyCurrent(f);
            const sourceAuthority = prepare();
            assert.ok(sourceAuthority);
            fs.appendFileSync(path.join(f.root, SOURCE), '// independent source change\n');
            assert.throws(() => assertTaskTestSelectionCurrent(roots, sourceAuthority), /changed before publication|preflight.*stale/i);
            classifyCurrent(f);
            const taskAuthority = prepare();
            assert.ok(taskAuthority);
            capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: TASK_ID, entryMode: 'EXPLICIT_TASK_EXECUTION',
                requestedDepth: '2', taskSummary: 'Update widget behavior in a fresh cycle.', plannedChangedFiles: [SOURCE, TARGET] }));
            assert.throws(() => assertTaskTestSelectionCurrent(roots, taskAuthority), /changed before publication|preflight.*task-mode cycle/i);
        } finally { f.cleanup(); }
    });

    test('selector rejects an invalid task timeline without modifying shared config', () => {
        const f = fixture();
        const before = fs.readFileSync(f.configPath);
        try {
            fs.appendFileSync(f.timeline, '{invalid}\n');
            assert.throws(() => select(f.root), /timeline/i);
            assert.deepEqual(fs.readFileSync(f.configPath), before);
            assert.equal(fs.existsSync(path.join(f.bundle, 'runtime/workflow-config-audit.jsonl')), false);
            assert.equal(readTaskTimelineJsonlEntries(f.timeline).some(item => item.record?.event_type === 'TASK_TEST_SELECTION_RECORDED'), false);
        } finally { f.cleanup(); }
    });

    test('disabled test gate never receives autonomous selection', () => {
        const f = fixture({ enabled: false });
        try { assert.throws(() => select(f.root), /enabled test gate/i); } finally { f.cleanup(); }
    });


    test('selection authority reuses the invocation native root observation and retains its final check', () => {
        const f = fixture();
        const native = require('node:fs') as typeof fs;
        const original = native.realpathSync.native;
        let rootReads = 0;
        try {
            select(f.root);
            const roots = resolveWorkflowRoots({ targetRoot: f.root });
            native.realpathSync.native = ((...args: Parameters<typeof original>) => {
                if (String(args[0]) === f.root) rootReads++;
                return original(...args);
            }) as typeof original;
            withInvocationReadObservation(() => {
                const root = readNativeRealpath(f.root);
                assert.equal(rootReads, 1);
                assert.equal(readDeclaredTaskTestSelection(roots, TASK_ID)?.workspace_root, root);
                assert.equal(rootReads, 1, 'authority comparison must reuse the observed root');
            });
            assert.equal(rootReads, 2, 'the native root is checked again before invocation acceptance');
        } finally { native.realpathSync.native = original; f.cleanup(); }
    });

    test('selection authority refuses native root drift and refreshes the root on the next invocation', () => {
        const f = fixture();
        const native = require('node:fs') as typeof fs;
        const original = native.realpathSync.native;
        let drift = false;
        try {
            select(f.root);
            const roots = resolveWorkflowRoots({ targetRoot: f.root });
            native.realpathSync.native = ((...args: Parameters<typeof original>) => {
                const resolved = original(...args);
                return drift && String(args[0]) === f.root ? path.join(String(resolved), 'changed-root') : resolved;
            }) as typeof original;
            assert.throws(() => withInvocationReadObservation(() => {
                const root = readNativeRealpath(f.root);
                assert.equal(readDeclaredTaskTestSelection(roots, TASK_ID)?.workspace_root, root);
                drift = true;
            }), /Invocation native realpath changed/u);
            assert.equal(withInvocationReadObservation(() => readDeclaredTaskTestSelection(roots, TASK_ID)), undefined,
                'a new invocation must not inherit the old canonical root');
            assert.equal(readDeclaredTaskTestSelection(roots, TASK_ID), undefined, 'unobserved reads remain fresh');
            drift = false;
            assert.ok(withInvocationReadObservation(() => readDeclaredTaskTestSelection(roots, TASK_ID)));
        } finally { native.realpathSync.native = original; f.cleanup(); }
    });
}
