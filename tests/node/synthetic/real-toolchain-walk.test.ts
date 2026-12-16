import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { compareWalk, createWalkTemplate, walkTask, type WalkEdit, type WalkResult, type WalkScenario, type WalkStep } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import type { WalkFixtureDescriptor } from './engine/walk-fixture';
import { readRecordedOutOfScopeFailures } from '../../../src/gates/full-suite/recorded-out-of-scope-failures';
import { recordedOutOfScopeFollowUpViolations } from '../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { loadTaskFullSuiteConfig } from '../../../src/gates/full-suite/task-full-suite-config';
import { runGit } from '../cli/commands/gate-test-helpers';

// The stand's navigator walk with the real compilers and test runners instead of the toolchain simulator.
// A missing toolchain is SKIPPED locally; GARDA_REAL_TOOLCHAINS_REQUIRED=1 (CI) makes it a failure.
const ROOT = path.resolve('tests/fixtures/stacks/real');
const REQUIRED = process.env.GARDA_REAL_TOOLCHAINS_REQUIRED === '1';
const ONLY = (process.env.GARDA_REAL_TOOLCHAINS_ONLY ?? '').split(',').map(id => id.trim()).filter(Boolean);
const IGNORED = '\ntarget/\nbin/\nobj/\nbuild/\n.gradle/\n__pycache__/\n.pytest_cache/\nnode_modules/\nvendor/\nTestResults/\n.phpunit.cache/\n.phpunit.result.cache\nCargo.lock\n';
const TOOL_TIMEOUT_MS = 15 * 60 * 1000;

interface RealStack {
    id: string; title: string;
    /** Version probes; a probe that cannot start means the toolchain is missing. */
    tools: string[][];
    /** Project dependency installation in each disposable repository, before the walk. */
    prepare?: string[][];
    compile: string; task: string; full: string;
    source: string; test: string; case: string; selector: string;
    /** Literal output fragments that quote the selected case result. */
    passed: string; failed: string;
}

const STACKS: RealStack[] = fs.readdirSync(ROOT, { withFileTypes: true }).filter(entry => entry.isDirectory())
    .map(entry => JSON.parse(fs.readFileSync(path.join(ROOT, entry.name, 'fixture.json'), 'utf8')) as RealStack)
    .filter(stack => !ONLY.length || ONLY.includes(stack.id));

function filesBelow(root: string): Record<string, string> {
    const files: Record<string, string> = {};
    const visit = (directory: string) => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) visit(file);
            else files[path.relative(root, file).replace(/\\/gu, '/')] = fs.readFileSync(file, 'utf8');
        }
    };
    visit(root);
    return files;
}

/** Windows toolchains ship .cmd/.bat launchers (mvn, npm, gradle, rspec, phpunit), so the probe resolves through the shell. */
function runTool(argv: string[], cwd: string) {
    const options = { cwd, encoding: 'utf8' as const, windowsHide: true, timeout: TOOL_TIMEOUT_MS };
    // Fixture argv values are plain words, so the joined Windows command line needs no quoting.
    return process.platform === 'win32' ? spawnSync(argv.join(' '), { ...options, shell: true })
        : spawnSync(argv[0], argv.slice(1), options);
}

function probe(argv: string[]): string | null {
    const result = runTool(argv, ROOT);
    if (result.error || result.status !== 0) return null;
    return (result.stdout + result.stderr).split(/\r?\n/u).find(line => line.trim())?.trim() ?? argv[0];
}

function quote(fragment: string) {
    return (_root: string, _source: string, _selector: string, output: string) =>
        output.split(/\r?\n/u).find(line => line.includes(fragment));
}

function realFixture(stack: RealStack): WalkFixtureDescriptor {
    const files = filesBelow(path.join(ROOT, stack.id, 'project'));
    files['.gitignore'] = (files['.gitignore'] ?? '') + IGNORED;
    const evidence = stack.test + '#' + stack.case;
    return {
        id: 'real-' + stack.id, files, compileCommand: stack.compile, projectTestCommand: stack.full, taskTestCommand: stack.task,
        taskTestInvocations: [{ command: stack.task, targets: [stack.test] }],
        primarySource: stack.source, primaryTest: stack.test, taskTitle: stack.title + ' order total doubles the value',
        caseCommand: stack.task, cases: [{ source: stack.test, case_id: stack.case, selector: stack.selector }],
        caseReasoning: 'The real ' + stack.title + ' test runner output names the selected case result.',
        trustBoundaryMatrix: [{ boundary_id: 'TB-REAL-001', boundary: 'Order value to the doubled total',
            authority_source: stack.source, mutable_inputs: ['order value'], integrity_evidence: ['source sha256'],
            canonical_reconstruction: 'Recompute the total from the task source.', toctou_replay: 'Reject a replaced order value.',
            negative_paths: [{ kind: 'replaced', scenario: stack.case, expected_behavior: 'Return twice the order value.',
                evidence_files: [evidence] }] }],
        passedCaseQuote: quote(stack.passed), failedCaseQuote: quote(stack.failed)
    };
}

