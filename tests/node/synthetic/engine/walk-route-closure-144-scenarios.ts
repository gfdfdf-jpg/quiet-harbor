import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { WalkScenario, WalkStep } from './navigator-walk';
import { LEGACY_BROAD_COMMAND, LEGACY_TASK_TARGET, legacySourceRoute } from './walk-legacy-task-contract';
import { runOperatorApprovedCommand } from './walk-operator-approval';
import { splitCommandLine } from '../../../../src/core/command-line';
import { NativeWalkOwner } from './walk-native-owner';
import { interruptPublication } from './walk-publication-interrupt';
import { COVERAGE_WALK_SCENARIOS } from './walk-coverage-scenarios';
import { EVIDENCE_EDGE_WALK_SCENARIOS } from './walk-evidence-edge-scenarios';
import { handleSet } from '../../../../src/cli/commands/workflow/workflow-command-set';
import { runGit } from '../../cli/commands/gate-test-helpers';
import { NODE_WALK_FIXTURE, fillQualityAnswers } from './walk-fixture';

/*
 * Route closures ported from 1.4.4 (walk-route-coverage-144-scenarios.ts): each scenario is an ordinary task with one
 * real agent or operator action at a fixed moment; the real navigator and gates decide the route, and `expectedRoutes`
 * pins the source point. No authenticated evidence is written by the stand.
 */
const BUNDLE = 'garda-agent-orchestrator';
const NEXT = 'src/gates/next-step/';
const route = (file: string, signature: string) => legacySourceRoute(NEXT + file, signature);
const EDITS = [{ path: 'src/app.ts', append: '// route coverage 1.4.4\n' }, { path: 'tests/app.test.ts', append: '// route coverage 1.4.4\n' }];
const CLEAN = { edits: EDITS, selectionTargets: [LEGACY_TASK_TARGET], testSelectionCommand: LEGACY_BROAD_COMMAND,
    expectedReviews: { code: 1, test: 1 }, expectedModes: ['code:FULL', 'test:FULL'] };

/** The agent's own earlier classification command, rerun on the unchanged reviewed tree. */
async function reclassifyUnchangedScope(steps: readonly WalkStep[], step: WalkStep): Promise<void> {
    const classify = [...steps].reverse().find(entry => entry.gate === 'classify-change' && entry.exitCode === 0);
    assert.ok(classify?.command, 'The task classified its scope before the reviews');
    const refresh: WalkStep = { ...step, command: classify.command, output: '' };
    await runOperatorApprovedCommand(refresh, []);
    assert.equal(refresh.exitCode, 0, 'The agent reclassifies the unchanged tree: ' + refresh.output);
    step.output = [step.output, refresh.output].filter(Boolean).join('\n');
}

/** Run one printed native gate command in an owner that is killed at `statement` of the compiled `modulePath`. */
async function interruptStep(root: string, step: WalkStep, modulePath: string, statement: string): Promise<NativeWalkOwner> {
    const argv = splitCommandLine(step.command!);
    const owner = new NativeWalkOwner(root, argv.slice(argv.indexOf('gate') + 1), true);
    let boundary: string;
    try { boundary = await interruptPublication(owner, modulePath, statement); }
    catch (error) {
        await owner.killTree();
        throw new Error(String(error) + '\nNative owner output:\n' + owner.output.slice(-4000));
    }
    step.exitCode = 1;
    step.output = 'Native owner interrupted at ' + boundary + '. No evidence was edited.';
    return owner;
}

/**
 * The operator writes a follow-up row with the grouped child id into TASK.md by hand right after the grouped completion
 * PASS, before the offered grouped materialization. The gate refuses it with an admission code, so the navigator stops prescribing the same command and
 * asks the operator; once the operator removes the hand-written row, the native materialization publishes as usual.
 */
