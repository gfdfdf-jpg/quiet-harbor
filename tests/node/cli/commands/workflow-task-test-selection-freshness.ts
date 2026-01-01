import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { readRecordedOutOfScopeFailures } from '../../../../src/gates/full-suite/recorded-out-of-scope-failures';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { withInvocationGitReadObservation } from '../../../../src/core/invocation-git-observation';
import { withNextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { resolveWorkflowRoots } from '../../../../src/cli/commands/workflow/workflow-command-state';
import {
    assertTaskTestSelectionCurrent, readDeclaredTaskTestSelection, resolveTaskTestSelectionAuthority
} from '../../../../src/cli/commands/workflow/workflow-command-task-test-selection';
import { loadPostPreflightRulePack, runClassifyChangeCommand, runEnterTaskMode, runGit } from './gate-test-helpers';
import { runCompileGateCommand } from '../../../../src/cli/commands/gates';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { fileSha256 } from '../../../../src/gate-runtime/hash';
import { parseCanonicalActiveTaskQueue, replaceTaskMdTableCell } from '../../../../src/core/task-md-table';
import {
    TASK_ID, TARGET, SECOND_TARGET, SOURCE, HELD_TARGET, capture, fixture, prepareChangedTestPreflight,
    classifyCurrent, select, runBroadFailure
} from './workflow-task-test-selection-fixtures';

export function registerSelectionFreshnessTests(): void {
    for (const mutation of ['pom', 'duplicate-source', 'compiled-class'] as const) {
        test(`generic Maven selection binds declared inputs without scanning ${mutation} outside git_staged_only scope`, () => {
            const f = fixture({ noPlanned: true });
            try {
                const target = 'src/test/java/example/StatusTest.java';
                fs.mkdirSync(path.dirname(path.join(f.root, target)), { recursive: true });
                fs.writeFileSync(path.join(f.root, 'pom.xml'), '<project/>');
                fs.writeFileSync(path.join(f.root, target), 'package example; class StatusTest {}');
                assert.equal(runGit(f.root, ['add', 'pom.xml', target]).status, 0);
                assert.equal(runGit(f.root, ['commit', '-qm', 'Seed focused Maven fixture']).status, 0);
                fs.appendFileSync(path.join(f.root, target), '\n// task regression\n');
                assert.equal(runGit(f.root, ['add', target]).status, 0);
                classifyCurrent(f);
                const preflightPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`);
                capture(() => runClassifyChangeCommand({ repoRoot: f.root, taskId: TASK_ID, useStaged: true,
                    includeUntracked: false, taskIntent: 'Update Status test behavior.', outputPath: preflightPath, emitMetrics: false }));
                assert.equal(JSON.parse(fs.readFileSync(preflightPath, 'utf8')).detection_source, 'git_staged_only');
                select(f.root, { command: 'mvn -o -Dtest=StatusTest test', targets: [target],
                    reason: `${TASK_ID} verifies current changed Status test behavior`,
                    extra: ['--task-test-plan', JSON.stringify({ support: [{ path: 'pom.xml', role: 'config', targets: [target] }] })] });
                assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                if (mutation === 'pom') {
                    fs.writeFileSync(path.join(f.root, 'pom.xml'), '<project><build><testSourceDirectory>other-tests</testSourceDirectory></build></project>');
                } else {
                    const extra = mutation === 'duplicate-source' ? 'src/test/java/other/StatusTest.java' : 'target/test-classes/other/StatusTest.class';
                    fs.mkdirSync(path.dirname(path.join(f.root, extra)), { recursive: true });
                    fs.writeFileSync(path.join(f.root, extra), mutation === 'duplicate-source' ? 'package other; class StatusTest {}' : 'class bytes');
                }
                assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, mutation === 'pom' ? 'stale' : 'current');
            } finally { f.cleanup(); }
        });
    }

    test('selection binds each declared config once and rejects changes without rerunning command admission', () => {
        const measurements: number[] = [];
        for (const count of [1, 100]) {
            const f = fixture({ noPlanned: true });
            try {
                const module = 'backend/application';
                const targets = Array.from({ length: count }, (_, index) => `${module}/src/test/java/example/Status${index}Test.java`);
                fs.mkdirSync(path.dirname(path.join(f.root, targets[0])), { recursive: true });
                fs.writeFileSync(path.join(f.root, 'backend/pom.xml'), '<project><modules><module>application</module></modules></project>');
                fs.writeFileSync(path.join(f.root, module, 'pom.xml'), '<project/>');
                // Unchanged runner configuration is outside the task's changed-file scope.
                assert.equal(runGit(f.root, ['add', 'backend/pom.xml', module + '/pom.xml']).status, 0);
                assert.equal(runGit(f.root, ['commit', '-qm', 'Seed disposable Maven configuration']).status, 0);
                for (const target of targets) fs.writeFileSync(path.join(f.root, target), `package example; class ${path.basename(target, '.java')} {}`);
                classifyCurrent(f);
                const command = 'mvn -f backend/pom.xml -pl application -Dtest=' + targets.map(target => path.basename(target, '.java')).join(',') + ' verify';
                select(f.root, { command, targets, reason: `${TASK_ID} verifies current changed Status test behavior`,
                    extra: ['--task-test-plan', JSON.stringify({ support: ['backend/pom.xml', module + '/pom.xml']
                        .map(path => ({ path, role: 'config', targets })) })] });
                withNextStepMeasurement(() => withInvocationReadObservation(() => {
                    const selection = loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
                    assert.equal(selection.status, 'current');
                    assert.equal(selection.targets.length, count);
                    // Equivalent callers share the admission and its dependencies during this invocation.
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                }), measurement => measurements.push(measurement.work['file_hash:' + path.join(f.root, 'backend/pom.xml')] ?? 0));
                for (const pom of ['backend/pom.xml', module + '/pom.xml']) {
                    const absolute = path.join(f.root, pom), original = fs.readFileSync(absolute);
                    try {
                        assert.throws(() => withInvocationReadObservation(() => {
                            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                            fs.appendFileSync(absolute, '<!-- changed after observation -->');
                        }), /changed|identity|observation/iu);
                        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
                    } finally { fs.writeFileSync(absolute, original); }
                }
            } finally { f.cleanup(); }
        }
        assert.equal(measurements[0], 1);
        assert.equal(measurements[1], measurements[0]);
    });

    for (const form of ['=', ' ']) test(`an existing report destination given with "${form}" is not a bound input`, () => {
        const f = fixture({ disableQuality: true });
        try {
            fs.appendFileSync(path.join(f.root, '.git/info/exclude'), 'dist/\n');
            fs.mkdirSync(path.join(f.root, 'dist'));
            const report = path.join(f.root, 'dist/report.xml'), setup = path.join(f.root, 'dist/setup.cjs');
            fs.writeFileSync(report, '<testsuites/>\n');
            fs.writeFileSync(setup, '// runner setup\n');
            const inputs = () => readDeclaredTaskTestSelection(resolveWorkflowRoots({ targetRoot: f.root }), TASK_ID)?.command_inputs?.map(input => input.path);
            const status = () => loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status;
            select(f.root, { command: 'node --test --require ./dist/setup.cjs --test-reporter=junit '
                + `--test-reporter-destination${form}dist/report.xml ${TARGET}` });
            assert.deepEqual(inputs(), ['dist/setup.cjs', TARGET]);
            fs.writeFileSync(report, '<testsuites><testsuite/></testsuites>\n');
            assert.equal(status(), 'current', 'a fresh report does not invalidate the selection');
            fs.appendFileSync(setup, '// changed\n');
            assert.equal(status(), 'stale', 'a changed runner input still does');
            // A file that is also read, or an option not known to write, stays bound.
            for (const command of [`node --test --require ./dist/setup.cjs --test-reporter-destination${form}dist/setup.cjs ${TARGET}`,
                `node --test --unknown-file${form}dist/setup.cjs ${TARGET}`]) {
                select(f.root, { command });
                assert.deepEqual(inputs(), ['dist/setup.cjs', TARGET], command);
            }
        } finally { f.cleanup(); }
    });

    test('a report option of another program keeps its file bound', () => {
        const f = fixture({ disableQuality: true });
        try {
            fs.appendFileSync(path.join(f.root, '.git/info/exclude'), 'dist/\n');
            fs.mkdirSync(path.join(f.root, 'dist'));
            const actual = path.join(f.root, 'dist/actual.json');
            fs.writeFileSync(actual, '{}\n');
            fs.writeFileSync(path.join(f.root, 'dist/compare.cjs'), '// reads its --output-file\n');
            const bound = (command: string) => {
                select(f.root, { command });
                return readDeclaredTaskTestSelection(resolveWorkflowRoots({ targetRoot: f.root }), TASK_ID)
                    ?.command_inputs?.some(input => input.path === 'dist/actual.json');
            };
            for (const command of [
                `node dist/compare.cjs --output-file dist/actual.json ${TARGET}`,
                `node dist/compare.cjs --test-reporter-destination dist/actual.json ${TARGET}`,
                `node --test ${TARGET} --test-reporter-destination=dist/actual.json`,
                `node --test --junitxml dist/actual.json ${TARGET}`,
                `compare --reporter-output dist/actual.json ${TARGET}`,
                `ctest --test-dir dist -R ${TARGET} --test-command compare --output-junit dist/actual.json`
            ]) assert.equal(bound(command), true, command);
            for (const command of [
                `python -m pytest --junitxml dist/actual.json ${TARGET}`,
                `ctest --test-dir dist --output-junit dist/actual.json -R ${TARGET}`,
                `npx jest ${TARGET} --outputFile=dist/actual.json`
            ]) assert.equal(bound(command), false, command);
            select(f.root, { command: `node dist/compare.cjs --output-file dist/actual.json ${TARGET}` });
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
            fs.writeFileSync(actual, '{"changed":true}\n');
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale', 'the script may read the changed file');
        } finally { f.cleanup(); }
    });

    test('narrowing an outside failure cannot drop a current changed test', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, unrelatedFailure: true });
        try {
            await runBroadFailure(f);
            assert.throws(() => select(f.root, { command: `node --test ${HELD_TARGET}`, targets: [HELD_TARGET],
                reason: `${TASK_ID} ${HELD_TARGET} guards ${TARGET}` }), /declared test target|changed test|in-scope failing test|excludes|include/i);
            assert.deepEqual(readRecordedOutOfScopeFailures(f.root, TASK_ID), []);
        } finally { f.cleanup(); }
    });

    test('a selection bound to an older HEAD is rejected without rebuilding Git scope observations', () => {
        const f = fixture();
        try {
            select(f.root);
            fs.appendFileSync(path.join(f.root, SOURCE), '// committed production change\n');
            assert.equal(runGit(f.root, ['add', SOURCE]).status, 0);
            assert.equal(runGit(f.root, ['commit', '-qm', 'Move disposable fixture HEAD']).status, 0);
            const native = require('node:child_process') as typeof import('node:child_process');
            const spawn = native.spawnSync, exec = native.execFileSync;
            let gitCalls = 0;
            native.spawnSync = ((...args: Parameters<typeof spawn>) => { if (/^git(?:\.exe)?$/iu.test(path.basename(args[0]))) gitCalls++; return spawn(...args); }) as typeof spawn;
            native.execFileSync = ((...args: Parameters<typeof exec>) => { if (/^git(?:\.exe)?$/iu.test(path.basename(args[0]))) gitCalls++; return exec(...args); }) as typeof exec;
            try {
                withInvocationReadObservation(() => assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale'));
                assert.equal(gitCalls, 0);
            } finally { native.spawnSync = spawn; native.execFileSync = exec; }
        } finally { f.cleanup(); }
    });

    test('reviewed selection uses its exact preflight pin without Git and never authorizes a fresh run after source changes', () => {
        const f = fixture();
        const native = require('node:child_process') as typeof import('node:child_process');
        const spawn = native.spawnSync, exec = native.execFileSync;
        try {
            select(f.root);
            const pin = fileSha256(path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`))!;
            fs.appendFileSync(path.join(f.root, SOURCE), '// later source change\n');
            let gitCalls = 0;
            native.spawnSync = ((...args: Parameters<typeof spawn>) => { if (/^git(?:\.exe)?$/iu.test(path.basename(args[0]))) gitCalls++; return spawn(...args); }) as typeof spawn;
            native.execFileSync = ((...args: Parameters<typeof exec>) => { if (/^git(?:\.exe)?$/iu.test(path.basename(args[0]))) gitCalls++; return exec(...args); }) as typeof exec;
            try {
                withInvocationGitReadObservation(() => withInvocationReadObservation(() => {
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID, pin).selection.status, 'current');
                    assert.equal(gitCalls, 0, 'inspection of the reviewed tree must not calculate current Git scope');
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID, '0'.repeat(64)).selection.status, 'stale');
                }));
            } finally { native.spawnSync = spawn; native.execFileSync = exec; }
            assert.equal(runGit(f.root, ['add', SOURCE]).status, 0);
            assert.equal(runGit(f.root, ['commit', '-qm', 'Move reviewed selection fixture HEAD']).status, 0);
            withInvocationReadObservation(() => assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID, pin).selection.status, 'stale'));
        } finally { native.spawnSync = spawn; native.execFileSync = exec; f.cleanup(); }
    });

    test('current split-checkpoint selection reuses Git observations without a per-call HEAD diff', async () => {
        const f = fixture({ noPlanned: true, disableQuality: true, afterCompile: true });
        const native = require('node:child_process') as typeof import('node:child_process');
        const spawn = native.spawnSync;
        try {
            const parent = 'T-TEST-SELECTION';
            fs.appendFileSync(path.join(f.root, SOURCE), '// checkpoint source change\n');
            fs.appendFileSync(path.join(f.root, TARGET), '// checkpoint test change\n');
            assert.equal(runGit(f.root, ['add', SOURCE, TARGET]).status, 0);
            assert.equal(runGit(f.root, ['commit', '-qm', `checkpoint(split): preserve ${parent} dirty diff before decomposition`]).status, 0);
            const checkpoint = String(runGit(f.root, ['rev-parse', 'HEAD']).stdout).trim();
            const taskPath = path.join(f.root, 'TASK.md');
            const taskText = fs.readFileSync(taskPath, 'utf8');
            const queue = parseCanonicalActiveTaskQueue(taskText);
            const row = queue.rows.find(item => item.taskId === TASK_ID)!;
            fs.writeFileSync(taskPath, taskText.replace(row.rawLine, replaceTaskMdTableCell(row.rawLine, 8,
                `Checkpoint: \`${checkpoint}\`. Checkpoint files: \`${SOURCE}\`, \`${TARGET}\`.`)!)
                + `| ${parent} | DECOMPOSED | P1 | app | Parent | fixture | 2026-11-06 | balanced | Split checkpoint \`${checkpoint}\`. Children: \`${TASK_ID}\`. |\n`);
            const preflightPath = classifyCurrent(f);
            assert.match(JSON.parse(fs.readFileSync(preflightPath, 'utf8')).detection_source, /^git_split_checkpoint:/u);
            select(f.root);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            let headDiffs = 0;
            native.spawnSync = ((...args: Parameters<typeof spawn>) => {
                if (/^git(?:\.exe)?$/iu.test(path.basename(args[0])) && args[1]?.includes('diff') && args[1].includes('--name-status')
                    && args[1].includes('HEAD')) headDiffs++;
                return spawn(...args);
            }) as typeof spawn;
            for (let call = 0; call < 2; call++) {
                const result = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
                assert.equal(result.next_gate, 'full-suite-validation', result.reason);
                assert.equal(headDiffs, 0);
            }
            for (const target of [SOURCE, TARGET]) {
                const absolute = path.join(f.root, target), bytes = fs.readFileSync(absolute);
                try {
                    assert.throws(() => withInvocationGitReadObservation(() => withInvocationReadObservation(() => {
                        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                        fs.appendFileSync(absolute, '// changed during invocation\n');
                        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                    })), /changed|identity|observation/iu);
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
                } finally { fs.writeFileSync(absolute, bytes); }
            }
        } finally { native.spawnSync = spawn; f.cleanup(); }
    });

    test('memoized selection readers reject target mutation before their invocation returns', () => {
        const f = fixture();
        try {
            select(f.root);
            assert.throws(() => withInvocationReadObservation(() => {
                assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                fs.appendFileSync(path.join(f.root, TARGET), '// replaced during observation\n');
                loadTaskFullSuiteConfig(f.root, TASK_ID);
            }), /changed|identity|observation/i);
        } finally { f.cleanup(); }
    });

    test('changed-file authority rejects stale preflights, changed worktrees, and new task entries', () => {
        for (const mutation of ['artifact', 'new-preflight', 'worktree', 'cycle'] as const) {
            const f = fixture({ noPlanned: true });
            try {
                const preflightPath = prepareChangedTestPreflight(f);
                const roots = resolveWorkflowRoots({ targetRoot: f.root });
                const next = JSON.parse(JSON.stringify(f.config)); next.full_suite_validation.command = `node --test ${TARGET}`;
                const authority = resolveTaskTestSelectionAuthority({ taskId: TASK_ID,
                    taskTestSelectionReason: `${TASK_ID} verifies the current widget test behavior`, focusedRequiredTestPath: [TARGET] },
                    roots, f.config, next, ['full_suite_validation.command']);
                assert.ok(authority?.preflight_sha256);
                if (mutation === 'artifact') fs.appendFileSync(preflightPath, ' ');
                if (mutation === 'new-preflight') classifyCurrent(f);
                if (mutation === 'worktree') fs.appendFileSync(path.join(f.root, TARGET), '// later edit\n');
                if (mutation === 'cycle') {
                    const restarted = capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: TASK_ID,
                        entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Restart widget task.' }));
                    assert.equal(restarted.exitCode, 0, restarted.outputLines.join('\n'));
                }
                assert.throws(() => assertTaskTestSelectionCurrent(roots, authority), /preflight|worktree|cycle/i, mutation);
                if (mutation !== 'new-preflight') {
                    assert.throws(() => select(f.root, { reason: `${TASK_ID} verifies the current widget test behavior` }),
                        /preflight|worktree|cycle/i, mutation);
                }
            } finally { f.cleanup(); }
        }
    });

    test('staged preflight authority rejects a later unstaged edit to the selected test', () => {
        const f = fixture({ noPlanned: true });
        try {
            const preflightPath = prepareChangedTestPreflight(f);
            runGit(f.root, ['add', '--', TARGET]);
            capture(() => runClassifyChangeCommand({ repoRoot: f.root, taskId: TASK_ID,
                taskIntent: 'Update widget behavior and its owning tests.', useStaged: true,
                outputPath: preflightPath, emitMetrics: false }));
            const roots = resolveWorkflowRoots({ targetRoot: f.root });
            const next = JSON.parse(JSON.stringify(f.config)); next.full_suite_validation.command = `node --test ${TARGET}`;
            const authority = resolveTaskTestSelectionAuthority({ taskId: TASK_ID,
                taskTestSelectionReason: `${TASK_ID} verifies the current widget test behavior`, focusedRequiredTestPath: [TARGET] },
                roots, f.config, next, ['full_suite_validation.command']);
            assert.ok(authority?.preflight_sha256);
            fs.appendFileSync(path.join(f.root, TARGET), '// unstaged edit\n');
            assert.throws(() => assertTaskTestSelectionCurrent(roots, authority), /worktree/i);
        } finally { f.cleanup(); }
    });

    test('without planned files unchanged regressions need a relationship to a current changed file', () => {
        const f = fixture({ noPlanned: true });
        try {
            prepareChangedTestPreflight(f);
            assert.throws(() => select(f.root, { command: `node --test ${SECOND_TARGET}`, targets: [SECOND_TARGET],
                reason: `${TASK_ID} verifies widget regressions` }), /explicit relationship/i);
            const result = select(f.root, { command: `node --test ${TARGET} ${SECOND_TARGET}`, targets: [SECOND_TARGET],
                reason: `${TASK_ID} ${SECOND_TARGET} guards ${TARGET} behavior` });
            assert.ok(result && result.action === 'set');
        } finally { f.cleanup(); }
    });
}
