import './engine/walk-route-observer';
import test from 'node:test';
import { calibrationCounterBaseline } from './engine/walk-counter-history';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { T212_FIELD_CASE_IDS } from './engine/walk-decomposition-field-scenarios';
import { FIELD_CASE_IDS, R144_FIELD_CASE_IDS, FIELD_CASE_SCENARIOS, FIELD_LEGACY_GARDA_COMMIT, FIELD_LEGACY_GARDA_TREE, FIELD_TWO_MODULE_COUNTER_STATE, fieldCase, fieldSpringScenario } from './engine/walk-field-cases';
import { R144_BACKFILL_FIELD_CASE_IDS } from './engine/walk-field-case-ids';
import { walkRunPlan } from './engine/walk-plan';
import { WALK_SCENARIOS } from './engine/walk-scenarios';
import { F_TASK_LOW_FIELD_CASE_IDS } from './engine/walk-recovery-coverage-scenarios';
import { OWN_LANE_DELTA_FIELD_IDS } from './engine/walk-preserved-delta-field-scenarios';
import { parseCommandChain } from '../../../src/core/command-line';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { buildWindowsBatchCommandLine, spawnShellCommand } from '../../../src/core/subprocess';
import { readValidationFile } from '../../../src/core/project-validation-identity';
import { splitCommandLine } from '../../../src/core/command-line';
import { handleGate } from '../../../src/cli/commands/gate-command';
import { createWalkTemplate, walkTask, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { captureWalkOutput } from './engine/walk-output';
import { baselineProjectCheckScenario } from './engine/walk-baseline-check-field-scenario';
import { compareWalk, walkTaskSelectionPlan } from './engine/navigator-walk';
import { spawnSync } from 'node:child_process';
import { buildTaskValidationPlan } from '../../../src/core/task-validation-plan';
import { caseReportSelection } from '../../../src/gates/next-step/next-step-full-suite-routing';
import { STACK_MANIFESTS, readStackExecutions, stackExecutionViolations, type StackTaskPlan } from './engine/walk-stack-fixtures';
import { stackScenario } from './engine/walk-stack-scenarios';

for (const [stack, tool, flag] of [['kotlin-gradle', '@gradlew', '--rerun'], ['cmake', '@tools/ctest', '--output-junit']])
test('stand confirms the exact report arguments for ' + stack, () => {
    const scenario = stackScenario(STACK_MANIFESTS.find(item => item.id === stack)!, 8, 'generic');
    const own = scenario.testSelectionCommand!, targets = scenario.selectionTargets!;
    const plan = buildTaskValidationPlan(own, targets.map(target => ({ path: target, sha256: '0'.repeat(64) })),
        walkTaskSelectionPlan(own, targets, scenario.fixture!, 'T-WALK'));
    const offer = caseReportSelection('node garda-agent-orchestrator/bin/garda.js', 'T-WALK', plan, false, 'task-test-validation')?.route;
    assert.ok(offer, 'The initial selection needs fresh report arguments');
    assert.ok(offer.commands[0].test_plan_declaration, 'The offer carries its declared plan');
    const args = splitCommandLine(offer.commands[0].command);
    const offered = args[args.indexOf('--task-test-command') + 1];
    const [[, ...reportArgs]] = parseCommandChain(offered);
    assert.ok(reportArgs.includes(flag), offered);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-stand-case-reports-'));
    try {
        for (const [file, bytes] of Object.entries(scenario.fixture!.files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), bytes);
        }
        fs.mkdirSync(path.join(root, '.git'), { recursive: true });
        scenario.configure!(root);
        const runFixture = (argv: string[]) => {
            spawnSync(process.execPath, [path.join(root, '.stand/runner.cjs'), tool, ...argv], { cwd: root, encoding: 'utf8' });
            return readStackExecutions(root).at(-1)!;
        };
        assert.match(runFixture(reportArgs).error, /differs from the task declaration/u, 'An undeclared form is refused');
        const accept = (choice: string) => scenario.acceptOfferedSelection!(root, choice, own, 'T-WALK');
        assert.equal(accept('<task-test-command>'), false);
        assert.equal(accept(offered + ' --info'), false);
        assert.equal(accept(offered.replace(flag, flag + ' ' + flag)), false);
        assert.equal(accept(offered.replace(stack === 'cmake' ? 'ctest' : 'gradlew', 'other')), false);
        assert.equal(accept(offered), true);
        const accepted = runFixture(reportArgs);
        assert.equal(accepted.error, '');
        assert.deepEqual(accepted.argv, reportArgs);
        assert.deepEqual(accepted.targets, targets);
        const declared = JSON.parse(fs.readFileSync(path.join(root, '.git/stand-task.json'), 'utf8')) as StackTaskPlan;
        const violations = stackExecutionViolations(root, declared, [accepted]);
        assert.ok(!violations.includes('wrong-command-or-cwd') && !violations.includes('wrong-target-set'), violations.join(', '));
        assert.match(runFixture([...reportArgs, '--info']).error, /differs from the task declaration/u, 'Only the confirmed form is declared');
        assert.equal(accept(scenario.fixture!.projectTestCommand + ' ' + flag), false,
            'A broad attempt must not replace the declared targets');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('field OP-036: a generated coherent restart retains unchanged declared tests for selection',
    { timeout: 7_200_000, concurrency: false }, async () => {
        const baseline = WALK_SCENARIOS.find(scenario => scenario.id === 'clean-pass');
        assert.ok(baseline);
        const targets = ['tests/app.test.ts', 'tests/auth.test.cjs'];
        const modePath = 'garda-agent-orchestrator/runtime/reviews/T-WALK-task-mode.json';
        const handshakePath = 'garda-agent-orchestrator/runtime/reviews/T-WALK-handshake.json';
        let disturbed = false;
        let observedRestart = false;
        let verifiedMode = false;
        const scenario: WalkScenario = {
            ...baseline,
            id: 'field-onlinesample-op036-coherent-restart-targets',
            // The declared tests remain unchanged while the unrelated implementation changes.
            edits: baseline.edits.filter(edit => edit.path === 'src/app.ts'),
            selectionTargets: targets,
            testSelectionCommand: 'node --test tests/app.test.ts tests/auth.test.cjs',
            inspectNavigation: result => {
                if (result.next_gate !== 'restart-coherent-cycle') return;
                const command = result.commands[0]?.command ?? '';
                assert.ok(command.includes('restart-coherent-cycle'));
                for (const target of targets) assert.ok(!command.includes(target), command);
                observedRestart = true;
            },
            execute: async (_root, step) => {
                if (step.gate !== 'enter-task-mode') return false;
                const argv = splitCommandLine(step.command);
                const gate = argv.indexOf('gate');
                assert.ok(gate >= 0);
                argv.push(...targets.flatMap(target => ['--planned-changed-file', target]));
                step.command = argv.map(arg => JSON.stringify(arg)).join(' ');
                const output: string[] = [];
                const previousExitCode = process.exitCode;
                try {
                    process.exitCode = 0;
                    await captureWalkOutput(output, () => handleGate(argv.slice(gate + 1)));
                    step.exitCode = Number(process.exitCode ?? 0);
                    step.output = output.join('\n');
                } finally {
                    process.exitCode = previousExitCode;
                }
                assert.equal(step.exitCode, 0, step.output);
                return true;
            },
            prepare: async (root, steps) => {
                const last = steps.at(-1);
                if (!disturbed && last?.gate === 'compile-gate' && last.exitCode === 0) {
                    fs.unlinkSync(path.join(root, handshakePath));
                    disturbed = true;
                }
                if (!verifiedMode && last?.gate === 'restart-coherent-cycle' && last.exitCode === 0) {
                    const mode = JSON.parse(fs.readFileSync(path.join(root, modePath), 'utf8')) as { planned_changed_files: string[] };
                    for (const target of targets) assert.ok(mode.planned_changed_files.includes(target), JSON.stringify(mode.planned_changed_files));
                    verifiedMode = true;
                }
            },
            inspectResult: (_root, result) => {
                assert.equal(result.outcome, 'done', result.detail);
                assert.ok(observedRestart && verifiedMode);
                const restart = result.steps.find(step => step.gate === 'restart-coherent-cycle' && step.exitCode === 0);
                assert.ok(restart);
                assert.ok(result.steps.some(step => step.index > restart.index && step.gate === 'task-test-selection' && step.exitCode === 0));
                assert.ok(result.steps.some(step => step.index > restart.index && step.gate === 'full-suite-validation' && step.exitCode === 0));
                assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'test:FULL']);
            }
        };
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'done', `${result.detail}\n${result.steps.map(step => `${step.gate}:${step.exitCode}`).join(' > ')}`);
        } finally {
            removeWalkDirectory(template);
        }
    });