function taskEdit(stack: RealStack, file: string): WalkEdit {
    return { path: file, append: '', replace: { before: fs.readFileSync(path.join(ROOT, stack.id, 'project', file), 'utf8'),
        after: fs.readFileSync(path.join(ROOT, stack.id, 'task', file), 'utf8') } };
}

function applyEdit(root: string, edit: WalkEdit): void {
    const file = path.join(root, edit.path);
    const content = fs.readFileSync(file, 'utf8');
    if (!edit.replace || !content.includes(edit.replace.before)) throw new Error('Missing task edit input: ' + edit.path);
    fs.writeFileSync(file, content.replace(edit.replace.before, edit.replace.after), 'utf8');
}

/**
 * GREEN: the task test and its implementation arrive together; every gate passes.
 * RED: only the task test arrives, so the real runner fails the selected case; the agent repairs the source after
 * the failed task test validation and the walk must still finish (no environment block, no dead end).
 */
function realScenario(stack: RealStack, red: boolean): WalkScenario {
    const fix = taskEdit(stack, stack.source), addTest = taskEdit(stack, stack.test);
    let repaired = false;
    const failedValidation = (steps: readonly WalkStep[]) => steps.some(step => step.gate === 'full-suite-validation' && step.exitCode);
    return {
        id: 'real-' + stack.id + (red ? '-red' : '-green'), fixture: realFixture(stack),
        taskNotes: 'Acceptance: the order total returns twice the order value.',
        edits: red ? [addTest] : [fix, addTest], profile: 'balanced',
        selectionTargets: [stack.test], testSelectionCommand: stack.task, fullSuitePlacement: 'after_compile_before_reviews',
        expectedGates: ['task-test-selection', 'full-suite-validation'],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'],
        ...(red ? { expectedFailingGates: ['full-suite-validation'] } : {}),
        setup: root => {
            for (const argv of stack.prepare ?? []) {
                const result = runTool(argv, root);
                if (result.error || result.status !== 0) throw new Error('Project preparation failed: ' + argv.join(' ')
                    + '\n' + String(result.error ?? '') + result.stdout + result.stderr);
            }
        },
        act: async (root, gate, steps) => {
            if (!red || repaired || gate !== 'implementation' || !failedValidation(steps)) return false;
            applyEdit(root, fix); repaired = true; return true;
        },
        execute: async (root, step) => {
            if (!red || repaired || step.gate !== 'implementation') return false;
            applyEdit(root, fix); repaired = true;
            step.exitCode = 0; step.output = 'Agent repaired the task implementation after the failed task test validation.';
            return true;
        },
        // In a multi-module project the task selection must stay on the changed module's own test.
        ...(moduleOf(stack) ? { inspectResult: (root: string) => {
            const selection = loadTaskFullSuiteConfig(root, 'T-WALK').selection;
            assert.deepEqual([selection.command, selection.targets], [stack.task, [stack.test]]);
        } } : {})
    };
}

/** Files of the stack's pre-existing failing tests outside the task (`out-of-scope/`), or none. */
function outOfScopeFiles(stack: RealStack): string[] {
    const root = path.join(ROOT, stack.id, 'out-of-scope');
    return fs.existsSync(root) ? Object.keys(filesBelow(root)).sort() : [];
}

/** A multi-module project: the task's test lives in one module, not at the repository root. */
function moduleOf(stack: RealStack): string | null {
    // Only a multi-module JVM layout (`<module>/src/test/...`) names a module; `tests/`, `test/`, `spec/` or a Go package
    // directory of a single-project stack is not one.
    const index = stack.test.indexOf('/src/test/');
    return index > 0 ? stack.test.slice(0, index) : null;
}

/**
 * Maven names a failed test by its fully qualified class, which resolves to exactly one repository file. Gradle prints
 * only the simple class and file name (`LegacyTest > legacyRounding() FAILED`, `at LegacyTest.java:11`); the product
 * never infers an outside file from a bare name, so a Gradle failure is recorded as not attributed.
 */
