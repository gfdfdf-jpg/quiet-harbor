import { buildTaskRepairScopeHint } from '../../../../src/gates/next-step/next-step-lifecycle-command-builders';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    resolveNextStepFullSuiteValidationRoute,
    buildTaskTestSelectionCommand,
    buildTaskTestSelectionPrefill,
    caseReportSelection,
    resolveDeclaredTestRoleRefreshReason,
    resolveTestSelectionRoute,
    resolveOutOfScopeFullSuiteRoute,
    resolveTaskTestFailureRoute
} from '../../../../src/gates/next-step/next-step-full-suite-routing';
import { resolvePostReviewCloseoutRoute } from '../../../../src/gates/next-step/next-step-closeout-routing';
import { buildCommand, formatNextStepCompactText } from '../../../../src/gates/next-step/next-step-command-formatters';
import { buildTaskValidationPlan, taskValidationSemanticReviewViolations } from '../../../../src/core/task-validation-plan';
import { buildResult } from './next-step-presentation-fixture';

it('offers fresh case reports without changing the authenticated chain or dropping symbolic mappings', () => {
    const command = 'ctest --test-dir cpp-cmake/build -R segment_length --output-on-failure --no-tests=error'
        + ' && kotlin-gradle\\gradlew.bat -p kotlin-gradle test --tests lab.PaginationTest && mvn -B -f scala/pom.xml test -Dtest=lab.ClockTest';
    const sources = ['cpp-cmake/tests/segment_test.cpp', 'kotlin-gradle/src/test/kotlin/lab/PaginationTest.kt',
        'scala/src/test/scala/lab/ClockTest.scala'].map(path => ({ path, sha256: 'a'.repeat(64) }));
    const plan = buildTaskValidationPlan(command, sources, { targets: [{ path: sources[0].path, invocation: 0,
        entrypoint: 'segment_length', reason: 'CMake registers the segment_length executable.' }] });
    const route = caseReportSelection('garda', 'T-554', plan, true, 'run original')!.route!;
    const [proposal, original] = route.commands;
    assert.equal(original.command, 'run original');
    assert.match(proposal.command, /--operator-confirmed-at-utc/u);
    assert.match(route.reason, /cpp-cmake\/build\/garda-T-554-1\.xml/u);
    assert.match(route.reason, /TEST-lab\.PaginationTest\.xml/u);
    assert.match(route.reason, /scala\/target\/surefire-reports\/TEST-lab\.ClockTest\.xml/u);
    const selected = /--task-test-command '([^']+)'/u.exec(proposal.command)![1];
    assert.match(selected, /--output-junit garda-T-554-1.xml && .*test --rerun --tests lab.PaginationTest && mvn/u);
    const next = buildTaskValidationPlan(selected, sources, proposal.test_plan_declaration);
    assert.deepEqual(next.targets, plan.targets);
    assert.ok(!plan.descriptor.invocations[1].argv.includes('--rerun'));
    assert.equal(caseReportSelection('garda', 'T-554', next, true, 'run original')!.route, null);
});

it('identifies just the unreported command of a mixed selection without replacing it', () => {
    const paths = ['tests/example.ts', 'scala/src/test/scala/lab/ClockTest.scala'];
    const plan = buildTaskValidationPlan('node --test tests/example.ts && mvn -f scala/pom.xml test -Dtest=lab.ClockTest',
        paths.map(path => ({ path, sha256: 'a'.repeat(64) })));
    const offer = caseReportSelection('garda', 'T-554', plan, false, 'validate')!;
    assert.equal(offer.route, null);
    assert.ok(offer.summary.includes('command(s) 1.'));
    assert.ok(offer.summary.includes('--report-file'));
    assert.ok(offer.summary.includes('TEST-lab.ClockTest.xml'));
});

it('keeps Gradle project values and resolves the selected Kotlin class outside package folders', () => {
    const path = 'test/src/test/kotlin/PaginationTest.kt';
    const plan = buildTaskValidationPlan('gradlew -p test test --tests lab.PaginationTest', [{ path, sha256: 'a'.repeat(64) }],
        { targets: [{ path, entrypoint: 'lab.PaginationTest', reason: 'The Kotlin file declares package lab.' }] });
    const selection = caseReportSelection('garda', 'T-554', plan, false, 'validate')!;
    assert.match(selection.route!.commands[0].command, /-p test test --rerun --tests lab.PaginationTest/u);
    assert.match(selection.summary, /test\/build\/test-results\/test\/TEST-lab\.PaginationTest\.xml/u);
});

