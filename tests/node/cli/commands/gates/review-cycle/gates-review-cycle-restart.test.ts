import {
    EXIT_GATE_FAILURE,
    TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH,
    writeCurrentReviewCycleValidationSource,
    appendTaskEvent,
    assert,
    buildDefaultRemediationImpactAnalysis,
    assertDeferredReviewValidation,
    observeCurrentReviewCycleValidation,
    createTempRepo,
    describe,
    escapeRegExp,
    fileSha256,
    findLastTimelineEventIndex,
    fs,
    getCurrentWorkflowConfigFileHashes,
    getOrchestratorRoot,
    getReviewsRoot,
    initializeGitRepo,
    it,
    loadPostPreflightRulePack,
    loadTaskEntryRulePack,
    markAsSourceCheckout,
    normalizePath,
    os,
    path,
    readTaskTimelineEvents,
    runBuildReviewContextCommand,
    prepareCurrentReviewCycleValidation,
    buildCurrentReviewCycleCaseResolutions,
    runCompileGateCommand,
    runCompletionGate,
    runEnterTaskMode,
    runExplicitPreflight,
    runGit,
    runHandshakeForTask,
    runRequiredReviewsCheckCommand,
    runRestartCoherentCycleCommand,
    runRestartReviewCycleCommand,
    runRestartReviewCyclePreparationCommand,
    runRestartReviewCycleCommandRaw,
    runShellSmokeForTask,
    seedInitAnswers,
    seedRemediationRepoBase as seedRemediationRepoBaseWithoutProfiles,
    seedNodeBackendOptionalSkillFixture,
    seedReusableReviewEvidence,
    seedTaskQueue,
    serializeTaskPlan,
    validateTaskPlan,
    writeOptionalSkillSelectionArtifact,
    writePreflight,
    writeProtectedControlPlaneManifest,
    writeReceiptBackedReviewArtifact,
    writeReviewCapabilitiesConfig,
    writeSimpleCompileCommandsFile,
    writeWorkflowConfig
} from './gates-review-cycle-fixtures';
import { writeBudgetOutputFilters } from '../../gate-test-helpers';
import { TEST_COMPILE_FIXTURE_PATH, TEST_COMPILE_GATE_COMMAND, writeTestCompileFixture } from '../../gate-test-repo-bootstrap';
import { OPERATOR_CONFIRMATION_MAX_AGE_MS } from '../../../../../../src/core/operator-confirmation';
import {
    handleCompleteReviewerLaunch,
    handlePrepareReviewerLaunch,
    handleRecordReviewerDelegationStarted,
    handleRecordReviewResult,
    handleRecordReviewRouting
} from '../../../../../../src/cli/commands/gate-review-handlers';
import { buildEventIntegrityHash } from '../../../../../../src/gate-runtime/task-events-helpers';
import { runClassifyChangeCommand, runFullSuiteValidationCommand, runIntermediateCommandCommand } from '../../../../../../src/cli/commands/gates';
import { readTaskOwnedFocusedIntermediateEvidence } from '../../../../../../src/gates/review/focused-intermediate-evidence';
import { readNativeCaseObligations } from '../../../../../../src/gates/review/native-case-semantics';
import { readInterruptedCompileRecovery } from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-interrupted-coherent-cycle';
import { getTaskModeEvidence } from '../../../../../../src/gates/task-mode/task-mode';
import { buildTaskProfilePolicySnapshot } from '../../../../../../src/policy/task-profile-policy-snapshot';
import { resolveNextStep } from '../../../../gates/next-step/next-step-test-support';
import { selectConfiguredTaskTests } from '../../../../task-test-selection-fixtures';
import { loadTaskFullSuiteConfig } from '../../../../../../src/gates/full-suite/task-full-suite-config';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import { buildFullSuiteValidationEvidence } from '../../../../../../src/gates/review-context/review-context-validation-evidence';
import { runCliWithCapturedOutput } from '../../gate-test-cli-capture';
import { readProtectedCoherentScope } from '../../../../../../src/core/auth/protected-coherent-scope';
import { requiredTaskValidationViolations } from '../../../../../../src/gates/completion/completion-full-suite-evidence';