function handWrittenGroupedChild(): WalkScenario {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base, 'The grouped follow-up coverage scenario exists');
    const row = '| T-WALK-F1 | 🟦 TODO | P2 | testing/synthetic-walk | Follow up the deferred review finding | fixture | 2026-10-30 | balanced | Written by hand. |';
    let written = false, removed = false;
    const edit = (root: string, change: (lines: string[]) => void) => {
        const file = path.join(root, 'TASK.md');
        const text = fs.readFileSync(file, 'utf8');
        const lines = text.split(/\r?\n/u);
        change(lines);
        fs.writeFileSync(file, lines.join(text.includes('\r\n') ? '\r\n' : '\n'));
    };
    return { ...base, id: 'coverage-hand-written-grouped-child',
        expectedFailingGates: ['materialize-review-follow-up-tasks'],
        expectedRoutes: [route('next-step-post-review-routes.ts', 'Grouped review follow-up materialization already failed for the current inputs.')],
        disturbanceReason: 'The operator writes a T-WALK-F1 row by hand before the grouped materialization, then removes it when asked.',
        configure: root => { written = false; removed = false; base.configure?.(root); },
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (written || last?.gate !== 'completion-gate' || last.exitCode !== 0) return;
            edit(root, lines => {
                const parent = lines.findIndex(line => line.startsWith('| T-WALK |'));
                assert.ok(parent >= 0, 'TASK.md has the T-WALK row');
                lines.splice(parent + 1, 0, row);
            });
            written = true;
        },
        // TASK.md is outside the walk's workspace hash, so the agent follows the stated instruction in one action: once the
        // operator removed the row, it reruns the refused materialization command, which now publishes the grouped child.
        act: async (root, gate, steps, run) => {
            if (!written || removed || gate !== 'operator-maintenance') return false;
            const refused = steps.filter(step => step.gate === 'materialize-review-follow-up-tasks' && step.command).at(-1);
            assert.ok(refused?.exitCode, 'The materialization was refused before the operator decision');
            edit(root, lines => { lines.splice(lines.indexOf(row), 1); });
            removed = true;
            const argv = splitCommandLine(refused.command!);
            await run(argv.slice(argv.indexOf('gate') + 1));
            return true;
        },
        inspectResult: (root, result) => {
            base.inspectResult?.(root, result);
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(removed, 'The navigator handed the hand-written row to the operator');
            const runs = result.steps.filter(step => step.gate === 'materialize-review-follow-up-tasks' && step.command);
            assert.equal(runs.length, 1, 'The refused command is not prescribed again');
            assert.notEqual(runs[0].exitCode, 0, 'The hand-written row was refused');
        } };
}

