import { seedCompletedAgentInitialization } from '../../cli/commands/gate-test-repo-bootstrap';
import { SAFE_EXIT_LABEL } from '../../../../src/gates/next-step/next-step-progress-invariant';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { runFullSuiteValidationWithSelection as runFullSuiteValidationCommand } from '../../task-test-selection-fixtures';
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
    emitMandatoryPreflightFailedEvent,
    emitMandatoryPreflightStartedEvent
} from '../../../../src/gate-runtime/lifecycle-events';

// Executes native next-step effect plans before returning the actual routing decision.
import { resolveNextStep } from './next-step-test-support';
import {
    runRestartCoherentCycleCommand,
    runRecordStrictDecompositionDecisionCommand,
    runBuildReviewContextCommand,
    runCompileGateCommand,
    runLoadRulePackCommand
} from '../../../../src/cli/commands/gates';
import { runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { buildFullSuiteValidationEvidence, getReviewContextFullSuiteValidationViolations } from '../../../../src/gates/review-context/review-context-validation-evidence';
import { buildRetainedRedGreenCommands, buildTestFirstExpectedFailureRoute, readRecordedCaseInvocation, readRetainedRedInvocations } from '../../../../src/gates/next-step/next-step-test-first-routing';
import { readCoherentRedCheckpoint, readCoherentRedCompletionReadiness } from '../../../../src/cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import { quoteCommandValue } from '../../../../src/gates/next-step/next-step-command-formatters';
import { splitCommandLine } from '../../../../src/core/command-line';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { ProjectValidationAuthorityError } from '../../../../src/core/project-validation-errors';
import { readProjectValidationAuthority } from '../../../../src/core/project-validation-authority';
import { requiredExpectedRedFiles } from '../../../../src/gates/test-first/expected-red-scope';
import { readExpectedRedPreparation, readExpectedRedVerdict, readExpectedRedReviewObligations } from '../../../../src/gates/test-first/expected-red-evidence';

/** The recorded RED bindings of the one TDD verdict, before or after GREEN; null when no RED is retained. */
function readRedEvidence(options: Parameters<typeof readExpectedRedVerdict>[0]) {
    const verdict = readExpectedRedVerdict(options);
    return verdict.state === 'needs-green' || verdict.state === 'complete'
        ? { obligations: verdict.obligations.filter(item => item.case_execution?.expected_failure) } : null;
}
import { readReviewPolicyAdoption } from '../../../../src/gates/required-reviews/required-reviews-check-contracts';
import { readImmutableValidationEventSnapshot } from '../../../../src/gates/project-validation/attempt-evidence';
import { withNextStepMeasurement, type NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { resolveAuthoritativeReviewValidationObligations } from '../../../../src/gates/review-context/review-context-coverage';
import { getNativeCaseResolutionViolations } from '../../../../src/gates/review/native-case-semantics';
import { validationDigest } from '../../../../src/core/project-validation-identity';
import { fileSha256 } from '../../../../src/gates/shared/helpers';
import { buildRecordedTaskCommand, resolveValidationDecisionRoute } from '../../../../src/gates/next-step/next-step-validation-routes';
import {
    getChangedTestPathsTargetedByCommandTokens,
    isFocusedIntermediateCommand
} from '../../../../src/gates/shared/focused-intermediate-command-grammar';
import { appendParentFollowUpNote } from '../../../../src/gates/review/review-follow-up-queue-rows';
import { buildDefaultWorkflowConfig } from '../../../../src/core/workflow-config';
import { loadFullSuiteValidationConfig } from '../../../../src/core/full-suite-validation-config';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { runClassifyChangeCommand } from '../../../../src/cli/commands/gates';
import { executeValidationRecipe } from '../../../../src/gates/project-validation/execution';
import { evaluateValidationAttempt } from '../../../../src/gates/project-validation/result-evaluation';
import { readValidationResult } from '../../../../src/gates/project-validation/evidence';
import { buildQualityChecklistAnswersTemplate } from '../../../../src/gates/quality-checklist';
import { runQualityChecklistCommand } from '../../../../src/cli/commands/gate-flows/quality-checklist/quality-checklist-flow';
import { resolveValidationSemanticReviewLanes, type EffectiveReviewSnapshot } from '../../../../src/policy/effective-review-snapshot';
import { getValidationTerminalViolations } from '../../../../src/gates/review/validation-terminal';
import { initializeGitRepo, loadTaskEntryRulePack, runEnterTaskMode, runHandshakeForTask,
    runShellSmokeForTask, createTempRepo as createRecipeTempRepo, seedInitAnswers as seedRecipeInit,
    seedTaskQueue as seedRecipeTask } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';
import {
    createTempRepo,
    getOrchestratorRoot,
    runCliWithCapturedOutput,
    readTaskTimelineEvents,
    seedInitAnswers,
    seedTaskQueue
} from '../../cli/commands/gate-test-helpers';

const TASK_ID = 'T-TEST-FIRST';
const TEST_PATH = 'tests/node/gates/expected-red.test.ts';
const READINESS_FIXTURE_PATH = 'garda-agent-orchestrator/runtime/tmp/readiness.fixture';
const FORCED_RED_PATH = 'garda-agent-orchestrator/runtime/tmp/forced-red';
let tempRoots: string[] = [];

interface Fixture {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    preflightPath: string;
    preflight: Record<string, unknown>;
    taskEntry: {
        taskId: string;
        status: string;
        area: string;
        title: string;
        profile: string;
        notes: string;
    };
}

function buildFixture(options: {
    declared?: boolean;
    scopeCategory?: string;
    changedFiles?: string[];
} = {}): Fixture {
    const repoRoot = createTempRepo();
    tempRoots.push(repoRoot);
    seedTaskQueue(repoRoot, TASK_ID);
    seedInitAnswers(repoRoot);
    const declared = options.declared !== false;
    const notes = declared ? 'Test-first: expected-red.' : 'Ordinary test-only task.';
    const taskPath = path.join(repoRoot, 'TASK.md');
    fs.writeFileSync(
        taskPath,
        fs.readFileSync(taskPath, 'utf8').replace('| fixture |', `| ${notes} |`),
        'utf8'
    );
    const testPath = path.join(repoRoot, TEST_PATH);
    const wrapperPath = path.join(repoRoot, 'scripts', 'node-foundation', 'build-scripts.cjs');
    fs.mkdirSync(path.dirname(testPath), { recursive: true });
    fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
    fs.writeFileSync(testPath, 'export {};\n', 'utf8');
    fs.writeFileSync(wrapperPath, 'process.exitCode = 1;\n', 'utf8');
    const reviewsRoot = path.join(getOrchestratorRoot(repoRoot), 'runtime', 'reviews');
    const eventsRoot = path.join(getOrchestratorRoot(repoRoot), 'runtime', 'task-events');
    const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
    const preflight: Record<string, unknown> = {
        task_id: TASK_ID,
        scope_category: options.scopeCategory || 'test-only',
        changed_files: options.changedFiles || [TEST_PATH],
        metrics: {
            scope_content_sha256: 'a'.repeat(64)
        }
    };
    fs.mkdirSync(reviewsRoot, { recursive: true });
    fs.mkdirSync(eventsRoot, { recursive: true });
    fs.writeFileSync(preflightPath, `${JSON.stringify(preflight, null, 2)}\n`, 'utf8');
    return {
        repoRoot,
        reviewsRoot,
        eventsRoot,
        preflightPath,
        preflight,
        taskEntry: {
            taskId: TASK_ID,
            status: 'IN_PROGRESS',
            area: 'workflow/test-first',
            title: 'Add behavior test-first',
            profile: 'balanced',
            notes
        }
    };
}

function resolveRoute(fixture: Fixture) {
    return buildTestFirstExpectedFailureRoute({
        ...fixture,
        taskId: TASK_ID,
        preflightCommandPath: `garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json`,
        cliPrefix: 'node bin/garda.js',
        workspaceReady: true,
        currentChangedFiles: fixture.preflight.changed_files as string[]
    });
}

/** Runs a navigator-printed `gate ...` command exactly as printed, from the fixture root. */
async function runPrintedGate(repoRoot: string, printed: string): Promise<void> {
    const argv = splitCommandLine(printed);
    const cwd = process.cwd();
    try {
        process.chdir(repoRoot);
        const output: string[] = [];
        const write = process.stdout.write;
        process.stdout.write = ((chunk: string | Uint8Array) => { output.push(String(chunk)); return true; }) as typeof process.stdout.write;
        const exitCode = process.exitCode;
        try { process.exitCode = 0; await handleGate(argv.slice(argv.indexOf('gate') + 1)); assert.equal(process.exitCode, 0, output.join('')); }
        finally { process.stdout.write = write; process.exitCode = exitCode; }
    } finally { process.chdir(cwd); }
}

/** Case validation binds the test lane; code is only the fallback without mandatory test review. */
function semanticValidationLane(fixture: Fixture): string {
    const preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as Record<string, unknown>;
    return resolveValidationSemanticReviewLanes(preflight.effective_review_snapshot as EffectiveReviewSnapshot)[0];
}

/** The validation obligations the semantic lane's review context must project for the current preflight. */
function semanticValidationObligations(fixture: Fixture) {
    const preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8')) as Record<string, unknown>;
    return resolveAuthoritativeReviewValidationObligations({ ...fixture, preflight,
        reviewType: semanticValidationLane(fixture) });
}

function buildRecipeFixture(mode = 'failed', testPath = 'specifications/case', options: {
    unrecognizedPath?: boolean;
    withRecipe?: boolean; fixtureReadiness?: boolean; nestedReport?: boolean;
    mixedOutput?: boolean; opaqueAssertion?: boolean; symbolic?: boolean; reviewSuite?: boolean; productionReadiness?: boolean; opaqueRecipe?: boolean;
    navigation?: boolean; productionOperand?: boolean; maxAttempts?: number; withChangelog?: boolean; extraTestPath?: string;
    plannedChangedFiles?: string[];
    /** Untracks the whole bundle as installs do, so an operator workflow-config change is no workspace change. */
    untrackedBundle?: boolean;
} = {}): Fixture {
    const { withRecipe = true, fixtureReadiness = false, nestedReport = false } = options;
    const repoRoot = createRecipeTempRepo(); tempRoots.push(repoRoot);
    const bundle = getOrchestratorRoot(repoRoot);
    fs.mkdirSync(path.join(bundle, 'live/config'), { recursive: true });
    const config = buildDefaultWorkflowConfig();
    if (options.navigation) {
        seedCompletedAgentInitialization(repoRoot);
        const router = path.join(repoRoot, '.agents/workflows/start-task.md');
        fs.mkdirSync(path.dirname(router), { recursive: true });
        fs.writeFileSync(router, '# Fixture task router\nFollow next-step.\n');
        fs.mkdirSync(path.join(bundle, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(bundle, 'bin/garda.js'), 'console.log("1.4.4-fixture");');
        fs.writeFileSync(path.join(bundle, 'VERSION'), '1.4.4\n');
        config.optional_quality_checks.enabled = false;
        // Pin a real syntax-check runner before task entry; Node 22.13 cannot check .ts directly.
        const compileScript = path.join(repoRoot, 'scripts/check-fixture-syntax.cjs');
        fs.mkdirSync(path.dirname(compileScript), { recursive: true });
        fs.writeFileSync(compileScript,
            "const fs = require('node:fs'); const { Script } = require('node:vm');\nnew Script(fs.readFileSync('src/app.ts', 'utf8'), { filename: 'src/app.ts' });\n");
        config.compile_gate.command = `"${process.execPath}" scripts/check-fixture-syntax.cjs`;
        config.full_suite_validation.enabled = true;
        config.full_suite_validation.placement = 'after_compile_before_reviews';
        config.full_suite_validation.command = options.opaqueRecipe
            ? `"${process.execPath}" driver failed "declared case"`
            : `"${process.execPath}" opaque-checker "${testPath}"`;
        const skill = path.join(bundle, 'live/skills/code-review/SKILL.md');
        fs.mkdirSync(path.dirname(skill), { recursive: true });
        fs.writeFileSync(skill, '# Code review\nInspect the current change.\n');
    }
    if (options.reviewSuite) config.full_suite_validation = { ...config.full_suite_validation, enabled: true,
        placement: 'after_compile_before_reviews', command: `"${process.execPath}" opaque-checker "${testPath}"` };
    fs.writeFileSync(path.join(bundle, 'live/config/workflow-config.json'), JSON.stringify(config));
    fs.copyFileSync(path.join(process.cwd(), 'template/config/profiles.json'), path.join(bundle, 'live/config/profiles.json'));
    fs.writeFileSync(path.join(bundle, 'live/config/paths.json'), JSON.stringify({ triggers: { test: [withRecipe || options.unrecognizedPath ? '(^|/)specifications/' : `(^|/)${path.dirname(testPath).replace(/\\/g, '/')}/`] },
        ...(options.productionOperand ? { file_roles: { 'src/app.ts': 'source' } } : {}) }));
    fs.mkdirSync(path.dirname(path.join(repoRoot, testPath)), {recursive: true});
    // The explicit native RED claims use this case ID; the fixture still starts in the failing state.
    fs.writeFileSync(path.join(repoRoot, testPath), 'declared test case source readiness');
    if (options.extraTestPath) {
        fs.mkdirSync(path.dirname(path.join(repoRoot, options.extraTestPath)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, options.extraTestPath), 'another declared test');
    }
    fs.writeFileSync(path.join(repoRoot, 'driver'), 'process.stdout.write(process.argv[2]==="opaque"?"opaque":"TAP version 13\\n"+(process.argv[2]==="failed"?"not ok":"ok")+" 1 - declared case\\n1..1\\n");process.exitCode=process.argv[2]==="failed"?7:0;');
    if (!withRecipe) {
        fs.writeFileSync(path.join(repoRoot, 'assertless-checker'), 'require("node:fs").readFileSync(process.argv[2],"utf8");process.exitCode=1;');
        fs.writeFileSync(path.join(repoRoot, 'opaque-checker'), 'const source=require("node:fs").readFileSync(process.argv.at(-1),"utf8");let failed=false;try{require("node:assert/strict").equal(source.trim(),"ready");}catch(error){failed=true;process.stderr.write(error.stack+"\\n");}process.stdout.write("TAP version 13\\n"+(failed?"not ok":"ok")+" 1 - source readiness\\n1..1\\n");process.exitCode=failed?7:0;');
        const wrapper = path.join(repoRoot, 'scripts/node-foundation/build-scripts.cjs');
        fs.mkdirSync(path.dirname(wrapper), {recursive:true});
        fs.writeFileSync(wrapper, 'require("../../opaque-checker");');
        if (fixtureReadiness) {
            // Harness readiness is runtime state; it is not another changed test source.
            fs.mkdirSync(path.dirname(path.join(repoRoot, READINESS_FIXTURE_PATH)), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, READINESS_FIXTURE_PATH), 'blocked');
            fs.writeFileSync(path.join(repoRoot, 'opaque-checker'), [
                'const fs=require("node:fs"),assert=require("node:assert/strict");',
                'fs.readFileSync(process.argv.at(-1),"utf8");',
                `const reportMode=fs.existsSync(${JSON.stringify(FORCED_RED_PATH)})?fs.readFileSync(${JSON.stringify(FORCED_RED_PATH)},"utf8"):"normal";`,
                `let failed=false;try{if(reportMode!=="skip"){assert.equal(fs.readFileSync(${JSON.stringify(READINESS_FIXTURE_PATH)},"utf8"),"ready");assert.equal(["normal","replace"].includes(reportMode),true);}}`,
                'catch(error){failed=true;process.stderr.write(error.stack+"\\n");}',
                nestedReport
                    ? 'process.stdout.write("TAP version 13\\n# Subtest: suite\\n    "+(failed?"not ok":"ok")+" 1 - "+(reportMode==="replace"?"replacement case":"source readiness")+(reportMode==="skip"?" # SKIP fixture disabled":"")+"\\n    1..1\\n"+(failed?"not ok":"ok")+" 1 - suite\\n1..1\\n");'
                    : 'process.stdout.write("TAP version 13\\n"+(failed?"not ok":"ok")+" 1 - source readiness\\n1..1\\n");',
                'process.exitCode=failed?7:0;'
            ].join('\n'));
        }
    }
    if (!withRecipe && options.opaqueAssertion) fs.writeFileSync(path.join(repoRoot, 'opaque-checker'), [
        'const fs=require("node:fs"),assert=require("node:assert/strict");',
        `const source=fs.readFileSync(${options.symbolic ? JSON.stringify(testPath) : 'process.argv.at(-1)'},"utf8");`,
        `const actual=${options.productionReadiness ? 'fs.readFileSync("src/app.ts","utf8")' : 'source.trim()'};`,
        'let failed=false;try{assert.equal(actual,"ready");}',
        'catch(error){if(error.code!=="ERR_ASSERTION")throw error;failed=true;}',
        'process.stdout.write(JSON.stringify({case:"source readiness",outcome:failed?"ASSERTION_FAILED":"PASSED",actual,expected:"ready"})+"\\n");',
        ...(options.mixedOutput ? ['console.log("running 1 test");',
            'try { JSON.parse(actual); } catch (error) { console.log("source readiness: " + error.name); }'] : []),
        'process.exitCode=failed?7:0;'
    ].join('\n'));
    if (options.productionReadiness) fs.writeFileSync(path.join(repoRoot, 'src/app.ts'), 'blocked');
    if (options.opaqueRecipe) fs.writeFileSync(path.join(repoRoot, 'driver'), [
        'const fs=require("node:fs"),assert=require("node:assert/strict");',
        `fs.readFileSync(${JSON.stringify(testPath)},"utf8");`,
        'let failed=false;try{assert.equal(fs.readFileSync("src/app.ts","utf8"),"ready");}',
        'catch(error){if(error.code!=="ERR_ASSERTION")throw error;failed=true;}',
        'process.stdout.write(JSON.stringify({case:process.argv.at(-1),outcome:failed?"ASSERTION_FAILED":"PASSED"})+"\\n");process.exitCode=failed?7:0;'
    ].join('\n'));
    fs.writeFileSync(path.join(repoRoot, 'recipes.json'), JSON.stringify({ schema_version: 1, recipes: [{ id: 'declared',
        purpose: 'test', executable: process.execPath, argv: ['driver', mode, { target: 'case' }], cwd: '.',
        inputs: [{ path: 'src/app.ts', role: 'source' }, { path: testPath, role: 'test' }, { path: 'driver', role: 'helper' }],
        targets: [{ id: 'case', source: testPath, selector: 'declared case' }], environment: {}, timeout_ms: 5000,
        max_attempts: options.maxAttempts ?? 2, max_output_bytes: 1024, max_input_bytes: 65536, required_capabilities: [], result_format: options.opaqueRecipe ? 'opaque' : 'tap' }] }));
    seedRecipeInit(repoRoot); seedRecipeTask(repoRoot, TASK_ID, 'TODO', 'default', 'Test-first: expected-red.', 'Declared recipe expected red');
    if (options.navigation) fs.writeFileSync(path.join(repoRoot, '.gitignore'),
        options.untrackedBundle ? 'TASK.md\ngarda-agent-orchestrator/\noperator/\n' :'TASK.md\ngarda-agent-orchestrator/runtime/\n');
    initializeGitRepo(repoRoot);
    if (withRecipe) handleWorkflow(['set', '--target-root', repoRoot, '--project-validation-contract', 'recipes.json', '--operator-confirmed', 'yes',
        '--operator-confirmed-at-utc', new Date().toISOString()], { name: 'garda-agent-orchestrator', version: '1.0.0' });
    runEnterTaskMode({ repoRoot, taskId: TASK_ID, entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2,
        taskSummary: 'Expected-red declared recipe', provider: 'Codex', plannedChangedFiles: options.plannedChangedFiles });
    loadTaskEntryRulePack(repoRoot, TASK_ID); runHandshakeForTask(repoRoot, TASK_ID); runShellSmokeForTask(repoRoot, TASK_ID);
    if (options.navigation) {
        const decision = runRecordStrictDecompositionDecisionCommand({ repoRoot, taskId: TASK_ID, decision: 'atomic', taskProfile: 'balanced',
            taskSummary: 'Expected-red declared recipe',
            reason: 'The source readiness contract and its assertion form one indivisible behavior.',
            scopeRisk: 'One production source and one test; code and test review remain required.',
            expectedReviewTypes: ['code', 'test'], atomicityConstraints: ['The behavior and regression must land together.'],
            estimatedChangedFiles: '4' });
        assert.equal(decision.exitCode, 0, decision.outputLines.join('\n'));
    }
    fs.appendFileSync(path.join(repoRoot, testPath), '\naffected test\n');
    if (options.extraTestPath) fs.appendFileSync(path.join(repoRoot, options.extraTestPath), '\naffected extra test\n');
    if (options.withChangelog) fs.appendFileSync(path.join(repoRoot, 'CHANGELOG.md'), '\n- Test-first behavior note.\n');
    const preflightPath = path.join(bundle, `runtime/reviews/${TASK_ID}-preflight.json`);
    runClassifyChangeCommand({ repoRoot, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
        outputPath: preflightPath, changedFiles: [testPath, ...(options.withChangelog ? ['CHANGELOG.md'] : []), ...(options.extraTestPath ? [options.extraTestPath] : [])], emitMetrics: false });
    return { repoRoot, reviewsRoot: path.join(bundle, 'runtime/reviews'), eventsRoot: path.join(bundle, 'runtime/task-events'),
        preflightPath, preflight: JSON.parse(fs.readFileSync(preflightPath, 'utf8')),
        taskEntry: { taskId: TASK_ID, status: 'IN_PROGRESS', area: 'workflow/test-first', title: 'Declared recipe expected red',
            profile: 'balanced', notes: 'Test-first: expected-red.' } };
}

afterEach(() => {
    for (const repoRoot of tempRoots.splice(0)) {
        fs.rmSync(repoRoot, { recursive: true, force: true });
    }
});

it('retains a targeted RED for a custom changed test without a named case and excludes the runner', async () => {
    const testPath = 'checks/calendar.case';
    const fixture = buildRecipeFixture('failed', testPath, {
        withRecipe: false, opaqueAssertion: true, productionReadiness: true, unrecognizedPath: true
    });
    const run = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
        command: `"${process.execPath}" opaque-checker "${testPath}"`, preflightPath: fixture.preflightPath };
    const red = await runIntermediateCommandCommand({ ...run, expectFailure: true });
    assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
    assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
    fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
    runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Fix readiness',
        outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
    fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
    assert.match(resolveRoute(fixture)!.title, /GREEN/u);
    assert.equal((await runIntermediateCommandCommand(run)).exitCode, 0);
    assert.equal(resolveRoute(fixture), null);
    const obligations = semanticValidationObligations(fixture);
    assert.deepEqual(obligations?.map(o => o.source_identity.path), [testPath, testPath]);
    fs.appendFileSync(path.join(fixture.repoRoot, testPath), 'drift');
    runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Fix readiness',
        outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
    fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
    assert.match(resolveRoute(fixture)!.title, /fresh RED/u);
});

it('keeps the first GREEN of a file-only RED over a later forged case claim, including after policy adoption', async t => {
    const testPath = 'modules/safety/checkcase.custom';
    const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true, productionReadiness: true });
    const runOptions = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
        command: `"${process.execPath}" opaque-checker "${testPath}"`, preflightPath: fixture.preflightPath };
    const red = await runIntermediateCommandCommand({ ...runOptions, expectFailure: true });
    assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
    fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
    const classify = () => runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
        outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
    const read = () => {
        const current = readImmutableValidationEventSnapshot(fixture.repoRoot, TASK_ID);
        return readExpectedRedReviewObligations({ ...fixture, taskId: TASK_ID, preflightSha256: current.preflight_sha256 });
    };
    classify();
    const implicitGreen = await runIntermediateCommandCommand(runOptions);
    assert.equal(implicitGreen.exitCode, 0, implicitGreen.outputLines.join('\n'));
    assert.equal(read().length, 2);

    const matcher = require('../../../../src/core/trust-boundary-source-evidence') as typeof import('../../../../src/core/trust-boundary-source-evidence');
    // Let the real recorder produce the authenticated proof an older release would have accepted.
    const legacyMatcher = t.mock.method(matcher, 'containsCaseIdentifier', () => true);
    try {
        const explicitGreen = await runIntermediateCommandCommand({ ...runOptions,
            selectedCases: [{ source: testPath, case_id: testPath, selector: testPath }] });
        assert.equal(explicitGreen.exitCode, 0, explicitGreen.outputLines.join('\n'));
    } finally { legacyMatcher.mock.restore(); }
    // Simple TDD contract (1.4.4): the first GREEN of the RED command answers the RED. A later run never replaces it, so
    // the forged file-only claim proves nothing (formerly it superseded the GREEN and the read threw its correction).
    const forgedSequence = Number(readImmutableValidationEventSnapshot(fixture.repoRoot, TASK_ID).events
        .filter(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN').at(-1)?.integrity?.task_sequence);
    const keepsFirstGreen = () => {
        const obligations = read();
        assert.equal(obligations.length, 2);
        assert.ok(obligations.every(item => Number(item.case_execution?.event_task_sequence) < forgedSequence));
    };
    keepsFirstGreen();

    const bundle = getOrchestratorRoot(fixture.repoRoot);
    const mode = JSON.parse(fs.readFileSync(path.join(bundle, `runtime/reviews/${TASK_ID}-task-mode.json`), 'utf8'));
    const file = path.join(bundle, 'live/config/profiles.json');
    const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
    profiles.built_in_profiles[mode.profile_policy_snapshot.source.effective_profile].review_policy.code = 'auto';
    fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
    const adoption = readReviewPolicyAdoption(bundle, mode.profile_policy_snapshot);
    assert.ok(adoption.digest); assert.deepEqual(adoption.unadoptableChanges, []);
    const entered = runEnterTaskMode({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
        entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2, taskSummary: 'Expected-red declared recipe',
        provider: 'Codex', plannedChangedFiles: [testPath, 'src/app.ts'], adoptChangedReviewPolicy: adoption.digest,
        operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
    assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
    loadTaskEntryRulePack(fixture.repoRoot, TASK_ID); runHandshakeForTask(fixture.repoRoot, TASK_ID); runShellSmokeForTask(fixture.repoRoot, TASK_ID);
    classify();
    keepsFirstGreen();
});

it('retains native test-first RED and GREEN across approved lane adoption and coherent re-entry', async () => {
    const testPath = 'modules/safety/checkcase.custom';
    const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true, productionReadiness: true });
    const runOptions = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
        command: `"${process.execPath}" opaque-checker "${testPath}"`, preflightPath: fixture.preflightPath,
        selectedCases: [{ source: testPath, case_id: 'source readiness', selector: testPath }] };
    const red = await runIntermediateCommandCommand({ ...runOptions, expectFailure: true });
    assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
    fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
    const classify = () => {
        runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
            outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        return readImmutableValidationEventSnapshot(fixture.repoRoot, TASK_ID);
    };
    classify();
    const green = await runIntermediateCommandCommand(runOptions);
    assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
    const read = () => {
        const current = readImmutableValidationEventSnapshot(fixture.repoRoot, TASK_ID);
        return readExpectedRedReviewObligations({ ...fixture, taskId: TASK_ID, preflightSha256: current.preflight_sha256 });
    };
    const original = read();
    assert.ok(original.some(item => item.case_execution?.expected_failure));
    const bundle = path.join(fixture.repoRoot, 'garda-agent-orchestrator');
    const mode = JSON.parse(fs.readFileSync(path.join(bundle, `runtime/reviews/${TASK_ID}-task-mode.json`), 'utf8'));
    const file = path.join(bundle, 'live/config/profiles.json');
    const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
    profiles.built_in_profiles[mode.profile_policy_snapshot.source.effective_profile].review_policy.code = 'auto';
    fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
    const adoption = readReviewPolicyAdoption(bundle, mode.profile_policy_snapshot);
    assert.ok(adoption.digest); assert.deepEqual(adoption.unadoptableChanges, []);
    for (const adopt of [true, false]) {
        const entered = runEnterTaskMode({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2, taskSummary: 'Expected-red declared recipe',
            provider: 'Codex', plannedChangedFiles: [testPath, 'src/app.ts'],
            ...(adopt ? { adoptChangedReviewPolicy: adoption.digest, operatorConfirmed: 'yes',
                operatorConfirmedAtUtc: new Date().toISOString() } : {}) });
        assert.equal(entered.exitCode, 0, entered.outputLines.join('\n'));
        loadTaskEntryRulePack(fixture.repoRoot, TASK_ID); runHandshakeForTask(fixture.repoRoot, TASK_ID); runShellSmokeForTask(fixture.repoRoot, TASK_ID);
        const current = classify();
        assert.equal(readExpectedRedVerdict({ ...fixture, taskId: TASK_ID, preflightSha256: current.preflight_sha256 }).state, 'complete');
        assert.deepEqual(read(), original, 'passed reviews must keep their exact RED/GREEN obligation bindings');
    }
});

