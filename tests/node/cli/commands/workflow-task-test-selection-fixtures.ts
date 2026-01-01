import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { materializeRecordedOutOfScopeFollowUps } from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { buildDefaultWorkflowConfig, normalizeOptionalQualityChecksConfig } from '../../../../src/core/workflow-config';
import { writeProtectedControlPlaneManifest } from '../../../../src/gates/shared/helpers';
import {
    createTempRepo, initializeGitRepo, loadPostPreflightRulePack, loadTaskEntryRulePack,
    runClassifyChangeCommand, runEnterTaskMode, runHandshakeForTask, runShellSmokeForTask, seedInitAnswers,
    writeBalancedProfilesConfig
} from './gate-test-helpers';
import { runCompileGateCommand, runFullSuiteValidationCommand } from '../../../../src/cli/commands/gates';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';

export const TASK_ID = 'T-TEST-SELECTION-1';
export const TARGET = 'tests/widget.test.js';
export const SECOND_TARGET = 'tests/widget-regression.test.js';
export const SOURCE = 'src/widget.js';
export const HELD_TASK_ID = 'T-TEST-SELECTION-HELD';
export const HELD_SOURCE = 'src/held-widget.js';
export const HELD_TARGET = 'tests/held-widget.test.js';
export const PACKAGE_JSON = { name: 'garda-agent-orchestrator', version: '1.0.0' };

export function capture<T>(run: () => T): T {
    const log = console.log;
    console.log = () => undefined;
    try { return run(); } finally { console.log = log; }
}