/** Interrupt the refreshed preflight before its classification event admits the inline POST_PREFLIGHT binding. */
function interruptedInlineRebind(): WalkScenario {
    const modulePath = require.resolve('../../../../src/cli/commands/gate-flows/compile/compile-flow-classify');
    const refresh = route('next-step-pre-review-routing.ts', 'Refresh preflight for the current task cycle.');
    let owner: NativeWalkOwner | undefined;
    let edited = false;
    let interrupted: WalkStep | undefined;
    return { ...CLEAN, id: 'coverage-interrupted-inline-rebind', expectedFailingGates: ['classify-change'],
        expectedRoutes: [refresh],
        disturbanceReason: 'Edit source after compile, then kill the refreshing classify-change before its PREFLIGHT_CLASSIFIED event.',
        configure: () => { owner = undefined; edited = false; interrupted = undefined; },
        prepare: async (root, steps) => {
            const last = steps.at(-1);
            if (edited || last?.gate !== 'compile-gate' || last.exitCode !== 0) return;
            fs.appendFileSync(path.join(root, 'src/app.ts'), '// refined after compile\n');
            edited = true;
        },
        execute: async (root, step) => {
            if (!edited || owner || step.gate !== 'classify-change') return false;
            owner = await interruptStep(root, step, modulePath, 'const admittedPreflight =');
            interrupted = step;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(owner && interrupted, 'The refreshing classification was interrupted before its event');
            const { index, taskEvents } = interrupted;
            const later = result.steps.filter(step => step.index > index);
            const recovery = later.find(step => step.gate !== 'next-step-effect');
            assert.ok(recovery, 'The walk continued after the interruption');
            assert.equal(recovery.gate, 'classify-change', 'The navigator returned to classify-change after the interruption');
            assert.equal(recovery.exitCode, 0, recovery.output);
            assert.match(recovery.output, /^RULE_PACK_BOUND\r?\nStage: POST_PREFLIGHT\r?$/mu, 'The classification reported its inline link');
            // The native executable has no instrumented source locations. Verify the
            // precise retry there and retain source attribution in the coverage pass.
            assert.equal(recovery.command, interrupted.command);
            assert.match(recovery.reason, /^Preflight evidence is older than the latest SHELL_SMOKE_PREFLIGHT_RECORDED event/u);
            if (!process.env.GARDA_SYNTHETIC_WALK_DIAGNOSTICS) {
                assert.ok(recovery.routes?.includes(refresh), 'Recovery used the preflight refresh route: ' + recovery.routes?.join(', '));
            }
            assert.ok(!later.some(step => step.gate === 'bind-rule-pack-to-preflight'
                || (step.gate === 'load-rule-pack' && step.command?.includes('POST_PREFLIGHT'))),
                'No separate POST_PREFLIGHT bind or reload after the interruption');
            const events = result.events;
            const isLoad = (event: typeof events[number]) => event.type === 'RULE_PACK_LOADED' && event.details.stage === 'POST_PREFLIGHT';
            assert.ok(!events.slice(taskEvents).some(isLoad), 'No new POST_PREFLIGHT load event');
            // PREFLIGHT_STARTED survives the interruption. Only the retry can publish the classification.
            assert.ok(!events.slice(taskEvents, recovery.taskEvents).some(event => event.type === 'PREFLIGHT_CLASSIFIED'));
            const afterRecovery = later.find(step => step.index > recovery.index);
            const classifications = events.slice(recovery.taskEvents, afterRecovery?.taskEvents)
                .filter(event => event.type === 'PREFLIGHT_CLASSIFIED');
            assert.equal(classifications.length, 1, 'The retry recorded exactly one PREFLIGHT_CLASSIFIED');
            const classified = classifications[0].details;
            const printed = /^PreflightSha256: ([0-9a-f]{64})\r?$/mu.exec(recovery.output)?.[1];
            assert.equal(classified.output_sha256, printed, 'The new event admits the preflight the repeated classification printed');
            assert.notEqual(classified.output_sha256, undefined);
            const link = classified.post_preflight_rule_pack as Record<string, unknown> | undefined;
            assert.ok(link, 'The new PREFLIGHT_CLASSIFIED event links the POST_PREFLIGHT rule pack');
            const loaded = events.slice(0, taskEvents).filter(isLoad).at(-1);
            assert.ok(loaded, 'A POST_PREFLIGHT load preceded the interruption');
            assert.equal(link.rule_pack_sequence, events.indexOf(loaded), 'The link names the latest earlier POST_PREFLIGHT load');
            assert.equal(link.stage_sha256, loaded.details.stage_sha256, 'The link binds the loaded stage bytes');
            assert.match(String(link.preflight_rule_pack_binding_sha256), /^[0-9a-f]{64}$/u);
        },
        cleanup: async () => { await owner?.killTree(); } };
}

/**
 * After the review gate passed, instead of the offered closeout the agent reclassifies the unchanged tree, each time
 * following the navigator through the compile and the reused reviews back to closeout. The third identical
 * reclassification trips the rerun bound: the navigator stops and leaves a new review cycle to the user.
 */