it('proposes rerun independently for every selected Gradle test task in one invocation', () => {
    const path = 'b/src/test/kotlin/lab/PaginationTest.kt';
    const projected = (tasks: string) => {
        const plan = buildTaskValidationPlan('gradlew ' + tasks, [{ path, sha256: 'a'.repeat(64) }],
            { targets: [{ path, entrypoint: ':b:test', reason: 'Subproject b runs the pagination tests.' }] });
        return caseReportSelection('garda', 'T-554', plan, false, 'validate')!.route?.commands[0].command;
    };
    for (const tasks of [':a:test :b:test', ':a:test --rerun :b:test', ':a:test :b:test --rerun'])
        assert.match(projected(tasks)!, /:a:test --rerun :b:test --rerun"/u);
    assert.match(projected('clean --rerun :b:test')!, /clean --rerun :b:test --rerun"/u);
    assert.equal(projected(':a:test --rerun :b:test --tests lab.PaginationTest --rerun'), undefined);
    assert.equal(projected(':a:test :b:test --rerun-tasks'), undefined);
});

it('shows standalone Surefire and nested CTest report files without requiring another selection', () => {
    for (const [command, path, report] of [
        ['mvn test -Dtest=lab.ClockTest', 'src/test/scala/lab/ClockTest.scala', 'target/surefire-reports/TEST-lab.ClockTest.xml'],
        ['mvn test -Dtest=lab.OtherTest', 'src/test/java/lab/OtherTest.java', 'target/surefire-reports/TEST-lab.OtherTest.xml'],
        ['ctest --test-dir build -R example --output-junit reports/results.xml', 'tests/example.cpp', 'build/reports/results.xml']
    ]) {
        const plan = buildTaskValidationPlan(command, [{ path, sha256: 'a'.repeat(64) }]);
        const selection = caseReportSelection('garda', 'T-554', plan, false, 'validate')!;
        assert.ok(selection.summary.includes(report));
        assert.equal(selection.route, null);
    }
});

it('preserves mandatory test review when a printed symbolic proposal is submitted', () => {
    const path = 'tests/current.test.ts';
    const sources = [{ path, sha256: 'a'.repeat(64) }];
    const command = 'node opaque-runner.cjs current';
    const reason = 'The runner maps current to this test.';
    const plan = buildTaskValidationPlan(command, sources, { targets: [{ path, invocation: 0, entrypoint: 'current', reason }] });
    const proposal = buildTaskTestSelectionPrefill({ changedTests: [], carriedTargets: [path], recordedTargets: [],
        previous: { command, reason, targets: [path], plan } });
    const submitted = buildTaskValidationPlan(command, sources, proposal.declaration);
    assert.deepEqual(submitted.targets, plan.targets);
    assert.equal(submitted.requires_semantic_review, true);
    assert.equal(taskValidationSemanticReviewViolations(submitted, [], [], { test: false }).length, 1);
    assert.deepEqual(taskValidationSemanticReviewViolations(submitted, [], [], { test: true }), []);
});

it('suggests fixture data as support without overriding explicit test targets', () => {
    const path = 'tests/current.test.ts';
    const data = 'backend/application/src/test/resources/architecture/expected.json';
    const input = { changedTests: [path, data], carriedTargets: [], recordedTargets: [] };
    const proposal = buildTaskTestSelectionPrefill(input);
    assert.deepEqual(proposal.focusedTargets, [path]);
    assert.deepEqual(proposal.declaration?.support, [{ path: data, role: 'fixture', targets: [path] }]);
    assert.deepEqual(buildTaskTestSelectionPrefill({ ...input, recordedTargets: [data] }).focusedTargets, [path, data]);
    const only = buildTaskTestSelectionPrefill({ ...input, changedTests: [data] });
    assert.deepEqual(only.focusedTargets, []);
    assert.deepEqual(only.declaration?.support, [{ path: data, role: 'fixture', targets: ['<path to an existing regression test>'] }]);
});

it('retains exact mappings for an opaque recheck and requests revised mappings when narrowing', () => {
    const path = 'tests/current.test.ts';
    const helper = 'tests/fixture.ts';
    const sources = [path, helper].map(path => ({ path, sha256: 'a'.repeat(64) }));
    const command = 'node opaque-runner.cjs current';
    const reason = 'The runner maps current to this test.';
    const declaration = { targets: [{ path, entrypoint: 'current', reason }],
        support: [{ path: helper, role: 'fixture' as const, targets: [path] }] };
    const plan = buildTaskValidationPlan(command, sources, declaration);
    const input = { changedTests: [path, helper], carriedTargets: [path], recordedTargets: [path],
        selectedPlan: plan, previous: { command, reason, targets: [path], plan } };
    const recheck = buildTaskTestSelectionPrefill({ ...input, recordedCommand: command });
    assert.deepEqual(recheck.focusedTargets, []);
    assert.deepEqual(buildTaskValidationPlan(command, sources, recheck.declaration), plan);
    const narrowed = buildTaskTestSelectionPrefill({ ...input, narrowFrom: command, recordedTargets: [] });
    assert.deepEqual(narrowed.focusedTargets, [path]);
    assert.deepEqual(narrowed.declaration, { support: declaration.support });
    assert.deepEqual(narrowed.mappingRequired, [path]);
});

describe('declared test role refresh reason', () => {
    const TEST_LANE_REASON = 'The task validation mapping requires mandatory test review. Refresh classification to include the test lane.';
    const TEST_ROLE_REASON = 'The task declares test sources that the current preflight has not classified as tests. '
        + 'Refresh classification so review lanes and source domains use these task-local roles.';
    const path = 'checks/current.ts';
    const helper = 'checks/helper.test.ts';
    const sources = [{ path, sha256: 'a'.repeat(64) }];
    const literalPlan = buildTaskValidationPlan(`node --test ${path}`, sources);
    const symbolicPlan = buildTaskValidationPlan('node opaque-runner.cjs current', sources,
        { targets: [{ path, entrypoint: 'current', reason: 'The runner maps current to this test.' }] });
    const withPolicy = (policy: Record<string, unknown> = {}) => ({
        profile_policy_snapshot: { review_trigger_policy: { test_path_regexes: ['\\.test\\.ts$'], ...policy } }
    });
    const classifying = withPolicy({ file_roles: { [path]: 'test' } });
    const preflight = { changed_files: [path], required_reviews: { test: false }, ...withPolicy() };
    type Input = Parameters<typeof resolveDeclaredTestRoleRefreshReason>[0];
    const resolve = (overrides: Partial<Input> = {}) => resolveDeclaredTestRoleRefreshReason({
        preflight, taskMode: null, selection: { status: 'current', plan: literalPlan },
        fullSuiteValidation: null, fullSuiteProcessViolations: [], ...overrides
    });

    it('needs a preflight and a current selection with a plan', () => {
        assert.equal(resolve({ preflight: null }), null);
        assert.equal(resolve({ selection: { status: 'missing' } }), null);
        assert.equal(resolve({ selection: { status: 'stale', plan: literalPlan } }), null);
        assert.equal(resolve({ selection: { status: 'current' } }), null);
    });

    it('defers to process violations only when a validation artifact exists', () => {
        const fullSuiteProcessViolations = ['damaged process binding'];
        assert.equal(resolve({ fullSuiteValidation: { status: 'PASSED' }, fullSuiteProcessViolations }), null);
        assert.equal(resolve({ fullSuiteProcessViolations }), TEST_ROLE_REASON);
        assert.equal(resolve({ fullSuiteValidation: { status: 'PASSED' } }), TEST_ROLE_REASON);
    });

    it('requests refresh only for a changed target that is not classified as a test', () => {
        assert.equal(resolve(), TEST_ROLE_REASON);
        assert.equal(resolve({ preflight: { ...preflight, changed_files: ['src/app.ts'] } }), null);
        assert.equal(resolve({ preflight: { ...preflight, declared_test_paths: [path] } }), null);
        assert.equal(resolve({ preflight: { ...preflight, ...classifying } }), null);
        assert.equal(resolve({ preflight: { ...preflight, ...withPolicy({ test_path_regexes: ['^checks/'] }) } }), null);
    });

    it('reports a missing mandatory test lane before an unclassified target', () => {
        const selection = { status: 'current' as const, plan: symbolicPlan };
        assert.equal(resolve({ selection }), TEST_LANE_REASON);
        assert.equal(resolve({ selection, preflight: { ...preflight, required_reviews: undefined } }), TEST_LANE_REASON);
        const withTestLane = { ...preflight, required_reviews: { test: true } };
        assert.equal(resolve({ selection, preflight: withTestLane }), TEST_ROLE_REASON);
        assert.equal(resolve({ selection, preflight: { ...withTestLane, declared_test_paths: [path] } }), null);
    });

    it('requires the test lane for changed support that matches the policy test patterns', () => {
        const plan = buildTaskValidationPlan(`node --test ${path}`, [...sources, { path: helper, sha256: 'b'.repeat(64) }],
            { support: [{ path: helper, role: 'helper', targets: [path] }] });
        const selection = { status: 'current' as const, plan };
        assert.equal(resolve({ selection, preflight: { ...preflight, changed_files: [helper] } }), TEST_LANE_REASON);
        assert.equal(resolve({ selection, preflight: { ...preflight, changed_files: [helper],
            ...withPolicy({ test_path_regexes: [] }) } }), null);
    });

    it('prefers the preflight policy and falls back to the task-mode policy', () => {
        assert.equal(resolve({ preflight: { ...preflight, ...classifying }, taskMode: withPolicy() }), null);
        assert.equal(resolve({ taskMode: classifying }), TEST_ROLE_REASON);
        for (const profile_policy_snapshot of [undefined, {}]) {
            const withoutPolicy = { ...preflight, profile_policy_snapshot };
            assert.equal(resolve({ preflight: withoutPolicy, taskMode: withPolicy() }), TEST_ROLE_REASON);
            assert.equal(resolve({ preflight: withoutPolicy, taskMode: classifying }), null);
            assert.equal(resolve({ preflight: withoutPolicy }), null);
            assert.equal(resolve({ preflight: withoutPolicy, taskMode: { profile_policy_snapshot: {} } }), null);
        }
    });
});

const BASE_OPTIONS = Object.freeze({
    enabled: true,
    placement: 'before_test_review' as const,
    notRequiredForCurrentScope: false,
    gateStatus: null,
    gatePassed: false,
    timeoutBlockerExhausted: false,
    timeoutRepairTaskProposal: null,
    timedOutRetryAvailable: false,
    transientRetryEvidenceAvailable: false,
    transientRetryEvidenceReason: null,
    configPath: 'garda-agent-orchestrator/live/config/workflow-config.json',
    commandText: 'npm test',
    testSelectionCommand: buildTaskTestSelectionCommand('node bin/garda.js', 'T-123', ['tests/current.test.ts'], false),
    testSelectionRequiresConfirmation: false,
    timeoutForecastLine: 'Recommended task test command timeout: 240s.',
    command: 'node bin/garda.js gate task-test-validation --task-id "T-123" --preflight-path "runtime/reviews/T-123-preflight.json" --repo-root "."',
    runMarkerRecoveryCommand: 'node bin/garda.js gate full-suite-run-marker-recovery --task-id "T-123" --preflight-path "runtime/reviews/T-123-preflight.json" --repo-root "."',
    runMarkerCleanupCommand: 'node bin/garda.js gate full-suite-run-marker-recovery --task-id "T-123" --preflight-path "runtime/reviews/T-123-preflight.json" --clear-dead-marker --operator-confirmed yes --repo-root "."',
    timeoutRepairTaskCommand: 'node bin/garda.js gate materialize-full-suite-repair-task --task-id "T-123" --preflight-path "runtime/reviews/T-123-preflight.json" --full-suite-artifact-path "runtime/reviews/T-123-full-suite-validation.json" --repo-root "."',
    navigatorCommand: 'node bin/garda.js next-step "T-123" --repo-root "."',
    nextReviewType: 'test'
});

describe('next-step full-suite route helper', () => {
    it('retries the same task tests after an environment failure and keeps assertion failure remediation', () => {
        for (const placement of ['after_compile_before_reviews', 'before_test_review'] as const) {
            const options = { ...BASE_OPTIONS, placement, gateStatus: 'FAIL' as const, taskRepairCommand: 'garda repair-child',
                testSelectionReselectCommand: 'garda reselect', timedOutRetryAvailable: true };
            const retry = resolveNextStepFullSuiteValidationRoute({ ...options, environmentFailure: true });
            const failure = resolveNextStepFullSuiteValidationRoute({ ...options, timedOutRetryAvailable: false });
            assert.equal(retry?.nextGate, 'full-suite-validation');
            assert.equal(failure?.nextGate, 'implementation');
            // A persistent "environment" failure keeps every way out of the ordinary failure route.
            assert.deepEqual(retry?.commands.map(entry => entry.command), failure?.commands.map(entry => entry.command));
            assert.deepEqual(retry?.commands.map(entry => entry.command), [options.command, 'garda reselect', 'garda repair-child']);
        }
        const narrow = { refs: [], repairCommand: 'garda repair', narrowCommand: 'garda narrow', widenScopeCommand: 'garda widen' };
        const broad = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, gateStatus: 'FAIL', environmentFailure: true,
            outOfScopeFailure: narrow });
        assert.deepEqual(broad?.commands.map(entry => entry.command),
            [BASE_OPTIONS.command, 'garda narrow', 'garda repair', 'garda widen']);
    });
    it('offers only the applicable scope repair guidance and preserves the original files', () => {
        const mode = { task_summary: 'Fix selection', provider: 'TestAgent', planned_changed_files: ['src/owned.ts'] };
        const failure = { failure_evidence: { failure_kind: 'assertion' } };
        const hint = (source: string, overrides = {}, problem: Record<string, unknown> = failure) => buildTaskRepairScopeHint(
            process.cwd(), 'garda', 'T-123', { ...mode, ...overrides }, source, 'a'.repeat(64), problem);
        const automatic = hint('explicit_changed_files');
        assert.match(automatic, /restart-coherent-cycle.*--planned-changed-file.*--allow-plan-drift-reason.*observed/u);
        assert.doesNotMatch(automatic, /operator-confirmed/u);
        const upgrade = hint('git_staged_only');
        assert.match(upgrade, /fresh approval.*--planned-changed-file .*src\/owned.ts.*--upgrade-existing-task-mode/u);
        assert.doesNotMatch(upgrade, /restart-coherent-cycle/u);
        assert.equal(hint('git_auto', { workflow_config_work: true }), '');
        assert.equal(hint('git_auto', { plan: { scope_files: mode.planned_changed_files } }), automatic);
        assert.equal(hint('git_auto', {}, { ...failure, harness_failure_detected: true }), '');
        const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement: 'after_compile_before_reviews', gateStatus: 'FAIL', scopeRepairHint: automatic });
        assert.ok(route?.reason.includes(automatic));
        assert.ok(resolveTaskTestFailureRoute(BASE_OPTIONS.command, undefined, undefined, undefined, upgrade).reason.includes(upgrade));
    });

    it('keeps direct repairs in the parent at every placement', () => {
        const routes = (['after_compile_before_reviews', 'before_test_review'] as const).map(placement =>
            resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement, gateStatus: 'FAIL' }));
        for (const route of [...routes, resolveTaskTestFailureRoute(BASE_OPTIONS.command)]) {
            assert.equal(route?.nextGate, 'implementation');
            assert.match(route.reason, /directly related test and fixtures in this task/u);
            assert.deepEqual(route.commands.map(entry => entry.command), [BASE_OPTIONS.command]);
        }
    });
    it('offers reselection after an opaque failure at every placement without dropping required targets', () => {
        const selection = buildTaskTestSelectionCommand('garda', 'T-123', ['qa/current.case', 'qa/carried.case'], false);
        for (const placement of ['after_compile_before_reviews', 'before_test_review'] as const) {
            const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement,
                gateStatus: 'FAIL', testSelectionReselectCommand: selection });
            assert.equal(route?.nextGate, 'implementation');
            assert.equal(route?.commands[0].command, BASE_OPTIONS.command);
            assert.equal(route?.commands[1].command, selection);
        }
        const completion = resolveTaskTestFailureRoute(BASE_OPTIONS.command, 'repair', selection);
        assert.equal(completion.commands[1].command, selection);
        assert.match(selection, /--focused-required-test-path "qa\/current.case".*--focused-required-test-path "qa\/carried.case"/u);
    });
    it('checks execution integrity only at the declared validation placement', () => {
        for (const placement of ['before_test_review', 'before_completion'] as const)
            assert.equal(resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement,
                nextReviewType: 'code', executionIntegrityViolations: ['damaged process binding'] }), null);
        const required = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS,
            executionIntegrityViolations: ['damaged process binding'] });
        assert.equal(required?.nextGate, 'full-suite-validation');
        assert.equal(required?.commands[0].command, BASE_OPTIONS.command);
        assert.match(required?.reason || '', /damaged process binding/u);
    });
    it('preserves exhausted timeout repair before requiring a fresh successful execution', () => {
        const options = { ...BASE_OPTIONS, placement: 'after_compile_before_reviews' as const,
            timeoutBlockerExhausted: true, timeoutRepairTaskProposal: 'T-123-F1',
            executionIntegrityViolations: ['the timed-out command did not complete'] };
        assert.equal(resolveNextStepFullSuiteValidationRoute(options)?.nextGate, 'full-suite-timeout-repair-task');
        assert.equal(resolveNextStepFullSuiteValidationRoute({ ...options, timeoutRepairTaskMaterialized: true })?.nextGate,
            'full-suite-validation');
    });

    it('revalidates the original command after authenticated repair restore without rematerializing terminal children', () => {
        const failure = { refs: ['ModuleBoundaryTest'], repairCommand: BASE_OPTIONS.timeoutRepairTaskCommand,
            widenScopeCommand: 'garda gate enter-task-mode', restoredRepairValidationCommand: BASE_OPTIONS.command };
        for (const placement of ['after_compile_before_reviews', 'before_test_review'] as const) {
            const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement,
                gateStatus: 'FAIL', outOfScopeFailure: failure });
            assert.equal(route?.nextGate, 'full-suite-validation');
            assert.equal(route?.commands[0].command, BASE_OPTIONS.command);
            assert.match(route?.reason || '', /AUDIT_AND_BLOCK still blocks DONE until passing validation/u);
        }
        assert.equal(resolveOutOfScopeFullSuiteRoute(failure)?.nextGate, 'full-suite-validation',
            'The before-completion closeout uses the same restored-repair route');
        const unattributed = resolveOutOfScopeFullSuiteRoute({ ...failure, refs: [] });
        assert.equal(unattributed?.nextGate, 'full-suite-validation', 'An unattributed failure revalidates the restored parent too');
        assert.doesNotMatch(unattributed?.reason || '', /AUDIT_AND_BLOCK/u, 'The out-of-scope policy is named only for attributed failures');
        assert.match(unattributed?.reason || '', /DONE stays blocked until passing validation/u);
        assert.match(unattributed?.reason || '', /Original failing tests: not attributed\./u);
    });
    it('routes a blocking out-of-scope failure to repair even when retries are available', () => {
        for (const placement of ['after_compile_before_reviews', 'before_test_review'] as const) {
            const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement,
                gateStatus: 'FAIL', timedOutRetryAvailable: true, transientRetryEvidenceAvailable: true,
                outOfScopeFailure: { refs: ['com.onlinesample.architecture.ModuleBoundaryTest'],
                    repairCommand: BASE_OPTIONS.timeoutRepairTaskCommand,
                    widenScopeCommand: 'garda gate enter-task-mode --upgrade-existing-task-mode --operator-confirmed yes' } });
            assert.equal(route?.nextGate, 'materialize-full-suite-repair-task');
            assert.equal(route?.commands[0].command, BASE_OPTIONS.timeoutRepairTaskCommand);
            assert.match(route?.reason || '', /ModuleBoundaryTest.*entire failed run.*grouped follow-up/su);
            assert.match(route?.reason || '', /For a confirmed unrelated failure, narrow the selection/u);
            assert.match(route?.reason || '', /proposed follow-up is pending until Garda creates or links a queue row/u);
            assert.match(route?.reason || '', /gate enter-task-mode/u);
        }
    });

    it('guides repair of a selected regression before narrowing even when its test path is outside the diff', () => {
        const test = 'tests/node/gates/review/native-case-semantics.test.ts';
        const failedCommand = `node scripts/node-foundation/build-scripts.cjs test.js ${test}`;
        const failure = {
            refs: [test], failedCommand, narrowCommand: BASE_OPTIONS.testSelectionCommand,
            followUpCommand: buildCommand('Materialize', 'materialize-follow-up'),
            repairCommand: BASE_OPTIONS.timeoutRepairTaskCommand, widenScopeCommand: 'garda widen'
        };
        for (const route of [resolveOutOfScopeFullSuiteRoute(failure),
            resolveOutOfScopeFullSuiteRoute({ ...failure, narrowCommand: undefined })]) {
            assert.equal(route?.status, 'BLOCKED');
            const reason = route!.reason;
            assert.match(reason, /A test path outside the diff does not establish the failure cause/u);
            assert.match(reason, /fix the task-owned code, refresh preflight and compile as required, retain the failing test in the selection, and rerun task test validation/u);
            assert.match(reason, /AUDIT_AND_BLOCK, DONE requires passing validation evidence for the repaired regression/u);
            assert.ok(reason.indexOf('If the current change caused the regression') < reason.indexOf('For a confirmed unrelated failure'));
        }
        const narrowed = resolveOutOfScopeFullSuiteRoute(failure);
        assert.ok(narrowed?.reason.includes(failedCommand));
        assert.equal(narrowed?.commands[0]?.command, BASE_OPTIONS.testSelectionCommand);
    });

    it('keeps regression repair and pending follow-up guidance visible with long failure details', () => {
        const refs = Array.from({ length: 60 }, (_, index) => `tests/regressions/selected-case-${index}.test.ts`);
        const route = resolveOutOfScopeFullSuiteRoute({
            refs, failedCommand: `node --test ${refs.join(' ')}`, narrowCommand: BASE_OPTIONS.testSelectionCommand,
            repairCommand: BASE_OPTIONS.timeoutRepairTaskCommand, widenScopeCommand: 'garda widen'
        });
        assert.ok(route);
        const compact = formatNextStepCompactText(buildResult({ status: 'READY', next_gate: route.nextGate,
            title: route.title, reason: route.reason, commands: route.commands }));
        assert.match(compact, /full reason: --as-json/u);
        assert.match(compact, /retain the failing test in the selection, and rerun task test validation/u);
        assert.match(compact, /AUDIT_AND_BLOCK, DONE requires passing validation evidence for the repaired regression/u);
        assert.match(compact, /proposed follow-up is pending until Garda creates or links a queue row/u);
    });
    it('routes after-compile placement before any reviewer launch', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code'
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.title, 'Run task test validation after compile before reviews.');
        assert.match(route?.reason || '', /after compile-gate and before launching independent reviewers/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
    });
    it('offers selecting only the task tests when the recorded selection is the project-wide command', () => {
        const reselect = 'garda workflow set --full-suite-command "<command that runs only this task\'s tests and required regressions>" --task-id "T-1"';
        for (const [placement, nextReviewType] of [['after_compile_before_reviews', 'code'], ['before_test_review', 'test']] as const) {
            const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement, nextReviewType,
                testSelectionReselectCommand: reselect });
            assert.equal(route?.nextGate, 'full-suite-validation');
            assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
            assert.equal(route?.commands[1]?.command, reselect);
            assert.match(route?.reason || '', /current task selection is the configured project-wide command/u);
        }
        const plain = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, placement: 'after_compile_before_reviews', nextReviewType: 'code' });
        assert.equal(plain?.commands.length, 1);
    });

    it('routes before-test placement only when test is the next review lane', () => {
        const route = resolveNextStepFullSuiteValidationRoute(BASE_OPTIONS);

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.title, 'Run task test validation before test review.');
        assert.match(route?.reason || '', /before launching the mandatory test reviewer/);
    });

    it('suppresses before-test full-suite routing while non-test review lanes remain launchable', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            nextReviewType: 'code'
        });

        assert.equal(route, null);
    });

    it('routes timed-out failures to a retry instead of implementation remediation', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            gateStatus: 'FAIL',
            timedOutRetryAvailable: true
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.title, 'Retry task test validation with updated timeout forecast.');
        assert.match(route?.reason || '', /recommends a longer timeout/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
    });

    it('routes exhausted timeout blockers to repair-task materialization before reviewers', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            gateStatus: 'FAIL',
            timeoutBlockerExhausted: true,
            timeoutRepairTaskProposal: 'id=T-123-F1; title=Fix task test timeout blocker'
        });

        assert.equal(route?.nextGate, 'full-suite-timeout-repair-task');
        assert.match(route?.title || '', /repair task/i);
        assert.match(route?.reason || '', /exhausting the configured retry policy/);
        assert.match(route?.reason || '', /T-123-F1/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.timeoutRepairTaskCommand);
    });

    it('routes exhausted WARNED timeout blockers to repair-task materialization before reviewers', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            gateStatus: null,
            gatePassed: false,
            timeoutBlockerExhausted: true,
            timeoutRepairTaskProposal: 'id=T-123-F1; title=Fix task test timeout blocker'
        });

        assert.equal(route?.nextGate, 'full-suite-timeout-repair-task');
        assert.match(route?.reason || '', /T-123-F1/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.timeoutRepairTaskCommand);
    });

    it('blocks stale repeated blocker routing instead of silently routing another nested repair child', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            gateStatus: 'FAIL',
            timeoutBlockerExhausted: true,
            timeoutRepairTaskProposal: 'id=T-123-F1-F1; title=Fix task test timeout blocker',
            repeatedTimeoutBlockerAnalysis:
                'source_task_id=T-123; observed_task_id=T-123-F1; matched_ancestor_task_id=T-123; '
                + `fingerprint=${'a'.repeat(64)}; gate=full-suite-validation; failure_class=timeout_retry_exhausted; `
                + 'required_resolution=TRUE_DECOMPOSITION_OR_EXPLICIT_RECOVERY_DECISION'
        });

        assert.match(route?.title || '', /Analyze repeated task test blocker/);
        assert.match(route?.reason || '', /same blocker fingerprint must not create another automatic nested repair child/);
        assert.match(route?.reason || '', /TRUE_DECOMPOSITION_OR_EXPLICIT_RECOVERY_DECISION/);
        assert.match(route?.reason || '', /declare one meaningful linked repair task with independent Repair scope paths/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.timeoutRepairTaskCommand);
    });

    it('prints a cleanup command only for dead interrupted markers without live descendants', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: false,
                childPid: 12346,
                childProcessAlive: false,
                childCommand: 'npm',
                descendantProcessCandidates: [],
                processScanWarning: null
            }
        });

        assert.equal(route?.decision, undefined);
        assert.equal(route?.commands[0]?.label, 'Clear dead task test run marker after preserving recovery evidence');
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerCleanupCommand);
    });

    it('routes interrupted missing evidence to recovery instead of a fresh not-yet-run prompt', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: false,
                childPid: 12346,
                childProcessAlive: true,
                childCommand: 'node',
                descendantProcessCandidates: [
                    {
                        pid: 12347,
                        parentPid: 12346,
                        commandLine: 'node --test .node-build/tests/node/full-suite-child.test.js'
                    }
                ],
                processScanWarning: null
            }
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.title, 'Recover interrupted task test validation run.');
        assert.match(route?.reason || '', /no terminal task test artifact was materialized/);
        assert.match(route?.reason || '', /child pid 12346 is still alive/);
        assert.match(route?.reason || '', /Live descendant candidates/);
        assert.match(route?.reason || '', /pid=12347/);
        assert.match(route?.reason || '', /Interrupted command: npm test/);
        assert.match(route?.reason || '', /Retry command: npm test/);
        assert.match(route?.reason || '', /terminate only task-owned processes/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerRecoveryCommand);
    });

    it('routes unresolved marker files to recovery instead of starting a fresh run', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            unresolvedRunMarkerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json'
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.title, 'Inspect unresolved task test run marker state.');
        assert.match(route?.reason || '', /stale, invalid, malformed, or not bound/);
        assert.match(route?.reason || '', /would overwrite the diagnostic marker/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerRecoveryCommand);
    });

    it('keeps stale markers without a recorded child pid in recovery', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: false,
                childPid: null,
                childProcessAlive: null,
                childCommand: null,
                descendantProcessCandidates: [],
                processScanWarning: null,
                markerState: 'STALE',
                markerStateReason: 'preflight_sha256 mismatch'
            }
        });

        assert.match(route?.reason || '', /marker is stale for the current cycle: preflight_sha256 mismatch/u);
        assert.match(route?.reason || '', /no child PID was recorded/u);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerRecoveryCommand);
    });

    it('routes active interrupted markers to wait instead of starting a duplicate full-suite run', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            testSelectionReselectCommand: BASE_OPTIONS.testSelectionCommand,
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: true,
                childPid: 12346,
                childProcessAlive: true,
                childCommand: 'npm',
                descendantProcessCandidates: [],
                processScanWarning: null
            }
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.equal(route?.decision, 'agent');
        assert.equal(route?.title, 'Wait for active task test validation run.');
        assert.match(route?.reason || '', /Do not start a second task test run/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.navigatorCommand);
        assert.equal(route?.commands.length, 1);
    });

    it('blocks cleanup when the recorded gate process cannot be verified', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: null,
                childPid: null,
                childProcessAlive: null,
                childCommand: null,
                descendantProcessCandidates: [],
                processScanWarning: null,
                processCheckWarning: 'Unable to verify one or more recorded process identifiers'
            }
        });

        assert.match(route?.title || '', /unverifiable task test validation process state/u);
        assert.equal(route?.decision, undefined);
        assert.match(route?.reason || '', /Do not start a second task test run or clear this marker/u);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerRecoveryCommand);
    });

    it('redacts secret-looking process and command text in interrupted recovery output', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            commandText: 'API_TOKEN=super-secret npm test',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'AUTH_TOKEN=interrupted-secret npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: false,
                childPid: 12346,
                childProcessAlive: true,
                childCommand: 'API_TOKEN=child-secret node',
                descendantProcessCandidates: [
                    {
                        pid: 12347,
                        parentPid: 12346,
                        commandLine: 'PASSWORD=worker-secret node --test'
                    }
                ],
                processScanWarning: null
            }
        });

        const reason = route?.reason || '';
        assert.doesNotMatch(reason, /super-secret|interrupted-secret|child-secret|worker-secret/);
        assert.match(reason, /<redacted>/);
    });

    it('keeps recovery conservative when no descendant process evidence is available', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'after_compile_before_reviews',
            nextReviewType: 'code',
            interruptedRun: {
                markerPath: 'garda-agent-orchestrator/runtime/reviews/T-123-full-suite-run-marker.json',
                startedAtUtc: '2026-06-07T01:02:03.000Z',
                command: 'npm test',
                timeoutMs: 600000,
                gatePid: 12345,
                gateProcessAlive: false,
                childPid: 12346,
                childProcessAlive: false,
                childCommand: 'npm',
                descendantProcessCandidates: [],
                processScanWarning: null
            }
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.match(route?.reason || '', /No live descendant process candidates/);
        assert.match(route?.reason || '', /do not kill generic node\.exe/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.runMarkerCleanupCommand);
    });

    it('keeps non-timeout failures in implementation while printing the post-fix full-suite retry', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            gateStatus: 'FAIL'
        });

        assert.equal(route?.nextGate, 'implementation');
        assert.match(route?.title || '', /Fix task test failures/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
        assert.match(route?.commands[0]?.label || '', /after fixing implementation/);
    });

    it('prints the post-fix full-suite retry for before-test non-timeout failures', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            placement: 'before_test_review',
            gateStatus: 'FAIL',
            nextReviewType: 'test'
        });

        assert.equal(route?.nextGate, 'implementation');
        assert.match(route?.title || '', /before launching test review/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
        assert.match(route?.commands[0]?.label || '', /after fixing implementation/);
    });

    it('routes non-timeout failures to full-suite retry when focused transient evidence is present', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            gateStatus: 'FAIL',
            transientRetryEvidenceAvailable: true,
            transientRetryEvidenceReason: 'Evidence: runtime/manual-validation/T-123/full-suite-retry-evidence.json; reason_kind=transient.'
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.match(route?.title || '', /focused transient evidence/);
        assert.match(route?.reason || '', /does not replace mandatory task test evidence/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
    });

    it('routes non-timeout failures to full-suite retry when targeted diagnostics passed afterward', () => {
        const route = resolveNextStepFullSuiteValidationRoute({
            ...BASE_OPTIONS,
            gateStatus: 'FAIL',
            targetedDiagnosticRetryAvailable: true,
            targetedDiagnosticRetryReason: 'Evidence: artifact=runtime/reviews/T-123-intermediate-command-targeted-test.json.'
        });

        assert.equal(route?.nextGate, 'full-suite-validation');
        assert.match(route?.title || '', /targeted diagnostics/);
        assert.match(route?.reason || '', /do not replace mandatory task test evidence/);
        assert.match(route?.reason || '', /full-suite-retry-evidence\.json/);
        assert.equal(route?.commands[0]?.command, BASE_OPTIONS.command);
    });
});