test('field T-473: a declared project check red before the task stops entry, and a check the task breaks is routed to a fix',
    { timeout: 7_200_000, concurrency: false }, async () => {
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            const scenario = baselineProjectCheckScenario();
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'done', `${result.detail}\n${result.steps.map(step => `${step.gate}:${step.exitCode}`).join(' > ')}`);
            assert.deepEqual(compareWalk(scenario, result).map(finding => `${finding.id}: ${finding.summary}`), []);
        } finally {
            removeWalkDirectory(template);
        }
    });

async function checkFieldCase(id: typeof R144_BACKFILL_FIELD_CASE_IDS[number]): Promise<void> {
    const scenario = fieldCase(id);
    const template = await createWalkTemplate(path.resolve('.'), scenario.fixture);
    try {
        const result = await walkTask(template, scenario);
        const findings = compareWalk(scenario, result);
        assert.deepEqual(findings.map(finding => `${finding.id}: ${finding.summary}`), [],
            `${result.detail}\n${result.steps.map(step => `${step.gate}:${step.exitCode}`).join(' > ')}`);
    } finally {
        removeWalkDirectory(template);
    }
}

test('field-r144-renamed-parent-audit', () => checkFieldCase('field-r144-renamed-parent-audit'));
test('field-r144-update-active-task', () => checkFieldCase('field-r144-update-active-task'));
test('field-r144-update-draft-status', () => checkFieldCase('field-r144-update-draft-status'));
test('field-r144-workflow-set-no-change', () => checkFieldCase('field-r144-workflow-set-no-change'));
test('field-r144-review-cycle-mark-blocked', () => checkFieldCase('field-r144-review-cycle-mark-blocked'));
test('field-r144-update-operator-closed-task', () => checkFieldCase('field-r144-update-operator-closed-task'));
test('field-r144-test-failure-stale', () => checkFieldCase('field-r144-test-failure-stale'));
test('field-r144-test-failure-own', () => checkFieldCase('field-r144-test-failure-own'));
test('field-r144-test-failure-outside', () => checkFieldCase('field-r144-test-failure-outside'));
test('field-r144-test-failure-superset', () => checkFieldCase('field-r144-test-failure-superset'));
test('field-r144-test-failure-flaky', () => checkFieldCase('field-r144-test-failure-flaky'));
test('field-r144-test-failure-docs-only', () => checkFieldCase('field-r144-test-failure-docs-only'));
test('field-r144-update-legacy-built-in-profile', () => checkFieldCase('field-r144-update-legacy-built-in-profile'));