function unchangedReclassificationBound(): WalkScenario {
    let reclassified = 0;
    let seen: readonly WalkStep[] = [];
    return { ...CLEAN, id: 'coverage-unchanged-reclassification-bound', enforceReviewExpectations: true,
        expectedBlockedGate: 'restart-coherent-cycle', expectedGuidance: /at most 2 reruns of the unchanged cycle are allowed/u,
        expectedRoutes: [route('next-step-pre-review-routing.ts', 'Stop: no further rerun of the unchanged reviewed cycle is allowed.')],
        disturbanceReason: 'After the review gate, the agent reclassifies the unchanged tree three times instead of closing out.',
        configure: () => { reclassified = 0; seen = []; },
        // Each identical reclassification is a deliberate new agent action; the walk's progress key counts it.
        progressBoundary: () => String(reclassified),
        inspectNavigation: (_result, steps) => { seen = steps; },
        execute: async (_root, step) => {
            if (reclassified >= 3 || step.gate !== 'doc-impact-gate') return false;
            reclassified += 1;
            step.output = '';
            await reclassifyUnchangedScope(seen, step);
            step.exitCode = 0;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'blocked', result.detail);
            assert.equal(reclassified, 3, 'The bound trips on the third identical reclassification');
            assert.ok(!result.steps.some(step => ['restart-coherent-cycle', 'restart-review-cycle'].includes(step.gate ?? '')
                && step.exitCode !== undefined), 'No restart runs without the user');
        } };
}

/**
 * An operator-confirmed orchestrator-work task changes the protected AGENTS.md entrypoint beside the status renderer.
 * The reviewer defers a low finding on that entrypoint, and the parent closes with its grouped follow-up. The follow-up
 * child's authenticated scope is the protected entrypoint, so its fresh entry waits for the operator's confirmation of
 * --orchestrator-work again.
 */
function protectedFollowUpScope(): WalkScenario {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base, 'The grouped follow-up coverage scenario exists');
    const probe = 'AGENTS.md';
    const edits = [{ path: probe, append: '\nRun the status renderer checks before closing a task.\n' }, ...EDITS];
    let staged = false, cited = false;
    return { ...base, id: 'coverage-protected-follow-up-scope', edits, expectedGates: [],
        selectionTargets: CLEAN.selectionTargets, testSelectionCommand: CLEAN.testSelectionCommand,
        // The planned work is already on disk; there is nothing left to implement.
        act: async (_root, gate) => gate === 'implementation' || gate === 'materialize-planned-scope',
        expectedBlockedGate: 'enter-task-mode',
        expectedGuidance: /review follow-up scope includes protected orchestrator files: AGENTS\.md/u,
        // The reviewer's report was just written; its deferred finding concerns the protected entrypoint.
        execute: async (root, step) => {
            if (cited || step.gate !== 'complete-reviewer-launch' || !step.command) return false;
            const argv = splitCommandLine(step.command);
            const launchPath = path.resolve(root, argv[argv.indexOf('--reviewer-launch-artifact-path') + 1]);
            const outputPath = (JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string }).review_output_path;
            const report = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as { findings: { low: Array<{ evidence: Array<{ location: string }> }> } };
            if (report.findings.low.length !== 1) return false;
            cited = true;
            report.findings.low[0].evidence[0].location = probe + ':1';
            fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n');
            return false;
        },
        expectedRoutes: [route('next-step-startup-routing.ts', 'Task-mode entry must declare')],
        disturbanceReason: 'The deferred finding of an orchestrator-work parent cites the protected AGENTS.md; the follow-up child then starts.',
        inspectTask: steps => steps.some(step => step.gate === 'task-audit-summary' && step.exitCode === 0) ? 'T-WALK-F1' : 'T-WALK',
        // The modeled operator allows protected agent work in this disposable fixture before agent-init freezes it.
        configure: root => { staged = false; cited = false; base.configure?.(root);
            handleSet({ targetRoot: root, gardaSelfGuard: 'off', operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString(), json: true }); },
        prepare: async (root, steps, run) => {
            await base.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (!steps.length) {
                await run(['enter-task-mode', '--task-id', 'T-WALK', '--repo-root', '.', '--provider', 'Codex',
                    '--entry-mode', 'EXPLICIT_TASK_EXECUTION', '--requested-depth', '2', '--task-summary', 'Change the status renderer',
                    ...edits.flatMap(edit => ['--planned-changed-file', edit.path]), '--orchestrator-work',
                    '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
                // The agent implements its planned change right after the confirmed entry.
                for (const edit of edits) fs.appendFileSync(path.join(root, edit.path), edit.append);
            }
            // If the installed project ignores the entrypoint, the agent stages its edit.
            if (!staged && fs.readFileSync(path.join(root, probe), 'utf8').includes(edits[0].append)) {
                const git = runGit(root, ['add', '--force', probe]);
                if (git.status !== 0) throw new Error(git.stderr);
                staged = true;
            }
            if (last?.gate !== 'task-audit-summary' || last.exitCode !== 0) return;
            for (const argv of [['add', '--force', ...edits.map(edit => edit.path)], ['commit', '-qm', 'Complete the parent before its follow-up']]) {
                const git = runGit(root, argv);
                if (git.status !== 0) throw new Error(git.stderr);
            }
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'blocked', result.detail);
            assert.ok(cited, 'The deferred finding cited the protected entrypoint');
            assert.ok(result.steps.some(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0),
                'The parent published its grouped follow-up');
        } };
}