describe('test selection at the test boundary', () => {
    it('routes an excluded current test to selection before executing the test gate', () => {
        const route = resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS,
            testSelectionViolations: ['Configured selector excludes tests/current.test.ts'] });
        assert.equal(route?.nextGate, 'task-test-selection');
        assert.match(route?.reason || '', /selection applies to this task only/);
        assert.equal(route?.commands.length, 1);
        assert.match(route!.commands[0].command, /workflow set .*--task-id "T-123"/u);
        assert.match(route!.commands[0].command, /--focused-required-test-path "tests\/current\.test\.ts"/u);
        assert.match(route!.commands[0].command, /--target-root "\."/u);
        assert.match(route!.reason, /do not manually change the project-wide test command/iu);
        assert.match(route!.reason, /selection is bound to this task/iu);
        assert.equal(resolveNextStepFullSuiteValidationRoute({ ...BASE_OPTIONS, nextReviewType: 'code',
            testSelectionViolations: ['excluded'] }), null);
    });

    it('quotes every excluded target and requests confirmation only when policy requires it', () => {
        const command = buildTaskTestSelectionCommand('node bin/garda.js', 'T-123',
            ['tests/one test.js', 'tests/two.test.js'], true);
        assert.match(command, /--focused-required-test-path "tests\/one test\.js" --focused-required-test-path "tests\/two\.test\.js"/u);
        assert.match(command, /--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of operator approval>"/u);
        assert.match(command, /--task-test-command "<command that runs only this task's tests and required regressions>"/u);
        assert.doesNotMatch(BASE_OPTIONS.testSelectionCommand, /--operator-confirmed/u);
        assert.match(buildTaskTestSelectionCommand('node bin/garda.js', 'T-123', [], false),
            /--focused-required-test-path "<path to an existing regression test>"/u);
    });

    it('shows the per-target relationship template at the first selection without filling in a changed file', () => {
        const selection = resolveTestSelectionRoute({ ...BASE_OPTIONS, testSelectionViolations: ['Select task tests'] });
        assert.ok(selection!.reason.includes(
            'For each selected test that is not a changed task file, add one --reason clause "<test path> verifies <changed file path>"'));
    });

    it('prints the exact test plan for a command that does not name the changed test, except when the command stays the same', () => {
        const path = 'tests/current.test.ts', sources = [{ path, sha256: 'a'.repeat(64) }], command = 'node scripts/run-tests.cjs current';
        const print = (planTargets: string[]) => {
            const route = resolveTestSelectionRoute({ ...BASE_OPTIONS, testSelectionViolations: ['Select task tests'],
                testSelectionPlanTargets: planTargets })!;
            return formatNextStepCompactText(buildResult({ next_gate: route.nextGate, reason: route.reason, commands: route.commands }));
        };
        const first = buildTaskTestSelectionPrefill({ changedTests: [path], carriedTargets: [], recordedTargets: [] });
        const line = print(first.planTargets).split('\n').filter(item => item.startsWith('TestPlan:'));
        assert.equal(line.length, 1, 'the form is shown with the first selection, not after a refusal');
        assert.match(line[0], /does not name each test file itself, such as a test runner or a script, also needs --task-test-plan '/u);
        const declaration = JSON.parse(/--task-test-plan '([^']+)'/u.exec(line[0])![1]);
        assert.deepEqual(declaration.targets.map((target: { path: string }) => target.path), [path]);
        // The check stays: the command needs the plan, and the filled-in form is accepted.
        assert.throws(() => buildTaskValidationPlan(command, sources));
        Object.assign(declaration.targets[0], { entrypoint: 'current', reason: 'The runner maps current to this test.' });
        assert.deepEqual(buildTaskValidationPlan(command, sources, declaration).targets.map(target => target.path), [path]);
        const repeated = buildTaskTestSelectionPrefill({ changedTests: [path], carriedTargets: [path], recordedTargets: [path],
            recordedCommand: command });
        assert.doesNotMatch(print(repeated.planTargets), /TestPlan:/u);
    });

    it('shows the project command only as a reference and accepts unattributed broad failure routing', () => {
        const projectCommand = 'mvn -pl application -am verify';
        const selection = resolveTestSelectionRoute({ ...BASE_OPTIONS,
            testSelectionViolations: ['Select task tests'], testSelectionReferenceCommand: projectCommand });
        assert.ok(selection!.reason.includes(`reference to narrow from): ${projectCommand}`));
        assert.ok(!selection!.commands[0].command.includes(projectCommand));
        const route = resolveOutOfScopeFullSuiteRoute({ refs: [], referenceCommand: projectCommand,
            narrowCommand: BASE_OPTIONS.testSelectionCommand, followUpCommand: buildCommand('Materialize', 'materialize-follow-up'),
            repairCommand: 'repair', widenScopeCommand: 'widen' });
        assert.equal(route!.nextGate, 'task-test-selection');
        assert.match(route!.reason, /not attributed.*no per-test attribution is required.*uses recorded timeout evidence without another run.*reruns the failed command once, and a pass needs no follow-up task/u);
        assert.deepEqual(route!.commands.slice(0, 2).map(item => item.command), [BASE_OPTIONS.testSelectionCommand, 'materialize-follow-up']);
        assert.equal(resolveOutOfScopeFullSuiteRoute({ refs: [], followUpCommand: buildCommand('Materialize', 'materialize-follow-up'),
            repairCommand: 'repair', widenScopeCommand: 'widen' })!.nextGate, 'materialize-review-follow-up-tasks');
    });

    it('keeps literal memory guidance first and strips control characters from the entire reason', () => {
        const route = resolvePostReviewCloseoutRoute({
            requiredReviews: { requiredReviewsGatePassed: true, zeroDiffNoReviewCloseout: false,
                command: { label: 'Review', command: 'review' } },
            docImpact: { docImpactGatePassed: true, compatibilityHint: '', command: { label: 'Docs', command: 'docs' } },
            fullSuite: { enabled: false, gatePassed: false, notRequiredForDocsOnly: false, placement: 'before_completion',
                configPath: 'workflow-config.json', commandText: '', timeoutForecastLine: null, command: { label: '', command: '' } },
            projectMemory: { required: true, evidenceCurrent: false, visibleSummaryLine: 'x'.repeat(1200),
                affectedMemoryFiles: ['map\n.md'], violations: ['bad\u001b[0m'], reviewHint: () => 'hint\u2028next',
                command: { label: 'Memory', command: '' } },
            completion: { completionGatePassed: false, command: { label: 'Complete', command: 'complete' } }
        });
        assert.match(route.reason, /^No copyable project-memory command.*passed literally/u);
        assert.doesNotMatch(route.reason, /[\p{Cc}\p{Zl}\p{Zp}]/u);
        assert.deepEqual(route.commands, []);
    });

    it('routes before-completion exclusions through the same executable selector', () => {
        const plan = buildTaskValidationPlan('ctest -R tests/example.cpp',
            [{ path: 'tests/example.cpp', sha256: 'a'.repeat(64) }]);
        const offer = caseReportSelection('garda', 'T-123', plan, false, 'suite')!.route!;
        assert.match(offer.commands[0].command, /--output-junit/u);
        assert.equal(offer.commands[1].command, 'suite');
        for (const selection of [offer, resolveTestSelectionRoute({ ...BASE_OPTIONS, testSelectionViolations: ['excluded test'] }),
            resolveOutOfScopeFullSuiteRoute({ refs: ['ModuleBoundaryTest'], repairCommand: 'garda gate materialize-full-suite-repair-task',
                widenScopeCommand: 'garda gate enter-task-mode --upgrade-existing-task-mode --operator-confirmed yes' })]) {
        const route = resolvePostReviewCloseoutRoute({
            requiredReviews: { requiredReviewsGatePassed: true, zeroDiffNoReviewCloseout: false,
                command: { label: 'Review', command: 'review' } },
            docImpact: { docImpactGatePassed: true, compatibilityHint: '', command: { label: 'Docs', command: 'docs' } },
            fullSuite: { enabled: true, gatePassed: false, notRequiredForDocsOnly: false, placement: 'before_completion',
                configPath: 'workflow-config.json', commandText: 'node --test tests/old.test.js', timeoutForecastLine: null,
                command: { label: 'Suite', command: 'suite' }, testSelectionRoute: selection },
            projectMemory: { required: false, evidenceCurrent: true, visibleSummaryLine: '', affectedMemoryFiles: [],
                violations: [], command: { label: 'Memory', command: 'memory' } },
            completion: { completionGatePassed: false, command: { label: 'Complete', command: 'complete' } }
        });
        assert.equal(route.nextGate, selection!.nextGate);
        assert.equal(route.commands[0].command, selection!.commands[0].command);
        }
    });

    it('instructs one out-of-scope repair row without operator approval, then the printed command', () => {
        const route = resolveOutOfScopeFullSuiteRoute({ refs: ['ModuleBoundaryTest'],
            repairCommand: 'garda gate materialize-full-suite-repair-task', widenScopeCommand: 'garda gate enter-task-mode' });
        assert.match(route!.reason, /Declare one meaningful linked repair task.*more only when the repairs are independent/u);
        assert.match(route!.reason, /create them without asking the operator.*Then run the printed materialization command/u);
        assert.match(route!.reason, /current changed tests must remain selected/u);
        assert.equal(route!.commands[0].command, 'garda gate materialize-full-suite-repair-task');
    });
});