test('field-cases are permanent full/sweep scenarios with two own modules and independent result oracles', () => {
    assert.equal(FIELD_CASE_SCENARIOS.length, 30 + R144_FIELD_CASE_IDS.length + T212_FIELD_CASE_IDS.length + R144_BACKFILL_FIELD_CASE_IDS.length
        + F_TASK_LOW_FIELD_CASE_IDS.length);
    assert.ok(!new Set<string>(FIELD_CASE_IDS).has('field-onlinesample-t006-6'));
    assert.match(FIELD_LEGACY_GARDA_COMMIT, /^[a-f0-9]{40}$/u);
    assert.match(FIELD_LEGACY_GARDA_TREE, /^[a-f0-9]{40}$/u);
    assert.deepEqual(walkRunPlan({ GARDA_SYNTHETIC_WALK_ONLY: 'field-cases', GARDA_SYNTHETIC_WALK_LEVEL: 'full' },
        WALK_SCENARIOS.map(item => item.id)).only, [...FIELD_CASE_IDS]);
    for (const level of ['full', 'sweep']) {
        const plan = walkRunPlan({ GARDA_SYNTHETIC_WALK_LEVEL: level }, WALK_SCENARIOS.map(item => item.id));
        for (const id of FIELD_CASE_IDS) assert.ok(plan.scenarioIds.includes(id), id);
    }
    for (const scenario of FIELD_CASE_SCENARIOS) {
        if ((R144_FIELD_CASE_IDS as readonly string[]).includes(scenario.id)) {
            // Each final-review defect keeps its source finding, an independent result oracle and an exact review contract.
            assert.match(scenario.disturbanceReason ?? '', /^R\d-\d/u, scenario.id);
            assert.ok(scenario.inspectResult, scenario.id);
            assert.equal(Object.values(scenario.expectedReviews).reduce((sum, count) => sum + count, 0), scenario.expectedModes.length, scenario.id);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t022-1-closeout') {
            assert.ok(scenario.inspectResult && scenario.enforceReviewExpectations);
            // A test-only remediation under a security/ path keeps the accepted SECURITY review (1.4.4 580db0148).
            assert.deepEqual(scenario.expectedModes.slice(-2), ['test:FULL', 'test:DELTA']);
            assert.deepEqual(scenario.expectedModes.filter(mode => mode.startsWith('security:')), ['security:FULL']);
            assert.equal(scenario.expectedReviews.refactor, 1);
            const edits = scenario.remediationSequence![0].edits;
            assert.equal(edits.length, 1);
            assert.equal(edits[0].append, '// fixed\n'.repeat(32));
            assert.equal(edits[0].replace, undefined);
            continue;
        }
        if (scenario.id === 'field-onlinesample-op050-case-source') {
            assert.match(scenario.disturbanceReason ?? '', /OP-050.*T-007-3-F1/u);
            assert.ok(scenario.inspectNavigation && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'security:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t030-rename-commit') {
            // OP-066: the oracle commits the audited git mv through the native human-commit gate.
            assert.match(scenario.disturbanceReason ?? '', /^OP-066: /u);
            assert.ok(scenario.setup && scenario.act && scenario.inspectResult);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-exampleapp-t030f1-output-restore') {
            // T-030-F1: a transport-changed copy records the completed launch's authenticated report without a relaunch.
            assert.match(scenario.disturbanceReason ?? '', /^T-030-F1: /u);
            assert.ok(scenario.execute && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-exampleapp-t016f1-blocking-launch') {
            // T-016-F1: a blocking-launch output records first time; only output older than its preparation relaunches.
            assert.match(scenario.disturbanceReason ?? '', /^T-016-F1: /u);
            assert.ok(scenario.execute && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t032-unresolved-case') {
            // OnlineSample T-032: an UNRESOLVED terminal case is refused at record; only the test reviewer corrects it.
            assert.match(scenario.disturbanceReason ?? '', /^OnlineSample T-032: /u);
            assert.ok(scenario.execute && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'security:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t032-expected-red-test-first' || scenario.id === 'field-onlinesample-t032-expected-red-planned-scope') {
            // T-032: the clean-baseline route tells an expected-red task to write only the failing test, then RED, then the fix.
            assert.match(scenario.disturbanceReason ?? '', /^T-032: /u);
            assert.ok(scenario.inspectNavigation && scenario.act && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t0121-exact-green-command') {
            // T-012-1: the GREEN route prints the retained RED's exact command and selected cases, and the agent runs it.
            assert.match(scenario.disturbanceReason ?? '', /^T-012-1: /u);
            assert.ok(scenario.inspectNavigation && scenario.execute && scenario.act && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t0121-scope-extension-baseline' || scenario.id === 'field-onlinesample-t0121-build-failure-red') {
            // T-012-1: the simple TDD contract (RED, fix, GREEN of the same command) survives a scope extension; a build failure is no RED.
            assert.match(scenario.disturbanceReason ?? '', /^T-012-1: /u);
            assert.ok(scenario.execute && scenario.act && scenario.inspectResult);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t033-native-case-shadowing') {
            // T-033: a passing run of the shared class command that did not bind a case keeps that case's own GREEN.
            assert.match(scenario.disturbanceReason ?? '', /^T-033: /u);
            assert.ok(scenario.inspectNavigation && scenario.prepare && scenario.act && scenario.inspectResult && scenario.enforceReviewExpectations);
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
            continue;
        }
        if (['field-onlinesample-op051-literal-brackets', 'field-t409-planned-superset-restart', 'field-guard-intent-change-restart', 'field-guard-restore-deferred-edit',
            'field-onlinesample-op056-config-drift-resolved', 'field-onlinesample-op056-retry-while-drifted-resolved',
            'field-onlinesample-op056-control-plane-retry-while-drifted-resolved', 'field-t437-stale-quality-baseline-selection',
            'field-t437-doc-impact-flag-mismatch', 'field-t437-unchanged-reclassification-keeps-reviews',
            ...T212_FIELD_CASE_IDS, ...R144_BACKFILL_FIELD_CASE_IDS].includes(scenario.id)) {
            // Backfill cases: each keeps its source finding, an independent result oracle and an exact review contract.
            assert.ok(scenario.inspectResult && scenario.disturbanceReason, scenario.id);
            assert.equal(Object.values(scenario.expectedReviews).reduce((sum, count) => sum + count, 0), scenario.expectedModes.length, scenario.id);
            continue;
        }
        if (scenario.id === 'field-onlinesample-op055-deferred-other-lane') {
            assert.ok(scenario.inspectResult);
            assert.deepEqual(scenario.findingSeverityByLane, { code: 'low', test: 'high' });
            assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL', 'test:DELTA']);
            assert.ok(scenario.expectedGates?.includes('restart-review-cycle'));
            continue;
        }
        if ((F_TASK_LOW_FIELD_CASE_IDS as readonly string[]).includes(scenario.id)) {
            // OnlineSample T-014-2-F1: the follow-up task reviews only code and test, with an independent TASK.md/disposition oracle.
            assert.match(scenario.disturbanceReason ?? '', /^OnlineSample T-014-2-F1: /u, scenario.id);
            assert.ok(scenario.inspectResult && scenario.enforceReviewExpectations, scenario.id);
            assert.deepEqual(Object.keys(scenario.expectedReviews).sort(), ['code', 'test'], scenario.id);
            assert.equal(Object.values(scenario.expectedReviews).reduce((sum, count) => sum + count, 0), scenario.expectedModes.length, scenario.id);
            continue;
        }
        if (scenario.id === 'field-onlinesample-t006-7-1-audit-only') {
            assert.ok(scenario.inspectNavigation && scenario.inspectResult);
            assert.deepEqual(scenario.expectedModes, ['test:FULL']);
            continue;
        }
        if ((OWN_LANE_DELTA_FIELD_IDS as readonly string[]).includes(scenario.id)) {
            // Sample T-014-2-F1: exact launch modes plus an oracle on the recorded restart decision.
            assert.ok(scenario.inspectResult && scenario.remediationSequence?.length, scenario.id);
            assert.equal(Object.values(scenario.expectedReviews).reduce((sum, count) => sum + count, 0), scenario.expectedModes.length, scenario.id);
            continue;
        }
        if (scenario.id === 'field-onlinesample-passed-delta-after-test-repair') {
            assert.deepEqual(scenario.expectedReviews, { code: 2, api: 2, test: 2 });
            assert.equal(scenario.remediationSequence?.length, 2);
            assert.ok(scenario.inspectResult);
            continue;
        }
        assert.equal(scenario.counterState, FIELD_TWO_MODULE_COUNTER_STATE);
        assert.ok(scenario.inspectResult); assert.equal(scenario.expectedBlockedGate, undefined);
        assert.equal(scenario.selectionTargets?.length, 2);
        assert.match(scenario.fixture!.files['pom.xml'], /<relativePath\/>/u);
        assert.match(scenario.fixture!.files['pom.xml'], /jacoco-maven-plugin.*<excludes>/u);
        assert.match(scenario.fixture!.files['pom.xml'], /<module>a<\/module><module>b<\/module>/u);
        assert.match(scenario.fixture!.taskTestCommand, /-Dtest=A,B/u);
        assert.deepEqual(scenario.expectedModes, ['code:FULL', 'test:FULL']);
    }
});

test('field command argv keeps both module and test lists as exact tokens, including the Windows cmd entrypoint', () => {
    const fixture = FIELD_CASE_SCENARIOS[0].fixture!;
    const [argv] = parseCommandChain(fixture.taskTestCommand);
    assert.ok(argv.includes('a,b')); assert.ok(argv.includes('-Dtest=A,B'));
    assert.match(fixture.files['mvnw.cmd'], /%\*/u);
    assert.equal(argv[0].endsWith('.cmd'), process.platform === 'win32');
    const [caret] = parseCommandChain(FIELD_CASE_SCENARIOS.find(item => item.id === 'field-cmd-call-argv')!.fixture!.taskTestCommand);
    assert.ok(caret.includes('-Dstand.literal=left^&right'));
});

test('field CALL negative control: quoted caret and ampersand reach the real Windows child unchanged', async () => {
    assert.doesNotMatch(buildWindowsBatchCommandLine('C:\\fixture\\runner.cmd', ['left^&right']), /\bcall\b/iu);
    // Other operating systems still check command construction; the report explicitly limits native OS claims.
    if (process.platform !== 'win32') return;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-field-argv-'));
    try {
        const executable = path.join(root, 'runner.cmd');
        fs.writeFileSync(executable, '@echo off\r\n"' + process.execPath + '" "' + path.join(root, 'argv.cjs') + '" %*\r\n');
        fs.writeFileSync(path.join(root, 'argv.cjs'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');
        const argv = ['a,b', '-Dtest=A,B', 'left^&right', 'two words'];
        const result = await spawnShellCommand(executable, argv, { cwd: root, timeoutMs: 10000 });
        assert.equal(result.exitCode, 0, result.stderr); assert.deepEqual(JSON.parse(result.stdout.trim()), argv);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('selection input contract rejects traversal and junction escape before reading target bytes', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-stand-contained-'));
    try {
        const root = path.join(parent, 'repo'), outside = path.join(parent, 'outside');
        fs.mkdirSync(root); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'target.case'), 'external assertion');
        assert.throws(() => readValidationFile(root, '../outside/target.case'), /inside|relative|travers|contain/iu);
        fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
        assert.throws(() => readValidationFile(root, 'linked/target.case'), /symlink|junction|inside|contain/iu);
    } finally { fs.rmSync(parent, { recursive: true, force: true }); }
});

test('two-module field calibration preserves every old profile and keeps work constant with five extra events', () => {
    const baseline = calibrationCounterBaseline('tests/node/synthetic', JSON.parse(fs.readFileSync('tests/node/synthetic/walk-counter-baseline.json', 'utf8')), 'win32');
    const states = baseline.states;
    assert.ok(states);
    const evidence = JSON.parse(fs.readFileSync('tests/node/synthetic/field-spring-two-module-calibration.json', 'utf8'));
    const apiEvidence = JSON.parse(fs.readFileSync('tests/node/synthetic/api-counter-calibration-evidence.json', 'utf8')) as { previousRouteNames: string[] };
    const nativeShapes = JSON.parse(fs.readFileSync('tests/node/synthetic/native-counter-input-shapes.json', 'utf8')) as { shapes: Array<{ id: string }> };
    const independentlyAccepted = new Set(['native-api-selected-initial', 'native-api-selected-remediation', ...nativeShapes.shapes.map(shape => shape.id)]);
    // Keep the original fingerprint unchanged; later independently sealed additions are not part of that historical input set.
    const oldRoutes = Object.fromEntries(Object.entries(baseline.routes as Record<string, Record<string, unknown>>)
        .filter(([id]) => apiEvidence.previousRouteNames.includes(id))
        .map(([id, metrics]) => [id, Object.fromEntries(Object.entries(metrics).filter(([metric]) => metric !== 'subprocess:powershell.exe'))]));
    const oldStates = Object.fromEntries(Object.entries(states).filter(([id]) => id !== FIELD_TWO_MODULE_COUNTER_STATE && !independentlyAccepted.has(id)));
    assert.equal(createHash('sha256').update(JSON.stringify({ routes: oldRoutes, states: oldStates })).digest('hex'), evidence.old_profiles_sha256);
    assert.equal(states[FIELD_TWO_MODULE_COUNTER_STATE].inherits, evidence.parent_state);
    assert.deepEqual(evidence.controls.map((control: { modules: number; changed_files: string[] }) => [control.modules, control.changed_files.length]), [[1, 2], [2, 4]]);
    const metrics = ['file_hash:file', 'file_probes:realpathSync', 'file_probes:fstatSync', 'file_probes:lstatSync'];
    for (const control of evidence.controls) {
        assert.equal(control.history_control.events_added, 5);
        for (const key of metrics) assert.equal(control.history_control.after[key], control.history_control.before[key]);
    }
    assert.equal(evidence.controls[1].history_control.before['file_hash:file'] - evidence.controls[0].history_control.before['file_hash:file'], 2);
    assert.equal(fieldSpringScenario('single-module-control', 1).selectionTargets!.length, 1);
    for (const counters of Object.values(states[FIELD_TWO_MODULE_COUNTER_STATE].routes) as Array<Record<string, { tolerance: number; growthTolerance: number }>>) {
        for (const [key, budget] of Object.entries(counters)) {
            assert.ok(!key.startsWith('subprocess:'));
            assert.equal(budget.tolerance, 0);
            assert.equal(budget.growthTolerance, 0);
        }
    }
});