/**
 * A security task's trust-boundary matrix cites its negative path in a tracked design note that names the case. After
 * the review gate the agent deletes that note as documentation cleanup, a docs-only delta. The cited source is gone,
 * so the checklist's matrix no longer binds: the navigator asks for corrected checklist answers, which the agent gives
 * by citing the test that runs the case.
 */
function deletedCitedDocument(): WalkScenario {
    const note = 'docs/session-contract.md';
    const { case_id: caseId } = NODE_WALK_FIXTURE.cases[0];
    const test = NODE_WALK_FIXTURE.cases[0].source;
    const matrix = (source: string) => (NODE_WALK_FIXTURE.trustBoundaryMatrix as Array<Record<string, unknown>>).map(entry => ({
        ...entry, negative_paths: (entry.negative_paths as Array<Record<string, unknown>>)
            .map(negative => ({ ...negative, evidence_files: [source + '#' + caseId] })) }));
    let deleted = false, corrected = false;
    const edits = [{ path: 'src/auth/session.ts', append: 'export const session = "s";\n' }, { path: 'tests/app.test.ts', append: '// covered\n' }];
    const fixture = { ...NODE_WALK_FIXTURE, files: { ...NODE_WALK_FIXTURE.files, [note]: '# Session contract\n\nThe status renderer ' + caseId + '.\n' },
        get cases() { return [{ source: deleted ? test : note, case_id: caseId, selector: caseId }]; },
        get trustBoundaryMatrix() { return matrix(deleted ? test : note); } };
    return { id: 'coverage-deleted-cited-document', fixture,
        edits,
        // The corrected matrix is test-review evidence: only the test lane is reviewed again.
        expectedReviews: { code: 1, security: 1, test: 2 }, expectedModes: ['code:FULL', 'security:FULL', 'test:FULL', 'test:FULL'],
        expectedRoutes: [route('next-step-validation-routes.ts', 'Correct the trust-boundary matrix in the checklist answers.')],
        disturbanceReason: 'After the review gate the agent deletes the design note its trust-boundary matrix cites.',
        configure: () => { deleted = false; corrected = false; },
        prepare: async (root, steps) => {
            const last = steps.at(-1);
            if (deleted || last?.gate !== 'required-reviews-check' || last.exitCode !== 0) return;
            fs.rmSync(path.join(root, note));
            deleted = true;
        },
        // The route names no answers file: the agent corrects its own earlier answers and resubmits them.
        act: async (root, gate, _steps, run) => {
            if (!deleted || corrected || gate !== 'quality-checklist') return false;
            const answers = BUNDLE + '/runtime/tmp/T-WALK-quality-checklist-answers.json';
            fillQualityAnswers(path.join(root, answers), edits.map(edit => edit.path), fixture);
            await run(['quality-checklist', '--task-id', 'T-WALK', '--preflight-path', BUNDLE + '/runtime/reviews/T-WALK-preflight.json',
                '--answers-path', answers, '--repo-root', '.']);
            corrected = true;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(deleted, 'The cited note was deleted after the review gate');
        } };
}