async function preparePendingCoherentRecipeCycle(untrackedBundle = false, extraScope: string[] = []) {
    const testPath = 'specifications/coherent-case';
    const fixture = buildRecipeFixture('failed', testPath, { opaqueRecipe: true, navigation: true,
        maxAttempts: 4, plannedChangedFiles: [testPath, 'src/app.ts', ...extraScope], untrackedBundle });
    const options = { repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' };
    assert.equal((await runIntermediateCommandCommand({ ...options, expectFailure: true })).exitCode, 0);
    const pending = await runRestartCoherentCycleCommand({ ...fixture, taskId: TASK_ID,
        taskIntent: 'Expected-red declared recipe', emitMetrics: false });
    assert.equal(pending.exitCode, 3, pending.outputLines.join('\n'));
    assert.match(pending.outputLines.join('\n'), /COHERENT_CYCLE_RECOVERY_PENDING/u);
    const entered = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
    const boundary = entered.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    assert.equal(entered.slice(boundary + 1).some(event => event.event_type === 'IMPLEMENTATION_STARTED'), false);
    fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
    return { fixture, options, testPath };
}

/** A prepared coherent recipe cycle with its own RED, implementation, later GREEN and a passed compile. */
async function prepareCoherentRecipeCycle(beforeRed?: (fixture: Fixture, testPath: string) => Promise<void> | void,
    untrackedBundle = false, stopAfterClassifiedImplementation = false) {
    const { fixture, options, testPath } = await preparePendingCoherentRecipeCycle(untrackedBundle);
    await beforeRed?.(fixture, testPath);
    assert.equal((await runIntermediateCommandCommand({ ...options, expectFailure: true })).exitCode, 0);
    assert.equal(readExpectedRedPreparation({ ...fixture, taskId: TASK_ID,
        preflightSha256: fileSha256(fixture.preflightPath) })?.obligations.length, 1,
    'Genuine current-run recipe RED prepares implementation without claiming GREEN semantics.');
    fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
    runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
        outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
    runLoadRulePackCommand({ ...fixture, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
        loadedRuleFiles: ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'], emitMetrics: false });
    fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
    if (stopAfterClassifiedImplementation) return { fixture, options };
    assert.equal(resolveRoute(fixture), null, 'Mixed implementation with legitimate same-run RED may reach ordinary compile.');
    const attempt = await executeValidationRecipe(options);
    assert.equal(attempt.exit_code, 0);
    assert.equal((await evaluateValidationAttempt({ ...options, attemptId: attempt.attempt_id })).status, 'UNRESOLVED');
    const answers = buildQualityChecklistAnswersTemplate({ ...fixture, taskId: TASK_ID }).answers
        .map(answer => ({ ...answer, status: 'PASS', answer: 'Checked the unchanged recipe assertion, current RED and later genuine GREEN.' }));
    assert.equal(runQualityChecklistCommand({ ...fixture, taskId: TASK_ID,
        answersJson: JSON.stringify(answers), emitMetrics: false }).exitCode, 0);
    const compiled = await runCompileGateCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
    assert.equal(compiled.exitCode, 0, compiled.outputLines.join('\n'));
    return { fixture, options };
}

describe('next-step test-first expected-red routing', () => {
    it('prepares and finalizes a coherent recipe cycle only after its own RED and later current GREEN', async () => {
        const { fixture } = await prepareCoherentRecipeCycle();
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(next.next_gate, 'restart-coherent-cycle', next.reason);
        const completed = await runRestartCoherentCycleCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
        assert.equal(completed.exitCode, 0, completed.outputLines.join('\n'));
        const events = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        assert.equal(events.filter(event => event.event_type === 'TASK_MODE_ENTERED').length, 2);
        assert.equal(events.filter(event => event.event_type === 'COHERENT_CYCLE_RESTARTED').length, 1);
    });

    // Simple TDD contract (1.4.4): only changed RED test bytes need a fresh RED, which next-step offers as a runnable command
    // instead of an operator stop; a RED recorded before task re-entry stays valid while its test bytes are unchanged
    // (formerly both blocked at test-first-expected-red-stale).
    for (const reentry of [false, true]) it(`${reentry ? 'keeps pre-entry RED of unchanged test bytes' : 'asks for a fresh RED after the RED test changed'} and builds review after approved marker removal without reset`, async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true,
            productionReadiness: true, navigation: true });
        const runOptions = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
            command: `"${process.execPath}" opaque-checker "${testPath}"`, preflightPath: fixture.preflightPath,
            selectedCases: [{ source: testPath, case_id: 'source readiness', selector: testPath }] };
        const red = await runIntermediateCommandCommand({ ...runOptions, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        if (!reentry) fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nreview finding correction\n');
        if (reentry) {
            // Re-enter the task after the RED, so that RED predates the current task entry. Nothing in this state
            // requires a coherent-cycle restart (restart-coherent-cycle refuses an unrequired restart), so the
            // fixture replays the same native entry steps itself.
            runEnterTaskMode({ repoRoot: fixture.repoRoot, taskId: TASK_ID, entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: 2,
                taskSummary: 'Expected-red declared recipe', provider: 'Codex', plannedChangedFiles: [testPath, 'src/app.ts'] });
            loadTaskEntryRulePack(fixture.repoRoot, TASK_ID);
            runHandshakeForTask(fixture.repoRoot, TASK_ID);
            runShellSmokeForTask(fixture.repoRoot, TASK_ID);
        }
        runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Fix production readiness and review finding',
            outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        runLoadRulePackCommand({ ...fixture, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
            loadedRuleFiles: ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'], emitMetrics: false });
        const green = await runIntermediateCommandCommand(runOptions);
        assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
        const compile = await runCompileGateCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const suite = await runFullSuiteValidationCommand({ ...fixture, taskId: TASK_ID });
        assert.equal(suite.exitCode, 0, suite.outputText);
        const next = () => resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        let redMeasurement: NextStepMeasurement | undefined;
        const blocked = withNextStepMeasurement(next, value => { redMeasurement = value; });
        assert.ok((redMeasurement!.work['visit:expected_red_event'] ?? 0) > 0,
            'Actual retained native RED event visits must remain visible inside a shared derivation.');
        if (reentry) {
            assert.equal(blocked.next_gate, 'build-review-context', blocked.reason);
            assert.ok(semanticValidationObligations(fixture), 'The pre-entry RED and its GREEN reach the review.');
            return;
        }
        assert.equal(blocked.next_gate, 'test-first-expected-failure', blocked.reason);
        assert.ok(blocked.reason.includes(testPath), blocked.reason);
        assert.ok(blocked.commands.some(command => command.command.includes('--expect-failure')
            && command.command.includes('opaque-checker')), JSON.stringify(blocked.commands));
        assert.match(blocked.reason, /fresh RED for the current test bytes/u);
        assert.match(blocked.reason, /with operator approval remove/u);
        // T-403: the only task-reset text allowed is the read-only reopen preview; a real reset is never offered.
        assert.ok(!blocked.commands.some(command => command.label !== SAFE_EXIT_LABEL && command.command.includes('task-reset')));
        assert.ok(!blocked.commands.some(command => /task-reset.*--confirm/u.test(command.command)));
        const review = () => runBuildReviewContextCommand({ ...fixture, reviewType: 'code', depth: 2 });
        // Case validation, including retained RED, binds only the semantic validation lane; its review
        // context projects these obligations after the strict upstream code lane.
        assert.throws(() => semanticValidationObligations(fixture), error => {
            assert.ok(String(error).includes(testPath), String(error));
            assert.match(String(error), /fresh RED for the current test bytes/u);
            assert.match(String(error), /with operator approval remove/u);
            return true;
        });
        const eventsBefore = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        const taskPath = path.join(fixture.repoRoot, 'TASK.md');
        fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('Test-first: expected-red.', 'Operator approved ordinary cycle.'));
        // No coherent-RED checkpoint was prepared (plain re-entry), so nothing is left to finalize.
        assert.equal(next().next_gate, 'build-review-context', next().reason);
        const context = await review();
        assert.ok(fs.existsSync(context.outputPath));
        const eventsAfter = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        assert.equal(eventsAfter.filter(event => event.event_type === 'TASK_MODE_ENTERED').length,
            eventsBefore.filter(event => event.event_type === 'TASK_MODE_ENTERED').length);
        assert.equal(eventsAfter.filter(event => /RESET/u.test(String(event.event_type))).length, 0);
    });

    // Simple TDD contract (1.4.4): a recipe RED needs its test-only recipe scope; in a mixed scope next-step asks for the
    // native RED of the actual command (formerly an operator stop that named the pre-entry recipe RED).
    it('asks for a native RED when a pre-entry recipe RED cannot apply to the mixed scope', async () => {
        const testPath = 'specifications/case';
        const fixture = buildRecipeFixture('failed', testPath, {
            opaqueRecipe: true, productionReadiness: true, navigation: true });
        const options = { repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' };
        const red = await runIntermediateCommandCommand({ ...options, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.equal(readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .filter(event => event.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED').length, 0,
        'Only recipe RED history may explain this regression.');
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
            outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        runLoadRulePackCommand({ ...fixture, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
            loadedRuleFiles: ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'], emitMetrics: false });
        const restart = await runRestartCoherentCycleCommand({ ...fixture, taskId: TASK_ID,
            taskIntent: 'Expected-red declared recipe', changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        assert.equal(restart.exitCode, 3, restart.outputLines.join('\n'));
        assert.match(restart.outputLines.join('\n'), /COHERENT_CYCLE_RECOVERY_PENDING/u);
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        assert.equal(fixture.preflight.scope_category, 'mixed');
        const attempt = await executeValidationRecipe(options);
        assert.equal(attempt.exit_code, 0);
        assert.equal((await evaluateValidationAttempt({ ...options, attemptId: attempt.attempt_id })).status, 'UNRESOLVED');
        const answers = buildQualityChecklistAnswersTemplate({ ...fixture, taskId: TASK_ID }).answers
            .map(answer => ({ ...answer, status: 'PASS', answer: 'Checked current recipe execution after coherent re-entry.' }));
        const quality = runQualityChecklistCommand({ ...fixture, taskId: TASK_ID,
            answersJson: JSON.stringify(answers), emitMetrics: false });
        assert.equal(quality.exitCode, 0, quality.outputLines.join('\n'));
        const compile = await runCompileGateCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const selected = await runCliWithCapturedOutput(['workflow', 'set', '--target-root', fixture.repoRoot, '--task-id', TASK_ID,
            '--full-suite-command', loadFullSuiteValidationConfig(fixture.repoRoot).command,
            '--focused-required-test-path', testPath,
            '--reason', `${TASK_ID} verifies the declared source readiness behavior.`,
            '--task-test-plan', JSON.stringify({ targets: [{ path: testPath, entrypoint: 'driver',
                reason: `The driver reads ${testPath} and asserts source readiness in src/app.ts.` }] })],
        { cwd: fixture.repoRoot });
        assert.equal(selected.exitCode, 0, [...selected.logs, ...selected.errors].join('\n'));
        const suite = await runFullSuiteValidationCommand({ ...fixture, taskId: TASK_ID });
        assert.equal(suite.exitCode, 0, suite.outputText);
        const next = () => resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        const blocked = next();
        assert.equal(blocked.next_gate, 'test-first-expected-failure', blocked.reason);
        assert.match(blocked.reason, /Optional recipe cannot apply/u);
        assert.ok(blocked.commands.some(command => command.command.includes('--expect-failure')), JSON.stringify(blocked.commands));
        const assertRecovery = (message: string) => assert.match(message, /with operator approval remove/u);
        assertRecovery(blocked.reason);
        // T-403: the only task-reset text allowed is the read-only reopen preview; a real reset is never offered.
        assert.ok(!blocked.commands.some(command => command.label !== SAFE_EXIT_LABEL && command.command.includes('task-reset')));
        assert.ok(!blocked.commands.some(command => /task-reset.*--confirm/u.test(command.command)));
        const review = () => runBuildReviewContextCommand({ ...fixture, reviewType: 'code', depth: 2 });
        // Case validation, including retained recipe RED, binds only the semantic validation lane.
        assert.throws(() => semanticValidationObligations(fixture), error => { assertRecovery(String(error)); return true; });
        const entriesBefore = readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .filter(event => event.event_type === 'TASK_MODE_ENTERED').length;
        const taskPath = path.join(fixture.repoRoot, 'TASK.md');
        fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('Test-first: expected-red.', 'Operator approved ordinary cycle.'));
        assert.equal(next().next_gate, 'restart-coherent-cycle', next().reason);
        const finalized = await runRestartCoherentCycleCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
        assert.equal(finalized.exitCode, 0, finalized.outputLines.join('\n'));
        assert.equal(next().next_gate, 'build-review-context', next().reason);
        assert.ok(fs.existsSync((await review()).outputPath));
        const after = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        assert.equal(after.filter(event => event.event_type === 'TASK_MODE_ENTERED').length, entriesBefore);
        assert.equal(after.filter(event => /RESET/u.test(String(event.event_type))).length, 0);
    });

    it('explains stale recipe RED through next-step and accepts fresh replacement RED', async () => {
        const testPath = 'specifications/case';
        const fixture = buildRecipeFixture('failed', testPath, { navigation: true, maxAttempts: 3 });
        const run = () => runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared', expectFailure: true });
        const publish = () => {
            const answers = buildQualityChecklistAnswersTemplate({ repoRoot: fixture.repoRoot, taskId: TASK_ID, preflightPath: fixture.preflightPath })
                .answers.map(answer => ({ ...answer, status: 'PASS', answer: 'Checked the declared source identity and retained recipe attempt.' }));
            const result = runQualityChecklistCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, preflightPath: fixture.preflightPath,
                answersJson: JSON.stringify(answers), emitMetrics: false });
            assert.equal(result.exitCode, 0, result.outputLines.join('\n'));
        };
        assert.equal((await run()).exitCode, 0);
        fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nreview correction');
        runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
            outputPath: fixture.preflightPath, changedFiles: [testPath], emitMetrics: false });
        runLoadRulePackCommand({ ...fixture, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
            loadedRuleFiles: ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'], emitMetrics: false });
        publish();
        const next = () => resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        let redMeasurement: NextStepMeasurement | undefined;
        const blocked = withNextStepMeasurement(next, value => { redMeasurement = value; });
        assert.ok((redMeasurement!.work['visit:expected_red_recipe_event'] ?? 0) > 0,
            'Actual retained recipe RED event visits must remain visible inside a shared derivation.');
        assert.equal(blocked.status, 'READY');
        assert.ok(blocked.reason.includes(testPath), blocked.reason);
        assert.match(blocked.commands[0]?.command ?? '', /--recipe-id "declared".*--expect-failure/u,
            'A stale declared RED still prints its exact fresh recipe command.');
        const resultEvent = readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .filter(event => event.event_type === 'PROJECT_VALIDATION_RESULTS_EVALUATED').at(-1)!;
        const resultPath = path.resolve(fixture.repoRoot, String((resultEvent.details as Record<string, unknown>).artifact_path));
        const resultBytes = fs.readFileSync(resultPath);
        fs.unlinkSync(resultPath);
        assert.match(next().reason, /cannot be inspected|ENOENT|not found|does not exist/iu,
            'Missing retained output keeps the actual read error.');
        assert.doesNotMatch(next().reason, /with operator approval remove|before task re-entry/u,
            'A read failure is not evidence of stale RED or permission to remove the declaration.');
        assert.throws(() => readExpectedRedReviewObligations({ ...fixture, taskId: TASK_ID,
            preflightSha256: fileSha256(fixture.preflightPath) }), error => {
            assert.match(String(error), /cannot be inspected|ENOENT|not found|does not exist/iu);
            assert.doesNotMatch(String(error), /with operator approval remove|before task re-entry/u,
                'Review projection must preserve generic read errors too.');
            return true;
        });
        fs.writeFileSync(resultPath, resultBytes);
        assert.equal((await run()).exitCode, 0);
        publish();
        assert.equal(next().next_gate, 'implementation', next().reason);
    });

    for (const symbolic of [false, true]) it(`retains opaque assertion facts for independent review with ${symbolic ? 'symbolic' : 'literal'} selection`, async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true, symbolic, reviewSuite: true, mixedOutput: true });
        const selector = symbolic ? 'source readiness' : testPath;
        const run = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', preflightPath: fixture.preflightPath, expectFailure: true,
            command: `"${process.execPath}" opaque-checker ${symbolic ? '--story=' : ''}"${selector}"`,
            selectedCases: [{ source: testPath, case_id: 'source readiness', selector }] });
        const event = readTaskTimelineEvents(fixture.repoRoot, TASK_ID).filter(item =>
            item.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED').at(-1)!;
        assert.ok(event, run.outputLines.join('\n'));
        const record = JSON.parse(fs.readFileSync(String((event.details as Record<string, unknown>).artifact_path), 'utf8'));
        assert.equal(record.exit_code, 7, 'The real assertion must fail before its independent interpretation.');
        assert.match(fs.readFileSync(record.output_artifact, 'utf8'), /"outcome":"ASSERTION_FAILED"/);
        assert.equal(record.status, 'PENDING_REVIEW');
        assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation', 'Retain failure facts, then continue the existing implementation-before-review workflow.');
        const evidence = readRedEvidence({ ...fixture, taskId: TASK_ID,
            preflightSha256: fileSha256(fixture.preflightPath) });
        assert.equal(evidence?.obligations.length, 1, 'Actual retained failure must reach the existing independent case contract.');
        const binding = evidence!.obligations[0];
        assert.equal(binding.case_execution?.exit_code, 7);
        assert.equal(binding.case_execution?.expected_failure, true);
        const resolution = { binding_sha256: validationDigest(binding), execution_sha256: binding.case_execution!.record_sha256,
            output_sha256: binding.case_execution!.output_sha256, outcome: 'FAILED', failure_kind: 'ASSERTION',
            evidence_quote: '"outcome":"ASSERTION_FAILED"', reasoning: 'The retained assertion compares the selected source to the required ready value.' };
        const entries = [{ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: resolution }];
        assert.deepEqual(getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot,
            obligations: evidence!.obligations, entries, requireExpectedRed: true }), []);
        const exception = { ...resolution, failure_kind: 'TESTED_CODE_EXCEPTION',
            reasoning: 'The selected readiness check reached its parser and threw on the input.' };
        const inspectException = (evidence_quote: string, green = false) => getNativeCaseResolutionViolations({
            repoRoot: fixture.repoRoot, obligations: evidence!.obligations, requireExpectedRed: !green, requirePassed: green,
            entries: [{ ...entries[0], case_resolution: { ...exception, evidence_quote } }] });
        assert.deepEqual(inspectException('source readiness: SyntaxError'), []);
        assert.ok(inspectException('absent exception').length);
        assert.ok(inspectException('source readiness: SyntaxError', true).length);
        for (const failure_kind of ['PROCESS', 'DEPENDENCY', 'UNKNOWN']) {
            assert.ok(getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot, obligations: evidence!.obligations,
                entries: [{ ...entries[0], case_resolution: { ...resolution, failure_kind } }], requireExpectedRed: true }).length);
        }
        assert.ok(getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot,
            obligations: evidence!.obligations, entries, requirePassed: true }).length, 'RED semantics cannot close final GREEN.');
        assert.match(resolveRoute(fixture)?.reason ?? '', /pending the ordinary independent review after implementation/);
        const suiteOptions = { ...fixture, taskId: TASK_ID, reviewType: 'code',
            preflightSha256: fileSha256(fixture.preflightPath) };
        const suite = buildFullSuiteValidationEvidence(suiteOptions);
        assert.equal(suite?.required_for_review, true, 'Expected-red capture cannot waive the ordinary pre-review full-suite gate.');
        assert.equal(suite?.available, false);
        assert.ok(getReviewContextFullSuiteValidationViolations({ ...suiteOptions,
            reviewContext: { full_suite_validation: suite } }).length, 'Review preparation stays blocked until normal validation completes.');
    });
    for (const rejectedLast of [false, true]) it(`orders rejected and valid RED captures before ordinary review (${rejectedLast})`, async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath,
            { withRecipe: false, opaqueAssertion: true, productionReadiness: true });
        const options = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
            preflightPath: fixture.preflightPath,
            selectedCases: [{ source: testPath, case_id: 'source readiness', selector: testPath }] };
        const rejected = () => runIntermediateCommandCommand({ ...options, expectFailure: true,
            command: `"${process.execPath}" --version "${testPath}"` });
        const command = `"${process.execPath}" opaque-checker "${testPath}"`;
        if (!rejectedLast) assert.notEqual((await rejected()).exitCode, 0);
        assert.equal((await runIntermediateCommandCommand({ ...options, command, expectFailure: true })).exitCode, 0);
        if (rejectedLast) assert.notEqual((await rejected()).exitCode, 0);
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Fix production readiness',
            outputPath: fixture.preflightPath, changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        assert.equal((await runIntermediateCommandCommand({ ...options, command })).exitCode, 0);
        const obligations = () => resolveAuthoritativeReviewValidationObligations({ ...fixture,
            reviewType: resolveValidationSemanticReviewLanes(fixture.preflight.effective_review_snapshot as EffectiveReviewSnapshot)[0] });
        // Simple TDD contract (1.4.4): a rejected capture records no RED, so it never poisons the valid RED/GREEN pair, before or after it.
        assert.equal(obligations()?.length, 2, 'A rejected capture must not poison the valid RED/GREEN pair.');
    });
    for (const mode of [false, true, 'unrecognized'] as const) it(`keeps opaque RED and current GREEN in ordinary review after production changes (${mode})`, async () => {
        const symbolic = mode === true, unrecognizedPath = mode === 'unrecognized';
        const testPath = unrecognizedPath ? 'checks/contract.ps1' : 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath,
            { withRecipe: false, opaqueAssertion: true, symbolic, productionReadiness: true, productionOperand: symbolic, unrecognizedPath });
        if (unrecognizedPath) assert.equal(fixture.preflight.scope_category, 'code');
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
        const selector = symbolic ? 'source readiness' : testPath;
        const command = `"${process.execPath}" opaque-checker ${symbolic ? '--input=src/app.ts --story=' : ''}"${selector}"`;
        const selectedCases = [{ source: testPath, case_id: 'source readiness', selector }];
        const runOptions = { repoRoot: fixture.repoRoot, taskId: TASK_ID, commandSource: 'targeted-test',
            command, preflightPath: fixture.preflightPath, selectedCases };
        const red = await runIntermediateCommandCommand({ ...runOptions, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        const sourceBefore = fs.readFileSync(path.join(fixture.repoRoot, testPath));
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        const classify = () => {
            runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                taskIntent: 'Fix production readiness', outputPath: fixture.preflightPath,
                changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
            fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        };
        classify();
        const obligations = () => resolveAuthoritativeReviewValidationObligations({ ...fixture,
            reviewType: resolveValidationSemanticReviewLanes(fixture.preflight.effective_review_snapshot as EffectiveReviewSnapshot)[0] });
        assert.throws(obligations, error => {
            assert.match(String(error), /GREEN is missing for the recorded RED/u);
            assert.doesNotMatch(String(error), /with operator approval remove/u);
            return true;
        }, 'Valid retained RED without GREEN must request GREEN, not replacement RED.');
        const green = await runIntermediateCommandCommand(runOptions);
        assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
        const paired = obligations();
        assert.equal(paired?.length, 2, 'The existing ordinary review must receive both actual executions.');
        const queue = path.join(fixture.repoRoot, 'TASK.md');
        const note = appendParentFollowUpNote('Test-first: expected-red', [TASK_ID + '-F1'], 'reviews/follow-up.json');
        const original = fs.readFileSync(queue, 'utf8');
        assert.ok(original.includes('Test-first: expected-red.'));
        fs.writeFileSync(queue, original.replace('Test-first: expected-red.', note));
        assert.deepEqual(obligations(), paired, 'Publishing the follow-up preserves both validation bindings at audit.');
        fs.writeFileSync(queue, original);
        const historical = paired!.find(item => item.case_execution?.expected_failure)!;
        const current = paired!.find(item => !item.case_execution?.expected_failure)!;
        assert.equal(historical.case_execution?.exit_code, 7);
        assert.ok(current.case_execution!.event_task_sequence > historical.case_execution!.event_task_sequence);
        assert.deepEqual(historical.source_identity, current.source_identity);
        assert.deepEqual(fs.readFileSync(path.join(fixture.repoRoot, testPath)), sourceBefore);
        const helperPath = path.join(fixture.repoRoot, 'opaque-checker'), helperBefore = fs.readFileSync(helperPath);
        fs.appendFileSync(helperPath, '\n// changed helper\n');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Observe changed helper', outputPath: fixture.preflightPath,
            changedFiles: [testPath, 'src/app.ts', 'opaque-checker'], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        assert.equal((await runIntermediateCommandCommand(runOptions)).exitCode, 0);
        // Simple TDD contract (1.4.4): RED binds the test bytes only; a changed helper keeps it, and GREEN reruns the command.
        assert.equal(obligations()?.length, 2, 'A changed helper keeps the RED of unchanged test bytes.');
        fs.writeFileSync(helperPath, helperBefore); classify();
        assert.equal((await runIntermediateCommandCommand(runOptions)).exitCode, 0);
        assert.equal(obligations()?.length, 2);
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'blocked'); classify();
        assert.notEqual((await runIntermediateCommandCommand(runOptions)).exitCode, 0);
        assert.throws(obligations, /successful|GREEN|execution/i, 'A later failed run must invalidate old GREEN.');
        assert.ok(getValidationTerminalViolations({ ...fixture, taskId: TASK_ID,
            requiredReviews: fixture.preflight.required_reviews as Record<string, unknown>, artifacts: {} })
            .some(message => /successful|GREEN|execution/i.test(message)), 'The terminal consumer must also reject the failed current case.');
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready'); classify();
        assert.equal((await runIntermediateCommandCommand(runOptions)).exitCode, 0);
        assert.equal(obligations()?.length, 2);
        fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nchanged selected test\n'); classify();
        assert.equal((await runIntermediateCommandCommand(runOptions)).exitCode, 0);
        assert.throws(obligations, /source|RED|identity/i, 'A changed test must not reuse the old failure.');
    });
    for (const cancelled of [false, true]) it(`selects recipe RED by execution order despite delayed older evaluation (${cancelled})`, async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { opaqueRecipe: true, productionReadiness: true, maxAttempts: 3 });
        const options = { repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' };
        const older = await executeValidationRecipe(options);
        const controller = new AbortController();
        if (cancelled) controller.abort();
        const newer = await executeValidationRecipe({ ...options, signal: controller.signal });
        assert.equal(newer.cancelled, cancelled);
        await evaluateValidationAttempt({ ...options, attemptId: newer.attempt_id, expectedFailure: true });
        await evaluateValidationAttempt({ ...options, attemptId: older.attempt_id, expectedFailure: true });
        assert.equal(resolveRoute(fixture)?.nextGate === 'implementation', !cancelled,
            'A delayed old RED result must not replace the latest execution in navigation.');
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        runClassifyChangeCommand({ ...options, taskIntent: 'Fix production readiness', outputPath: fixture.preflightPath,
            changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const green = await executeValidationRecipe(options);
        await evaluateValidationAttempt({ ...options, attemptId: green.attempt_id });
        const answers = buildQualityChecklistAnswersTemplate({ ...fixture, taskId: TASK_ID }).answers
            .map(answer => ({ ...answer, status: 'PASS', answer: 'Checked actual recipe execution order and current source/output identities.' }));
        const quality = runQualityChecklistCommand({ ...fixture, taskId: TASK_ID, answersJson: JSON.stringify(answers), emitMetrics: false });
        assert.equal(quality.exitCode, 0, quality.outputLines.join('\n'));
        const obligations = () => resolveAuthoritativeReviewValidationObligations({ ...fixture, reviewType: semanticValidationLane(fixture) });
        if (cancelled) assert.throws(obligations, /RED|nonzero|cancelled|execution/i);
        else assert.equal(obligations()?.find(item => item.case_execution?.expected_failure)?.attempt_id, newer.attempt_id);
    });
    it('evaluates an interrupted recipe RED run instead of repeating it and stops when no attempt is left', async () => {
        const fixture = buildRecipeFixture('failed', 'modules/safety/checkcase.custom',
            { opaqueRecipe: true, productionReadiness: true, maxAttempts: 1 });
        const options = { repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' };
        const controller = new AbortController(); controller.abort();
        await executeValidationRecipe({ ...options, signal: controller.signal });
        const unfinished = resolveRoute(fixture);
        assert.match(unfinished?.commands[0]?.command ?? '', /--recipe-id "declared" --expect-failure/u, unfinished?.reason);
        assert.notEqual((await runIntermediateCommandCommand({ ...options, expectFailure: true })).exitCode, 0);
        assert.equal(readImmutableValidationEventSnapshot(fixture.repoRoot, TASK_ID).events
            .filter(event => event.event_type === 'PROJECT_VALIDATION_STARTED').length, 1);
        const stopped = resolveRoute(fixture);
        assert.equal(stopped?.decision, 'operator', stopped?.reason);
        assert.deepEqual(stopped?.commands, []);
        assert.match(stopped?.reason ?? '', /"declared" has used all 1 of its 1 approved attempts[\s\S]*max_attempts/u);
    });
    it('retains opaque recipe RED and pairs unchanged targets with current GREEN in ordinary review', async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { opaqueRecipe: true, productionReadiness: true });
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            recipeId: 'declared', expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.match(red.outputLines.join('\n'), /UNRESOLVED/, 'Execution capture must not fabricate assertion acceptance.');
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Fix production readiness', outputPath: fixture.preflightPath,
            changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const attempt = await executeValidationRecipe({ repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' });
        const green = await evaluateValidationAttempt({ repoRoot: fixture.repoRoot, taskId: TASK_ID, attemptId: attempt.attempt_id });
        assert.equal(green.status, 'UNRESOLVED');
        const answers = buildQualityChecklistAnswersTemplate({ ...fixture, taskId: TASK_ID }).answers
            .map(answer => ({ ...answer, status: 'PASS', answer: 'Checked the actual isolated recipe execution and retained source/output identities.' }));
        const quality = runQualityChecklistCommand({ ...fixture, taskId: TASK_ID, answersJson: JSON.stringify(answers), emitMetrics: false });
        assert.equal(quality.exitCode, 0, quality.outputLines.join('\n'));
        const paired = resolveAuthoritativeReviewValidationObligations({ ...fixture, reviewType: semanticValidationLane(fixture) });
        assert.equal(paired?.length, 2);
        assert.equal(paired!.filter(item => item.case_execution?.expected_failure).length, 1);
        assert.equal(paired!.filter(item => !item.case_execution?.expected_failure).length, 1);
        fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nchanged selected test\n');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Changed test needs a new failing execution', outputPath: fixture.preflightPath,
            changedFiles: [testPath, 'src/app.ts'], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const redAttemptId = red.outputLines.find(line => line.startsWith('AttemptId: '))!.slice('AttemptId: '.length);
        assert.throws(() => readValidationResult({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            attemptId: redAttemptId, expectedRedHistory: true }), /source|RED|identity/i);
    });

    it('uses the authenticated explicit test role for expected red outside conventional source layouts', async () => {
        const fixture = buildRecipeFixture('failed', 'modules/safety/checkcase.custom');
        assert.equal(fixture.preflight.scope_category, 'test-only');
        const pending = resolveRoute(fixture);
        assert.equal(pending?.nextGate, 'test-first-expected-failure');
        assert.match(pending?.commands[0]?.command || '', /--recipe-id ["']declared["']/u);
        const attempt = await executeValidationRecipe({repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared'});
        const result = await evaluateValidationAttempt({repoRoot: fixture.repoRoot, taskId: TASK_ID, attemptId: attempt.attempt_id, expectedFailure: true});
        assert.equal(result.status, 'EXPECTED_FAILURE');
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
    });

    it('accepts actual current native expected-red command facts without a known runner grammar and rejects modified output', async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false });
        const command = `"${process.execPath}" opaque-checker "${testPath}"`;
        const run = await runIntermediateCommandCommand({repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true});
        assert.equal(run.exitCode, 0);
        const route = resolveRoute(fixture);
        assert.equal(route?.nextGate, 'implementation');
        const event = readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .find(item => item.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED');
        assert.ok(event);
        fs.appendFileSync(String((event.details as Record<string, unknown>).output_artifact_path), 'modified output');
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
    });
    it('continues unchanged test-only RED to current GREEN when the runtime fixture becomes ready and rejects tampered proof', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const command = `"${process.execPath}" opaque-checker "${TEST_PATH}"`;
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
        const testedBytes = fs.readFileSync(path.join(fixture.repoRoot, TEST_PATH));
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        const classify = () => {
            runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                taskIntent: 'Complete test-only fixture readiness', outputPath: fixture.preflightPath,
                changedFiles: [TEST_PATH], emitMetrics: false });
            fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
            assert.equal(fixture.preflight.scope_category, 'test-only');
        };
        classify();
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure', 'A current GREEN is required.');
        const green = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
        assert.deepEqual(fs.readFileSync(path.join(fixture.repoRoot, TEST_PATH)), testedBytes);
        assert.equal(resolveRoute(fixture), null, 'Authenticated RED and current GREEN permit ordinary gates.');
        for (let index = 0; index < 8; index += 1) {
            const unrelated = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                commandSource: 'targeted-test', command: `"${process.execPath}" opaque-checker --other-${index} "${TEST_PATH}"`, preflightPath: fixture.preflightPath });
            assert.equal(unrelated.exitCode, 0, unrelated.outputLines.join('\n'));
        }
        assert.equal(resolveRoute(fixture), null, 'Unrelated successes must not evict the latest matching GREEN.');
        const forcedRed = path.join(fixture.repoRoot, FORCED_RED_PATH);
        fs.mkdirSync(path.dirname(forcedRed), { recursive: true });
        fs.writeFileSync(forcedRed, 'external test state');
        const laterExpectedRed = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true });
        assert.equal(laterExpectedRed.exitCode, 0, laterExpectedRed.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation', 'Latest authentic RED supersedes older GREEN.');
        fs.unlinkSync(forcedRed);
        const greenAfterRed = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.equal(greenAfterRed.exitCode, 0);
        assert.equal(resolveRoute(fixture), null);
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'blocked');
        classify();
        const laterFailure = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.notEqual(laterFailure.exitCode, 0);
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        classify();
        const restoredGreen = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.equal(restoredGreen.exitCode, 0);
        assert.equal(resolveRoute(fixture), null);
        const event = readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .filter(item => item.event_type === 'INTERMEDIATE_COMMAND_RUN').at(-1)!;
        const output = String((event.details as Record<string, unknown>).output_artifact_path);
        const originalOutput = fs.readFileSync(output);
        fs.appendFileSync(output, 'changed output');
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
        fs.writeFileSync(output, originalOutput);
        fs.appendFileSync(path.join(fixture.repoRoot, TEST_PATH), '\nchanged tested source\n');
        classify();
        const changedTestGreen = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.equal(changedTestGreen.exitCode, 0, changedTestGreen.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure', 'Changed tested source needs new RED.');
    });
    it('prints the exact GREEN command of the retained RED with every selected case, and accepts exactly that run', async () => {
        // OnlineSample T-012-1: the GREEN route printed "<task-test-command>"; agents guessed variants that were never accepted.
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const command = `"${process.execPath}" opaque-checker "${TEST_PATH}"`;
        const claim = { source: TEST_PATH, case_id: 'source readiness', selector: TEST_PATH };
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true, selectedCases: [claim] });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Complete test-only fixture readiness',
            outputPath: fixture.preflightPath, changedFiles: [TEST_PATH], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const variant = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command: `"${process.execPath}" opaque-checker --variant "${TEST_PATH}"`,
            preflightPath: fixture.preflightPath, selectedCases: [claim] });
        assert.equal(variant.exitCode, 0, variant.outputLines.join('\n'));
        const route = resolveRoute(fixture);
        assert.equal(route?.title, 'Record current GREEN for the retained RED command.', 'A different command is not GREEN.');
        assert.match(route!.reason, /Run exactly this command: a different --command, or a run without these --selected-case claims, is not accepted/u);
        assert.equal(route!.commands.length, 1);
        const printed = route!.commands[0].command;
        assert.doesNotMatch(printed, /<task-test-command>|--expect-failure/u);
        const preflightCommandPath = `garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json`;
        assert.equal(printed, buildRecordedTaskCommand('node bin/garda.js', TASK_ID, preflightCommandPath,
            { command, commandSource: 'targeted-test', cases: [claim] }));
        assert.ok(printed.includes(` --command ${quoteCommandValue(command)}`), printed);
        assert.ok(printed.includes(` --selected-case ${quoteCommandValue(JSON.stringify(claim))}`), printed);
        const argv = splitCommandLine(printed);
        const value = (flag: string) => argv[argv.indexOf(flag) + 1];
        assert.equal(value('--command'), command);
        assert.equal(value('--command-source'), 'targeted-test');
        assert.equal(value('--task-id'), TASK_ID);
        assert.equal(value('--preflight-path'), preflightCommandPath);
        assert.equal(value('--repo-root'), '.');
        assert.deepEqual(JSON.parse(value('--selected-case')), claim);
        const caseInvocation = (case_id: string) => readRecordedCaseInvocation(fixture.repoRoot, TASK_ID, fixture.preflightPath,
            [{ source: TEST_PATH, case_id }]);
        assert.equal(caseInvocation(claim.case_id)?.command, command, 'A checklist RED/GREEN case repeats its RED command, not a later variant.');
        assert.equal(caseInvocation('another case'), null, 'No recorded claim covers this case: the placeholder stays.');
        await runPrintedGate(fixture.repoRoot, printed);
        assert.equal(resolveRoute(fixture), null, 'Exactly the printed GREEN is accepted.');
        assert.equal(readRetainedRedInvocations(fixture.repoRoot, TASK_ID, fixture.preflightPath)?.[0]?.command, command);
        const foreignPreflight = path.join(fixture.reviewsRoot, 'foreign-preflight.json');
        fs.writeFileSync(foreignPreflight, JSON.stringify({ ...fixture.preflight, foreign: true }));
        assert.equal(buildRetainedRedGreenCommands(fixture.repoRoot, TASK_ID, foreignPreflight, 'node bin/garda.js',
            preflightCommandPath, 'Record current GREEN'), null, 'Unauthenticated RED evidence keeps the placeholder route.');
    });
    // Simple TDD contract (1.4.4, OnlineSample T-012-1): RED and GREEN of the recorded command complete TDD; a test source
    // added later needs no RED of its own (formerly every changed test source needed one and next-step asked for RED again).
    it('completes TDD with RED and GREEN of the recorded command when a custom source is added after RED', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const command = `"${process.execPath}" opaque-checker "${TEST_PATH}"`;
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        const extraTestPath = 'tests/node/gates/extra.custom';
        fs.writeFileSync(path.join(fixture.repoRoot, extraTestPath), 'another changed test source');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Classify an additional test source after retained RED', outputPath: fixture.preflightPath,
            changedFiles: [TEST_PATH, extraTestPath], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        assert.equal(fixture.preflight.scope_category, 'test-only');
        const green = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
        assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture), null, 'RED, fix and GREEN of the same command leave no test-first route.');
    });
    // 1.4.4 review follow-up: GREEN must have run the RED tests. A passing run of the RED command that observed none of the RED
    // test sources (here a conventional focused command run without --preflight-path, so the gate binds no selection) proves
    // nothing about the RED.
    it('keeps GREEN missing until a passing run of the RED command observes the RED test bytes', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const command = `node scripts/node-foundation/build-scripts.cjs test.js ${TEST_PATH}`;
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        const unobserved = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command });
        assert.equal(unobserved.exitCode, 0, unobserved.outputLines.join('\n'));
        const last = readTaskTimelineEvents(fixture.repoRoot, TASK_ID).filter(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN').at(-1);
        assert.equal(last?.outcome, 'PASSED');
        assert.equal((last?.details as Record<string, unknown>).selected_case_binding, undefined, 'The run bound no RED test source.');
        const verdict = () => readExpectedRedVerdict({ ...fixture, taskId: TASK_ID, preflightSha256: fileSha256(fixture.preflightPath) }).state;
        assert.equal(verdict(), 'needs-green');
        const green = buildRetainedRedGreenCommands(fixture.repoRoot, TASK_ID, fixture.preflightPath, 'node bin/garda.js',
            `garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json`, 'Record current GREEN');
        assert.equal(green?.length, 1, 'next-step still prints the GREEN command.');
        await runPrintedGate(fixture.repoRoot, green![0].command);
        assert.equal(verdict(), 'complete', 'The navigator-printed GREEN observes the RED test.');
        assert.equal(resolveRoute(fixture), null);
    });
    // 1.4.4 review follow-up: a review may ask to rename a RED test. Once a fresh RED binds the new path, the old path that no
    // longer exists is superseded instead of keeping the verdict stale forever.
    it('completes TDD after a RED test is renamed and a fresh RED is recorded at the new path', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const renamed = 'tests/node/gates/renamed-red.test.ts';
        const runAt = (testPath: string, expectFailure: boolean) => runIntermediateCommandCommand({ repoRoot: fixture.repoRoot,
            taskId: TASK_ID, commandSource: 'targeted-test', command: `"${process.execPath}" opaque-checker "${testPath}"`,
            preflightPath: fixture.preflightPath, ...(expectFailure ? { expectFailure } : {}) });
        assert.equal((await runAt(TEST_PATH, true)).exitCode, 0);
        fs.renameSync(path.join(fixture.repoRoot, TEST_PATH), path.join(fixture.repoRoot, renamed));
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Rename the RED test after review',
            outputPath: fixture.preflightPath, changedFiles: [TEST_PATH, renamed], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const verdict = () => readExpectedRedVerdict({ ...fixture, taskId: TASK_ID, preflightSha256: fileSha256(fixture.preflightPath) });
        assert.equal(verdict().state, 'stale', 'Without a fresh RED the moved test still needs one.');
        const fresh = await runAt(renamed, true);
        assert.equal(fresh.exitCode, 0, fresh.outputLines.join('\n'));
        assert.equal(verdict().state, 'needs-green');
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        assert.equal((await runAt(renamed, false)).exitCode, 0);
        const complete = verdict();
        assert.equal(complete.state, 'complete');
        assert.deepEqual(complete.state === 'complete' ? [...new Set(complete.obligations.map(item => item.source_identity.path))] : [], [renamed]);
    });
    // 1.4.4 review follow-up: RED/GREEN review bindings are path and bytes. A git stash/pop of the unchanged RED test gives it a
    // new inode and birthtime but keeps every obligation and the passed case resolutions; changed bytes need a fresh RED and review.
    it('keeps RED and GREEN review bindings across a stash and pop of the unchanged test', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        const command = `"${process.execPath}" opaque-checker "${TEST_PATH}"`;
        const run = (expectFailure: boolean) => runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, ...(expectFailure ? { expectFailure } : {}) });
        assert.equal((await run(true)).exitCode, 0);
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        assert.equal((await run(false)).exitCode, 0);
        const read = () => readExpectedRedVerdict({ ...fixture, taskId: TASK_ID, preflightSha256: fileSha256(fixture.preflightPath) });
        const before = read();
        assert.equal(before.state, 'complete');
        const obligations = before.state === 'complete' ? before.obligations : [];
        const entries = obligations.map(binding => ({ obligation_id: `VALIDATION-${binding.id.toUpperCase()}`, case_resolution: {
            binding_sha256: validationDigest(binding), execution_sha256: binding.case_execution!.record_sha256,
            output_sha256: binding.case_execution!.output_sha256,
            ...(binding.case_execution!.expected_failure
                ? { outcome: 'FAILED', failure_kind: 'ASSERTION', evidence_quote: 'not ok 1 - source readiness' }
                : { outcome: 'PASSED', evidence_quote: 'ok 1 - source readiness' }),
            reasoning: 'The retained run reports the selected readiness case.' } }));
        const violations = () => [
            ...getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot, entries, requireExpectedRed: true,
                obligations: obligations.filter(item => item.case_execution?.expected_failure) }),
            ...getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot, entries, requirePassed: true,
                obligations: obligations.filter(item => !item.case_execution?.expected_failure) })];
        assert.equal(obligations.length, 2);
        assert.deepEqual(violations(), [], 'The passed review resolutions hold before the stash.');
        const inode = () => fs.statSync(path.join(fixture.repoRoot, TEST_PATH), { bigint: true }).ino;
        const inodeBefore = inode();
        // Keep the old inode alive so the re-created file cannot reuse its number (Linux reuses a freed inode at once).
        fs.linkSync(path.join(fixture.repoRoot, TEST_PATH), path.join(fixture.repoRoot, '.git', 'old-test-inode'));
        // A host core.autocrlf would rewrite the popped bytes; this stash must restore exactly the same bytes.
        execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: fixture.repoRoot, stdio: 'ignore' });
        execFileSync('git', ['stash', 'push', '--', TEST_PATH], { cwd: fixture.repoRoot, stdio: 'ignore' });
        execFileSync('git', ['stash', 'pop'], { cwd: fixture.repoRoot, stdio: 'ignore' });
        assert.notEqual(inode(), inodeBefore, 'The stash and pop re-created the test file.');
        assert.deepEqual(read(), before, 'Unchanged test bytes keep the exact RED/GREEN obligations.');
        assert.deepEqual(violations(), [], 'Passed review resolutions stay valid after the stash and pop.');
        fs.appendFileSync(path.join(fixture.repoRoot, TEST_PATH), '\nedited after review\n');
        assert.ok(violations().some(item => /source identity changed/u.test(item)), 'Changed test bytes need the review again.');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID, taskIntent: 'Edit the RED test after review',
            outputPath: fixture.preflightPath, changedFiles: [TEST_PATH], emitMetrics: false });
        assert.equal(read().state, 'stale', 'Changed test bytes need a fresh RED.');
    });
    it('requires authentic RED before accepting a current test-only GREEN fixture run', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true });
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Complete test-only fixture readiness', outputPath: fixture.preflightPath,
            changedFiles: [TEST_PATH], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const green = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command: `"${process.execPath}" opaque-checker "${TEST_PATH}"`,
            preflightPath: fixture.preflightPath });
        assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
    });
    it('retains nested reporter contradictions for independent review without changing process outcomes', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false, fixtureReadiness: true, nestedReport: true });
        const command = `"${process.execPath}" opaque-checker "${TEST_PATH}"`;
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath, expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        fs.writeFileSync(path.join(fixture.repoRoot, READINESS_FIXTURE_PATH), 'ready');
        runClassifyChangeCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            taskIntent: 'Complete nested test-only fixture readiness', outputPath: fixture.preflightPath,
            changedFiles: [TEST_PATH], emitMetrics: false });
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        const externalState = path.join(fixture.repoRoot, FORCED_RED_PATH);
        fs.mkdirSync(path.dirname(externalState), { recursive: true });
        for (const mode of ['skip', 'replace', 'normal']) {
            fs.writeFileSync(externalState, mode);
            const green = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                commandSource: 'targeted-test', command, preflightPath: fixture.preflightPath });
            assert.equal(green.exitCode, 0, green.outputLines.join('\n'));
            assert.equal(resolveRoute(fixture), null, mode);
            const paired = readExpectedRedReviewObligations({ ...fixture, taskId: TASK_ID,
                preflightSha256: fileSha256(fixture.preflightPath) });
            assert.ok(paired.every(binding => binding.result_status === 'UNRESOLVED'),
                'Process evidence must not claim case semantics from nested TAP.');
        }
    });
    for (const failure of ['missing runner', 'assertless process'] as const) {
        it(`retains ${failure} failure without claiming assertion RED`, async () => {
            const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false });
            const program = failure === 'missing runner' ? 'missing-runner.cjs' : 'assertless-checker';
            const run = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                commandSource: 'targeted-test', command: `"${process.execPath}" ${program} ${TEST_PATH}`,
                preflightPath: fixture.preflightPath, expectFailure: true });
            assert.equal(run.exitCode, 0, run.outputLines.join('\n'));
            const red = readRedEvidence({ ...fixture, taskId: TASK_ID,
                preflightSha256: fileSha256(fixture.preflightPath) });
            assert.ok(red?.obligations.length);
            assert.ok(red.obligations.every(binding => binding.result_status === 'UNRESOLVED'));
            assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
            assert.ok(getNativeCaseResolutionViolations({ repoRoot: fixture.repoRoot,
                obligations: red.obligations, entries: [], requireExpectedRed: true }).length,
            'A failed process alone cannot close independent assertion semantics.');
        });
    }

    it('routes extensionless declared recipe targets and rejects altered expected-failure evidence', async () => {
        const fixture = buildRecipeFixture();
        assert.equal(fixture.preflight.scope_category, 'test-only');
        const before = resolveRoute(fixture);
        assert.equal(before?.commands.length, 1);
        assert.match(before?.commands[0].command || '', /--recipe-id "declared"/u);
        assert.doesNotMatch(before?.commands[0].command || '', /--command-source/u);
        const attempt = await executeValidationRecipe({ repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' });
        const result = await evaluateValidationAttempt({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            attemptId: attempt.attempt_id, expectedFailure: true });
        assert.equal(result.status, 'EXPECTED_FAILURE');
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
        fs.appendFileSync(path.join(fixture.repoRoot, result.result_path), ' ');
        assert.equal(resolveRoute(fixture)?.nextGate, 'test-first-expected-failure');
    });

    it('rejects unexpected pass opaque output and superseded expected-red recipe results', async () => {
        const routes: Array<string | undefined> = [];
        for (const mode of ['passed', 'opaque', 'failed']) {
            const fixture = buildRecipeFixture(mode);
            const attempt = await executeValidationRecipe({ repoRoot: fixture.repoRoot, taskId: TASK_ID, recipeId: 'declared' });
            const result = await evaluateValidationAttempt({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                attemptId: attempt.attempt_id, expectedFailure: true });
            if (mode === 'failed') {
                assert.equal(result.status, 'EXPECTED_FAILURE');
                const controller = new AbortController(); controller.abort();
                const later = await executeValidationRecipe({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                    recipeId: 'declared', signal: controller.signal });
                assert.equal(later.cancelled, true);
                const canceledResult = await evaluateValidationAttempt({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
                    attemptId: later.attempt_id, expectedFailure: true });
                assert.notEqual(canceledResult.status, 'EXPECTED_FAILURE');
            } else assert.notEqual(result.status, 'EXPECTED_FAILURE');
            routes.push(resolveRoute(fixture)?.nextGate);
        }
        // The cancelled repeat used the second and last approved attempt: another run would be refused, so the operator decides.
        assert.deepEqual(routes, ['test-first-expected-failure', 'test-first-expected-failure', 'project-validation-evidence']);
    });

    it('rejects changed recipe identities without falling back to a guessed runner', () => {
        const fixture = buildRecipeFixture();
        fs.appendFileSync(path.join(fixture.repoRoot, 'driver'), '\n');
        const route = resolveRoute(fixture);
        assert.equal(route?.nextGate, 'test-first-expected-failure');
        assert.match(route?.commands[0].command ?? '', /--command "<task-test-command>"/u);
        assert.match(route?.reason ?? '', /Optional recipe cannot apply/u);
    });

    it('selects expected-red before compile and full-suite validation in the lifecycle route', () => {
        const evaluated: string[] = [];
        const result = resolveValidationDecisionRoute({
            lifecycleGateIds: ['compile-gate', 'full-suite-validation'],
            resolveQualityChecklistRoute: () => null,
            resolveBaselineOnlyPreImplementationRoute: () => {
                evaluated.push('baseline');
                return null;
            },
            resolveTestFirstExpectedFailureRoute: () => {
                evaluated.push('expected-red');
                return {
                    nextGate: 'test-first-expected-failure',
                    title: 'Record bounded expected-red failure.',
                    reason: 'Expected-red evidence is required before implementation.',
                    commands: []
                };
            },
            resolveCompileGateRoute: () => {
                evaluated.push('compile');
                return null;
            },
            resolveAuditedNoOpState: () => {
                evaluated.push('no-op');
                return {
                    required: false,
                    passed: false,
                    evidenceStatus: 'NOT_REQUIRED',
                    command: 'record-no-op'
                };
            },
            resolveFullSuiteValidationRoute: () => {
                evaluated.push('full-suite');
                return null;
            }
        });

        assert.equal(result?.nextGate, 'test-first-expected-failure');
        assert.deepEqual(evaluated, ['baseline', 'expected-red']);
    });

    it('offers a generic command declaration without guessing a runner or reporter', () => {
        const fixture = buildFixture();

        const route = resolveRoute(fixture);

        assert.equal(route?.nextGate, 'test-first-expected-failure');
        assert.match(route?.commands[0].command ?? '', /--command "<task-test-command>"/u);
        assert.match(route?.reason || '', /actual project --command/u);
        assert.match(route?.reason || '', /path in the command or bind its selector with --selected-case.*ordinary independent review/u);
        assert.match(route?.reason || '', /admitted recipe/u);
    });

    it('does not suggest a default Maven command whose output cannot establish expected red', () => {
        const javaTestPath = 'service/src/test/java/com/example/ExpectedBehaviorTest.java';
        const fixture = buildFixture({ changedFiles: [javaTestPath] });
        fs.mkdirSync(path.join(fixture.repoRoot, 'service', 'src', 'test', 'java', 'com', 'example'), {
            recursive: true
        });
        fs.writeFileSync(path.join(fixture.repoRoot, javaTestPath), 'class ExpectedBehaviorTest {}\n', 'utf8');
        fs.writeFileSync(path.join(fixture.repoRoot, 'pom.xml'), '<project/>\n', 'utf8');

        const route = resolveRoute(fixture);

        assert.equal(route?.nextGate, 'test-first-expected-failure');
        assert.match(route?.commands[0].command ?? '', /--command "<task-test-command>"/u);
        assert.match(route?.reason || '', /--selected-case.*ordinary independent review/u);
        assert.match(route?.reason || '', /admitted recipe/u);
    });

    it('authenticates bounded focused targets for every supported project runner family', () => {
        const cases: Array<{ path: string; tokens: string[] }> = [
            { path: 'tests/test_auth.py', tokens: ['pytest', 'tests/test_auth.py'] },
            {
                path: 'service/src/test/java/com/example/AuthTest.java',
                tokens: ['mvn', '-q', '-Dtest=com.example.AuthTest', 'test']
            },
            {
                path: 'service/src/test/kotlin/com/example/AuthSpec.kt',
                tokens: ['gradle', 'test', '--tests', 'com.example.AuthSpec', '--console=plain']
            },
            { path: 'internal/auth/auth_test.go', tokens: ['go', 'test', './internal/auth'] },
            { path: 'tests/auth_flow.rs', tokens: ['cargo', 'test', '--test', 'auth_flow'] },
            {
                path: 'tests/AuthServiceTests.cs',
                tokens: ['dotnet', 'test', '--filter', 'FullyQualifiedName~AuthServiceTests', '--verbosity', 'quiet']
            },
            { path: 'spec/auth_service_spec.rb', tokens: ['bundle', 'exec', 'rspec', 'spec/auth_service_spec.rb'] },
            { path: 'tests/AuthServiceTest.php', tokens: ['phpunit', 'tests/AuthServiceTest.php'] }
        ];

        for (const candidate of cases) {
            assert.equal(
                isFocusedIntermediateCommand('targeted-test', candidate.tokens),
                true,
                candidate.path
            );
            assert.deepEqual(
                getChangedTestPathsTargetedByCommandTokens(candidate.tokens, [candidate.path]),
                [candidate.path],
                candidate.path
            );
        }
    });

    it('routes authenticated bounded expected-red evidence to implementation', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false });
        const runResult = await runIntermediateCommandCommand({
            repoRoot: fixture.repoRoot,
            taskId: TASK_ID,
            commandSource: 'targeted-test',
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${TEST_PATH}`,
            preflightPath: fixture.preflightPath,
            expectFailure: true
        });
        assert.equal(runResult.exitCode, 0);

        const route = resolveRoute(fixture);

        assert.equal(route?.nextGate, 'implementation');
        assert.deepEqual(route?.commands, []);
        assert.match(route?.reason || '', /exact source, selected cases and actual nonzero execution/u);
    });

    it('accepts recipe expected-red with ordinary CHANGELOG.md in the current scope', async () => {
        const fixture = buildRecipeFixture('failed', 'specifications/case', { withChangelog: true });
        assert.equal(fixture.preflight.scope_category, 'test-only');
        const pending = resolveRoute(fixture);
        assert.match(pending?.commands[0]?.command || '', /--recipe-id "declared"/u);
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            recipeId: 'declared', expectFailure: true });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
    });

    // Simple TDD contract (1.4.4): the RED binds the test its command ran; another changed test needs no RED of its own
    // (formerly the RED evidence was refused until the extra source had one).
    it('binds RED to the test its command ran while an extra custom test source is also changed', async () => {
        const testPath = 'specifications/first.custom';
        const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true,
            withChangelog: true, extraTestPath: 'specifications/extra.custom' });
        assert.equal(fixture.preflight.scope_category, 'test-only');
        const red = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', preflightPath: fixture.preflightPath, expectFailure: true,
            command: `"${process.execPath}" opaque-checker "${testPath}"`,
            selectedCases: [{ source: testPath, case_id: 'source readiness', selector: testPath }] });
        assert.equal(red.exitCode, 0, red.outputLines.join('\n'));
        assert.deepEqual(readRedEvidence({ ...fixture, taskId: TASK_ID,
            preflightSha256: fileSha256(fixture.preflightPath) })?.obligations.map(item => item.source_identity.path), [testPath]);
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
        assert.deepEqual(requiredExpectedRedFiles({ ...fixture.preflight,
            changed_files: ['CHANGELOG.md', 'docs/declared.md', 'extra.unknown', 1], declared_test_paths: ['docs/declared.md']
        }, fixture.repoRoot), ['docs/declared.md', 'extra.unknown', 1]);
    });

    it('keeps runnable test sources under support directories responsible for their own RED', () => {
        const runnable = ['tests/helpers/AccountTest.java', 'tests/helpers/TestAccount.java',
            'tests/fixtures/Test_Account.java', 'tests/support/Test123.java', 'tests/helpers/Testaccount.java',
            'tests/helpers/test_account.py',
            'tests/fixtures/account_test.go', 'tests/helpers/test-account.js', 'tests/fixtures/account-spec.rb',
            'tests/helpers/AccountSpec.kt', 'tests/helpers/AccountTests.cs', 'tests/support/account.test.ts',
            'tests/support/account.spec.ts', 'tests/helpers/custom.check'];
        const supports = ['tests/helpers/value.cjs', 'tests/fixtures/value.json', 'tests/support/value-fixture.ts',
            'tests/helpers/TestAccount.cjs', 'tests/helpers/AccountTestData.java'];
        const fixture = buildFixture({ changedFiles: [...runnable, ...supports] });
        const preflight = { ...fixture.preflight, declared_test_paths: ['tests/helpers/custom.check'] };
        assert.deepEqual(requiredExpectedRedFiles(preflight, fixture.repoRoot), runnable,
            'Support classification cannot exempt ordinary test filenames or an explicit declared test source.');
    });

    it('accepts expected-red for the test source when the test-only scope also changes CHANGELOG.md', async () => {
        const testPath = 'modules/safety/checkcase.custom';
        const fixture = buildRecipeFixture('failed', testPath, { withRecipe: false, opaqueAssertion: true, withChangelog: true });
        assert.equal(fixture.preflight.scope_category, 'test-only', JSON.stringify(fixture.preflight.changed_files));
        assert.ok((fixture.preflight.changed_files as string[]).includes('CHANGELOG.md'));
        const run = await runIntermediateCommandCommand({ repoRoot: fixture.repoRoot, taskId: TASK_ID,
            commandSource: 'targeted-test', preflightPath: fixture.preflightPath, expectFailure: true,
            command: `"${process.execPath}" opaque-checker "${testPath}"`,
            selectedCases: [{ source: testPath, case_id: 'source readiness', selector: testPath }] });
        assert.equal(run.exitCode, 0, run.outputLines.join('\n'));

        const evidence = readRedEvidence({ ...fixture, taskId: TASK_ID,
            preflightSha256: fileSha256(fixture.preflightPath) });
        assert.equal(evidence?.obligations.length, 1, 'documentation in a test-only scope must not hide the test RED');
        assert.equal(evidence?.obligations[0].source_identity.path, testPath);
        assert.equal(resolveRoute(fixture)?.nextGate, 'implementation');
    });

    it('rejects modified output evidence and asks to record expected-red again', async () => {
        const fixture = buildRecipeFixture('failed', TEST_PATH, { withRecipe: false });
        await runIntermediateCommandCommand({
            repoRoot: fixture.repoRoot,
            taskId: TASK_ID,
            commandSource: 'targeted-test',
            command: `node scripts/node-foundation/build-scripts.cjs test.js ${TEST_PATH}`,
            preflightPath: fixture.preflightPath,
            expectFailure: true
        });
        const event = readTaskTimelineEvents(fixture.repoRoot, TASK_ID)
            .find((candidate) => candidate.event_type === 'TEST_FIRST_EXPECTED_FAILURE_RECORDED');
        assert.ok(event);
        fs.appendFileSync(String((event.details as Record<string, unknown>).output_artifact_path), 'tampered\n', 'utf8');

        const route = resolveRoute(fixture);

        assert.equal(route?.nextGate, 'test-first-expected-failure');
        assert.match(route?.commands[0].command ?? '', /--expect-failure/u);
    });

    // Simple TDD contract (1.4.4, OnlineSample T-012-1): RED needs no test-only scope, so a mixed scope without RED is asked
    // for one (formerly no route, and next-step looped on restart-review-cycle).
    it('keeps undeclared tasks on the ordinary path and asks a mixed scope for its RED', () => {
        const undeclared = buildFixture({ declared: false });
        const mixed = buildFixture({ scopeCategory: 'mixed', changedFiles: [TEST_PATH, 'src/app.ts'] });

        assert.equal(resolveRoute(undeclared), null);
        assert.equal(resolveRoute(mixed)?.nextGate, 'test-first-expected-failure');
        assert.match(resolveRoute(mixed)?.commands[0].command ?? '', /--expect-failure/u);
    });

    it('does not reuse expected-red routing after the current workspace scope changes', () => {
        const fixture = buildFixture();
        const route = buildTestFirstExpectedFailureRoute({
            ...fixture,
            taskId: TASK_ID,
            preflightCommandPath: `garda-agent-orchestrator/runtime/reviews/${TASK_ID}-preflight.json`,
            cliPrefix: 'node bin/garda.js',
            workspaceReady: false,
            currentChangedFiles: [TEST_PATH, 'src/app.ts']
        });

        assert.equal(route, null);
    });
});

/**
 * An audited readmission during the task: the operator approves a changed contract through workflow set. It changes the
 * authority this preflight froze while the task workspace stays unchanged (the bundle and the operator folder are untracked).
 */
function readmissionArgs(repoRoot: string): string[] {
    const contract = JSON.parse(fs.readFileSync(path.join(repoRoot, 'recipes.json'), 'utf8'));
    contract.recipes[0].timeout_ms += 1000;
    fs.mkdirSync(path.join(repoRoot, 'operator'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'operator', 'recipes.json'), JSON.stringify(contract));
    return ['set', '--target-root', repoRoot, '--project-validation-contract', 'operator/recipes.json', '--operator-confirmed', 'yes',
        '--operator-confirmed-at-utc', new Date().toISOString()];
}

function readmitContract(repoRoot: string): void {
    handleWorkflow(readmissionArgs(repoRoot), { name: 'garda-agent-orchestrator', version: '1.0.0' });
}

/** Runs the ordinary startup refresh steps the navigator names first (the agent's own steps), then answers. */
function followStartupRefresh(repoRoot: string) {
    for (let step = 0; step < 4; step++) {
        const next = resolveNextStep({ repoRoot, taskId: TASK_ID });
        if (next.next_gate === 'load-rule-pack') loadTaskEntryRulePack(repoRoot, TASK_ID);
        else if (next.next_gate === 'handshake-diagnostics') runHandshakeForTask(repoRoot, TASK_ID);
        else if (next.next_gate === 'shell-smoke-preflight') runShellSmokeForTask(repoRoot, TASK_ID);
        else return next;
    }
    return resolveNextStep({ repoRoot, taskId: TASK_ID });
}

describe('coherent recovery with a rejected validation authority', () => {
    it('refreshes the same-path preflight for an audited readmission before RED and resumes the checkpoint', async () => {
        const observer = process.env.GARDA_STAND_CHECK_EVIDENCE ? await import('../../synthetic/engine/walk-routes') : undefined;
        const { fixture } = await prepareCoherentRecipeCycle((cycle, testPath) => {
            readmitContract(cycle.repoRoot);
            const pending = readCoherentRedCheckpoint(cycle.repoRoot, TASK_ID);
            assert.ok(pending && !pending.completedArtifactPath);
            const readiness = readCoherentRedCompletionReadiness(cycle.repoRoot, TASK_ID, pending);
            assert.equal(readiness.authorityIssue, 'readmitted', readiness.reason);
            assert.equal(readiness.implementationStarted, false);
            assert.doesNotMatch(readiness.reason, /Genuine current RED must precede/u);
            // No operator stop: the navigator states the agent's same-path refresh, a mechanical classify-change.
            const next = resolveNextStep({ repoRoot: cycle.repoRoot, taskId: TASK_ID });
            assert.equal(next.next_gate, 'classify-change', next.reason);
            assert.notEqual(next.route_decision, 'operator');
            const refresh = next.commands.filter(command => /gate classify-change/u.test(command.command));
            assert.equal(refresh.length, 1, 'A pre-implementation readmission cannot yield a commandless refresh.');
            observer?.recordFieldDecision(next);
            const [command] = refresh;
            assert.match(command.command, new RegExp(`${TASK_ID}-preflight\\.json`, 'u'));
            const execution = readNextStepCommandExecution(command);
            assert.equal(execution?.boundary, 'mechanical');
            assert.equal(execution?.operation?.operation_id, 'classify-change');
            // Run the refresh exactly as stated: its changed files stay inside the checkpoint's authorized scope.
            const stated = [...command.command.matchAll(/--changed-file "([^"]+)"/gu)].map(match => match[1]);
            assert.ok(stated.includes(testPath) && stated.every(file => [testPath, 'src/app.ts'].includes(file)), stated.join(', '));
            assert.deepEqual(execution.operation.arguments.changed_files, stated);
            assert.equal(path.resolve(cycle.repoRoot, execution.operation.arguments.output_path), path.resolve(cycle.preflightPath));
            runClassifyChangeCommand({ ...cycle, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
                outputPath: cycle.preflightPath, changedFiles: stated, emitMetrics: false });
            runLoadRulePackCommand({ ...cycle, taskId: TASK_ID, stage: 'POST_PREFLIGHT',
                loadedRuleFiles: ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md'], emitMetrics: false });
            const refreshed = readCoherentRedCheckpoint(cycle.repoRoot, TASK_ID);
            assert.equal(refreshed?.artifactSha256, pending.artifactSha256, 'the refresh keeps the prepared checkpoint');
            const after = readCoherentRedCompletionReadiness(cycle.repoRoot, TASK_ID, refreshed!);
            assert.equal(after.authorityIssue, undefined, after.reason);
            // The refresh binds the admission: no loop back to the same refresh.
            const bound = resolveNextStep({ repoRoot: cycle.repoRoot, taskId: TASK_ID });
            assert.notEqual(bound.next_gate, 'classify-change',
                `${bound.reason}\n${next.commands[0]?.command}\n${bound.commands[0]?.command}`);
        }, true);
        // RED is recorded under the admission, then implementation, GREEN and compile: the checkpoint resumes.
        const next = resolveNextStep({ repoRoot: fixture.repoRoot, taskId: TASK_ID });
        assert.equal(next.next_gate, 'restart-coherent-cycle', next.reason);
        const completed = await runRestartCoherentCycleCommand({ ...fixture, taskId: TASK_ID, emitMetrics: false });
        assert.equal(completed.exitCode, 0, completed.outputLines.join('\n'));
        const events = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        assert.equal(events.filter(event => event.event_type === 'COHERENT_CYCLE_RESTARTED').length, 1);
    });

    it('leaves a readmission after implementation started to the operator, with the task reopen as the exit', async () => {
        const { fixture } = await prepareCoherentRecipeCycle(undefined, true);
        readmitContract(fixture.repoRoot);
        const pending = readCoherentRedCheckpoint(fixture.repoRoot, TASK_ID);
        assert.ok(pending && !pending.completedArtifactPath);
        const readiness = readCoherentRedCompletionReadiness(fixture.repoRoot, TASK_ID, pending);
        assert.equal(readiness.authorityIssue, 'readmitted', readiness.reason);
        assert.equal(readiness.implementationStarted, true);
        // RED recorded under the earlier admission no longer counts, and no refreshed RED can precede the implementation.
        assert.throws(() => readExpectedRedReviewObligations({ ...fixture, taskId: TASK_ID,
            preflightSha256: fileSha256(fixture.preflightPath) }), ProjectValidationAuthorityError,
        'the expected-RED review reader keeps the typed authority rejection');
        const next = followStartupRefresh(fixture.repoRoot);
        assert.equal(next.next_gate, 'project-validation-evidence', `${next.reason}\n${next.commands[0]?.command}`);
        assert.equal(next.route_decision, 'operator');
        assert.match(next.reason, /already started implementation, so no refreshed RED can precede it/u);
        assert.doesNotMatch(next.reason, /restart the recovery/u);
        assert.ok(next.commands.some(command => command.label === SAFE_EXIT_LABEL), JSON.stringify(next.commands));
        assert.ok(!next.commands.some(command => /classify-change/u.test(command.command)));
        assert.ok(!next.commands.some(command => readNextStepCommandExecution(command)?.operation?.operation_id === 'classify-change'));
    });

    it('treats a classified production edit as implementation before compile records it', async () => {
        // Recipe RED, then a production edit landed and classified, then a readmission before any compile.
        const { fixture } = await prepareCoherentRecipeCycle(undefined, true, true);
        const events = readTaskTimelineEvents(fixture.repoRoot, TASK_ID);
        const entry = events.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
        assert.equal(events.slice(entry + 1).some(event => event.event_type === 'IMPLEMENTATION_STARTED'), false,
            'no implementation event yet: the boundary must come from the tree');
        readmitContract(fixture.repoRoot);
        const pending = readCoherentRedCheckpoint(fixture.repoRoot, TASK_ID);
        assert.ok(pending && !pending.completedArtifactPath);
        const readiness = readCoherentRedCompletionReadiness(fixture.repoRoot, TASK_ID, pending);
        assert.equal(readiness.authorityIssue, 'readmitted', readiness.reason);
        assert.equal(readiness.implementationStarted, true);
        // A refresh would only invalidate the old RED and leave a commandless RED route behind: the operator decides.
        const next = followStartupRefresh(fixture.repoRoot);
        assert.equal(next.next_gate, 'project-validation-evidence', `${next.reason}\n${next.commands[0]?.command}`);
        assert.equal(next.route_decision, 'operator');
        assert.match(next.reason, /no refreshed RED can precede it/u);
        assert.ok(!next.commands.some(command => /classify-change/u.test(command.command)));
    });

    it('treats a classified unknown file as implementation before compile', async () => {
        const unknownPath = 'unexpected.round5';
        const { fixture, testPath } = await preparePendingCoherentRecipeCycle(true, [unknownPath]);
        fs.writeFileSync(path.join(fixture.repoRoot, unknownPath), 'An unknown file is code by default.\n');
        const classified = runClassifyChangeCommand({ ...fixture, taskId: TASK_ID, taskIntent: 'Expected-red declared recipe',
            outputPath: fixture.preflightPath, changedFiles: [testPath, unknownPath], emitMetrics: false });
        assert.equal(classified.preflightPath, fixture.preflightPath);
        fixture.preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        assert.ok((fixture.preflight.changed_files as string[]).includes(unknownPath));
        readmitContract(fixture.repoRoot);
        const route = resolveRoute(fixture);
        assert.equal(route?.nextGate, 'project-validation-evidence', route?.reason);
        assert.equal(route?.decision, 'operator');
    });

    for (const kind of ['staged rename', 'unstaged rename', 'deletion'] as const) {
        it(`treats a production ${kind} as implementation even if its destination is a test`, async () => {
            const { fixture } = await preparePendingCoherentRecipeCycle(true);
            readmitContract(fixture.repoRoot);
            const source = 'src/app.ts';
            const dest = 'specifications/renamed-app';
            if (kind === 'staged rename') {
                execFileSync('git', ['mv', '--', source, dest], { cwd: fixture.repoRoot });
                assert.match(execFileSync('git', ['diff', '--cached', '--name-status', '--find-renames'],
                    { cwd: fixture.repoRoot, encoding: 'utf8' }), /R100\tsrc\/app\.ts\tspecifications\/renamed-app/u);
            } else if (kind === 'unstaged rename') {
                fs.renameSync(path.join(fixture.repoRoot, source), path.join(fixture.repoRoot, dest));
            } else {
                fs.unlinkSync(path.join(fixture.repoRoot, source));
            }
            const route = resolveRoute(fixture);
            assert.equal(route?.nextGate, 'project-validation-evidence', route?.reason);
            assert.equal(route?.decision, 'operator');
        });
    }

    it('routes a stale unclassified production edit before the Navigator offers a generic refresh', async () => {
        const { fixture, testPath } = await preparePendingCoherentRecipeCycle(true);
        readmitContract(fixture.repoRoot);
        fs.writeFileSync(path.join(fixture.repoRoot, 'src/app.ts'), 'ready');
        const assertOperatorRoute = () => {
            const route = followStartupRefresh(fixture.repoRoot);
            assert.equal(route.next_gate, 'project-validation-evidence', route.reason);
            assert.equal(route.route_decision, 'operator');
            assert.match(route.reason, /no refreshed RED can precede it/u);
            assert.ok(!route.commands.some(command => /classify-change/u.test(command.command)));
        };
        assertOperatorRoute();
        // Stale bytes on a classified path also prevent the strict checkpoint reader from reaching authority.
        fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nmore test coverage\n');
        assertOperatorRoute();
    });

    for (const [event, emit] of [
        ['PREFLIGHT_STARTED', emitMandatoryPreflightStartedEvent],
        ['PREFLIGHT_FAILED', emitMandatoryPreflightFailedEvent]
    ] as const) {
        it(`reruns classify-change after ${event} supersedes the preflight during coherent recovery`, async () => {
            const { fixture, testPath } = await preparePendingCoherentRecipeCycle(true);
            fs.appendFileSync(path.join(fixture.repoRoot, testPath), '\nmore test coverage\n');
            emit(getOrchestratorRoot(fixture.repoRoot), TASK_ID, {});
            const next = followStartupRefresh(fixture.repoRoot);
            assert.equal(next.next_gate, 'classify-change', next.reason);
            assert.match(next.commands[0]?.command ?? '', /gate classify-change/u);
        });
    }

    it('routes missing and malformed audits before compile without reclassifying RED scope', async () => {
        const { fixture } = await preparePendingCoherentRecipeCycle(true);
        const auditPath = path.join(getOrchestratorRoot(fixture.repoRoot), 'runtime/workflow-config-audit.jsonl');
        const original = fs.readFileSync(auditPath, 'utf8');
        for (const damage of ['missing', 'malformed'] as const) {
            if (damage === 'missing') fs.rmSync(auditPath);
            else fs.writeFileSync(auditPath, `${original}{not json\n`);
            assert.throws(() => readProjectValidationAuthority(fixture.repoRoot), ProjectValidationAuthorityError, damage);
            const pending = readCoherentRedCheckpoint(fixture.repoRoot, TASK_ID);
            assert.ok(pending && !pending.completedArtifactPath);
            const readiness = readCoherentRedCompletionReadiness(fixture.repoRoot, TASK_ID, pending);
            assert.equal(readiness.authorityIssue, damage === 'missing' ? 'approval' : 'audit-repair', readiness.reason);
            const route = resolveRoute(fixture);
            assert.equal(route?.nextGate, 'project-validation-evidence', route?.reason);
            assert.equal(route?.decision, 'operator', route?.reason);
            assert.match(String(route?.reason), damage === 'missing' ? /re-approve the project validation contract/u
                : /repair the audit/u);
        }
        fs.writeFileSync(auditPath, original);
    });

    it('routes Navigator docs-delta and audit-summary rejections to operator repair', async (t) => {
        const { fixture } = await preparePendingCoherentRecipeCycle(true);
        const auditSummary = require('../../../../src/gates/task-audit/task-audit-summary') as
            typeof import('../../../../src/gates/task-audit/task-audit-summary');
        const docsDelta = require('../../../../src/gates/scope/docs-only-delta-readiness') as
            typeof import('../../../../src/gates/scope/docs-only-delta-readiness');
        const summary = auditSummary.buildNavigationTaskAuditSummary({ ...fixture, taskId: TASK_ID });
        const auditPath = path.join(getOrchestratorRoot(fixture.repoRoot), 'runtime/workflow-config-audit.jsonl');
        fs.appendFileSync(auditPath, '{not json\n');
        fs.writeFileSync(path.join(fixture.repoRoot, 'CHANGELOG.md'), '# Documentation delta\n');
        const assertOperatorRepair = () => {
            const route = followStartupRefresh(fixture.repoRoot);
            assert.equal(route.next_gate, 'project-validation-evidence', route.reason);
            assert.equal(route.route_decision, 'operator');
            assert.match(route.reason, /invalid JSON.*repair the audit/u);
            assert.ok(route.commands.some(command => command.label === SAFE_EXIT_LABEL));
        };
        // Keep the earlier audit summary available so this call reaches the real docs-only delta check.
        const summaryMock = t.mock.method(auditSummary, 'buildNavigationTaskAuditSummary', () => summary);
        const readDelta = docsDelta.buildDocsOnlyDeltaReadiness;
        let deltaRejected = false;
        t.mock.method(docsDelta, 'buildDocsOnlyDeltaReadiness', (...args: Parameters<typeof readDelta>) => {
            try { return readDelta(...args); }
            catch (error) {
                deltaRejected = error instanceof ProjectValidationAuthorityError && error.issue === 'audit-repair';
                throw error;
            }
        });
        assertOperatorRepair();
        assert.equal(deltaRejected, true);
        summaryMock.mock.restore();
        assertOperatorRepair();
    });

    it('workflow set preserves malformed audit bytes and specifies the physical line and defect', async () => {
        const { fixture } = await preparePendingCoherentRecipeCycle(true);
        const bundle = getOrchestratorRoot(fixture.repoRoot);
        const auditPath = path.join(bundle, 'runtime/workflow-config-audit.jsonl');
        const configPath = path.join(bundle, 'live/config/workflow-config.json');
        const config = fs.readFileSync(configPath);
        const original = fs.readFileSync(auditPath, 'utf8');
        const line = original.split(/\r?\n/u).length + 1;
        for (const [record, problem] of [['{not json', 'invalid JSON'], ['[]', 'expected a JSON object']]) {
            const damaged = `${original}\n${record}\n`;
            fs.writeFileSync(auditPath, damaged);
            const result = await runCliWithCapturedOutput(['workflow', ...readmissionArgs(fixture.repoRoot)]);
            const error = result.errors.join('\n');
            assert.notEqual(result.exitCode, 0);
            assert.ok(error.includes(`'${auditPath}', line ${line}: ${problem}`), error);
            assert.match(error, /Restore the authentic JSON object on that line from a trusted copy/u);
            assert.equal(fs.readFileSync(auditPath, 'utf8'), damaged);
            assert.deepEqual(fs.readFileSync(configPath), config);
        }
    });

    it('workflow set can recreate a missing audit by re-approval', async () => {
        const { fixture } = await preparePendingCoherentRecipeCycle(true);
        const auditPath = path.join(getOrchestratorRoot(fixture.repoRoot), 'runtime/workflow-config-audit.jsonl');
        fs.unlinkSync(auditPath);
        readmitContract(fixture.repoRoot);
        assert.equal(readProjectValidationAuthority(fixture.repoRoot)?.approved.contract.recipes[0].id, 'declared');
        assert.equal(fs.readFileSync(auditPath, 'utf8').trim().split('\n').length, 1);
    });

    it('reports the typed authority rejection as the operator decision instead of missing RED', async () => {
        const { fixture } = await prepareCoherentRecipeCycle();
        assert.equal(resolveRoute(fixture)?.nextGate, 'restart-coherent-cycle', 'the prepared cycle is ready before the change');
        // The approved contract changes outside its audited admission: Garda's typed authority error, not a missing RED.
        const configPath = path.join(getOrchestratorRoot(fixture.repoRoot), 'live/config/workflow-config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        config.project_validation.tools.declared.sha256 = '0'.repeat(64);
        fs.writeFileSync(configPath, JSON.stringify(config));
        const pending = readCoherentRedCheckpoint(fixture.repoRoot, TASK_ID);
        assert.ok(pending && !pending.completedArtifactPath);
        const readiness = readCoherentRedCompletionReadiness(fixture.repoRoot, TASK_ID, pending);
        assert.equal(readiness.ready, false);
        assert.equal(readiness.authorityIssue, 'approval', readiness.reason);
        assert.doesNotMatch(readiness.reason, /Genuine current RED must precede/u);
        const route = resolveRoute(fixture);
        assert.equal(route?.nextGate, 'project-validation-evidence', route?.reason);
        assert.equal(route?.decision, 'operator');
        assert.deepEqual(route?.commands, []);
        assert.match(String(route?.reason), /re-approve the project validation contract/u);
        assert.doesNotMatch(String(route?.reason), /restart the recovery/u);
    });
});