export function fixture(options: { free?: boolean; notes?: string; caseReview?: 'expected-red' | 'recipe'; compileSource?: boolean; prompt?: boolean; legacy?: boolean; enabled?: boolean; heldOwner?: boolean; noPlanned?: boolean; disableQuality?: boolean; unrelatedFailure?: boolean; flakyUnrelated?: boolean; mutateSelectionDuringFailure?: boolean; afterCompile?: boolean; broadConfigured?: boolean; suppressTestReview?: boolean; baselineVersion?: string; unsignedHistoryPrefix?: boolean; regression?: string } = {}) {
    const root = createTempRepo();
    const bundle = path.join(root, 'garda-agent-orchestrator');
    const configPath = path.join(bundle, 'live/config/workflow-config.json');
    const originalCwd = process.cwd();
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, SOURCE), options.regression ? 'exports.widget = 1;\n' : 'export const widget = 1;\n');
    fs.writeFileSync(path.join(root, HELD_SOURCE), 'export const heldWidget = 2;\n');
    fs.writeFileSync(path.join(root, HELD_TARGET), "require('node:test').test('held widget', () => {});\n");
    for (const target of [TARGET, SECOND_TARGET]) {
        fs.writeFileSync(path.join(root, target), "const test = require('node:test'); const assert = require('node:assert/strict'); test('widget', () => assert.equal(1, 1));\n");
    }
    if (options.regression) {
        fs.writeFileSync(path.join(root, SECOND_TARGET), options.regression);
    } else if (options.flakyUnrelated) {
        // Fails only while the flag exists and removes it: the unrelated failure happens once.
        fs.writeFileSync(path.join(root, SECOND_TARGET), "const fs = require('node:fs'); require('node:test').test('ModuleBoundaryTest', () => { "
            + "if (fs.existsSync('.git/flaky-once')) { fs.unlinkSync('.git/flaky-once'); throw new Error('module debt'); } });\n");
    } else if (options.unrelatedFailure) {
        const mutation = options.mutateSelectionDuringFailure
            ? `require('node:fs').appendFileSync('${TARGET}', '// edited during suite\\n');` : '';
        fs.writeFileSync(path.join(root, SECOND_TARGET),
            `require('node:test').test('ModuleBoundaryTest', () => { ${mutation} throw new Error('module debt'); });\n`);
    }
    const notes = options.caseReview === 'expected-red' ? 'Test-first: expected-red.' : options.notes ?? 'fixture';
    fs.writeFileSync(path.join(root, 'TASK.md'), '# Tasks\n\n## Active Queue\n\n'
        + '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |\n'
        + '| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n'
        + `| ${TASK_ID} | 🟦 TODO | P1 | app | Update widget behavior | fixture | 2026-10-07 | ${options.free ? 'free' : 'balanced'} | ${notes} |\n`);
    fs.writeFileSync(path.join(root, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/\n');
    fs.writeFileSync(path.join(root, 'AGENTS.md'), '# routed workflow fixture\n');
    seedInitAnswers(root);
    const profilePath = writeBalancedProfilesConfig(root);
    if (options.free) fs.copyFileSync(path.resolve('template/config/profiles.json'), profilePath);
    if (options.suppressTestReview) {
        const profilesPath = path.join(bundle, 'live/config/profiles.json');
        const profiles = JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
        profiles.built_in_profiles.balanced.review_policy.test = false;
        fs.writeFileSync(profilesPath, JSON.stringify(profiles));
    }
    const config = buildDefaultWorkflowConfig();
    config.optional_quality_checks = normalizeOptionalQualityChecksConfig(config.optional_quality_checks);
    if (options.disableQuality) config.optional_quality_checks.enabled = false;
    if (options.baselineVersion) config.optional_quality_checks.baseline_version = options.baselineVersion;
    config.full_suite_validation.enabled = options.enabled !== false;
    if (options.afterCompile) config.full_suite_validation.placement = 'after_compile_before_reviews';
    if (options.noPlanned || options.regression) {
        config.compile_gate.command = `node --check ${options.compileSource ? SOURCE : TARGET}`;
        config.full_suite_validation.command = `node --test ${SECOND_TARGET}`;
    }
    if (options.broadConfigured) config.full_suite_validation.command = `node --test ${TARGET} ${SECOND_TARGET}`;
    config.task_test_selection.require_operator_confirmation = options.prompt === true;
    const input: Record<string, unknown> = { ...config };
    if (options.legacy) delete input.task_test_selection;
    fs.writeFileSync(configPath, JSON.stringify(input, null, 2) + '\n');
    if (options.caseReview === 'recipe') {
        fs.mkdirSync(path.join(root, 'frontend'));
        fs.writeFileSync(path.join(root, 'frontend/widget.js'), 'export const widget = 1;\n');
        fs.writeFileSync(path.join(root, 'recipes.json'), JSON.stringify({ schema_version: 1, recipes: [{
            id: 'widget', purpose: 'test', executable: process.execPath, cwd: '.',
            inputs: [{ path: TARGET, role: 'test' }, { path: 'frontend/widget.js', role: 'source' }], argv: ['--test', { target: 'widget' }],
            targets: [{ id: 'widget', source: TARGET, selector: TARGET }], environment: {},
            timeout_ms: 5000, max_attempts: 1, max_output_bytes: 4096, max_input_bytes: 65536,
            required_capabilities: [], result_format: 'tap'
        }] }));
    }
    initializeGitRepo(root);
    writeProtectedControlPlaneManifest(root);
    if (options.unsignedHistoryPrefix) {
        const eventsRoot = path.join(bundle, 'runtime/task-events');
        fs.mkdirSync(eventsRoot, { recursive: true });
        fs.writeFileSync(path.join(eventsRoot, `${TASK_ID}.jsonl`),
            JSON.stringify({ task_id: TASK_ID, event_type: 'legacy' }) + '\n');
    }
    process.chdir(root);
    try {
        if (options.caseReview === 'recipe') capture(() => handleWorkflow(['set', '--target-root', root,
            '--project-validation-contract', 'recipes.json', '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date().toISOString()], PACKAGE_JSON));
        if (options.heldOwner) {
            fs.appendFileSync(path.join(root, 'TASK.md'), `| ${HELD_TASK_ID} | TODO | P1 | app | Preserve held widget | fixture | 2026-10-07 | balanced | HUMAN HOLD: preserve existing source. |\n`);
            const owner = capture(() => runEnterTaskMode({ repoRoot: root, taskId: HELD_TASK_ID,
                entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Preserve the held owner scope.',
                plannedChangedFiles: [HELD_SOURCE, HELD_TARGET] }));
            assert.equal(owner.exitCode, 0, owner.outputLines.join('\n'));
        }
        const entry = capture(() => runEnterTaskMode({ repoRoot: root, taskId: TASK_ID, entryMode: 'EXPLICIT_TASK_EXECUTION',
            requestedDepth: options.free ? '1' : '2', taskSummary: 'Update widget behavior and its owning tests.',
            ...(options.noPlanned ? {} : { plannedChangedFiles: [SOURCE, TARGET] }),
            ...(options.heldOwner ? { allowedActiveTasks: [HELD_TASK_ID], operatorConfirmed: 'yes',
                operatorConfirmedAtUtc: new Date().toISOString() } : {}) }));
        assert.equal(entry.exitCode, 0);
    } catch (error) {
        process.chdir(originalCwd);
        fs.rmSync(root, { recursive: true, force: true });
        throw error;
    }
    const result = { root, bundle, configPath, config,
        timeline: path.join(bundle, 'runtime/task-events', `${TASK_ID}.jsonl`),
        cleanup() { process.chdir(originalCwd); fs.rmSync(root, { recursive: true, force: true }); } };
    if (!options.noPlanned && options.enabled !== false) prepareChangedTestPreflight(result);
    return result;
}

export function prepareChangedTestPreflight(f: ReturnType<typeof fixture>, newTarget?: string): string {
    assert.equal(capture(() => loadTaskEntryRulePack(f.root, TASK_ID)).exitCode, 0);
    capture(() => runHandshakeForTask(f.root, TASK_ID));
    capture(() => runShellSmokeForTask(f.root, TASK_ID));
    if (newTarget) fs.writeFileSync(path.join(f.root, newTarget), "require('node:test').test('new test', () => {});\n");
    else fs.appendFileSync(path.join(f.root, TARGET), '// current task test change\n');
    return classifyCurrent(f);
}

export function classifyCurrent(f: ReturnType<typeof fixture>, options: { expectRefreshTarget?: string; changedFiles?: string[] } = {}): string {
    assert.equal(capture(() => loadTaskEntryRulePack(f.root, TASK_ID)).exitCode, 0);
    capture(() => runHandshakeForTask(f.root, TASK_ID));
    capture(() => runShellSmokeForTask(f.root, TASK_ID));
    let { changedFiles } = options;
    const { expectRefreshTarget } = options;
    if (expectRefreshTarget) {
        const other = path.join(f.root, HELD_TARGET);
        const original = fs.readFileSync(other);
        fs.appendFileSync(other, '// unrelated edit\n');
        const refresh = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
        fs.writeFileSync(other, original);
        assert.equal(refresh.next_gate, 'classify-change', refresh.reason);
        changedFiles = [...refresh.commands[0].command.matchAll(/--changed-file "([^"]+)"/gu)].map(match => match[1]);
        assert.deepEqual(changedFiles.sort(), [SOURCE, TARGET, expectRefreshTarget].sort());
    }
    const preflightPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`);
    capture(() => runClassifyChangeCommand({ repoRoot: f.root, taskId: TASK_ID,
        taskIntent: 'Update widget behavior and its owning tests.', includeUntracked: true, changedFiles,
        outputPath: preflightPath, emitMetrics: false }));
    return preflightPath;
}

export function selector(root: string, options: { command?: string; targets?: string[]; reason?: string; extra?: string[] } = {}) {
    return ['set', '--target-root', root, '--task-id', TASK_ID,
        '--reason', options.reason ?? `${TASK_ID} ${TARGET} covers ${SOURCE} behavior`,
        '--full-suite-command', options.command ?? `node --test ${TARGET}`,
        ...(options.targets ?? [TARGET]).flatMap(target => ['--focused-required-test-path', target]),
        ...(options.extra ?? [])];
}

export function select(root: string, options?: Parameters<typeof selector>[1]) {
    return capture(() => handleWorkflow(selector(root, options), PACKAGE_JSON));
}

export async function nativeSuite(input: Parameters<typeof runFullSuiteValidationCommand>[0]) {
    const context = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try { return await runFullSuiteValidationCommand(input); }
    finally { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; }
}

/** The materialize step reruns the recorded `node --test` command; run it outside this runner's context, as nativeSuite does. */
export async function materialize(root: string) {
    const context = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    try { return await materializeRecordedOutOfScopeFollowUps(root, TASK_ID); }
    finally { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; }
}

export async function runBroadFailure(f: ReturnType<typeof fixture>, includeRegression = false, preflightPath = prepareChangedTestPreflight(f)) {
    const command = `node --test ${TARGET} ${SECOND_TARGET}`;
    select(f.root, { command, targets: includeRegression ? [TARGET, SECOND_TARGET] : [TARGET],
        reason: `${TASK_ID} ${TARGET} covers ${TARGET}; ${SECOND_TARGET} guards ${TARGET}` });
    assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
    const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
    assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
    const suite = await nativeSuite({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
    assert.notEqual(suite.exitCode, 0, suite.outputText);
    return { preflightPath, command };
}