/**
 * A test-first task under the declared recipe contract. Before the agent records its expected RED, the operator
 * re-approves the contract. 2.0 has no separate test-first authority route (1.4.4's preflight refresh): RED runs as the
 * targeted task test, and the task implements and closes as usual. The coherent RED recovery refresh in
 * next-step-validation-routes.ts needs a prepared recovery and is not this case.
 */
function testFirstReadmittedContract(): WalkScenario {
    const base = EVIDENCE_EDGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-declared-recipe');
    assert.ok(base, 'The declared recipe scenario exists');
    let readmitted = false, implemented = false;
    // The new case is not a declared recipe target, so RED runs as the actual project command with the file as selector.
    // The modeled reviewer quotes the retained TAP line of that case for RED and for GREEN.
    const caseLine = (pattern: RegExp) => (_root: string, _source: string, _selector: string, output: string) =>
        output.split(/\r?\n/u).map(line => line.trim()).find(line => pattern.test(line));
    const fixture = { ...base.fixture!, cases: [{ source: 'tests/app.test.ts', case_id: 'status improved', selector: 'tests/app.test.ts' }],
        failedCaseQuote: caseLine(/^not ok \d+ - status improved$/u), passedCaseQuote: caseLine(/^ok \d+ - status improved$/u) };
    return { ...base, id: 'coverage-test-first-readmitted-contract', counterState: undefined, fixture,
        taskNotes: 'Test-first: expected-red.',
        edits: [{ path: 'tests/app.test.ts', append: 'test("status improved", async () => assert.equal((await import("../src/app.ts")).improvedStatus?.(), "improved"));\n' }],
        disturbanceReason: 'The operator re-approves the project validation contract before the expected RED is recorded.',
        configure: root => { readmitted = false; implemented = false; base.configure?.(root); },
        execute: async (root, step) => {
            if (readmitted || step.gate !== 'test-first-expected-failure') return false;
            // The operator raises the recipe time limit in the committed contract and admits it again.
            const contract = JSON.parse(fs.readFileSync(path.join(root, 'recipes.json'), 'utf8')) as { recipes: Array<{ timeout_ms: number }> };
            contract.recipes[0].timeout_ms *= 2;
            fs.writeFileSync(path.join(root, 'recipes.json'), JSON.stringify(contract));
            runGit(root, ['add', 'recipes.json']);
            runGit(root, ['commit', '-qm', 'Operator raises the declared recipe time limit']);
            handleSet({ targetRoot: root, projectValidationContract: 'recipes.json', operatorConfirmed: 'yes',
                operatorConfirmedAtUtc: new Date().toISOString(), json: true });
            readmitted = true;
            step.output = 'The operator re-approved the validation contract before the RED run.';
            step.exitCode = 0;
            return true;
        },
        act: async (root, gate, steps) => {
            if (implemented || gate !== 'implementation'
                || !steps.some(step => step.gate === 'test-first-expected-failure' && step.command?.includes('--expect-failure') && step.exitCode === 0)) return false;
            fs.appendFileSync(path.join(root, 'src/app.ts'), 'export const improvedStatus = () => "improved";\n');
            implemented = true;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(readmitted && implemented, 'The contract was re-admitted before RED and the behavior implemented after it');
        } };
}

export const ROUTE_CLOSURE_144_WALK_SCENARIOS: readonly WalkScenario[] = [
    handWrittenGroupedChild(), interruptedInlineRebind(), unchangedReclassificationBound(), protectedFollowUpScope(),
    deletedCitedDocument(), testFirstReadmittedContract()
];