describe('cli/commands/gates – review-cycle restart suite', () => {
    const OPTIONAL_SKILL_HEADLINES_PATH = 'garda-agent-orchestrator/live/config/skills-headlines.json';

    for (const staged of [false, true]) it('expands approved source work once for implementation, review and tests, staged=' + staged, async t => {
        const repoRoot = createTempRepo(t);
        const taskId = 'T-EXPAND-SOURCE';
        const summary = 'Keep child completion checks consistent';
        const intent = staged ? summary : 'Align child completion checks';
        const original = 'src/gates/task-mode/task-mode-flow.ts';
        const additions = ['src/gates/task-mode/task-mode-plan.ts', 'src/gates/next-step/next-step-closeout-routing.ts',
            ...Array.from({ length: 5 }, (_, i) => 'tests/child-' + i + '.test.ts')];
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        for (const file of [original, ...additions]) {
            fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, file), 'export const original = true;\n');
        }
        writeWorkflowConfig(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const entered = runEnterTaskMode({ repoRoot, taskId, taskSummary: summary, plannedChangedFiles: [original],
            provider: 'Codex', orchestratorWork: true, operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
        assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        fs.appendFileSync(path.join(repoRoot, original), '// updated check\n');
        if (staged) assert.equal(runGit(repoRoot, ['add', '--', original]).status, 0);
        const preflightPath = path.join(getReviewsRoot(repoRoot), taskId + '-preflight.json');
        const classified = runClassifyChangeCommand({ repoRoot, taskId, taskIntent: intent, outputPath: preflightPath,
            ...(staged ? { useStaged: true, includeUntracked: false } : { changedFiles: [original] }), emitMetrics: false });
        assert.equal(JSON.parse(classified.outputText).task_id, taskId);
        const index = runGit(repoRoot, ['write-tree']).stdout;
        if (staged) fs.writeFileSync(path.join(repoRoot, 'attachment.png'), 'unrelated');
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const restart = (files: string[], preflight = fileSha256(preflightPath), taskIntent?: string) => runCliWithCapturedOutput([
            'gate', 'restart-coherent-cycle', '--task-id', taskId,
            ...(taskIntent ? ['--task-intent', taskIntent] : []),
            ...files.flatMap(file => ['--planned-changed-file', file]),
            '--allow-plan-drift-reason', JSON.stringify(Object.fromEntries(files.map(file => [file, {
                preflight, reason: 'Child completion consistency', change: 'Use confirmed completion'
            }]))), '--repo-root', '.'
        ], { cwd: repoRoot });
        const before = readTaskTimelineEvents(repoRoot, taskId);
        const changedIntent = await restart(additions, undefined, 'Replace the task');
        assert.notEqual(changedIntent.exitCode, 0);
        assert.match([...changedIntent.logs, ...changedIntent.errors].join('\n'), /must keep the original intent/u);
        assert.notEqual((await restart(additions, '0'.repeat(64))).exitCode, 0);
        assert.notEqual((await restart(['garda-agent-orchestrator/src/entry.ts'])).exitCode, 0);
        const busy = path.join(repoRoot, additions[0]);
        const old = fs.readFileSync(busy);
        fs.appendFileSync(busy, '// unrelated change\n');
        assert.notEqual((await restart(additions)).exitCode, 0);
        fs.writeFileSync(busy, old);
        assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId), before);
        const result = await restart(additions);
        assert.equal(result.exitCode, 0, [...result.logs, ...result.errors].join('\n'));
        assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files.sort(), [original, ...additions].sort());
        assert.equal(getTaskModeEvidence(repoRoot, taskId).task_summary, summary);
        assert.equal(JSON.parse(fs.readFileSync(preflightPath, 'utf8')).effective_review_snapshot.inputs.task_intent, intent);
        const entries = readTaskTimelineEvents(repoRoot, taskId).slice(before.length).filter(event => event.event_type === 'TASK_MODE_ENTERED');
        assert.equal(entries.length, 1);
        const proof = (entries[0].details as { coherent_scope_approval: Record<string, unknown> }).coherent_scope_approval;
        assert.ok(proof.agent_scope_expansion);
        assert.equal(runGit(repoRoot, ['write-tree']).stdout, index);
        if (staged) assert.equal(fs.readFileSync(path.join(repoRoot, 'attachment.png'), 'utf8'), 'unrelated');
        assert.equal(proof.approved_at_utc, undefined);
    });

    for (const scenario of ['combined', 'resource only', 'approved plan', 'existing drift', 'agent diagnosis']) it('checks test resources after failed intermediate validation: ' + scenario, async t => {
        const repoRoot = createTempRepo(t), taskId = 'T-VALIDATION', summary = 'Check stock changes';
        const source = 'src/stock.cjs', tests = ['tests/stock.test.cjs', 'tests/store.test.cjs'];
        const resources = ['tests/resources/known-exceptions.json', 'tests/resources/expected.custom'];
        const denied = ['tests/resources/application.yml', 'tests/AGENTS.md', 'tests/resources/.env', 'src/expected.json',
            'tests/docker-compose.yml', 'tests/resources/example.runner.json'];
        const resourceOnly = scenario === 'resource only';
        const planOnly = scenario === 'approved plan' || scenario === 'agent diagnosis';
        const planned = resourceOnly ? [source, tests[0]] : planOnly ? [source, 'CHANGELOG.md'] : [source];
        const additions = resourceOnly ? resources : scenario === 'combined' ? [...tests, resources[0]] : [tests[1], resources[0]];
        if (scenario === 'agent diagnosis') additions.push('tests/resources/new.data');
        seedRemediationRepoBase(repoRoot);
        for (const file of [source, ...tests, ...resources, ...denied]) {
            fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, file), resources.includes(file) ? '[]\n' : 'module.exports = 1;\n');
        }
        fs.writeFileSync(path.join(repoRoot, 'package.json'), JSON.stringify({ scripts: {
            validate: 'node -e "console.error(\'stock.test.cjs: reserve failed\');process.exit(1)"'
        } }));
        writeWorkflowConfig(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        fs.writeFileSync(path.join(repoRoot, 'unrelated.txt'), 'pending');
        const existingDrift = scenario === 'existing drift';
        const planFiles = existingDrift ? [tests[0]] : planned;
        const planPath = planOnly || existingDrift ? path.join(getReviewsRoot(repoRoot), taskId + '-task-plan.json') : undefined;
        if (planPath) fs.mkdirSync(path.dirname(planPath), { recursive: true });
        if (planPath) fs.writeFileSync(planPath, serializeTaskPlan(validateTaskPlan({
            schema_version: 1, task_id: taskId, status: 'approved', goal: summary, scope_files: planFiles, risk_level: 'low',
            steps: [{ id: 'one', title: summary, files: planFiles }], required_validation_commands: ['npm run validate']
        })));
        const planHash = planPath && fileSha256(planPath);
        if (resourceOnly) fs.appendFileSync(path.join(repoRoot, tests[0]), '// existing task edit\n');
        const entered = runEnterTaskMode({ repoRoot, taskId, taskSummary: summary, plannedChangedFiles: planOnly ? [] : planned, planPath, provider: 'ExampleClient' });
        assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId, 'ExampleClient');
        runShellSmokeForTask(repoRoot, taskId, 'ExampleClient');
        fs.appendFileSync(path.join(repoRoot, source), '// updated\n');
        if (planOnly) fs.writeFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'Updated stock checks\n');
        const preflightPath = path.join(getReviewsRoot(repoRoot), taskId + '-preflight.json');
        runClassifyChangeCommand({ repoRoot, taskId, taskIntent: summary, outputPath: preflightPath,
            changedFiles: planned, emitMetrics: false });
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const failed = await runIntermediateCommandCommand({ repoRoot, taskId, preflightPath,
            command: 'npm run validate', commandSource: 'validation' });
        assert.notEqual(failed.exitCode, 0);
        assert.match(failed.outputLines.join('\n'), /node .*garda\.js gate restart-coherent-cycle.*--repo-root "\.".*--planned-changed-file.*--allow-plan-drift-reason/u);
        assert.match(failed.outputLines.join('\n'), /Omit --changed-file and --allow-plan-drift/u);
        assert.match(failed.outputLines.join('\n'), /test resources.*[\s\S]*even if it needs no edits/u);
        const restart = (observed: string, paths = additions, test = tests[0]) => runCliWithCapturedOutput([
            'gate', 'restart-coherent-cycle', '--task-id', taskId,
            ...paths.flatMap(file => ['--planned-changed-file', file]),
            '--allow-plan-drift-reason', JSON.stringify(Object.fromEntries(paths.map(file => [file, {
                test, observed, reason: 'Wrong fixture', change: 'Use existing integration fixture'
            }]))), '--repo-root', '.'
        ], { cwd: repoRoot });
        if (existingDrift) {
            const before = readTaskTimelineEvents(repoRoot, taskId);
            const rejected = await restart('reserve failed');
            assert.notEqual(rejected.exitCode, 0);
            assert.match([...rejected.logs, ...rejected.errors].join('\n'), /existing plan drift.*src\/stock.cjs/u);
            assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId), before);
            assert.equal(readProtectedCoherentScope(repoRoot, taskId), null);
            return;
        }
        assert.notEqual((await restart('unknown case')).exitCode, 0);
        if (resourceOnly) {
            const before = readTaskTimelineEvents(repoRoot, taskId);
            for (const file of denied) assert.notEqual((await restart('reserve failed', [file])).exitCode, 0, file);
            assert.notEqual((await restart('reserve failed', resources, 'tests/missing/stock.test.cjs')).exitCode, 0);
            fs.appendFileSync(path.join(repoRoot, resources[0]), 'pending');
            assert.notEqual((await restart('reserve failed')).exitCode, 0);
            fs.writeFileSync(path.join(repoRoot, resources[0]), '[]\n');
            assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId), before);
        }
        const previousProvider = process.env.GARDA_EXECUTION_PROVIDER;
        try {
            process.env.GARDA_EXECUTION_PROVIDER = 'Codex';
            const result = scenario === 'agent diagnosis' ? await runCliWithCapturedOutput([
                'gate', 'restart-coherent-cycle', '--task-id', taskId,
                ...additions.flatMap(file => ['--planned-changed-file', file]),
                '--allow-plan-drift-reason', JSON.stringify(Object.fromEntries(additions.map(file => [file, {
                    preflight: fileSha256(preflightPath), reason: 'Stock coverage', change: 'Update the stock fixture'
                }]))), '--repo-root', '.'
            ], { cwd: repoRoot }) : await restart('reserve failed');
            assert.equal(result.exitCode, 0, [...result.logs, ...result.errors].join('\n'));
            assert.equal(getTaskModeEvidence(repoRoot, taskId).provider, 'ExampleClient');
        } finally {
            if (previousProvider === undefined) delete process.env.GARDA_EXECUTION_PROVIDER;
            else process.env.GARDA_EXECUTION_PROVIDER = previousProvider;
        }
        assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files.sort(), [...planned, ...additions].sort());
        if (planPath) {
            assert.equal(fileSha256(planPath), planHash);
            assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).plan?.scope_files, planned);
            fs.writeFileSync(path.join(repoRoot, resources[0]), '[1]\n');
            const changedFiles = [...planned, resources[0]];
            const refreshed = runExplicitPreflight(repoRoot, taskId, summary, changedFiles);
            const replay = await runRestartCoherentCycleCommand({ repoRoot, taskId, preflightPath: refreshed,
                changedFiles, emitMetrics: false });
            assert.equal(replay.exitCode, 0, replay.outputLines.join('\n'));
            const evidence = JSON.parse(fs.readFileSync(path.join(getReviewsRoot(repoRoot), taskId + '-compile-gate.json'), 'utf8'));
            assert.equal(evidence.plan_drift.status, 'PLAN_DRIFT');
            assert.deepEqual(evidence.plan_drift.extra_files, [resources[0]]);
            const missing = requiredTaskValidationViolations({ repoRoot, taskId, taskPlan: getTaskModeEvidence(repoRoot, taskId).plan,
                reviewsRoot: getReviewsRoot(repoRoot), eventsRoot: path.join(getOrchestratorRoot(repoRoot), 'runtime/task-events'),
                preflightPath, preflightSha256: fileSha256(preflightPath), taskTestAttempt: null });
            assert.deepEqual(missing, ['Required task validation #1 has no current successful execution: "npm run validate".']);
            const next = resolveNextStep({ repoRoot, taskId });
            assert.equal(next.next_gate, 'quality-checklist', next.reason);
            assert.ok(!next.commands.some(entry => /\b(?:build-review-context|launch-reviewer)\b/u.test(entry.command)), next.reason);
        }
        assert.equal(fs.readFileSync(path.join(repoRoot, 'unrelated.txt'), 'utf8'), 'pending');
    });

    it('widens one failed mandatory test cycle for its diagnosed ordinary source, without granting protected scope', async t => {
        const taskId = 'T-REPAIR-SCOPE';
        const repoRoot = createTempRepo(t);
        const source = 'src/app.cjs';
        const otherSource = 'src/other.cjs';
        const protectedSource = 'src/cli/commands/gate-flows/recovery/recovery-flow-coherent-cycle.ts';
        const test = 'tests/repair-scope.test.cjs';
        const resource = 'tests/fixtures/expected.data';
        const summary = 'Validate application behavior after a selected failure';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        fs.mkdirSync(path.join(repoRoot, path.dirname(protectedSource)), { recursive: true });
        const cleanSource = 'module.exports = 1;\r\n';
        // The explicit unset state is inert; the route refuses normalization for any declared filter.
        fs.writeFileSync(path.join(repoRoot, '.gitattributes'),
            source + ' text eol=crlf\n' + otherSource + ' text eol=crlf -filter\n');
        fs.writeFileSync(path.join(repoRoot, source), cleanSource);
        fs.writeFileSync(path.join(repoRoot, otherSource), 'module.exports = 7;\r\n');
        fs.writeFileSync(path.join(repoRoot, protectedSource), 'export const recovery = true;\n');
        fs.writeFileSync(path.join(repoRoot, test), '// New regression is added after task entry.\n');
        fs.mkdirSync(path.dirname(path.join(repoRoot, resource)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, resource), '2\n');
        const configPath = writeWorkflowConfig(repoRoot);
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.full_suite_validation = { ...config.full_suite_validation, enabled: true,
            placement: 'after_compile_before_reviews', command: 'node --test --test-reporter=tap ' + test };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n');
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        fs.chmodSync(path.join(repoRoot, source), 0o755);
        runGit(repoRoot, ['update-index', '--chmod=+x', '--', source]);
        runGit(repoRoot, ['commit', '-m', 'test fixture: track the ordinary runtime source as executable']);
        assert.match(runGit(repoRoot, ['ls-tree', 'HEAD', '--', source]).stdout, /^100755 blob /u);
        assert.equal(fs.readFileSync(path.join(repoRoot, source), 'utf8'), cleanSource);
        assert.equal(runGit(repoRoot, ['show', 'HEAD:' + source]).stdout, 'module.exports = 1;\n');
        assert.equal(runGit(repoRoot, ['status', '--porcelain', '--', source, otherSource]).stdout.trim(), '');
        assert.match(runGit(repoRoot, ['check-attr', '--all', '--', otherSource]).stdout, /src\/other\.cjs: filter: unset/u);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const planPath = path.join(getReviewsRoot(repoRoot), taskId + '-task-plan.json');
        fs.mkdirSync(path.dirname(planPath), { recursive: true });
        fs.writeFileSync(planPath, serializeTaskPlan(validateTaskPlan({
            schema_version: 1, task_id: taskId, status: 'approved', goal: summary, scope_files: [test], risk_level: 'low',
            steps: [{ id: 'one', title: summary, files: [test] }]
        })));
        const entered = runEnterTaskMode({ repoRoot, taskId, taskSummary: summary, plannedChangedFiles: [test], planPath, provider: 'Codex' });
        assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const setupFailureKey = 'GARDA_TEST_FIXTURE_PRE_TEST_FAILURE';
        const testSource = "if (process.env." + setupFailureKey + " === 'yes') process.exit(9);\n"
            + "require('node:test').test('application value', () => require('node:assert/strict').equal(require('../src/app.cjs'), 2));\n";
        fs.writeFileSync(path.join(repoRoot, test), testSource);
        const preflightPath = runExplicitPreflight(repoRoot, taskId, summary, [test]);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const compile = await runCompileGateCommand({ repoRoot, taskId, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const restart = (files: string[], reason?: string, ...args: string[]) => runCliWithCapturedOutput([
            'gate', 'restart-coherent-cycle', '--task-id', taskId, ...args,
            ...files.flatMap(file => ['--planned-changed-file', file]),
            ...(reason ? ['--allow-plan-drift-reason', reason] : []), '--repo-root', '.'
        ], { cwd: repoRoot });
        async function expectRefused(files: string[], reason: string | undefined, cue: RegExp) {
            const before = readTaskTimelineEvents(repoRoot, taskId);
            const refused = await restart(files, reason);
            assert.notEqual(refused.exitCode, 0);
            assert.match([...refused.logs, ...refused.errors].join('\n'), cue);
            assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId), before);
        }
        const claim = (candidate: string, testFile = test, explanation = 'The application value assertion expects <2> but the module returned <1>.',
            observed = 'application value', change = 'Return the expected application value from this module.') =>
            JSON.stringify({ [candidate]: { test: testFile, observed, reason: explanation, change } });
        const reason = claim(source);
        await expectRefused([source], reason, /current.*failed.*task.test/iu);
        const nestedContext = process.env.NODE_TEST_CONTEXT;
        const setupFailure = process.env[setupFailureKey];
        try {
            delete process.env.NODE_TEST_CONTEXT;
            selectConfiguredTaskTests(repoRoot, taskId, preflightPath);
            process.env[setupFailureKey] = 'yes';
            const setupOnly = await runFullSuiteValidationCommand({ repoRoot, taskId, preflightPath });
            assert.equal(setupOnly.exitCode, EXIT_GATE_FAILURE, setupOnly.outputText);
            await expectRefused([source], reason, /executed selected test failure/iu);
            delete process.env[setupFailureKey];
            const failed = await runFullSuiteValidationCommand({ repoRoot, taskId, preflightPath });
            assert.equal(failed.exitCode, EXIT_GATE_FAILURE, failed.outputText);
        } finally {
            if (setupFailure === undefined) delete process.env[setupFailureKey];
            else process.env[setupFailureKey] = setupFailure;
            if (nestedContext === undefined) delete process.env.NODE_TEST_CONTEXT;
            else process.env.NODE_TEST_CONTEXT = nestedContext;
        }
        await expectRefused([source], undefined, /operator|not required/iu);
        await expectRefused([source], claim(source, test, '................'), /diagnos.*path/iu);
        await expectRefused([protectedSource], claim(protectedSource), /protected/iu);
        await expectRefused([source], claim(source + '.extra'), /diagnos.*path/iu);
        await expectRefused([source, otherSource], claim(source, test,
            'Fix the wrong application value. ' + otherSource + ' is mentioned but has no repair.'), /diagnos.*path/iu);
        await expectRefused([source], claim(source, 'tests/unrelated.test.cjs'), /exact selected test target/iu);
        await expectRefused([source], claim(source, test, 'A request note, with no attested observation.', 'some other case'),
            /observed assertion failure/iu);
        await expectRefused([source], claim(source, test, 'A request note, with no proposed repair.', 'application value', ''),
            /diagnos.*path/iu);
        // Synthetic empty Git config keys have no executable; observe the real read-only probe's isolation.
        runGit(repoRoot, ['config', '--local', 'filter.garda-fixture.clean', '']);
        runGit(repoRoot, ['config', '--local', 'filter.garda-fixture.process', '']);
        const gitTraceKey = 'GIT_TRACE2_EVENT';
        const previousTrace = process.env[gitTraceKey];
        const gitTrace = path.join(getOrchestratorRoot(repoRoot), 'runtime', 'auto-scope-git-trace.jsonl');
        try {
            process.env[gitTraceKey] = gitTrace;
            await expectRefused([otherSource], claim(otherSource), /tracked baseline after safe Git normalization/iu);
        } finally {
            if (previousTrace === undefined) delete process.env[gitTraceKey];
            else process.env[gitTraceKey] = previousTrace;
        }
        const gitStarts = fs.readFileSync(gitTrace, 'utf8').trim().split(/\r?\n/u)
            .map(line => JSON.parse(line) as { event: string; argv?: string[] });
        const isolatedDiffs = gitStarts.filter(event => event.event === 'start'
            && event.argv?.includes('diff') && event.argv.includes('--no-ext-diff'));
        assert.equal(isolatedDiffs.length, 2);
        assert.equal(isolatedDiffs.filter(event => event.argv?.includes('--cached')).length, 1);
        assert.ok(isolatedDiffs.every(event => event.argv?.includes('filter.garda-fixture.clean=')
            && event.argv.includes('filter.garda-fixture.process=') && event.argv.includes('core.fsmonitor=false')));
        for (const flag of ['assume-unchanged', 'skip-worktree']) {
            runGit(repoRoot, ['update-index', '--' + flag, '--', otherSource]);
            try {
                await expectRefused([source], reason, /hidden index flags/iu);
            } finally {
                runGit(repoRoot, ['update-index', '--no-' + flag, '--', otherSource]);
            }
        }
        // A metadata-only gitlink has no nested checkout. The probe must refuse before any nested status read.
        const gitlink = 'fixture-gitlink';
        const gitlinkObject = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
        runGit(repoRoot, ['update-index', '--add', '--cacheinfo', '160000,' + gitlinkObject + ',' + gitlink]);
        try {
            await expectRefused([source], reason, /gitlinks require the existing operator path/iu);
        } finally {
            runGit(repoRoot, ['update-index', '--force-remove', '--', gitlink]);
        }
        fs.writeFileSync(path.join(repoRoot, source), 'module.exports = 9;\r\n');
        await expectRefused([source], reason, /outside the current task|workspace/iu);
        fs.writeFileSync(path.join(repoRoot, source), cleanSource);
        const unrelated = path.join(repoRoot, 'foreign.cjs');
        fs.writeFileSync(unrelated, 'module.exports = 9;\n');
        await expectRefused([source], reason, /outside the current task: foreign\.cjs/iu);
        fs.unlinkSync(unrelated);
        fs.appendFileSync(path.join(repoRoot, test), '// Scope bytes changed after the failure.\n');
        await expectRefused([source], reason, /current|stale|changed/iu);
        fs.writeFileSync(path.join(repoRoot, test), testSource);
        const failedEvent = readTaskTimelineEvents(repoRoot, taskId)
            .filter(event => event.event_type === 'FULL_SUITE_VALIDATION_FAILED').at(-1);
        const failedEventSha = (failedEvent?.integrity as Record<string, unknown> | undefined)?.event_sha256;
        assert.match(String(failedEventSha), /^[a-f0-9]{64}$/u);
        const failurePath = path.join(getReviewsRoot(repoRoot), taskId + '-full-suite-validation.json');
        const failureArtifactSha = fileSha256(failurePath);
        assert.equal(failureArtifactSha, (failedEvent?.details as Record<string, unknown> | undefined)?.artifact_sha256);
        const candidateSha = fileSha256(path.join(repoRoot, source));
        const retainedFailure = fs.readFileSync(failurePath);
        try {
            // Same decoded mandatory failure and source bytes, but not the artifact signed by the native event.
            fs.appendFileSync(failurePath, '\n');
            await expectRefused([source], reason, /requires an executed selected test failure with the current task and workspace binding/iu);
        } finally {
            fs.writeFileSync(failurePath, retainedFailure);
        }
        const combined = JSON.stringify({ ...JSON.parse(reason), ...JSON.parse(claim(resource)) });
        const interrupted = await restart([source, resource], combined, '--can-launch-subagents', 'no');
        assert.equal(interrupted.exitCode, EXIT_GATE_FAILURE, [...interrupted.logs, ...interrupted.errors].join('\n'));
        const pending = readProtectedCoherentScope(repoRoot, taskId);
        assert.ok(pending && !pending.revoked_by_reset && !pending.ended_by);
        const resume = ['gate', 'restart-coherent-cycle', '--task-id', taskId, '--resume-pending-scope',
            String(pending.admission.request_sha256), '--can-launch-subagents', 'yes', '--repo-root', '.'];
        const changed = await runCliWithCapturedOutput([...resume, '--planned-changed-file', 'other.ts'], { cwd: repoRoot });
        assert.notEqual(changed.exitCode, 0);
        const reopened = await runCliWithCapturedOutput(resume, { cwd: repoRoot });
        assert.equal(reopened.exitCode, 0, [...reopened.logs, ...reopened.errors].join('\n'));
        assert.match(reopened.logs.join('\n'), /COHERENT_CYCLE_RESTARTED/u);
        assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files, [source, resource, test]);
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const entry = events.filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
        const approval = (entry?.details as { coherent_scope_approval?: Record<string, unknown> } | undefined)?.coherent_scope_approval;
        assert.ok(approval);
        assert.deepEqual(approval.added_files, [source, resource]);
        assert.deepEqual(approval.agent_task_test_repair, {
            authority: 'agent_task_test_repair',
            reason: combined,
            failure_event_sha256: failedEventSha,
            failure_artifact_sha256: failureArtifactSha,
            candidate_content_sha256: { [source]: candidateSha, [resource]: fileSha256(path.join(repoRoot, resource)) }
        });
        assert.equal(Object.hasOwn(approval, 'approved_at_utc'), false);
        assert.equal(events.filter(event => event.event_type === 'TASK_MODE_ENTERED').length, 2);
        fs.writeFileSync(path.join(repoRoot, source), 'module.exports = 2;\r\n');
        const refreshed = runExplicitPreflight(repoRoot, taskId, summary, [source, test]);
        loadPostPreflightRulePack(repoRoot, taskId, refreshed);
        const recompile = await runCompileGateCommand({ repoRoot, taskId, preflightPath: refreshed, emitMetrics: false });
        assert.equal(recompile.exitCode, 0, recompile.outputLines.join('\n'));
        assert.match(recompile.outputLines.join('\n'), /PlanDrift: PLAN_DRIFT/u);
        try {
            delete process.env.NODE_TEST_CONTEXT;
            selectConfiguredTaskTests(repoRoot, taskId, refreshed);
            assert.deepEqual(loadTaskFullSuiteConfig(repoRoot, taskId).selection.targets, [test]);
            const passed = await runFullSuiteValidationCommand({ repoRoot, taskId, preflightPath: refreshed });
            assert.equal(passed.exitCode, 0, passed.outputText);
        } finally {
            if (nestedContext === undefined) delete process.env.NODE_TEST_CONTEXT;
            else process.env.NODE_TEST_CONTEXT = nestedContext;
        }
    });
    for (const agent of [false, true]) it('restarts during implementation with ' + (agent ? 'agent scope before edits' : 'fresh approval for Git configuration'), async t => {
        const repoRoot = createTempRepo(t), taskId = 'T-APPROVED-SCOPE', summary = 'Update the stock report';
        const added = ['src/.gitattributes', 'tests/stock-report.test.ts'];
        seedRemediationRepoBase(repoRoot);
        fs.appendFileSync(path.join(repoRoot, '.gitignore'), '\nTASK.md\ngarda-agent-orchestrator/runtime/\n');
        writeWorkflowConfig(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const entered = runEnterTaskMode({ repoRoot, taskId, taskSummary: summary, provider: 'Codex' });
        assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = path.join(getReviewsRoot(repoRoot), taskId + '-preflight.json');
        runClassifyChangeCommand({ repoRoot, taskId, taskIntent: summary, outputPath: preflightPath, emitMetrics: false });
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const route = resolveNextStep({ repoRoot, taskId });
        assert.equal(route.next_gate, 'implementation', route.reason);

        if (agent) {
            const expand = (file: string) => runCliWithCapturedOutput([
                'gate', 'restart-coherent-cycle', '--task-id', taskId, '--planned-changed-file', file,
                '--allow-plan-drift-reason', JSON.stringify({ [file]: {
                    preflight: fileSha256(preflightPath), reason: 'Stock report coverage', change: 'Exercise stock totals'
                } }), '--repo-root', '.'
            ], { cwd: repoRoot });
            assert.notEqual((await expand('tests/jest.config.ts')).exitCode, 0);
            const files = [added[1], 'tests/resources/totals.json'];
            for (const file of files) {
                const result = await expand(file);
                assert.equal(result.exitCode, 0, [...result.logs, ...result.errors].join('\n'));
            }
            assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files.sort(), files.sort());
            return;
        }

        const restart = (files: string[], approvedAt?: string) => runCliWithCapturedOutput([
            'gate', 'restart-coherent-cycle', '--task-id', taskId, ...files.flatMap(file => ['--planned-changed-file', file]),
            ...(approvedAt ? ['--operator-confirmed', 'yes', '--operator-confirmed-at-utc', approvedAt] : []), '--repo-root', '.'
        ], { cwd: repoRoot });
        const refuse = async (files: string[], approvedAt: string | undefined, cue: RegExp) => {
            const before = readTaskTimelineEvents(repoRoot, taskId);
            const refused = await restart(files, approvedAt);
            assert.notEqual(refused.exitCode, 0);
            assert.match([...refused.logs, ...refused.errors].join('\n'), cue);
            assert.deepEqual(readTaskTimelineEvents(repoRoot, taskId), before);
        };
        await refuse([], new Date().toISOString(), /Nothing requires a coherent-cycle restart/u);
        await refuse(added, undefined, /Nothing requires a coherent-cycle restart/u);
        await refuse(added, new Date(Date.now() - OPERATOR_CONFIRMATION_MAX_AGE_MS - 60_000).toISOString(), /confirmation is stale/u);

        const approvedAt = new Date().toISOString();
        const result = await restart(added, approvedAt);
        assert.equal(result.exitCode, 0, [...result.logs, ...result.errors].join('\n'));
        assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files, added);
        const entry = readTaskTimelineEvents(repoRoot, taskId).filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
        const approval = (entry?.details as { coherent_scope_approval?: Record<string, unknown> } | undefined)?.coherent_scope_approval;
        assert.deepEqual(approval?.added_files, added);
        assert.equal(approval?.approved_at_utc, approvedAt);
        assert.equal(approval?.agent_scope_expansion, undefined);
        // The same paths are planned now, so repeating the request with a new approval adds nothing.
        await refuse(added, new Date().toISOString(), /must add a planned file|Nothing requires/u);
    });

    function seedRemediationRepoBase(repoRoot: string): void {
        seedRemediationRepoBaseWithoutProfiles(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(
            path.join(repoRoot, 'tests', 'trust-boundary-recovery.test.ts'),
            'it("rejects stale review recovery evidence", () => { assert.equal(true, true); });\n',
            'utf8'
        );
    }

    function copyWorkflowConfig(repoRoot: string, sourcePath: string, targetRelativePath: string): void {
        const targetPath = path.join(repoRoot, ...targetRelativePath.split('/'));
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.copyFileSync(sourcePath, targetPath);
    }

    function setWorkflowConfigReviewExecutionMode(
        repoRoot: string,
        relativePath: string,
        mode: 'parallel_all' | 'strict_sequential' | 'code_first_optional'
    ): void {
        const configPath = path.join(repoRoot, ...relativePath.split('/'));
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
            review_execution_policy?: { mode?: string };
        };
        config.review_execution_policy = {
            ...(config.review_execution_policy || {}),
            mode
        };
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    }

    function prepareProtectedCoherentRestartFixture(taskId: string): {
        repoRoot: string;
        taskId: string;
        preflightPath: string;
        commandsPath: string;
        outputFiltersPath: string;
    } {
        const repoRoot = createTempRepo();
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            `${taskId}-protected-restart`
        );

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart a protected coherent cycle after recovery routing',
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts']
        });
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        return {
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath
        };
    }

    async function prepareApprovedWorkflowConfigRestartFixture(options: {
        taskId: string;
        workflowConfigPath: string;
        extraWorkflowConfigPaths?: string[];
    }): Promise<{
        repoRoot: string;
        taskId: string;
        taskModePath: string;
        preflightPath: string;
        commandsPath: string;
        outputFiltersPath: string;
        workflowConfigPath: string;
        originalWorkflowConfigHash: string | null | undefined;
        approvedWorkflowConfigHash: string | null | undefined;
    }> {
        const repoRoot = createTempRepo();
        const taskSummary = 'Restart approved workflow-config policy changes after a closed cycle';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        const bundledWorkflowConfigPath = writeWorkflowConfig(repoRoot);
        for (const relativePath of [
            options.workflowConfigPath,
            ...(options.extraWorkflowConfigPaths || [])
        ]) {
            if (relativePath !== 'garda-agent-orchestrator/live/config/workflow-config.json') {
                copyWorkflowConfig(repoRoot, bundledWorkflowConfigPath, relativePath);
            }
        }
        fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
            '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
            '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
            `| ${options.taskId} | TODO | P1 | workflow | Update workflow-config policy changes | unassigned | 2026-03-28 | default | Owns workflow-config policy changes. |`
        ].join('\n'), 'utf8');
        seedInitAnswers(repoRoot);
        initializeGitRepo(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            `${options.taskId}-workflow-config`
        );

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId: options.taskId,
            taskSummary,
            orchestratorWork: true,
            workflowConfigWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            plannedChangedFiles: [options.workflowConfigPath]
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${options.taskId}-task-mode.json`);
        const initialTaskModeArtifact = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as {
            workflow_config_file_hashes?: Record<string, string | null>;
        };
        const originalWorkflowConfigHash = initialTaskModeArtifact.workflow_config_file_hashes?.[options.workflowConfigPath];

        loadTaskEntryRulePack(repoRoot, options.taskId);
        runHandshakeForTask(repoRoot, options.taskId);
        runShellSmokeForTask(repoRoot, options.taskId);

        setWorkflowConfigReviewExecutionMode(repoRoot, options.workflowConfigPath, 'strict_sequential');
        const approvedWorkflowConfigHash = getCurrentWorkflowConfigFileHashes(repoRoot)[options.workflowConfigPath];
        assert.notEqual(approvedWorkflowConfigHash, originalWorkflowConfigHash);

        const preflightPath = runExplicitPreflight(
            repoRoot,
            options.taskId,
            taskSummary,
            [options.workflowConfigPath],
            `${options.taskId}-preflight.json`,
            taskModePath
        );
        loadPostPreflightRulePack(repoRoot, options.taskId, preflightPath, true, '', taskModePath);
        const initialCompileResult = await runCompileGateCommand({
            repoRoot,
            taskId: options.taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(initialCompileResult.exitCode, 0, initialCompileResult.outputLines.join('\n'));
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            options.taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Review gate passed before coherent restart.',
            {}
        );

        return {
            repoRoot,
            taskId: options.taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            workflowConfigPath: options.workflowConfigPath,
            originalWorkflowConfigHash,
            approvedWorkflowConfigHash
        };
    }

    it('restarts the latest coherent cycle on a dirty tree while reusing the previous explicit preflight scope', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), [
            'const a = 1;',
            'const b = 2;',
            'console.log(a + b);',
            'export const value = 1;',
            'export const enabled = true;',
            'export const label = "restart";'
        ].join('\n') + '\n', 'utf8');
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart the latest coherent cycle after misordered recovery noise',
            startBanner: 'Garda rewrites my code',
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Initial review phase started.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: code-review',
            { skill_id: 'code-review', trigger_reason: 'required_review' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_REFERENCE_LOADED',
            'INFO',
            'Reference loaded: garda-agent-orchestrator/live/skills/code-review/SKILL.md',
            {
                skill_id: 'code-review',
                reference_path: 'garda-agent-orchestrator/live/skills/code-review/SKILL.md',
                trigger_reason: 'review_skill'
            }
        );

        writeReceiptBackedReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const firstReviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            reviewAuthorshipAttestationJson: '{"code":true}',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(firstReviewResult.exitCode, 0, firstReviewResult.outputLines.join('\n'));

        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'PREFLIGHT_CLASSIFIED',
            'INFO',
            'New preflight started for a later cycle.',
            { mode: 'FULL_PATH', changed_files_count: 1, changed_lines_total: 3, required_reviews: { code: true } }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'IMPLEMENTATION_STARTED',
            'INFO',
            'Implementation started for later cycle.',
            {}
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started too early for later cycle.',
            { review_type: 'code' }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'COMPILE_GATE_PASSED',
            'PASS',
            'Compile gate passed too late in later cycle.',
            {}
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Later review gate appeared to pass.',
            {}
        );

        const failedCompletion = runCompletionGate({
            repoRoot,
            preflightPath,
            taskId
        });
        assert.equal(failedCompletion.outcome, 'FAIL');

        fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'noise.md'), 'unrelated dirty file\n', 'utf8');

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            // Decision 3: reopening a passed review with workspace drift needs separate user consent.
            reviewRestartApproved: 'yes',
            reviewRestartApprovedAtUtc: new Date().toISOString(),
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const restartOutput = restartResult.outputLines.join('\n');
        assert.equal(restartResult.outputLines[0], 'Next action:');
        assert.match(restartOutput, /COHERENT_CYCLE_RESTARTED/);
        assert.match(restartOutput, /^  Command: node bin\/garda\.js next-step "T-903a-restart-coherent-cycle" --repo-root "\."$/mu);
        assert.match(restartOutput, /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts']);

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const restartEvent = [...events].reverse().find((event) => event.event_type === 'COHERENT_CYCLE_RESTARTED') as Record<string, unknown> | undefined;
        assert.ok(restartEvent, 'coherent-cycle restart must persist a task event after compile pass');
        const restartDetails = restartEvent.details as Record<string, unknown>;
        const restartArtifactPath = path.join(getReviewsRoot(repoRoot), `${taskId}-coherent-cycle-restart.json`);
        const compileEvidencePath = path.join(getReviewsRoot(repoRoot), `${taskId}-compile-gate.json`);
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        assert.match(restartOutput, new RegExp(`DetailsPath: ${escapeRegExp(normalizePath(restartArtifactPath))}`, 'u'));
        assert.equal(restartDetails.restart_event_schema_version, 1);
        assert.equal(restartDetails.task_id, taskId);
        assert.equal(restartDetails.event_type, 'COHERENT_CYCLE_RESTARTED');
        assert.equal(restartDetails.task_mode_sha256, fileSha256(taskModePath));
        assert.equal(restartDetails.preflight_sha256, fileSha256(preflightPath));
        assert.equal(restartDetails.compile_evidence_sha256, fileSha256(compileEvidencePath));
        assert.equal(restartDetails.restart_artifact_sha256, fileSha256(restartArtifactPath));
        assert.equal(restartDetails.detected_changed_files_count, 1);
        assert.ok(Number(restartDetails.elapsed_ms) >= 0);
        assert.equal(fs.existsSync(restartArtifactPath), true);

        const lastTaskModeIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'TASK_MODE_ENTERED');
        const lastHandshakeIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED');
        const lastShellSmokeIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED');
        const lastPreflightIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'PREFLIGHT_CLASSIFIED');
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        assert.ok(lastTaskModeIndex >= 0);
        assert.ok(lastHandshakeIndex > lastTaskModeIndex);
        assert.ok(lastShellSmokeIndex > lastHandshakeIndex);
        assert.ok(lastPreflightIndex > lastShellSmokeIndex);
        assert.ok(lastCompileIndex > lastPreflightIndex);
        const lastTaskModeEvent = events[lastTaskModeIndex] as Record<string, unknown>;
        assert.equal(
            String((lastTaskModeEvent.details as Record<string, unknown>).start_banner || ''),
            'Garda rewrites my code'
        );
        const refreshedTaskModeArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(refreshedTaskModeArtifact.start_banner, 'Garda rewrites my code');
        assert.equal(refreshedTaskModeArtifact.orchestrator_work, true);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-coherent-cycle rebinds mandatory optional-skill activation into the refreshed recovery cycle', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-942-restart-coherent-optional-skill-rebind';
        const taskSummary = 'Implement request validation for a Node.js API endpoint';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        seedNodeBackendOptionalSkillFixture(repoRoot, 'strict');
        seedTaskQueue(repoRoot, taskId);
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace('Update app flow', taskSummary),
            'utf8'
        );
        seedInitAnswers(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'api'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'api', 'orders.ts'), 'export const validate = () => true;\n', 'utf8');
        initializeGitRepo(repoRoot);
        fs.writeFileSync(
            path.join(repoRoot, 'src', 'api', 'orders.ts'),
            'export const validate = (input: unknown) => Boolean(input);\n',
            'utf8'
        );
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-coherent-optional-skill-rebind'
        );
        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary,
            plannedChangedFiles: ['src/api/orders.ts'],
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        loadTaskEntryRulePack(repoRoot, taskId, taskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            taskSummary,
            ['src/api/orders.ts'],
            `${taskId}-preflight.json`,
            taskModePath
        );
        const artifact = writeOptionalSkillSelectionArtifact(getOrchestratorRoot(repoRoot), taskId, {
            taskText: taskSummary,
            changedPaths: ['src/api/orders.ts'],
            preflightPath,
            preflightSha256: fileSha256(preflightPath)
        });
        assert.equal(artifact.payload.decision, 'selected_installed_skills');
        assert.equal(artifact.payload.selected_installed_skills[0]?.id, 'node-backend');
        const skillsHeadlinesStatus = runGit(repoRoot, ['status', '--short', '--', OPTIONAL_SKILL_HEADLINES_PATH]).stdout.trim();
        if (skillsHeadlinesStatus) {
            runGit(repoRoot, ['add', OPTIONAL_SKILL_HEADLINES_PATH]);
            runGit(repoRoot, ['commit', '-m', 'test: baseline optional skill headlines']);
        }
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', taskModePath);
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_SELECTED',
            'INFO',
            'Skill selected: node-backend',
            {
                skill_id: 'node-backend',
                pack_id: 'node-backend',
                trigger_reason: 'optional_skill_selection',
                optional_skill_selection_fingerprint_sha256: artifact.payload.selection_fingerprint_sha256
            }
        );

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const refreshedOptionalSkillArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-optional-skill-selection.json`),
            'utf8'
        )) as Record<string, unknown>;
        const refreshedSelectionFingerprintSha256 = String(
            refreshedOptionalSkillArtifact.selection_fingerprint_sha256 || ''
        );
        assert.ok(refreshedSelectionFingerprintSha256);
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const lastPreflightIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'PREFLIGHT_CLASSIFIED');
        const reboundSkillIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'SKILL_SELECTED'
            && (event.details as Record<string, unknown> | null)?.skill_id === 'node-backend'
            && (event.details as Record<string, unknown> | null)?.trigger_reason === 'optional_skill_selection'
            && (event.details as Record<string, unknown> | null)?.optional_skill_selection_fingerprint_sha256 === refreshedSelectionFingerprintSha256
        ));
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        assert.ok(lastPreflightIndex >= 0);
        assert.ok(reboundSkillIndex > lastPreflightIndex);
        assert.ok(lastCompileIndex > reboundSkillIndex);
        const restartEvent = [...events].reverse().find((event) => event.event_type === 'COHERENT_CYCLE_RESTARTED') as Record<string, unknown> | undefined;
        assert.ok(restartEvent, 'coherent restart must persist a passed restart event');
        assert.deepEqual(
            (restartEvent.details as Record<string, unknown>).optional_skill_activation_rebound_skill_ids,
            ['node-backend']
        );
        assert.equal(
            (restartEvent.details as Record<string, unknown>).optional_skill_activation_rebind_fingerprint_sha256,
            refreshedSelectionFingerprintSha256
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-coherent-cycle rebinds advisory optional-skill declines into the refreshed recovery cycle', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-937-restart-coherent-optional-skill-decline-rebind';
        const taskSummary = 'Implement request validation for a Node.js API endpoint';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        seedNodeBackendOptionalSkillFixture(repoRoot, 'advisory');
        seedTaskQueue(repoRoot, taskId);
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace('Update app flow', taskSummary),
            'utf8'
        );
        seedInitAnswers(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'api'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'api', 'orders.ts'), 'export const validate = () => true;\n', 'utf8');
        initializeGitRepo(repoRoot);
        fs.writeFileSync(
            path.join(repoRoot, 'src', 'api', 'orders.ts'),
            'export const validate = (input: unknown) => Boolean(input);\n',
            'utf8'
        );
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-coherent-optional-skill-decline-rebind'
        );
        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary,
            plannedChangedFiles: ['src/api/orders.ts'],
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        loadTaskEntryRulePack(repoRoot, taskId, taskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            taskSummary,
            ['src/api/orders.ts'],
            `${taskId}-preflight.json`,
            taskModePath
        );
        const artifact = writeOptionalSkillSelectionArtifact(getOrchestratorRoot(repoRoot), taskId, {
            taskText: taskSummary,
            changedPaths: ['src/api/orders.ts'],
            preflightPath,
            preflightSha256: fileSha256(preflightPath)
        });
        assert.equal(artifact.payload.decision, 'selected_installed_skills');
        assert.equal(artifact.payload.selected_installed_skills[0]?.id, 'node-backend');
        const skillsHeadlinesStatus = runGit(repoRoot, ['status', '--short', '--', OPTIONAL_SKILL_HEADLINES_PATH]).stdout.trim();
        if (skillsHeadlinesStatus) {
            runGit(repoRoot, ['add', OPTIONAL_SKILL_HEADLINES_PATH]);
            runGit(repoRoot, ['commit', '-m', 'test: baseline optional skill headlines']);
        }
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', taskModePath);
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_DECLINED',
            'INFO',
            'Optional skill declined: node-backend',
            {
                skill_id: 'node-backend',
                pack_id: 'node-backend',
                trigger_reason: 'optional_skill_selection',
                optional_skill_selection_fingerprint_sha256: artifact.payload.selection_fingerprint_sha256,
                reason: 'older sequence with later timestamp'
            }
        );
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_DECLINED',
            'INFO',
            'Optional skill declined again: node-backend',
            {
                skill_id: 'node-backend',
                pack_id: 'node-backend',
                trigger_reason: 'optional_skill_selection',
                optional_skill_selection_fingerprint_sha256: artifact.payload.selection_fingerprint_sha256,
                reason: 'newer sequence with earlier timestamp'
            }
        );

        const taskEventsPath = path.join(
            getOrchestratorRoot(repoRoot),
            'runtime',
            'task-events',
            `${taskId}.jsonl`
        );
        const taskEvents = fs.readFileSync(taskEventsPath, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        const declineEvents = taskEvents.filter((event) => (
            event.event_type === 'SKILL_DECLINED'
            && (event.details as Record<string, unknown> | null)?.skill_id === 'node-backend'
        ));
        assert.equal(declineEvents.length, 2);
        declineEvents[0].timestamp_utc = new Date(Date.parse(artifact.payload.timestamp_utc) + 20_000).toISOString();
        declineEvents[1].timestamp_utc = new Date(Date.parse(artifact.payload.timestamp_utc) + 10_000).toISOString();

        let previousEventSha256: string | null = null;
        for (const event of taskEvents) {
            const integrity = event.integrity as Record<string, unknown>;
            integrity.prev_event_sha256 = previousEventSha256;
            integrity.event_sha256 = '';
            const eventSha256 = buildEventIntegrityHash(event);
            assert.ok(eventSha256);
            integrity.event_sha256 = eventSha256;
            previousEventSha256 = eventSha256;
        }
        fs.writeFileSync(
            taskEventsPath,
            taskEvents.map((event) => JSON.stringify(event)).join('\n') + '\n',
            'utf8'
        );

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const refreshedOptionalSkillArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-optional-skill-selection.json`),
            'utf8'
        )) as Record<string, unknown>;
        const refreshedSelectionFingerprintSha256 = String(
            refreshedOptionalSkillArtifact.selection_fingerprint_sha256 || ''
        );
        assert.ok(refreshedSelectionFingerprintSha256);
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const lastPreflightIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'PREFLIGHT_CLASSIFIED');
        const reboundDeclineIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'SKILL_DECLINED'
            && (event.details as Record<string, unknown> | null)?.skill_id === 'node-backend'
            && (event.details as Record<string, unknown> | null)?.trigger_reason === 'optional_skill_selection'
            && (event.details as Record<string, unknown> | null)?.optional_skill_selection_fingerprint_sha256 === refreshedSelectionFingerprintSha256
        ));
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        assert.ok(lastPreflightIndex >= 0);
        assert.ok(reboundDeclineIndex > lastPreflightIndex);
        assert.ok(lastCompileIndex > reboundDeclineIndex);
        assert.equal(
            (events[reboundDeclineIndex].details as Record<string, unknown>).reason,
            'newer sequence with earlier timestamp'
        );
        const restartEvent = [...events].reverse().find((event) => event.event_type === 'COHERENT_CYCLE_RESTARTED') as Record<string, unknown> | undefined;
        assert.ok(restartEvent, 'coherent restart must persist a passed restart event');
        assert.deepEqual(
            (restartEvent.details as Record<string, unknown>).optional_skill_decline_rebound_skill_ids,
            ['node-backend']
        );
        assert.equal(
            (restartEvent.details as Record<string, unknown>).optional_skill_decline_rebind_fingerprint_sha256,
            refreshedSelectionFingerprintSha256
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rebinds advisory optional-skill declines into the refreshed recovery cycle', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-937-restart-review-optional-skill-decline-rebind';
        const taskSummary = 'Implement request validation for a Node.js API endpoint';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        seedNodeBackendOptionalSkillFixture(repoRoot, 'advisory');
        seedTaskQueue(repoRoot, taskId);
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace('Update app flow', taskSummary),
            'utf8'
        );
        seedInitAnswers(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'api'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'api', 'orders.ts'), 'export const validate = () => true;\n', 'utf8');
        initializeGitRepo(repoRoot);
        fs.writeFileSync(
            path.join(repoRoot, 'src', 'api', 'orders.ts'),
            'export const validate = (input: unknown) => Boolean(input);\n',
            'utf8'
        );
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-review-optional-skill-decline-rebind'
        );
        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary,
            plannedChangedFiles: ['src/api/orders.ts'],
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        loadTaskEntryRulePack(repoRoot, taskId, taskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            taskSummary,
            ['src/api/orders.ts'],
            `${taskId}-preflight.json`,
            taskModePath
        );
        const artifact = writeOptionalSkillSelectionArtifact(getOrchestratorRoot(repoRoot), taskId, {
            taskText: taskSummary,
            changedPaths: ['src/api/orders.ts'],
            preflightPath,
            preflightSha256: fileSha256(preflightPath)
        });
        assert.equal(artifact.payload.decision, 'selected_installed_skills');
        assert.equal(artifact.payload.selected_installed_skills[0]?.id, 'node-backend');
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', taskModePath);
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'SKILL_DECLINED',
            'INFO',
            'Optional skill declined: node-backend',
            {
                skill_id: 'node-backend',
                pack_id: 'node-backend',
                trigger_reason: 'optional_skill_selection',
                optional_skill_selection_fingerprint_sha256: artifact.payload.selection_fingerprint_sha256,
                reason: 'not needed for current implementation'
            }
        );

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));
        const postCompileSkillsHeadlinesStatus = runGit(repoRoot, ['status', '--short', '--', OPTIONAL_SKILL_HEADLINES_PATH]).stdout.trim();
        if (postCompileSkillsHeadlinesStatus) {
            runGit(repoRoot, ['add', OPTIONAL_SKILL_HEADLINES_PATH]);
            runGit(repoRoot, ['commit', '-m', 'test: baseline refreshed optional skill headlines']);
        }

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysis: [
                'Reviewer finding: failed review blocker requires a same-task remediation pass for src/api/orders.ts.',
                'Intended fix: refresh the existing request validation file without changing product behavior.',
                'Affected files/contracts: src/api/orders.ts is the affected file; existing contracts stay unchanged.',
                'API/runtime/artifact/test impact: implementation and review evidence must be refreshed for this cycle.',
                'Possible side effects: optional-skill decline evidence must stay bound to the refreshed selection.',
                'Required targeted checks: compile gate and review-cycle optional-skill rebind assertions cover the fix.',
                'Scope or review-type changes: code review must be prepared again for this cycle.',
                'Related blockers/follow-up: no separate follow-up is needed for this same blocker fix.'
            ].join(' '),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /REVIEW_CYCLE_RESTARTED/);

        const refreshedOptionalSkillArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-optional-skill-selection.json`),
            'utf8'
        )) as Record<string, unknown>;
        const refreshedSelectionFingerprintSha256 = String(
            refreshedOptionalSkillArtifact.selection_fingerprint_sha256 || ''
        );
        assert.ok(refreshedSelectionFingerprintSha256);
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const lastPreflightIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'PREFLIGHT_CLASSIFIED');
        const reboundDeclineIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'SKILL_DECLINED'
            && (event.details as Record<string, unknown> | null)?.skill_id === 'node-backend'
            && (event.details as Record<string, unknown> | null)?.trigger_reason === 'optional_skill_selection'
            && (event.details as Record<string, unknown> | null)?.optional_skill_selection_fingerprint_sha256 === refreshedSelectionFingerprintSha256
        ));
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        assert.ok(lastPreflightIndex >= 0);
        assert.ok(reboundDeclineIndex > lastPreflightIndex);
        assert.ok(lastCompileIndex > reboundDeclineIndex);
        const restartEvent = [...events].reverse().find((event) => event.event_type === 'REVIEW_CYCLE_RESTARTED') as Record<string, unknown> | undefined;
        assert.ok(restartEvent, 'review-cycle restart must persist a passed restart event');
        assert.deepEqual(
            (restartEvent.details as Record<string, unknown>).optional_skill_decline_rebound_skill_ids,
            ['node-backend']
        );
        assert.equal(
            (restartEvent.details as Record<string, unknown>).optional_skill_decline_rebind_fingerprint_sha256,
            refreshedSelectionFingerprintSha256
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('does not persist coherent-cycle restart success when compile fails', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-compile-failed';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        const workflowConfigPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'live',
            'config',
            'workflow-config.json'
        );
        writeWorkflowConfig(repoRoot);
        const workflowConfig = JSON.parse(fs.readFileSync(workflowConfigPath, 'utf8')) as {
            compile_gate?: { command?: string };
        };
        workflowConfig.compile_gate = {
            ...(workflowConfig.compile_gate || {}),
            command: 'node -e "process.exit(1)"'
        };
        fs.writeFileSync(workflowConfigPath, `${JSON.stringify(workflowConfig, null, 2)}\n`, 'utf8');
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            `${taskId}-compile-failed`
        );

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart a coherent cycle but fail compile',
            orchestratorWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts']
        });
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, output);
        assert.match(output, /COHERENT_CYCLE_RESTART_FAILED/);
        assert.match(output, /compile-gate failed during coherent-cycle restart/);

        const events = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(events.some((event) => event.event_type === 'COHERENT_CYCLE_RESTARTED'), false);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-coherent-cycle-restart.json`)),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    for (const interruption of ['shell-smoke', 'compile', 'plan-drift']) it(
        'finalizes an interrupted ' + interruption + ' restart without replaying task mode, compile, or focused tests', async t => {
        const repoRoot = createTempRepo(t);
        const taskId = 'T-903a-resume-interrupted-restart';
        const source = 'src/app.ts';
        const externalInput = path.join(repoRoot, 'src', 'shared-build-input.ts');
        const selectors = ['recovered-first', 'recovered-second'];
        const focusedTests = selectors.map(selector => 'tests/' + selector + '.test.cjs');
        const changedFiles = [source, ...focusedTests];
        const runtime = path.join(getOrchestratorRoot(repoRoot), 'runtime');
        const failFlag = path.join(runtime, 'fail-compile');
        const compileRuns = path.join(runtime, 'compile-runs');
        const focusedRuns = path.join(runtime, 'focused-runs');
        seedRemediationRepoBase(repoRoot);
        const drift = interruption === 'plan-drift';
        const driftReason = "The operator approved src/app.ts as the task's supporting implementation file.";
        if (drift) {
            const configPath = writeWorkflowConfig(repoRoot);
            const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            config.full_suite_validation.enabled = true;
            config.full_suite_validation.command = 'node --test ' + focusedTests.join(' ');
            fs.writeFileSync(configPath, JSON.stringify(config));
        }
        markAsSourceCheckout(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
        fs.writeFileSync(externalInput, 'export const version = 1;\n');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, taskId + '-compile');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        fs.writeFileSync(path.join(repoRoot, TEST_COMPILE_FIXTURE_PATH), [
            "const fs = require('node:fs');",
            "const path = require('node:path');",
            "fs.appendFileSync(path.join(__dirname, 'compile-runs'), 'run\\n');",
            "if (fs.existsSync(path.join(__dirname, 'fail-compile'))) process.exitCode = 1;"
        ].join('\n'));
        for (let index = 0; index < selectors.length; index++) {
            const name = JSON.stringify(selectors[index]);
            fs.writeFileSync(path.join(repoRoot, focusedTests[index]), [
                "const {test} = require('node:test');",
                "const fs = require('node:fs');",
                "test(" + name + ", () => fs.appendFileSync('garda-agent-orchestrator/runtime/focused-runs', " + name + " + '\\n'));"
            ].join('\n'));
        }
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const value = 2;\n', 'utf8');
        const planPath = drift ? path.join(getReviewsRoot(repoRoot), `${taskId}-task-plan.json`) : undefined;
        if (planPath) {
            fs.mkdirSync(path.dirname(planPath), { recursive: true });
            fs.writeFileSync(planPath, serializeTaskPlan(validateTaskPlan({
                schema_version: 1, task_id: taskId, status: 'approved', goal: 'Run the focused regression tests',
                scope_files: focusedTests, risk_level: 'low', steps: [{ id: 'one', title: 'Run focused tests', files: focusedTests }]
            })));
        }
        const enterInitial = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Seed lifecycle boundary before interrupted coherent restart',
            plannedChangedFiles: changedFiles,
            planPath
        });
        assert.equal(enterInitial.exitCode, 0, enterInitial.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const initialPreflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Seed lifecycle boundary before interrupted coherent restart',
            changedFiles
        );
        loadPostPreflightRulePack(repoRoot, taskId, initialPreflightPath);
        const nodeTestContext = process.env.NODE_TEST_CONTEXT;
        const runFocused = async (preflightPath: string) => {
            try {
                delete process.env.NODE_TEST_CONTEXT;
                for (let index = 0; index < selectors.length; index++) {
                    const selector = selectors[index];
                    const focusedTest = focusedTests[index];
                    const result = await runIntermediateCommandCommand({
                        repoRoot, taskId, preflightPath, commandSource: 'targeted-test',
                        command: 'node --test --test-name-pattern=' + selector + ' ' + focusedTest,
                        selectedCases: [{ source: focusedTest, case_id: selector, selector }]
                    });
                    assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
                }
            } finally {
                if (nodeTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
                else process.env.NODE_TEST_CONTEXT = nodeTestContext;
            }
        };
        const scopeContent = (preflightPath: string) => JSON.parse(fs.readFileSync(preflightPath, 'utf8')).metrics.scope_content_sha256;
        const initialScopeContent = scopeContent(initialPreflightPath);
        if (drift) await runFocused(initialPreflightPath);
        const initialCompile = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath: initialPreflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false,
            ...(drift ? { allowPlanDrift: true, allowPlanDriftReason: driftReason } : {})
        });
        assert.equal(initialCompile.exitCode, 0, initialCompile.outputLines.join('\n'));
        if (drift) {
            const healthy = resolveNextStep({ repoRoot, taskId });
            assert.ok(!healthy.commands.some(entry => /\brestart-(?:coherent|review)-cycle\b/u.test(entry.command)), healthy.reason);
        }

        const enterRestart = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Resume interrupted coherent restart',
            plannedChangedFiles: changedFiles,
            planPath
        });
        assert.equal(enterRestart.exitCode, 0, enterRestart.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        if (interruption === 'shell-smoke') {
            appendTaskEvent(
                getOrchestratorRoot(repoRoot),
                taskId,
                'SHELL_SMOKE_PREFLIGHT_RECORDED',
                'FAIL',
                'Shell smoke failed during coherent-cycle restart.',
                { passed: false },
                { actor: 'gate' }
            );
        }
        runShellSmokeForTask(repoRoot, taskId);
        const recoveredPreflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Resume interrupted coherent restart',
            changedFiles
        );
        if (drift) {
            assert.ok(initialScopeContent);
            assert.equal(scopeContent(recoveredPreflightPath), initialScopeContent);
        }
        loadPostPreflightRulePack(repoRoot, taskId, recoveredPreflightPath);
        const compileOptions = { repoRoot, taskId, preflightPath: recoveredPreflightPath, commandsPath,
            outputFiltersPath, emitMetrics: false };
        if (interruption === 'compile') {
            fs.writeFileSync(failFlag, '');
            const failed = await runCompileGateCommand(compileOptions);
            assert.equal(failed.exitCode, EXIT_GATE_FAILURE, failed.outputLines.join('\n'));
            fs.unlinkSync(failFlag);
        }
        if (drift) {
            selectConfiguredTaskTests(repoRoot, taskId, recoveredPreflightPath);
            const failed = await runCompileGateCommand(compileOptions);
            assert.equal(failed.exitCode, EXIT_GATE_FAILURE, failed.outputLines.join('\n'));
            assert.match(failed.outputLines.join('\n'), /Plan drift detected/u);
        }
        await runFocused(recoveredPreflightPath);
        const recoveredCompile = await runCompileGateCommand({ ...compileOptions,
            ...(drift ? { allowPlanDrift: true, allowPlanDriftReason: driftReason } : {}) });
        assert.equal(recoveredCompile.exitCode, 0, recoveredCompile.outputLines.join('\n'));
        const selection = () => loadTaskFullSuiteConfig(repoRoot, taskId).selection;
        const selectedBefore = drift ? selection() : null;
        let restartArguments: string[] = [];
        if (drift) {
            assert.equal(selectedBefore?.status, 'current');
            const navigation = resolveNextStep({ repoRoot, taskId });
            assert.equal(navigation.next_gate, 'restart-coherent-cycle', navigation.reason);
            assert.match(navigation.reason, /no persisted restart-completed event/u);
            restartArguments = splitCommandLine(navigation.commands[0].command);
            assert.ok(!restartArguments.includes('--allow-plan-drift'), 'the restart must reuse bound evidence, not apply the override to a fresh compile');
            try {
                delete process.env.NODE_TEST_CONTEXT;
                const suite = await runFullSuiteValidationCommand(compileOptions);
                assert.equal(suite.exitCode, 0, suite.outputText);
                assert.match(suite.outputText, /FULL_SUITE_VALIDATION_PASSED/u);
            } finally {
                if (nodeTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
                else process.env.NODE_TEST_CONTEXT = nodeTestContext;
            }
        }

        const reviewsRoot = getReviewsRoot(repoRoot);
        const preflightHash = fileSha256(recoveredPreflightPath);
        assert.ok(preflightHash);
        if (interruption === 'compile' || drift) {
            const compileEvidencePath = path.join(reviewsRoot, taskId + '-compile-gate.json');
            const taskModePath = path.join(reviewsRoot, taskId + '-task-mode.json');
            const timelinePath = path.join(runtime, 'task-events', taskId + '.jsonl');
            const input = { repoRoot, taskId, taskModePath, taskMode: getTaskModeEvidence(repoRoot, taskId),
                preflightPath: recoveredPreflightPath, timelinePath, compileEvidencePath, outputFiltersPath };
            assert.ok(readInterruptedCompileRecovery(input));
            if (drift) assert.equal(readInterruptedCompileRecovery({ ...input,
                allowPlanDriftReason: 'A different reason does not reuse the original approval.' }), null);
            const compileArtifact = fs.readFileSync(compileEvidencePath);
            const sourcePath = path.join(repoRoot, source);
            const previousSource = fs.readFileSync(sourcePath);
            const previousInput = fs.readFileSync(externalInput);
            try {
                fs.writeFileSync(externalInput, 'export const version = 2;\n');
                assert.equal(readInterruptedCompileRecovery(input), null, 'tracked build input outside explicit scope requires another compile');
            } finally {
                fs.writeFileSync(externalInput, previousInput);
            }
            const editedSource = 'export const value = 3;\n';
            try {
                fs.writeFileSync(sourcePath, editedSource);
                assert.equal(readInterruptedCompileRecovery(input), null, 'changed source requires another compile');
            } finally {
                fs.writeFileSync(sourcePath, previousSource);
            }
            try {
                const evidence = JSON.parse(compileArtifact.toString('utf8'));
                fs.writeFileSync(compileEvidencePath, JSON.stringify({ ...evidence, duration_ms: 999999 }));
                assert.equal(readInterruptedCompileRecovery(input), null, 'unbound compile artifact cannot finalize a restart');
                fs.writeFileSync(compileEvidencePath, JSON.stringify({ ...evidence, timestamp_utc: '2000-01-01T00:00:00.000Z' }));
                assert.equal(readInterruptedCompileRecovery(input), null, 'backdated compile artifact cannot finalize a restart');
            } finally {
                fs.writeFileSync(compileEvidencePath, compileArtifact);
            }
        }
        const focusedEvidence = () => readTaskOwnedFocusedIntermediateEvidence({
            repoRoot, taskId, reviewsRoot, eventsRoot: path.join(runtime, 'task-events'),
            changedFiles, additionalTargetPaths: focusedTests,
            expectedPreflightPath: recoveredPreflightPath, expectedPreflightSha256: fileSha256(recoveredPreflightPath)
        });
        const focusedBefore = focusedEvidence();
        assert.equal(focusedBefore.entries.length, 2, focusedBefore.warnings.join('\n'));
        const compileRunLog = fs.readFileSync(compileRuns, 'utf8');
        const focusedRunLog = fs.readFileSync(focusedRuns, 'utf8');
        assert.equal(compileRunLog.trim().split('\n').length, interruption === 'compile' ? 3 : 2);
        const beforeFinalize = readTaskTimelineEvents(repoRoot, taskId);
        const taskModeCount = beforeFinalize.filter((event) => event.event_type === 'TASK_MODE_ENTERED').length;
        const compileCount = beforeFinalize.filter((event) => event.event_type === 'COMPILE_GATE_PASSED').length;

        const finalizeResult = drift ? await runCliWithCapturedOutput(restartArguments.slice(restartArguments.indexOf('gate')), { cwd: repoRoot })
            .then(({ exitCode, logs, errors }) => ({ exitCode, outputLines: [...logs, ...errors] })) : await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath: recoveredPreflightPath,
            changedFiles,
            taskIntent: 'Resume interrupted coherent restart',
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });

        assert.equal(finalizeResult.exitCode, 0, finalizeResult.outputLines.join('\n'));
        assert.match(finalizeResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/u);
        const afterFinalize = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            afterFinalize.filter((event) => event.event_type === 'TASK_MODE_ENTERED').length,
            taskModeCount,
            'finalization must not enter task mode again'
        );
        assert.equal(
            afterFinalize.filter((event) => event.event_type === 'COMPILE_GATE_PASSED').length,
            compileCount,
            'finalization must not compile again'
        );
        const restartEvent = [...afterFinalize].reverse().find(
            (event) => event.event_type === 'COHERENT_CYCLE_RESTARTED'
        ) as Record<string, unknown> | undefined;
        assert.ok(restartEvent);
        const restartDetails = restartEvent.details as Record<string, unknown>;
        assert.equal(restartDetails.resumed_interrupted_restart, true);
        assert.equal(
            restartDetails.restart_reason,
            interruption !== 'shell-smoke'
                ? 'coherent_cycle_restart_resumed_after_interrupted_compile'
                : 'coherent_cycle_restart_resumed_after_interrupted_shell_smoke'
        );

        assert.equal(fileSha256(recoveredPreflightPath), preflightHash);
        assert.equal(fs.readFileSync(compileRuns, 'utf8'), compileRunLog);
        assert.equal(fs.readFileSync(focusedRuns, 'utf8'), focusedRunLog);
        if (drift) {
            assert.deepEqual(selection(), selectedBefore);
            const retained = buildFullSuiteValidationEvidence({ repoRoot, taskId, reviewType: 'test',
                preflightPath: recoveredPreflightPath, preflightSha256: preflightHash });
            assert.equal(retained?.status, 'PASSED');
            assert.equal(retained?.artifact_freshness, 'current', retained?.mismatch_reason ?? undefined);
            assert.equal(fs.readFileSync(focusedRuns, 'utf8'), focusedRunLog);
            const testPath = path.join(repoRoot, focusedTests[0]);
            const testBytes = fs.readFileSync(testPath);
            try {
                fs.appendFileSync(testPath, '\n// Changed after the restart.\n');
                assert.equal(selection().status, 'stale');
            } finally {
                fs.writeFileSync(testPath, testBytes);
            }
        }
        const focusedAfter = focusedEvidence();
        assert.deepEqual(focusedAfter.entries, focusedBefore.entries, focusedAfter.warnings.join('\n'));
        const sources = focusedAfter.entries.map(entry => {
            const selected = entry.selected_case_binding?.before;
            assert.ok(selected);
            assert.equal(selected.cases.length, 1);
            const claim = selected.cases[0];
            const sourceIdentity = selected.sources.find(identity => identity.path === claim.source);
            assert.ok(sourceIdentity);
            return { source_identity: sourceIdentity, case_id: claim.case_id, selector: claim.selector,
                syntax_status: 'UNRESOLVED' as const };
        });
        const scopeContentSha256 = focusedAfter.entries[0].scope_content_sha256;
        assert.ok(scopeContentSha256);
        const obligations = readNativeCaseObligations({ repoRoot, taskId, preflightPath: recoveredPreflightPath,
            preflightSha256: preflightHash, scopeContentSha256, sources });
        assert.deepEqual(obligations.map(obligation => obligation.target_id).sort(), selectors);
        assert.ok(obligations.every(obligation => obligation.execution === 'OBSERVED'));
        const next = resolveNextStep({ repoRoot, taskId });
        assert.ok(!next.commands.some(entry => /\brestart-coherent-cycle\b/u.test(entry.command)),
            JSON.stringify(next.commands));
        if (drift) {
            assert.equal(next.full_suite_validation.config_source, 'task_test_selection');
            assert.notEqual(next.next_gate, 'task-test-selection', next.reason);
            assert.notEqual(next.next_gate, 'full-suite-validation', next.reason);
        }
    });

    it('restarts an ordinary cycle when compile regenerates only the source-checkout publish manifest', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-compile-publish-manifest';
        const taskFile = 'scripts/task-input.ts';
        const manifestFile = 'dist/publish-runtime-manifest.json';
        const manifestPath = path.join(repoRoot, ...manifestFile.split('/'));
        const compileScript =
            "require('node:fs').writeFileSync('dist/publish-runtime-manifest.json', JSON.stringify({version:2})+'\\n')";

        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        const workflowConfigPath = writeWorkflowConfig(repoRoot);
        const workflowConfig = JSON.parse(fs.readFileSync(workflowConfigPath, 'utf8')) as {
            compile_gate: { command: string };
        };
        const compileFixture = 'garda-agent-orchestrator/runtime/compile-publish-manifest.cjs';
        fs.writeFileSync(path.join(repoRoot, compileFixture), compileScript + ';\n', 'utf8');
        workflowConfig.compile_gate.command = `node ${compileFixture}`;
        fs.writeFileSync(workflowConfigPath, `${JSON.stringify(workflowConfig, null, 2)}\n`, 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'scripts'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, ...taskFile.split('/')), 'export const value = 1;\n', 'utf8');
        fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
        fs.writeFileSync(manifestPath, '{"version":1}\n', 'utf8');
        writeProtectedControlPlaneManifest(repoRoot);
        fs.writeFileSync(
            path.join(repoRoot, '.gitignore'),
            'TASK.md\ngarda-agent-orchestrator/runtime/\n',
            'utf8'
        );
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            `${taskId}-ordinary`
        );

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart ordinary compile-generated manifest cycle'
        });
        assert.equal(taskModeResult.exitCode, 0, taskModeResult.outputLines.join('\n'));
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        fs.writeFileSync(path.join(repoRoot, ...taskFile.split('/')), 'export const value = 2;\n', 'utf8');
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart ordinary compile-generated manifest cycle',
            [taskFile]
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/u);
        const compileEvidence = JSON.parse(
            fs.readFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-compile-gate.json`), 'utf8')
        ) as { compile_generated_protected_artifacts?: { changed_files: string[]; entries: { after_sha256: string }[] } };
        assert.deepEqual(
            compileEvidence.compile_generated_protected_artifacts?.changed_files,
            [manifestFile]
        );
        assert.equal(
            compileEvidence.compile_generated_protected_artifacts?.entries?.[0]?.after_sha256,
            fileSha256(manifestPath)
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('rejects protected coherent-cycle restart without operator confirmation', async () => {
        const fixture = prepareProtectedCoherentRestartFixture('T-903a-restart-coherent-cycle-missing-approval');

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot: fixture.repoRoot,
            taskId: fixture.taskId,
            preflightPath: fixture.preflightPath,
            commandsPath: fixture.commandsPath,
            outputFiltersPath: fixture.outputFiltersPath,
            emitMetrics: false
        });
        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, output);
        assert.match(output, /COHERENT_CYCLE_RESTART_FAILED/);
        assert.match(output, /enter-task-mode --orchestrator-work requires explicit operator confirmation/);
        assert.match(output, /--operator-confirmed yes/);
        assert.match(output, /--operator-confirmed-at-utc "<ISO-8601 timestamp>"/);

        fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    });

    it('rejects protected coherent-cycle restart with stale operator confirmation', async () => {
        const fixture = prepareProtectedCoherentRestartFixture('T-903a-restart-coherent-cycle-stale-approval');
        const staleConfirmation = new Date(Date.now() - OPERATOR_CONFIRMATION_MAX_AGE_MS - 60_000).toISOString();

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot: fixture.repoRoot,
            taskId: fixture.taskId,
            preflightPath: fixture.preflightPath,
            commandsPath: fixture.commandsPath,
            outputFiltersPath: fixture.outputFiltersPath,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: staleConfirmation,
            emitMetrics: false
        });
        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, output);
        assert.match(output, /COHERENT_CYCLE_RESTART_FAILED/);
        assert.match(output, /enter-task-mode --orchestrator-work operator confirmation is stale/);

        fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    });

    it('restarts a coherent cycle for same-task workflow-config work without laundering the baseline hash', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-workflow-config';
        const workflowConfigPath = 'garda-agent-orchestrator/live/config/workflow-config.json';
        const taskSummary = 'Restart approved workflow-config policy changes after a closed cycle';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeWorkflowConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
            '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
            '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
            `| ${taskId} | TODO | P1 | workflow | Update workflow-config policy changes | unassigned | 2026-03-28 | default | Owns workflow-config policy changes. |`
        ].join('\n'), 'utf8');
        seedInitAnswers(repoRoot);
        initializeGitRepo(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-coherent-cycle-workflow-config'
        );

        const taskModeResult = runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary,
            orchestratorWork: true,
            workflowConfigWork: true,
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            plannedChangedFiles: [workflowConfigPath]
        });
        assert.equal(taskModeResult.exitCode, 0);
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        const initialTaskModeArtifact = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as {
            workflow_config_file_hashes?: Record<string, string | null>;
        };
        const originalWorkflowConfigHash = initialTaskModeArtifact.workflow_config_file_hashes?.[workflowConfigPath];
        assert.equal(typeof originalWorkflowConfigHash, 'string');

        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        const workflowConfig = JSON.parse(fs.readFileSync(path.join(repoRoot, workflowConfigPath), 'utf8')) as {
            review_execution_policy: { mode: string };
        };
        workflowConfig.review_execution_policy.mode = 'strict_sequential';
        fs.writeFileSync(path.join(repoRoot, workflowConfigPath), JSON.stringify(workflowConfig, null, 2) + '\n', 'utf8');
        const currentWorkflowConfigHash = getCurrentWorkflowConfigFileHashes(repoRoot)[workflowConfigPath];
        assert.notEqual(currentWorkflowConfigHash, originalWorkflowConfigHash);

        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            taskSummary,
            [workflowConfigPath],
            `${taskId}-preflight.json`,
            taskModePath
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', taskModePath);
        const initialCompileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(initialCompileResult.exitCode, 0, initialCompileResult.outputLines.join('\n'));
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Review gate passed before coherent restart.',
            {}
        );

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            // Decision 3: reopening a passed review with workspace drift needs separate user consent.
            reviewRestartApproved: 'yes',
            reviewRestartApprovedAtUtc: new Date().toISOString(),
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const refreshedTaskModeArtifact = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as {
            workflow_config_file_hashes?: Record<string, string | null>;
        };
        assert.equal(refreshedTaskModeArtifact.workflow_config_file_hashes?.[workflowConfigPath], originalWorkflowConfigHash);
        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as {
            triggers?: { changed_workflow_config_files?: string[] };
        };
        assert.deepEqual(refreshedPreflight.triggers?.changed_workflow_config_files, [workflowConfigPath]);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restarts source template workflow-config work only when the previous preflight hash still matches', async () => {
        const workflowConfigPath = 'template/config/workflow-config.json';
        const fixture = await prepareApprovedWorkflowConfigRestartFixture({
            taskId: 'T-903a-restart-coherent-cycle-source-template-config',
            workflowConfigPath
        });

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot: fixture.repoRoot,
            taskId: fixture.taskId,
            taskModePath: fixture.taskModePath,
            preflightPath: fixture.preflightPath,
            commandsPath: fixture.commandsPath,
            outputFiltersPath: fixture.outputFiltersPath,
            // Decision 3: reopening a passed review with workspace drift needs separate user consent.
            reviewRestartApproved: 'yes',
            reviewRestartApprovedAtUtc: new Date().toISOString(),
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const refreshedTaskModeArtifact = JSON.parse(fs.readFileSync(fixture.taskModePath, 'utf8')) as {
            workflow_config_file_hashes?: Record<string, string | null>;
        };
        assert.equal(refreshedTaskModeArtifact.workflow_config_file_hashes?.[workflowConfigPath], fixture.originalWorkflowConfigHash);
        const refreshedPreflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as {
            triggers?: { changed_workflow_config_files?: string[] };
        };
        assert.deepEqual(refreshedPreflight.triggers?.changed_workflow_config_files, [workflowConfigPath]);

        fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    });

    it('rejects restart when same-task workflow-config content changed after the previous preflight binding', async () => {
        const workflowConfigPath = 'template/config/workflow-config.json';
        const fixture = await prepareApprovedWorkflowConfigRestartFixture({
            taskId: 'T-903a-restart-coherent-cycle-stale-template-config',
            workflowConfigPath
        });
        setWorkflowConfigReviewExecutionMode(fixture.repoRoot, workflowConfigPath, 'parallel_all');
        assert.notEqual(getCurrentWorkflowConfigFileHashes(fixture.repoRoot)[workflowConfigPath], fixture.approvedWorkflowConfigHash);

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot: fixture.repoRoot,
            taskId: fixture.taskId,
            taskModePath: fixture.taskModePath,
            preflightPath: fixture.preflightPath,
            commandsPath: fixture.commandsPath,
            outputFiltersPath: fixture.outputFiltersPath,
            // Decision 3: reopening a passed review with workspace drift needs separate user consent.
            reviewRestartApproved: 'yes',
            reviewRestartApprovedAtUtc: new Date().toISOString(),
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, output);
        assert.match(output, /COHERENT_CYCLE_RESTART_FAILED/);
        assert.match(output, /Workspace already contains workflow config changes before task-mode entry/);
        assert.match(output, /template\/config\/workflow-config\.json/);

        fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    });

    it('rejects restart when a foreign workflow-config file drifts outside the previous preflight binding', async () => {
        const workflowConfigPath = 'template/config/workflow-config.json';
        const foreignWorkflowConfigPath = 'garda-agent-orchestrator/template/config/workflow-config.json';
        const fixture = await prepareApprovedWorkflowConfigRestartFixture({
            taskId: 'T-903a-restart-coherent-cycle-foreign-template-config',
            workflowConfigPath,
            extraWorkflowConfigPaths: [foreignWorkflowConfigPath]
        });
        setWorkflowConfigReviewExecutionMode(fixture.repoRoot, foreignWorkflowConfigPath, 'parallel_all');

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot: fixture.repoRoot,
            taskId: fixture.taskId,
            taskModePath: fixture.taskModePath,
            preflightPath: fixture.preflightPath,
            commandsPath: fixture.commandsPath,
            outputFiltersPath: fixture.outputFiltersPath,
            // Decision 3: reopening a passed review with workspace drift needs separate user consent.
            reviewRestartApproved: 'yes',
            reviewRestartApprovedAtUtc: new Date().toISOString(),
            operatorConfirmed: 'yes',
            operatorConfirmedAtUtc: new Date().toISOString(),
            emitMetrics: false
        });
        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, output);
        assert.match(output, /COHERENT_CYCLE_RESTART_FAILED/);
        assert.match(output, /Workspace already contains workflow config changes before task-mode entry/);
        assert.match(output, /garda-agent-orchestrator\/template\/config\/workflow-config\.json/);

        fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    });

    it('restarts a coherent cycle from a false-DONE legacy task-mode artifact without forcing a new start banner', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-legacy-task-mode';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'DONE');
        seedInitAnswers(repoRoot);

        fs.mkdirSync(getReviewsRoot(repoRoot), { recursive: true });
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        const profilePolicySnapshot = buildTaskProfilePolicySnapshot(
            getOrchestratorRoot(repoRoot),
            'balanced',
            {
                reviewExecutionPolicyMode: 'code_first_optional',
                reviewExecutionPolicyConfigured: true,
                lockTimestampUtc: '2026-04-16T09:00:00.000Z'
            }
        );
        fs.writeFileSync(taskModePath, JSON.stringify({
            timestamp_utc: '2026-04-16T09:00:00.000Z',
            event_source: 'enter-task-mode',
            task_id: taskId,
            status: 'PASSED',
            outcome: 'PASS',
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart a coherent cycle from a legacy task-mode artifact after upgrade',
            workflow_config_file_hashes: getCurrentWorkflowConfigFileHashes(repoRoot),
            profile_policy_snapshot_required: true,
            profile_policy_snapshot: profilePolicySnapshot,
            provider: 'Codex',
            routed_to: 'AGENTS.md'
        }, null, 2) + '\n', 'utf8');
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'TASK_MODE_ENTERED', 'PASS', 'Legacy task-mode entry before restart.', {
            artifact_path: taskModePath.replace(/\\/g, '/'),
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart a coherent cycle from a legacy task-mode artifact after upgrade',
            provider: 'Codex',
            routed_to: 'AGENTS.md',
            profile_policy_snapshot_required: true,
            profile_policy_snapshot_hash: profilePolicySnapshot.snapshot_hash,
            profile_policy_snapshot_config_hash: profilePolicySnapshot.config_hash
        });

        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle-legacy.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runHandshakeForTask(repoRoot, taskId);
        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const taskModeEnteredEvents = events.filter((event) => event.event_type === 'TASK_MODE_ENTERED');
        assert.equal(taskModeEnteredEvents.length, 2);
        const latestTaskModeEvent = taskModeEnteredEvents[taskModeEnteredEvents.length - 1];
        assert.equal(String((latestTaskModeEvent.details as Record<string, unknown> | undefined)?.start_banner || ''), '');

        const refreshedTaskModeArtifact = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        assert.equal(String(refreshedTaskModeArtifact.start_banner || ''), '');
        const taskQueueText = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        assert.match(taskQueueText, new RegExp(`\\| ${escapeRegExp(taskId)} \\| [^|]*IN_PROGRESS`));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('a coherent restart retains the task opener and capability despite another client environment', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-provider-takeover';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId, 'DONE');
        seedInitAnswers(repoRoot);

        fs.mkdirSync(getReviewsRoot(repoRoot), { recursive: true });
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        const profilePolicySnapshot = buildTaskProfilePolicySnapshot(
            getOrchestratorRoot(repoRoot),
            'balanced',
            {
                reviewExecutionPolicyMode: 'code_first_optional',
                reviewExecutionPolicyConfigured: true,
                lockTimestampUtc: '2026-04-16T09:00:00.000Z'
            }
        );
        fs.writeFileSync(taskModePath, JSON.stringify({
            timestamp_utc: '2026-04-16T09:00:00.000Z',
            event_source: 'enter-task-mode',
            task_id: taskId,
            status: 'PASSED',
            outcome: 'PASS',
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart a coherent cycle from a legacy task-mode artifact after upgrade',
            workflow_config_file_hashes: getCurrentWorkflowConfigFileHashes(repoRoot),
            profile_policy_snapshot_required: true,
            profile_policy_snapshot: profilePolicySnapshot,
            provider: 'Codex',
            routed_to: 'AGENTS.md'
        }, null, 2) + '\n', 'utf8');
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'TASK_MODE_ENTERED', 'PASS', 'Legacy task-mode entry before restart.', {
            artifact_path: taskModePath.replace(/\\/g, '/'),
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart a coherent cycle from a legacy task-mode artifact after upgrade',
            provider: 'Codex',
            routed_to: 'AGENTS.md',
            profile_policy_snapshot_required: true,
            profile_policy_snapshot_hash: profilePolicySnapshot.snapshot_hash,
            profile_policy_snapshot_config_hash: profilePolicySnapshot.config_hash
        });

        const preflightPath = writePreflight(repoRoot, taskId, {
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle-legacy.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runHandshakeForTask(repoRoot, taskId);
        const previousProvider = process.env.GARDA_EXECUTION_PROVIDER;
        process.env.GARDA_EXECUTION_PROVIDER = 'Claude';
        let restartResult: Awaited<ReturnType<typeof runRestartCoherentCycleCommand>>;
        try {
            restartResult = await runRestartCoherentCycleCommand({
                repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false
            });
        } finally {
            if (previousProvider === undefined) delete process.env.GARDA_EXECUTION_PROVIDER;
            else process.env.GARDA_EXECUTION_PROVIDER = previousProvider;
        }
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const refreshedTaskModeArtifact = JSON.parse(fs.readFileSync(taskModePath, 'utf8')) as Record<string, unknown>;
        assert.equal(refreshedTaskModeArtifact.provider, 'Codex');
        assert.equal(refreshedTaskModeArtifact.routed_to, 'AGENTS.md');
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const handshake = [...events].reverse().find((event) => event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED');
        assert.ok(handshake, 'the restart reran handshake diagnostics');
        assert.equal((handshake.details as Record<string, unknown>).provider, 'Codex');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('resumes an approved pending scope with its recorded provider despite changed session markers', async t => {
        const taskId = 'T-903a-pending-provider';
        const { repoRoot, commandsPath, outputFiltersPath } = prepareProtectedCoherentRestartFixture(taskId);
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const source = 'src/app.ts';
        fs.appendFileSync(path.join(repoRoot, source), 'export const updated = true;\n');
        const preflightPath = runExplicitPreflight(repoRoot, taskId,
            'Restart a protected coherent cycle after recovery routing', [source]);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);
        const previousProvider = process.env.GARDA_EXECUTION_PROVIDER;
        try {
            process.env.GARDA_EXECUTION_PROVIDER = 'Claude';
            const interrupted = await runRestartCoherentCycleCommand({
                repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, changedFiles: [source],
                plannedChangedFiles: ['src/companion.ts'], taskIntent: 'Complete an approved recovery scope',
                canLaunchSubagents: '', operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString(), emitMetrics: false
            });
            assert.equal(interrupted.exitCode, EXIT_GATE_FAILURE, interrupted.outputLines.join('\n'));
            assert.match(interrupted.outputLines.join('\n'), /--can-launch-subagents/u);
            const pending = readProtectedCoherentScope(repoRoot, taskId);
            assert.ok(pending && !pending.revoked_by_reset && !pending.ended_by);
            const declaration = await runCliWithCapturedOutput([
                'gate', 'handshake-diagnostics', '--task-id', taskId, '--provider', 'Codex',
                '--can-launch-subagents', 'yes', '--repo-root', '.'
            ], { cwd: repoRoot });
            assert.equal(declaration.exitCode, 0, [...declaration.logs, ...declaration.errors].join('\n'));

            process.env.GARDA_EXECUTION_PROVIDER = 'AnotherClient';
            const resumed = await runRestartCoherentCycleCommand({
                repoRoot, taskId, resumePendingScope: String(pending.admission.request_sha256)
            });
            assert.equal(resumed.exitCode, 0, resumed.outputLines.join('\n'));
            assert.match(resumed.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/u);
            assert.deepEqual(getTaskModeEvidence(repoRoot, taskId).planned_changed_files.sort(), [source, 'src/companion.ts']);
            assert.equal(getTaskModeEvidence(repoRoot, taskId).provider, 'Codex');
            const events = readTaskTimelineEvents(repoRoot, taskId);
            assert.equal(events.filter(event => event.event_type === 'TASK_MODE_ENTERED').length, 2);
            const smoke = [...events].reverse().find(event => event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED');
            assert.equal((smoke?.details as Record<string, unknown> | undefined)?.provider, 'Codex');
        } finally {
            if (previousProvider === undefined) delete process.env.GARDA_EXECUTION_PROVIDER;
            else process.env.GARDA_EXECUTION_PROVIDER = previousProvider;
        }
    });

    it('restart-review-cycle reuses the latest coherent restart floor for legacy task-mode artifacts after an older review pass', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-legacy-coherent-floor';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-legacy-coherent-floor');
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 3;\nconsole.log(a + b);\n', 'utf8');

        fs.mkdirSync(getReviewsRoot(repoRoot), { recursive: true });
        const taskModePath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`);
        const profilePolicySnapshot = buildTaskProfilePolicySnapshot(
            getOrchestratorRoot(repoRoot),
            'balanced',
            {
                reviewExecutionPolicyMode: 'legacy_test_downstream',
                reviewExecutionPolicyConfigured: false,
                lockTimestampUtc: '2026-04-16T09:00:00.000Z'
            }
        );
        fs.writeFileSync(taskModePath, JSON.stringify({
            timestamp_utc: '2026-04-16T09:00:00.000Z',
            event_source: 'enter-task-mode',
            task_id: taskId,
            status: 'PASSED',
            outcome: 'PASS',
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart the review cycle after a coherent restart from a legacy task-mode artifact',
            workflow_config_file_hashes: getCurrentWorkflowConfigFileHashes(repoRoot),
            profile_policy_snapshot_required: true,
            profile_policy_snapshot: profilePolicySnapshot,
            provider: 'Codex',
            routed_to: 'AGENTS.md'
        }, null, 2) + '\n', 'utf8');
        appendTaskEvent(getOrchestratorRoot(repoRoot), taskId, 'TASK_MODE_ENTERED', 'PASS', 'Legacy task-mode entry before restart.', {
            artifact_path: taskModePath.replace(/\\/g, '/'),
            entry_mode: 'EXPLICIT_TASK_EXECUTION',
            requested_depth: 2,
            effective_depth: 2,
            task_summary: 'Restart the review cycle after a coherent restart from a legacy task-mode artifact',
            provider: 'Codex',
            routed_to: 'AGENTS.md',
            profile_policy_snapshot_required: true,
            profile_policy_snapshot_hash: profilePolicySnapshot.snapshot_hash,
            profile_policy_snapshot_config_hash: profilePolicySnapshot.config_hash
        });

        loadTaskEntryRulePack(repoRoot, taskId, taskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the review cycle after a coherent restart from a legacy task-mode artifact',
            ['src/app.ts'],
            `${taskId}-preflight.json`,
            taskModePath
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', taskModePath);

        const initialCompileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(initialCompileResult.exitCode, 0);
        appendTaskEvent(
            getOrchestratorRoot(repoRoot),
            taskId,
            'REVIEW_GATE_PASSED',
            'PASS',
            'Legacy review gate passed before coherent restart.',
            {}
        );

        const coherentRestartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(coherentRestartResult.exitCode, 0, coherentRestartResult.outputLines.join('\n'));
        assert.match(coherentRestartResult.outputLines.join('\n'), /COHERENT_CYCLE_RESTARTED/);

        const reviewRestartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            taskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewRestartResult.exitCode, 0, reviewRestartResult.outputLines.join('\n'));
        const output = reviewRestartResult.outputLines.join('\n');
        assert.equal(reviewRestartResult.outputLines[0], 'Next action:');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assertDeferredReviewValidation(reviewRestartResult, ['code', 'security', 'refactor']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const taskModeEnteredEvents = events.filter((event) => event.event_type === 'TASK_MODE_ENTERED');
        const taskEntryRulePackIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (
                event.event_type === 'RULE_PACK_LOADED'
                && String((event.details as Record<string, unknown> | undefined)?.stage || '').toUpperCase() === 'TASK_ENTRY'
            ) {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const handshakeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const shellSmokeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const reviewGateIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'REVIEW_GATE_PASSED');
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        const lastCodeReviewPhaseIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'REVIEW_PHASE_STARTED'
            && String((event.details as Record<string, unknown> | undefined)?.review_type || '').toLowerCase() === 'code'
        ));
        assert.equal(taskModeEnteredEvents.length, 2);
        assert.equal(taskEntryRulePackIndexes.length, 2, 'Each task-mode cycle loads entry rules once.');
        assert.equal(events.filter(event => event.event_type === 'RULE_PACK_LOADED'
            && (event.details as Record<string, unknown>).stage === 'POST_PREFLIGHT').length, 2,
            'The review restart uses the second cycle’s POST_PREFLIGHT stage.');
        assert.equal(handshakeIndexes.length, 3);
        assert.equal(shellSmokeIndexes.length, 3);
        assert.ok(reviewGateIndex > taskEntryRulePackIndexes[0]);
        assert.ok(taskEntryRulePackIndexes[1] > reviewGateIndex);
        assert.ok(lastCompileIndex > shellSmokeIndexes[1]);
        assert.ok(lastCodeReviewPhaseIndex > lastCompileIndex);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('replays a prior git_auto scope as explicit changed files during coherent-cycle restart', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-git-auto';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 2;\nconsole.log(a + b);\nconsole.log(\'done\');\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'docs', 'noise.md'), 'unrelated dirty file\n', 'utf8');

        const preflightPath = writePreflight(repoRoot, taskId, {
            detection_source: 'git_auto',
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle-git-auto.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Replay prior git_auto scope as explicit changed files during cycle restart'
        });

        runHandshakeForTask(repoRoot, taskId);
        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0);
        const restartOutput = restartResult.outputLines.join('\n');
        assert.match(restartOutput, /^  Command: node garda-agent-orchestrator\/bin\/garda\.js next-step "T-903a-restart-coherent-cycle-git-auto" --repo-root "\."$/mu);
        assert.match(restartOutput, /DetectionSource: explicit_changed_files/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts']);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('preserves git-auto zero-diff no-review classification during coherent-cycle restart', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-git-auto-zero';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.mkdirSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'skills', 'code-review'),
            { recursive: true }
        );
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        fs.writeFileSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'skills', 'code-review', 'SKILL.md'),
            '# code-review fixture\n',
            'utf8'
        );
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);

        const preflightPath = writePreflight(repoRoot, taskId, {
            detection_source: 'git_auto',
            metrics: { changed_lines_total: 0, changed_files_count: 0 },
            changed_files: [],
            required_reviews: {
                code: false,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            },
            zero_diff_guard: {
                zero_diff_detected: true,
                status: 'BASELINE_ONLY',
                completion_requires_audited_no_op: true,
                no_op_artifact_suffix: '-no-op.json',
                rationale: 'Preflight on a clean workspace is baseline-only.'
            }
        });
        const commandsPath = path.join(
            getOrchestratorRoot(repoRoot),
            'runtime',
            'commands-restart-coherent-cycle-git-auto-zero.md'
        );
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Replay zero-diff git_auto scope during cycle restart'
        });

        runHandshakeForTask(repoRoot, taskId);
        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /DetectionSource: git_auto_current_workspace/);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.equal(refreshedPreflight.detection_source, 'git_auto');
        assert.deepEqual(refreshedPreflight.changed_files, []);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).code, false);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('preserves approved task-plan metadata when coherent-cycle restart re-enters task mode', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-plan';
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 2;\nconsole.log(a + b);\nconsole.log(\'done\');\n', 'utf8');
        const preflightPath = writePreflight(repoRoot, taskId, {
            detection_source: 'git_auto',
            metrics: { changed_lines_total: 3, changed_files_count: 1 },
            changed_files: ['src/app.ts'],
            required_reviews: {
                code: true,
                db: false,
                security: false,
                refactor: false,
                api: false,
                test: false,
                performance: false,
                infra: false,
                dependency: false
            }
        });
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle-plan.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        const plan = validateTaskPlan({
            schema_version: 1,
            task_id: taskId,
            status: 'approved',
            goal: 'Restart the latest coherent task cycle safely',
            scope_files: ['src/app.ts'],
            risk_level: 'low',
            steps: [{ id: 'step-1', title: 'Replay the coherent cycle', files: ['src/app.ts'] }]
        });
        const planPath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-plan.json`);
        fs.writeFileSync(planPath, serializeTaskPlan(plan), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart the latest coherent cycle with approved plan metadata preserved',
            planPath,
            emitMetrics: false
        });

        runHandshakeForTask(repoRoot, taskId);
        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0);

        const taskModeArtifact = JSON.parse(
            fs.readFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-task-mode.json`), 'utf8')
        ) as Record<string, unknown>;
        const planMetadata = taskModeArtifact.plan as Record<string, unknown> | null;
        assert.ok(planMetadata);
        assert.equal(planMetadata?.plan_path, planPath.replace(/\\/g, '/'));
        assert.equal(typeof planMetadata?.plan_sha256, 'string');
        assert.equal(planMetadata?.plan_summary, 'Restart the latest coherent task cycle safely');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle refreshes the current diff and prepares only upstream reviews when downstream test review is still blocked', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-code-only';
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 2;\nconsole.log(a + b);\nconsole.log(\'done\');\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-code-only');
        writeCurrentReviewCycleValidationSource(repoRoot);

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart only the review cycle after a failed code review',
            plannedChangedFiles: [
                'commands-restart-review-cycle-code-only.md',
                'garda-agent-orchestrator/live/config/review-capabilities.json',
                'src/app.ts',
                'tests/app.test.ts',
                TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart only the review cycle after a failed code review',
            ['src/app.ts', 'tests/app.test.ts', TRUST_BOUNDARY_FIXTURE_EVIDENCE_PATH]
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);


        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));
        const fullSuiteResult = await runFullSuiteValidationCommand({
            repoRoot,
            taskId,
            preflightPath
        });
        assert.equal(fullSuiteResult.exitCode, 0, fullSuiteResult.outputText);
        const codeReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`);
        const initialContextResult = await runBuildReviewContextCommand({
            repoRoot,
            reviewType: 'code',
            depth: '2',
            preflightPath
        });
        assert.equal(initialContextResult.reusedReviewEvidence, false);
        const reviewerLaunchArtifactPath = path.join(
            getOrchestratorRoot(repoRoot),
            'runtime',
            'tmp',
            'reviews',
            taskId,
            'code',
            'reviewer-launch.json'
        );
        await handleRecordReviewRouting([
            '--task-id', taskId,
            '--review-type', 'code',
            '--review-context-path', codeReviewContextPath,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--repo-root', repoRoot
        ]);
        await handlePrepareReviewerLaunch([
            '--task-id', taskId,
            '--review-type', 'code',
            '--review-context-path', codeReviewContextPath,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-launch-artifact-path', reviewerLaunchArtifactPath,
            '--repo-root', repoRoot
        ]);
        const preparedLaunchArtifact = JSON.parse(
            fs.readFileSync(reviewerLaunchArtifactPath, 'utf8')
        ) as Record<string, unknown>;
        const rejectedReviewerLaunchAttemptId = String(preparedLaunchArtifact.reviewer_launch_attempt_id || '');
        const rejectedReviewOutputPath = String(preparedLaunchArtifact.review_output_path || '');
        const reviewerLaunchInputArtifactPath = String(
            preparedLaunchArtifact.reviewer_launch_input_artifact_path || ''
        );
        const reviewerLaunchInputArtifactSha256 = fileSha256(reviewerLaunchInputArtifactPath);
        assert.ok(
            reviewerLaunchInputArtifactSha256,
            'prepared reviewer launch input artifact must exist before delegation starts'
        );
        const rejectedReviewerIdentity = 'agent:integration-code-reviewer';
        const rejectedProviderInvocationId = 'multi_agent_v1:integration-code-reviewer';
        const launchAttestationArgs = [
            '--task-id', taskId,
            '--review-type', 'code',
            '--review-context-path', codeReviewContextPath,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-identity', rejectedReviewerIdentity,
            '--reviewer-launch-artifact-path', reviewerLaunchArtifactPath,
            '--provider-invocation-id', rejectedProviderInvocationId,
            '--attestation-source', 'multi_agent_v1.spawn_agent',
            '--launch-input-mode', 'launch_artifact_path',
            '--launch-input-artifact-path', reviewerLaunchInputArtifactPath,
            '--launch-input-sha256', reviewerLaunchInputArtifactSha256,
            '--fork-context', 'false',
            '--repo-root', repoRoot
        ];
        await handleRecordReviewerDelegationStarted(launchAttestationArgs);
        fs.writeFileSync(rejectedReviewOutputPath, '{ malformed reviewer output\n', 'utf8');
        await handleCompleteReviewerLaunch([...launchAttestationArgs, '--record-invocation']);
        await assert.rejects(
            () => handleRecordReviewResult([
                '--task-id', taskId,
                '--review-type', 'code',
                '--preflight-path', preflightPath,
                '--review-context-path', codeReviewContextPath,
                '--review-output-path', rejectedReviewOutputPath,
                '--reviewer-execution-mode', 'delegated_subagent',
                '--reviewer-identity', rejectedReviewerIdentity,
                '--repo-root', repoRoot
            ]),
            /Verdict-free findings JSON report is invalid/u
        );
        const rejectedLaunchArtifact = JSON.parse(
            fs.readFileSync(reviewerLaunchArtifactPath, 'utf8')
        ) as Record<string, unknown>;
        assert.equal(rejectedLaunchArtifact.attestation_state, 'launched');
        assert.equal(rejectedLaunchArtifact.launch_failure_stage, undefined);
        // The calling agent first asks its own reviewer to correct the report; a FULL rerun is the executable fallback.
        const reportCorrectionRoute = resolveNextStep({ taskId, repoRoot });
        assert.equal(reportCorrectionRoute.next_gate, 'record-review-result', reportCorrectionRoute.reason);
        assert.match(reportCorrectionRoute.reason, /Ask your reviewer to correct its report/u);
        assert.match(reportCorrectionRoute.reason, /If your reviewer cannot be reached, launch a new FULL reviewer/u);
        assert.match(reportCorrectionRoute.commands[1]?.command || '', /gate restart-review-cycle/u);

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysis: [
                'Reviewer finding: failed review blocker requires a same-task remediation pass for src/app.ts and tests/app.test.ts.',
                'Intended fix: refresh the changed implementation and test files without changing product behavior.',
                'Affected files/contracts: src/app.ts and tests/app.test.ts are the affected files; existing contracts stay unchanged.',
                'API/runtime/artifact/test impact: implementation and test evidence must be refreshed for this cycle.',
                'Possible side effects: review reuse must fail closed if unrelated behavior changes appear.',
                'Required targeted checks: compile gate and upstream code review context assertions cover the fix.',
                'Scope or review-type changes: test review stays blocked until code review passes for this cycle.',
                'Related blockers/follow-up: no separate follow-up is needed for this same blocker fix.'
            ].join(' '),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.equal(restartResult.outputLines[0], 'Next action:');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);

        await observeCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        const refreshedContextResult = await runBuildReviewContextCommand({
            repoRoot,
            reviewType: 'code',
            depth: '2',
            preflightPath
        });
        assert.equal(refreshedContextResult.reusedReviewEvidence, false);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            false
        );

        await handleRecordReviewRouting([
            '--task-id', taskId,
            '--review-type', 'code',
            '--review-context-path', codeReviewContextPath,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--repo-root', repoRoot
        ]);
        await handlePrepareReviewerLaunch([
            '--task-id', taskId,
            '--review-type', 'code',
            '--review-context-path', codeReviewContextPath,
            '--reviewer-execution-mode', 'delegated_subagent',
            '--reviewer-launch-artifact-path', reviewerLaunchArtifactPath,
            '--repo-root', repoRoot
        ]);
        const freshLaunchArtifact = JSON.parse(
            fs.readFileSync(reviewerLaunchArtifactPath, 'utf8')
        ) as Record<string, unknown>;
        assert.equal(freshLaunchArtifact.attestation_state, 'prepared');
        assert.notEqual(
            freshLaunchArtifact.reviewer_launch_attempt_id,
            rejectedReviewerLaunchAttemptId,
            'restart recovery must prepare one fresh attempt instead of reusing the rejected output'
        );
        assert.notEqual(
            freshLaunchArtifact.review_output_path,
            rejectedReviewOutputPath,
            'restart recovery must not route the fresh attempt back to the rejected output path'
        );

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const handshakeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const shellSmokeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const firstCompileIndex = events.findIndex((event) => event.event_type === 'COMPILE_GATE_PASSED');
        const lastCompileIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'COMPILE_GATE_PASSED');
        const lastCodeReviewPhaseIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'REVIEW_PHASE_STARTED'
            && String((event.details as Record<string, unknown> | undefined)?.review_type || '').toLowerCase() === 'code'
        ));
        const lastTestReviewPhaseIndex = findLastTimelineEventIndex(events, (event) => (
            event.event_type === 'REVIEW_PHASE_STARTED'
            && String((event.details as Record<string, unknown> | undefined)?.review_type || '').toLowerCase() === 'test'
        ));
        const lastHandshakeIndex = handshakeIndexes.at(-1) ?? -1;
        const lastShellSmokeIndex = shellSmokeIndexes.at(-1) ?? -1;
        assert.ok(lastCompileIndex >= 0);
        assert.equal(handshakeIndexes.length, 2);
        assert.equal(shellSmokeIndexes.length, 2);
        assert.ok(firstCompileIndex >= 0);
        assert.ok(firstCompileIndex > handshakeIndexes[0]);
        assert.ok(shellSmokeIndexes[0] > handshakeIndexes[0]);
        assert.ok(lastShellSmokeIndex > lastHandshakeIndex);
        assert.ok(lastCompileIndex > lastShellSmokeIndex);
        assert.ok(lastCodeReviewPhaseIndex === -1 || lastCodeReviewPhaseIndex > lastCompileIndex);
        assert.equal(lastTestReviewPhaseIndex, -1);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle blocks API review behind code under an explicit code_first_optional policy', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-api-after-code';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'code_first_optional');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'routes', 'app.ts'), 'export function handleAppRoute() { return "ok"; }\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-api-after-code');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with API review blocked behind code by explicit policy',
            plannedChangedFiles: [
                'commands-restart-review-cycle-api-after-code.md',
                'src/routes/app.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with API review blocked behind code by explicit policy',
            ['src/routes/app.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysis: [
                'Reviewer finding: failed review blocker changes the public API surface in src/routes/app.ts.',
                'Intended fix: update the exported route API contract in src/routes/app.ts and refresh review evidence.',
                'Affected files/contracts: src/routes/app.ts is the affected file and its public API contract changes.',
                'API/runtime/artifact/test impact: public API surface changes require code review before API review.',
                'Possible side effects: downstream route callers may rely on the previous exported contract.',
                'Required targeted checks: compile gate and review-cycle dependency assertions cover the fix.',
                'Scope or review-type changes: API review remains blocked until code review passes in this policy.',
                'Related blockers/follow-up: no separate follow-up is needed for this same blocker fix.'
            ].join(' '),
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /ReviewExecutionPolicy: code_first_optional/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'api']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-api-review-context.json`)),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle keeps legacy compatibility when review_execution_policy is still omitted', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-legacy-compat';
        seedRemediationRepoBase(repoRoot);
        writeTestCompileFixture(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config'), { recursive: true });
        fs.writeFileSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config', 'workflow-config.json'),
            JSON.stringify({
                compile_gate: {
                    command: TEST_COMPILE_GATE_COMMAND
                },
                full_suite_validation: {
                    enabled: false,
                    command: 'npm test',
                    timeout_ms: 600000,
                    green_summary_max_lines: 5,
                    red_failure_chunk_lines: 50,
                    out_of_scope_failure_policy: 'AUDIT_AND_BLOCK'
                }
            }, null, 2) + '\n',
            'utf8'
        );
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'routes', 'app.ts'), 'export function handleAppRoute() { return "ok"; }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-legacy-compat');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with legacy compatibility while review_execution_policy is still omitted',
            plannedChangedFiles: [
                'commands-restart-review-cycle-legacy-compat.md',
                'src/routes/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with legacy compatibility while review_execution_policy is still omitted',
            ['src/routes/app.ts', 'tests/app.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /ReviewExecutionPolicy: legacy_test_downstream/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-api-review-context.json`)),
            false
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle defers code, API, and test preparation until trust-boundary analysis under parallel_all policy', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-parallel-all';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'parallel_all');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'routes', 'app.ts'), 'export function handleAppRoute() { return "ok"; }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-parallel-all');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with all required reviews independent under parallel_all',
            plannedChangedFiles: [
                'commands-restart-review-cycle-parallel-all.md',
                'src/routes/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with all required reviews independent under parallel_all',
            ['src/routes/app.ts', 'tests/app.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /ReviewExecutionPolicy: parallel_all/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-api-review-context.json`)),
            false
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            true
        );
        const timelineEvents = readTaskTimelineEvents(repoRoot, taskId);
        const reviewPhaseEvents = timelineEvents.filter((event) => event.event_type === 'REVIEW_PHASE_STARTED');
        const selectedEvents = timelineEvents.filter((event) => event.event_type === 'SKILL_SELECTED');
        const referenceEvents = timelineEvents.filter((event) => event.event_type === 'SKILL_REFERENCE_LOADED');
        assert.deepEqual([...new Set(reviewPhaseEvents.map(event => String((event.details as Record<string, unknown>).review_type)))].sort(),
            ['code', 'refactor', 'security', 'test']);
        assert.equal(timelineEvents.some(event => event.event_type === 'REVIEW_CYCLE_VALIDATION_PENDING'), false);
        const restartIndex = timelineEvents.findIndex(event => event.event_type === 'REVIEW_CYCLE_RESTARTED');
        const executionIndex = timelineEvents.findIndex((event, index) => index > restartIndex && event.event_type === 'INTERMEDIATE_COMMAND_RUN');
        const firstReviewIndex = timelineEvents.findIndex(event => event.event_type === 'REVIEW_PHASE_STARTED');
        assert.ok(restartIndex >= 0 && executionIndex > restartIndex);
        assert.ok(firstReviewIndex > executionIndex);
        assert.ok(selectedEvents.every(event => timelineEvents.indexOf(event) > executionIndex));
        assert.ok(referenceEvents.filter(event => (
            String((event.details as Record<string, unknown>).trigger_reason) === 'review_context_artifact'
        )).every(event => timelineEvents.indexOf(event) > executionIndex));
        assert.ok(reviewPhaseEvents.every(event => {
            const index = timelineEvents.indexOf(event);
            return index > executionIndex && index > restartIndex;
        }));

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle defers performance review preparation until trust-boundary analysis under parallel_all', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-parallel-all-performance';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'parallel_all');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(
            path.join(repoRoot, 'src', 'routes', 'heavy.ts'),
            Array.from({ length: 160 }, (_, index) => `export const route_${index} = ${index};`).join('\n') + '\n',
            'utf8'
        );
        fs.writeFileSync(path.join(repoRoot, 'tests', 'heavy.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-parallel-all-performance');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with performance required under parallel_all',
            plannedChangedFiles: [
                'commands-restart-review-cycle-parallel-all-performance.md',
                'src/routes/heavy.ts',
                'tests/heavy.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with performance required under parallel_all',
            ['src/routes/heavy.ts', 'tests/heavy.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /ReviewExecutionPolicy: parallel_all/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'performance', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-performance-review-context.json`)),
            true
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle keeps test downstream of code while leaving API independent under test_after_code policy', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-test-after-code';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'test_after_code');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'routes', 'app.ts'), 'export function handleAppRoute() { return "ok"; }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-test-after-code');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with test blocked only behind code under test_after_code',
            plannedChangedFiles: [
                'commands-restart-review-cycle-test-after-code.md',
                'src/routes/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with test blocked only behind code under test_after_code',
            ['src/routes/app.ts', 'tests/app.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /ReviewExecutionPolicy: test_after_code/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-api-review-context.json`)),
            false
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle serializes downstream review preparation under strict_sequential policy', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-strict-sequential';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'strict_sequential');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'routes'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'routes', 'app.ts'), 'export function handleAppRoute() { return "ok"; }\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-strict-sequential');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle with downstream reviews serialized under strict_sequential',
            plannedChangedFiles: [
                'commands-restart-review-cycle-strict-sequential.md',
                'src/routes/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle with downstream reviews serialized under strict_sequential',
            ['src/routes/app.ts', 'tests/app.test.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assert.match(output, /ReviewExecutionPolicy: strict_sequential/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)),
            true
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-api-review-context.json`)),
            false
        );
        assert.equal(
            fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-test-review-context.json`)),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle persists recovery before a stale mandatory trust-boundary checklist is refreshed', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-969-restart-review-cycle-trust-prerequisite';
        const taskSummary = 'Require trust-boundary analysis for reviewer security controls';
        seedRemediationRepoBase(repoRoot);
        writeWorkflowConfig(repoRoot, 'strict_sequential');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.mkdirSync(path.join(repoRoot, 'src', 'gates'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'src', 'gates', 'review-control.ts'), 'export const reviewControl = true;\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-review-cycle-trust-prerequisite'
        );

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary,
            plannedChangedFiles: [
                'commands-restart-review-cycle-trust-prerequisite.md',
                'src/gates/review-control.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            taskSummary,
            ['src/gates/review-control.ts']
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCyclePreparationCommand({
            repoRoot, taskId, preflightPath, commandsPath, outputFiltersPath, emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/u);
        assert.doesNotMatch(output, /REVIEW_CYCLE_RECOVERY_PENDING/u);
        const restartPath = path.join(getReviewsRoot(repoRoot), `${taskId}-review-cycle-restart.json`);
        assert.equal(fs.existsSync(restartPath), true);
        const beforeValidation = fs.readFileSync(restartPath);
        const nextStep = resolveNextStep({ taskId, repoRoot });
        assert.notEqual(nextStep.next_gate, 'restart-coherent-cycle', nextStep.reason);
        assert.notEqual(nextStep.next_gate, 'restart-review-cycle', nextStep.reason);

        await observeCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        const prepared = await runBuildReviewContextCommand({ repoRoot, reviewType: 'code', depth: '2', preflightPath });
        assert.equal(prepared.reviewType, 'code');
        assert.deepEqual(fs.readFileSync(restartPath), beforeValidation);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restarts the latest coherent cycle with a custom task-mode artifact path', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903a-restart-coherent-cycle-custom-task-mode';
        const customTaskModePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'custom-artifacts',
            `${taskId}-task-mode.json`
        );
        fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), '# AGENTS\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'VERSION'), '0.0.0-test\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, '.agents', 'workflows'), { recursive: true });
        fs.mkdirSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, '.agents', 'workflows', 'start-task.md'), '# start-task\n', 'utf8');
        fs.writeFileSync(path.join(repoRoot, 'garda-agent-orchestrator', 'bin', 'garda.js'), '#!/usr/bin/env node\nconsole.log("0.0.0-test");\n', 'utf8');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 2;\nconsole.log(a + b);\nconsole.log(\'done\');\n', 'utf8');
        const commandsPath = path.join(repoRoot, 'commands-restart-coherent-cycle-custom-task-mode.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            artifactPath: customTaskModePath,
            taskSummary: 'Restart the latest coherent cycle with a custom task-mode artifact path'
        });
        loadTaskEntryRulePack(repoRoot, taskId, customTaskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the latest coherent cycle with a custom task-mode artifact path',
            ['src/app.ts'],
            `${taskId}-preflight.json`,
            customTaskModePath
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', customTaskModePath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath: customTaskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartCoherentCycleCommand({
            repoRoot,
            taskId,
            taskModePath: customTaskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const output = restartResult.outputLines.join('\n');
        assert.match(output, /COHERENT_CYCLE_RESTARTED/);
        assert.match(
            output,
            new RegExp(escapeRegExp(customTaskModePath.replace(/\\/g, '/')))
        );
        assert.match(output, /PreflightSummary: mode=/);
        assert.match(output, /scope_category=/);
        assert.match(output, /changed_files=1/);
        assert.match(output, /required_reviews=/);
        assert.match(output, /\(full detail: see PreflightPath\)/);
        assert.doesNotMatch(output, /PreflightSummary: \{/);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle refreshes the current diff with a custom task-mode artifact path', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        markAsSourceCheckout(repoRoot);
        const taskId = 'T-903b-restart-review-cycle-custom-task-mode';
        const customTaskModePath = path.join(repoRoot, 'custom-artifacts', `${taskId}-task-mode.json`);
        seedRemediationRepoBase(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 3;\nconsole.log(a + b);\n', 'utf8');
        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-custom-task-mode');

        runEnterTaskMode({
            repoRoot,
            taskId,
            artifactPath: customTaskModePath,
            taskSummary: 'Restart the review cycle with a custom task-mode artifact path',
            provider: 'Codex',
            plannedChangedFiles: [
                'commands-restart-review-cycle-custom-task-mode.md',
                'garda-agent-orchestrator/live/config/review-capabilities.json',
                'src/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId, customTaskModePath);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the review cycle with a custom task-mode artifact path',
            ['src/app.ts', 'tests/app.test.ts'],
            `${taskId}-preflight.json`,
            customTaskModePath
        );
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath, true, '', customTaskModePath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            taskModePath: customTaskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            taskModePath: customTaskModePath,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));
        const output = restartResult.outputLines.join('\n');
        assert.match(output, /REVIEW_CYCLE_RESTARTED/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);
        assert.match(output, /PreparedReviewTypes: none/);
        assert.match(output, /LaunchRequiredReviewTypes: none/u);
        assert.match(output, /PreflightSummary: mode=/);
        assert.match(output, /scope_category=/);
        assert.match(output, /changed_files=2/);
        assert.match(output, /required_reviews=code, refactor, security, test/);
        assert.match(output, /\(full detail: see PreflightPath\)/);
        assert.doesNotMatch(output, /PreflightSummary: \{/);
        const events = readTaskTimelineEvents(repoRoot, taskId);
        const restartEvent = [...events].reverse().find((event) => event.event_type === 'REVIEW_CYCLE_RESTARTED') as Record<string, unknown> | undefined;
        assert.ok(restartEvent, 'review-cycle restart must persist a task event after compile pass');
        const restartDetails = restartEvent.details as Record<string, unknown>;
        const restartArtifactPath = path.join(getReviewsRoot(repoRoot), `${taskId}-review-cycle-restart.json`);
        const compileEvidencePath = path.join(getReviewsRoot(repoRoot), `${taskId}-compile-gate.json`);
        const remediationArtifactPath = path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`);
        assert.match(output, new RegExp(`DetailsPath: ${escapeRegExp(normalizePath(restartArtifactPath))}`, 'u'));
        assert.equal(restartDetails.restart_event_schema_version, 1);
        assert.equal(restartDetails.task_id, taskId);
        assert.equal(restartDetails.event_type, 'REVIEW_CYCLE_RESTARTED');
        assert.equal(restartDetails.task_mode_sha256, fileSha256(customTaskModePath));
        assert.equal(restartDetails.preflight_sha256, fileSha256(preflightPath));
        assert.equal(restartDetails.compile_evidence_sha256, fileSha256(compileEvidencePath));
        assert.equal(restartDetails.restart_artifact_sha256, fileSha256(restartArtifactPath));
        assert.equal(restartDetails.remediation_artifact_sha256, fileSha256(remediationArtifactPath));
        assert.deepEqual(restartDetails.prepared_review_types, []);
        assert.deepEqual(restartDetails.launch_required_review_types, []);
        assert.deepEqual(restartDetails.pending_review_types, ['code', 'security', 'refactor', 'test']);
        // code_first_optional: only code is in the first launch batch; security and refactor wait for its PASS.
        assert.equal(fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`)), true,
            'code must be prepared by the native post-validation fixture step');
        for (const lane of ['security', 'refactor']) {
            assert.equal(fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-${lane}-review-context.json`)), false,
                `${lane} must wait for the code review before it is prepared`);
        }
        assert.equal(fs.existsSync(restartArtifactPath), true);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle escalates to restart-coherent-cycle after a prior review gate closed the latest cycle', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        markAsSourceCheckout(repoRoot);
        const taskId = 'T-903b-restart-review-cycle-after-review-gate';
        seedRemediationRepoBase(repoRoot);
        writeCurrentReviewCycleValidationSource(repoRoot);
        markAsSourceCheckout(repoRoot);
        writeProtectedControlPlaneManifest(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        writeReviewCapabilitiesConfig(repoRoot);
        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 4;\nconsole.log(a + b);\n', 'utf8');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-after-review-gate');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart the review cycle after a prior review gate already closed the last cycle',
            plannedChangedFiles: [
                'commands-restart-review-cycle-after-review-gate.md',
                'garda-agent-orchestrator/live/config/review-capabilities.json',
                'src/app.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart the review cycle after a prior review gate already closed the last cycle',
            ['src/app.ts']
        );
        await prepareCurrentReviewCycleValidation(repoRoot, taskId, preflightPath);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));


        const codeReviewContextPath = path.join(getReviewsRoot(repoRoot), `${taskId}-code-review-context.json`);
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'code',
            'REVIEW PASSED',
            preflightPath,
            codeReviewContextPath,
            'agent:code-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'security',
            'SECURITY REVIEW PASSED',
            preflightPath,
            path.join(getReviewsRoot(repoRoot), `${taskId}-security-review-context.json`),
            'agent:security-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );
        seedReusableReviewEvidence(
            repoRoot,
            taskId,
            'refactor',
            'REFACTOR REVIEW PASSED',
            preflightPath,
            path.join(getReviewsRoot(repoRoot), `${taskId}-refactor-review-context.json`),
            'agent:refactor-reviewer',
            { caseResolutions: buildCurrentReviewCycleCaseResolutions(repoRoot, taskId) }
        );

        const reviewGateResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            securityReviewVerdict: 'SECURITY REVIEW PASSED',
            refactorReviewVerdict: 'REFACTOR REVIEW PASSED',
            reviewAuthorshipAttestationJson: '{"code":true,"security":true,"refactor":true}',
            emitMetrics: false
        });
        assert.equal(reviewGateResult.exitCode, 0, reviewGateResult.outputLines.join('\n'));

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, EXIT_GATE_FAILURE, restartResult.outputLines.join('\n'));
        assert.match(restartResult.outputLines.join('\n'), /REVIEW_CYCLE_RESTART_FAILED/);
        assert.match(restartResult.outputLines.join('\n'), /REVIEW_GATE_PASSED/);
        assert.match(restartResult.outputLines.join('\n'), /restart-coherent-cycle/);

        const events = readTaskTimelineEvents(repoRoot, taskId);
        const handshakeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const shellSmokeIndexes = events.reduce<number[]>((indexes, event, index) => {
            if (event.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED') {
                indexes.push(index);
            }
            return indexes;
        }, []);
        const reviewGateIndex = findLastTimelineEventIndex(events, (event) => event.event_type === 'REVIEW_GATE_PASSED');
        const lastHandshakeIndex = handshakeIndexes.at(-1) ?? -1;
        const lastShellSmokeIndex = shellSmokeIndexes.at(-1) ?? -1;
        assert.equal(handshakeIndexes.length, 1);
        assert.equal(shellSmokeIndexes.length, 1);
        assert.ok(reviewGateIndex >= 0);
        assert.ok(reviewGateIndex > lastShellSmokeIndex);
        assert.ok(lastShellSmokeIndex > lastHandshakeIndex);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle defaults to the current workspace diff instead of silently reusing the old explicit preflight scope', { concurrency: false }, async (t) => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-current-diff';
        seedRemediationRepoBase(repoRoot);
        writeReviewCapabilitiesConfig(repoRoot);
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(repoRoot, 'restart-review-cycle-current-diff');
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restart review cycle from the latest workspace diff after a failed review',
            plannedChangedFiles: [
                'src/app.ts',
                'tests/app.test.ts'
            ]
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 2;\nconst b = 3;\nconsole.log(a + b);\n', 'utf8');

        const preflightPath = runExplicitPreflight(
            repoRoot,
            taskId,
            'Restart review cycle from the latest workspace diff after a failed review',
            ['src/app.ts']
        );
        const originalReviews = JSON.parse(fs.readFileSync(preflightPath, 'utf8')).required_reviews;
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        const compileResult = await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(compileResult.exitCode, 0, compileResult.outputLines.join('\n'));

        fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'it("works", () => {});\n', 'utf8');

        const missingImpactResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(missingImpactResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(missingImpactResult.outputLines.join('\n'), /requires main-agent remediation impact analysis/);
        const blockedImpactArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(blockedImpactArtifact.status, 'BLOCKED');
        assert.equal(blockedImpactArtifact.reason, 'missing_or_incomplete_remediation_impact_analysis');
        assert.equal((blockedImpactArtifact.impact_analysis as Record<string, unknown>).status, 'BLOCKED');
        assert.equal(
            (blockedImpactArtifact.remediation_fix_classification as Record<string, unknown>).category,
            'unknown'
        );
        assert.equal(
            (blockedImpactArtifact.remediation_fix_classification as Record<string, unknown>).scope_category,
            'test_only_expansion'
        );
        assert.deepEqual(
            (blockedImpactArtifact.remediation_fix_classification as Record<string, unknown>).invalidated_review_types,
            []
        );

        const boilerplateImpactResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysis: [
                'Reviewer finding: reviewer finding.',
                'Intended fix: intended fix.',
                'Affected files/contracts: affected files and contracts.',
                'API/runtime/artifact/test impact: api runtime artifact test impact.',
                'Possible side effects: none.',
                'Required targeted checks: required targeted checks.',
                'Scope or review impact: scope or review impact.',
                'Related blockers/follow-up: related blocker or follow-up decision.'
            ].join('; '),
            emitMetrics: false
        });
        assert.equal(boilerplateImpactResult.exitCode, EXIT_GATE_FAILURE);
        const boilerplateOutput = boilerplateImpactResult.outputLines.join('\n');
        assert.match(boilerplateOutput, /analysis topic 'possible side effects' needs task-specific detail.*"none, because <task-specific explanation>"/u);

        const validImpactAnalysis = buildDefaultRemediationImpactAnalysis(
            ['src/app.ts', 'tests/app.test.ts'],
            preflightPath
        );
        const outsideImpactPath = path.join(os.tmpdir(), `${taskId}-outside-impact-analysis.md`);
        fs.writeFileSync(outsideImpactPath, validImpactAnalysis, 'utf8');
        const outsideImpactResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysisPath: outsideImpactPath,
            emitMetrics: false
        });
        assert.equal(outsideImpactResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(outsideImpactResult.outputLines.join('\n'), /must stay inside the repository root/);
        fs.rmSync(outsideImpactPath, { force: true });

        const outsideLargeImpactPath = path.join(os.tmpdir(), `${taskId}-outside-large-impact-analysis.md`);
        fs.writeFileSync(outsideLargeImpactPath, `${validImpactAnalysis}\n${'x'.repeat(70 * 1024)}`, 'utf8');
        const outsideLargeImpactResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysisPath: outsideLargeImpactPath,
            emitMetrics: false
        });
        assert.equal(outsideLargeImpactResult.exitCode, EXIT_GATE_FAILURE);
        const outsideLargeOutput = outsideLargeImpactResult.outputLines.join('\n');
        assert.match(outsideLargeOutput, /must stay inside the repository root/);
        assert.doesNotMatch(outsideLargeOutput, /must be <= 65536 bytes/);
        fs.rmSync(outsideLargeImpactPath, { force: true });

        const outsideSymlinkTarget = path.join(os.tmpdir(), `${taskId}-outside-symlink-impact-analysis.md`);
        const symlinkImpactPath = path.join(repoRoot, 'symlink-impact-analysis.md');
        await t.test('restart-review-cycle rejects repo-local symlinked impact analysis paths outside repo', async (symlinkTest) => {
            try {
                fs.writeFileSync(outsideSymlinkTarget, validImpactAnalysis, 'utf8');
                fs.symlinkSync(outsideSymlinkTarget, symlinkImpactPath, 'file');
                const symlinkImpactResult = await runRestartReviewCycleCommandRaw({
                    repoRoot,
                    taskId,
                    preflightPath,
                    commandsPath,
                    outputFiltersPath,
                    impactAnalysisPath: 'symlink-impact-analysis.md',
                    emitMetrics: false
                });
                assert.equal(symlinkImpactResult.exitCode, EXIT_GATE_FAILURE);
                assert.match(symlinkImpactResult.outputLines.join('\n'), /must stay inside the repository root/);
            } catch (error: unknown) {
                const code = (error as { code?: string }).code;
                if (code !== 'EPERM' && code !== 'EACCES') {
                    throw error;
                }
                symlinkTest.skip('file symlink creation is not permitted in this environment');
            } finally {
                fs.rmSync(symlinkImpactPath, { force: true });
                fs.rmSync(outsideSymlinkTarget, { force: true });
            }
        });

        const largeImpactPath = path.join(repoRoot, 'large-impact-analysis.md');
        fs.writeFileSync(largeImpactPath, `${validImpactAnalysis}\n${'x'.repeat(70 * 1024)}`, 'utf8');
        const largeImpactResult = await runRestartReviewCycleCommandRaw({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysisPath: 'large-impact-analysis.md',
            emitMetrics: false
        });
        assert.equal(largeImpactResult.exitCode, EXIT_GATE_FAILURE);
        assert.match(largeImpactResult.outputLines.join('\n'), /must be <= 65536 bytes/);
        fs.rmSync(largeImpactPath, { force: true });

        const restartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(restartResult.exitCode, 0, restartResult.outputLines.join('\n'));

        const output = restartResult.outputLines.join('\n');
        assert.match(output, /DetectionSource: git_auto_current_workspace/);
        assert.match(output, /ReviewRemediationCycleArtifact:/);
        assert.match(output, /RemediationFixClassification: test_coverage_only; invalidated_review_types=code, security, refactor, test; preserved_review_types=none/);
        assert.match(output, /ScopeBoundary: OK; previous=1; current=2; expanded_non_test=none/);
        assert.match(output, /RefreshPoints: preflight=refreshed; post_preflight_rule_pack=reloaded; compile=rerun/);
        const loads = readTaskTimelineEvents(repoRoot, taskId).filter(event => event.event_type === 'RULE_PACK_LOADED');
        assert.deepEqual(loads.map(event => (event.details as Record<string, unknown>).stage),
            ['TASK_ENTRY', 'POST_PREFLIGHT', 'POST_PREFLIGHT'], 'Changed review decisions require a fresh POST_PREFLIGHT.');
        assert.match(output, /ReuseBoundaries: non_test_changes_must_stay_within_previous_preflight_scope/);
        assertDeferredReviewValidation(restartResult, ['code', 'security', 'refactor', 'test']);

        const refreshedPreflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(refreshedPreflight.changed_files, ['src/app.ts', 'tests/app.test.ts']);
        assert.notDeepEqual(refreshedPreflight.required_reviews, originalReviews);
        assert.equal((refreshedPreflight.required_reviews as Record<string, boolean>).test, true);
        const remediationArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(remediationArtifact.status, 'PASSED');
        assert.equal((remediationArtifact.impact_analysis as Record<string, unknown>).status, 'RECORDED');
        assert.equal((remediationArtifact.impact_analysis as Record<string, unknown>).source, 'inline');
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).category,
            'test_coverage_only'
        );
        assert.equal(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).scope_category,
            'test_only_expansion'
        );
        assert.deepEqual(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).invalidated_review_types,
            ['test']
        );
        assert.deepEqual(
            (remediationArtifact.remediation_fix_classification as Record<string, unknown>).preserved_review_types,
            ['code', 'security', 'refactor']
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).allowed_test_only_expansion_files,
            ['tests/app.test.ts']
        );
        assert.deepEqual(
            (remediationArtifact.remediation_scope as Record<string, unknown>).expanded_non_test_files,
            []
        );

        fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'const a = 3;\nconst b = 4;\nconsole.log(a + b);\n', 'utf8');
        const fileImpactAnalysisPath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'impact-analysis.md');
        fs.writeFileSync(fileImpactAnalysisPath, validImpactAnalysis, 'utf8');
        const fileImpactRestartResult = await runRestartReviewCycleCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            impactAnalysisPath: 'garda-agent-orchestrator/runtime/impact-analysis.md',
            emitMetrics: false
        });
        assert.equal(fileImpactRestartResult.exitCode, 0, fileImpactRestartResult.outputLines.join('\n'));
        const fileImpactArtifact = JSON.parse(fs.readFileSync(
            path.join(getReviewsRoot(repoRoot), `${taskId}-review-remediation-cycle.json`),
            'utf8'
        )) as Record<string, unknown>;
        assert.equal(fileImpactArtifact.status, 'PASSED');
        assert.equal((fileImpactArtifact.impact_analysis as Record<string, unknown>).status, 'RECORDED');
        assert.equal((fileImpactArtifact.impact_analysis as Record<string, unknown>).source, 'file');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    it('restart-review-cycle rejects out-of-repo preflight artifacts before remediation replay', { concurrency: false }, async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903b-restart-review-cycle-external-preflight';
        seedRemediationRepoBase(repoRoot);
        initializeGitRepo(repoRoot);
        seedTaskQueue(repoRoot, taskId);
        seedInitAnswers(repoRoot, 'Codex');
        const { commandsPath, outputFiltersPath } = writeSimpleCompileCommandsFile(
            repoRoot,
            'restart-review-cycle-external-preflight'
        );
        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Reject review-cycle restart from an external preflight artifact',
            plannedChangedFiles: ['src/app.ts']
        });

        const outsideReviewsRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${taskId}-outside-reviews-`));
        const outsidePreflightPath = path.join(outsideReviewsRoot, `${taskId}-preflight.json`);
        fs.writeFileSync(outsidePreflightPath, JSON.stringify({
            task_id: taskId,
            changed_files: ['src/app.ts'],
            required_reviews: { code: true, security: true }
        }, null, 2), 'utf8');

        try {
            await assert.rejects(
                () => runRestartReviewCycleCommand({
                    repoRoot,
                    taskId,
                    preflightPath: outsidePreflightPath,
                    commandsPath,
                    outputFiltersPath,
                    emitMetrics: false
                }),
                /PreflightPath must resolve inside repo root without symlink or junction escape/
            );
        } finally {
            fs.rmSync(outsideReviewsRoot, { recursive: true, force: true });
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});