function attributesFailedTests(stack: RealStack): boolean {
    return stack.full.startsWith('mvn ');
}

/**
 * OUT-OF-SCOPE: a test outside the task already fails (committed before the task). The agent first selects the whole
 * project suite, which fails on that test; the navigator records the failure, the agent narrows to its own test and the
 * walk finishes with a recorded out-of-scope follow-up instead of a dead end. An attributed failure must point at the
 * real file, including its module; an unattributed one must never name a file (in particular not the task's module).
 */
function outOfScopeScenario(stack: RealStack): WalkScenario {
    const attributed = attributesFailedTests(stack), outside = attributed ? outOfScopeFiles(stack) : [];
    let narrowed = false;
    const failedValidation = (steps: readonly WalkStep[]) => steps.at(-1)?.gate === 'full-suite-validation' && !!steps.at(-1)?.exitCode;
    return {
        id: 'real-' + stack.id + '-out-of-scope', fixture: realFixture(stack),
        taskNotes: 'Acceptance: the order total returns twice the order value.',
        edits: [taskEdit(stack, stack.source), taskEdit(stack, stack.test)], profile: 'balanced',
        selectionTargets: [stack.test],
        get testSelectionCommand() { return narrowed ? stack.task : stack.full; },
        fullSuitePlacement: 'after_compile_before_reviews',
        expectedGates: ['task-test-selection', 'full-suite-validation', 'materialize-review-follow-up-tasks'],
        expectedFailingGates: ['full-suite-validation'],
        expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'],
        expectedDoneGuidance: attributed ? new RegExp('Task completed with recorded out-of-scope failures: ' + outside.join(', ').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u')
            : /Task completed with recorded out-of-scope failures: not attributed/u,
        setup: root => {
            for (const argv of stack.prepare ?? []) {
                const result = runTool(argv, root);
                if (result.error || result.status !== 0) throw new Error('Project preparation failed: ' + argv.join(' '));
            }
            const files = filesBelow(path.join(ROOT, stack.id, 'out-of-scope'));
            for (const [file, content] of Object.entries(files)) {
                fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
                fs.writeFileSync(path.join(root, file), content, 'utf8');
            }
            runGit(root, ['add', ...Object.keys(files)]);
            runGit(root, ['commit', '-qm', 'Seed a pre-existing failing test outside the task']);
        },
        prepare: async (_root, steps) => {
            if (!steps.length) narrowed = false;
            if (failedValidation(steps)) narrowed = true;
        },
        inspectResult: (root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const records = readRecordedOutOfScopeFailures(root, 'T-WALK');
            assert.equal(records.length, 1, 'the failed whole-suite run is recorded once');
            assert.equal(records[0].command, stack.full);
            assert.deepEqual(records[0].failing_tests, outside, 'the recorded failure names the outside test file, module included');
            assert.equal(records[0].attribution ?? 'attributed', attributed ? 'attributed' : 'not attributed');
            assert.equal(records[0].artifact.out_of_scope_failure_detected, attributed);
            assert.deepEqual(records[0].artifact.out_of_scope_failure_refs, outside);
            assert.deepEqual(recordedOutOfScopeFollowUpViolations(root, 'T-WALK'), []);
            const queue = fs.readFileSync(path.join(root, 'TASK.md'), 'utf8');
            assert.match(queue, /\| T-WALK-1\s*\| ⬜ DRAFT\s*\|.*Resolve recorded out-of-scope test failures/u);
            if (!attributed) assert.match(queue, /Tests: not attributed/u);
            const selection = loadTaskFullSuiteConfig(root, 'T-WALK').selection;
            assert.deepEqual([selection.command, selection.targets], [stack.task, [stack.test]], 'the narrowed selection is the task module test');
        }
    };
}

function excerpt(output: string, lines = 6): string {
    return output.split(/\r?\n/u).map(line => line.trimEnd()).filter(Boolean).slice(-lines).join('\n      ');
}

function gateSummary(result: WalkResult): string {
    return result.steps.filter(step => ['compile-gate', 'full-suite-validation', 'task-test-selection'].includes(String(step.gate)))
        .map(step => '    ' + step.gate + ' exit=' + step.exitCode + '\n      ' + excerpt(step.output)).join('\n');
}

// A required run must walk every requested stack: an empty or partial selection never passes with zero walks.
if (REQUIRED) test('real toolchain: stack selection', () =>
    assert.equal(STACKS.length, ONLY.length || 11, 'real toolchain stacks: ' + STACKS.map(stack => stack.id).join(', ')));

const report: string[] = [];
test.after(() => { if (report.length) console.log('\nREAL TOOLCHAIN SUMMARY\n' + report.join('\n')); });

for (const stack of STACKS) {
    test('real toolchain: ' + stack.title, async t => {
        const versions = stack.tools.map(argv => ({ argv, version: probe(argv) }));
        const missing = versions.filter(item => item.version === null).map(item => item.argv[0]);
        if (missing.length) {
            report.push(stack.id + ': ' + (REQUIRED ? 'FAIL' : 'SKIPPED') + ' (missing ' + missing.join(', ') + ')');
            if (REQUIRED) assert.fail(stack.title + ' toolchain is required but missing: ' + missing.join(', '));
            t.skip('missing toolchain: ' + missing.join(', '));
            return;
        }
        const template = await createWalkTemplate(path.resolve('.'), realFixture(stack));
        const lines = [stack.id + ': ' + versions.map(item => item.version).join(' | ')];
        try {
            for (const variant of ['green', 'red', ...(outOfScopeFiles(stack).length ? ['out-of-scope'] : [])]) {
                const red = variant === 'red';
                const scenario = variant === 'out-of-scope' ? outOfScopeScenario(stack) : realScenario(stack, red);
                const result = await walkTask(template, scenario);
                lines.push('  ' + scenario.id + ': ' + result.outcome + '\n' + gateSummary(result));
                assert.ok(result.steps.some(step => step.gate === 'compile-gate' && step.exitCode === 0), scenario.id + ': compile gate passes');
                const validations = result.steps.filter(step => step.gate === 'full-suite-validation');
                const failed = validations.filter(step => step.exitCode);
                if (red) {
                    assert.ok(failed.length, scenario.id + ': the real runner fails the selected task test before the repair');
                    for (const step of failed) assert.doesNotMatch(step.output, /OutOfScopeAuditVerdict: BLOCKED/u,
                        scenario.id + ': a failure of the changed task test is classified out of scope\n' + excerpt(step.output, 40));
                    const module = moduleOf(stack);
                    // The failure refers to the changed module only: Maven names its test file. The failed run is the task
                    // selection (inspectResult pins it to stack.task), so that command selects the task module (Maven -pl,
                    // Gradle project path) and names no other module; another module's tests therefore never run.
                    if (module) {
                        const others = fs.readdirSync(path.join(ROOT, stack.id, 'project'), { withFileTypes: true })
                            .filter(entry => entry.isDirectory() && entry.name !== module).map(entry => entry.name);
                        assert.ok(others.length && [' -pl ' + module + ' ', ' :' + module + ':'].some(token => stack.task.includes(token))
                            && others.every(other => !stack.task.includes(other)),
                            scenario.id + ': the task test command is scoped to module ' + module + ', not ' + others.join(', '));
                        if (attributesFailedTests(stack)) for (const step of failed) assert.ok(step.output.includes('retained cases for ' + stack.test + ' include'),
                            scenario.id + ': the failed case is attributed to the task module test\n' + excerpt(step.output, 40));
                    }
                } else if (variant === 'out-of-scope') {
                    assert.equal(failed.length, 1, scenario.id + ': only the whole-suite run fails, on the outside test');
                    if (attributesFailedTests(stack)) assert.match(failed[0].output, /OutOfScopeAuditVerdict: BLOCKED/u,
                        scenario.id + ': the outside failure is attributed\n' + excerpt(failed[0].output, 40));
                    else assert.doesNotMatch(failed[0].output, /OutOfScopeAuditVerdict/u,
                        scenario.id + ': a bare Gradle class name is never attributed to a file\n' + excerpt(failed[0].output, 40));
                } else assert.equal(failed.length, 0, scenario.id + ': green task test validation never fails');
                assert.equal(result.outcome, 'done', scenario.id + ' ' + result.detail + '\n' + gateSummary(result));
                assert.equal(validations.at(-1)?.exitCode, 0, scenario.id + ': the final task test validation passes');
                assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id + ': ' + finding.summary), [], scenario.id);
            }
            lines[0] += ' -> PASS';
        } catch (error) {
            lines[0] += ' -> FAIL';
            throw error;
        } finally {
            report.push(...lines);
            removeWalkDirectory(template);
        }
    });
}
