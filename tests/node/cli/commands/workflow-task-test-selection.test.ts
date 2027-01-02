import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as followUps from '../../../../src/gates/full-suite/recorded-out-of-scope-follow-ups';
import { handleWorkflow } from '../../../../src/cli/commands/workflow-command';
import { resolveWorkflowRoots } from '../../../../src/cli/commands/workflow/workflow-command-state';
import { publishTaskTestSelection, resolveTaskTestSelectionAuthority } from '../../../../src/cli/commands/workflow/workflow-command-task-test-selection';
import { onlyFinishedPeersAdvancedHead } from '../../../../src/gates/workspace/finished-task-files';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { clearWorkspacePlannedFiles, captureWorkspacePlannedFiles } from '../../../../src/core/workspace-planned-files';
import { withNextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { getTaskModeEvidence } from '../../../../src/gates/task-mode';
import { buildNoOpArtifact } from '../../../../src/gates/task-mode/no-op';
import { appendMandatoryTaskEvent } from '../../../../src/gate-runtime/task-events';
import {
    createTempRepo, loadPostPreflightRulePack, loadTaskEntryRulePack, runGit, runHandshakeForTask,
    runShellSmokeForTask, runEnterTaskMode
} from './gate-test-helpers';
import { runCompileGateCommand, runFullSuiteValidationCommand } from '../../../../src/cli/commands/gates';
import { getFullSuiteTestSelectionViolations } from '../../../../src/gates/full-suite/full-suite-test-selection';
import { buildTaskTestSelectionCommand } from '../../../../src/gates/next-step/next-step-full-suite-routing';
import { parseCommandChain } from '../../../../src/core/command-line';
import { buildTaskValidationPlan, taskValidationSemanticReviewLanes } from '../../../../src/core/task-validation-plan';
import { loadTaskFullSuiteConfig } from '../../../../src/gates/full-suite/task-full-suite-config';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { buildFullSuiteValidationEvidence } from '../../../../src/gates/review-context/review-context-validation-evidence';
import { fileSha256 } from '../../../../src/gate-runtime/hash';
import { collectFullSuiteValidationEvidence } from '../../../../src/gates/completion/completion-full-suite-evidence';
import { collectOrderedTimelineEvents } from '../../../../src/gates/completion/completion-evidence';
import { buildReportTaskDetail } from '../../../../src/reports/report-data/task-detail';
import { checkRequiredReviews, validatePreflightForReview } from '../../../../src/gates/required-reviews/required-reviews-check';
import { runCompletionGate } from '../../../../src/gates/completion';
import { testBasenameConflict } from '../../../../src/cli/commands/workflow/workflow-command-test-selection-targets';
import {
    TASK_ID, TARGET, SECOND_TARGET, SOURCE, PACKAGE_JSON, capture, fixture, prepareChangedTestPreflight,
    classifyCurrent, selector, select, HELD_SOURCE, HELD_TASK_ID
} from './workflow-task-test-selection-fixtures';
import { registerValidationFailureTests } from './workflow-task-test-selection-validation-failures';
import { registerReplacementEvidenceTests } from './workflow-task-test-selection-replacement-evidence';
import { registerFollowUpTests } from './workflow-task-test-selection-follow-ups';
import { registerSelectionFreshnessTests } from './workflow-task-test-selection-freshness';
import { registerSelectionAdmissionTests } from './workflow-task-test-selection-admission';

// The synthetic stand reads these registrations directly from this file.
test('a late selection cannot overwrite a newer decision for the same task', () => {
    const f = fixture();
    try {
        const roots = resolveWorkflowRoots({ targetRoot: f.root });
        const prepare = () => resolveTaskTestSelectionAuthority({ taskId: TASK_ID,
            taskTestSelectionReason: `${TASK_ID} ${TARGET} covers ${SOURCE}`, focusedRequiredTestPath: [TARGET] },
            roots, f.config, { ...f.config, full_suite_validation: { ...f.config.full_suite_validation,
                command: `node --test ${TARGET}` } }, ['full_suite_validation.command']);
        const late = prepare();
        assert.ok(late);
        select(f.root, { targets: [TARGET, SECOND_TARGET], command: `node --test ${TARGET} ${SECOND_TARGET}`,
            reason: `${TASK_ID} ${TARGET} covers ${SOURCE}; ${SECOND_TARGET} covers ${SOURCE}` });
        const before = fs.readFileSync(f.timeline);
        assert.throws(() => publishTaskTestSelection(roots, late), /selection changed/i);
        assert.deepEqual(fs.readFileSync(f.timeline), before);
        const fresh = prepare();
        assert.ok(fresh?.previous_selection_sha256);
        publishTaskTestSelection(roots, fresh);
    } finally { f.cleanup(); }
});

test('task selection never takes the configuration writer lock and refuses a pending write', () => {
    const f = fixture();
    const native = require('node:fs') as typeof fs;
    const mkdir = native.mkdirSync;
    const lock = path.join(f.bundle, 'runtime/workflow-config-transaction.lock');
    let locks = 0;
    try {
        native.mkdirSync = ((dir: fs.PathLike, ...args: unknown[]) => {
            if (path.resolve(String(dir)) === lock) locks++;
            return Reflect.apply(mkdir, native, [dir, ...args]);
        }) as typeof mkdir;
        select(f.root);
        assert.equal(locks, 0);
        const before = fs.readFileSync(f.timeline);
        fs.writeFileSync(path.join(f.bundle, 'runtime/workflow-config-transaction.json'), '{}');
        assert.throws(() => select(f.root), /recovery is pending/);
        assert.deepEqual(fs.readFileSync(f.timeline), before);
    } finally { native.mkdirSync = mkdir; f.cleanup(); }
});

test('selection survives consecutive accepted peer commits but not a commit to a planned source', t => {
    const f = fixture();
    const head = () => String(runGit(f.root, ['rev-parse', 'HEAD']).stdout).trim();
    try {
        select(f.root);
        for (const [i, file] of [HELD_SOURCE, HELD_SOURCE, SOURCE].entries()) {
            const parent = head();
            const id = 'T-PEER-' + (i + 1);
            fs.appendFileSync(path.join(f.root, file), '// peer edit\n');
            assert.equal(runGit(f.root, ['add', file]).status, 0);
            assert.equal(runGit(f.root, ['commit', '-qm', 'Update a peer fixture']).status, 0);
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
            fs.appendFileSync(path.join(f.root, 'TASK.md'), '| ' + id + ' | DONE | P1 | app | Check peer | fixture | 2026-10-07 | balanced | fixture |\n');
            const publish = () => appendMandatoryTaskEvent(f.bundle, id, 'TASK_SOURCE_COMMIT_ACCEPTED', 'PASS', 'Peer committed.',
                { commit_sha: head(), parent_commit_sha: parent }, { actor: 'gate' });
            if (i === 0) {
                const index = path.join(f.bundle, `runtime/tmp/local-commit-${process.ppid}-${Date.now()}.index`);
                fs.mkdirSync(path.dirname(index), { recursive: true });
                const stale = path.join(path.dirname(index), `local-commit-${process.ppid}-1.index`);
                fs.writeFileSync(stale, '');
                const wait = t.mock.method(Atomics, 'wait', () => {
                    publish();
                    fs.unlinkSync(index);
                    return 'timed-out' as const;
                });
                try {
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
                    assert.equal(wait.mock.callCount(), 0);
                    fs.writeFileSync(index, '');
                    assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
                } finally { wait.mock.restore(); }
                assert.equal(wait.mock.callCount(), 1);
            } else publish();
            const allowed = (scope: string) => onlyFinishedPeersAdvancedHead(f.root, TASK_ID,
                '2000-01-01T00:00:00.000Z', parent, head(), [scope]);
            assert.equal(allowed('src'), false);
            assert.equal(allowed('tests'), true);
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, file === SOURCE ? 'stale' : 'current', file);
        }
    } finally { f.cleanup(); }
});

test('task selection works beside an active audit and a separate implementation owner', () => {
    const f = fixture({ heldOwner: true });
    try {
        const audit = 'T-AUDIT';
        const taskPath = path.join(f.root, 'TASK.md');
        fs.appendFileSync(taskPath, `| ${audit} | TODO | P1 | app | Audit current totals | fixture | 2026-10-07 | balanced | fixture |\n`);
        const entry = capture(() => runEnterTaskMode({ repoRoot: f.root, taskId: audit,
            entryMode: 'EXPLICIT_TASK_EXECUTION', requestedDepth: '2', taskSummary: 'Audit the existing totals.',
            plannedChangedFiles: ['src/totals.js'] }));
        assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
        appendMandatoryTaskEvent(f.bundle, audit, 'PREFLIGHT_CLASSIFIED', 'PASS', 'No changes.', { code_changed: false });
        const artifact = path.join(f.bundle, 'runtime/reviews', `${audit}-no-op.json`);
        const evidence = buildNoOpArtifact({ taskId: audit, classification: 'AUDIT_ONLY', reason: 'Existing totals verified.' });
        fs.writeFileSync(artifact, JSON.stringify(evidence));
        appendMandatoryTaskEvent(f.bundle, audit, 'NO_OP_RECORDED', 'INFO', evidence.reason, {
            artifact_path: artifact.replace(/\\/gu, '/'), artifact_sha256: fileSha256(artifact),
            classification: evidence.classification, reason: evidence.reason,
            preflight_path: evidence.preflight_path, preflight_sha256: evidence.preflight_sha256
        });
        const timeline = path.join(f.bundle, 'runtime/task-events', `${audit}.jsonl`);
        const before = fs.readFileSync(timeline);
        const result = select(f.root);
        assert.ok(result && result.action === 'set' && result.changed);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).config.command, `node --test ${TARGET}`);
        assert.deepEqual(fs.readFileSync(timeline), before);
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

test('a recorded selection answers with its command, test files and the next command only', () => {
    const f = fixture();
    const printed: string[] = [];
    const log = console.log;
    console.log = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
    try {
        handleWorkflow(selector(f.root), PACKAGE_JSON);
        assert.deepEqual(printed.join('\n').split('\n'), [
            `Task tests recorded for ${TASK_ID}.`,
            `Command: node --test ${TARGET}`,
            `Test files: ${TARGET}`,
            `Next command: node garda-agent-orchestrator/bin/garda.js task "${TASK_ID}" advance --repo-root "."`
        ]);
    } finally { console.log = log; f.cleanup(); }
});

test('a cold selection reader hydrates native planned visibility before retaining its workspace generation', () => {
    const f = fixture();
    try {
        select(f.root);
        const before = [TARGET, 'TASK.md'].map(file => fs.readFileSync(path.join(f.root, file)));
        clearWorkspacePlannedFiles(f.root, TASK_ID);
        withInvocationReadObservation(() => {
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
            const selected = captureWorkspacePlannedFiles(f.root);
            const mode = getTaskModeEvidence(f.root, TASK_ID);
            assert.equal(mode.evidence_status, 'PASS');
            assert.equal(selected.entry_sha256, mode.evidence_hash);
            assert.deepEqual(selected.paths, [SOURCE, TARGET]);
        });
        assert.deepEqual([TARGET, 'TASK.md'].map(file => fs.readFileSync(path.join(f.root, file))), before);
        fs.appendFileSync(path.join(f.root, TARGET), '// changed after selection\n');
        clearWorkspacePlannedFiles(f.root, TASK_ID);
        assert.equal(withInvocationReadObservation(() => loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status), 'stale');
    } finally { f.cleanup(); }
});

for (const [label, changedFiles, next] of [
    ['is asked only to select again when the refreshed preflight covers the edit', undefined, 'Select current own tests again.'],
    ['is asked to refresh when the refreshed preflight does not list the edited test', [SOURCE],
        'Refresh preflight and select current own tests again.']
] as const) test(`a selected test edited after selection ${label}`, () => {
    const f = fixture();
    try {
        select(f.root);
        const read = () => loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
        const changed = `Selected target '${TARGET}' changed after selection. `;
        fs.appendFileSync(path.join(f.root, SOURCE), '// task source change\n');
        fs.appendFileSync(path.join(f.root, TARGET), '// changed after selection\n');
        assert.equal(read().reason, `${changed}Refresh preflight and select current own tests again.`);
        classifyCurrent(f, changedFiles ? { changedFiles: [...changedFiles] } : {});
        const selection = read();
        assert.equal(selection.status, 'stale');
        assert.equal(selection.reason, `${changed}${next}`);
    } finally { f.cleanup(); }
});

for (const file of ['test', 'source']) test(`an expired selection that still covers the changed tests is offered for one-step re-confirmation after a ${file} edit`, async () => {
    const editsTest = file === 'test';
    const f = fixture({ disableQuality: true, afterCompile: true });
    try {
        const reason = `${TASK_ID} ${TARGET} covers ${SOURCE} behavior`;
        select(f.root, { reason });
        // A remediation edit after review changes a task file; the refreshed preflight expires the selection.
        fs.appendFileSync(path.join(f.root, editsTest ? TARGET : SOURCE), '// remediation edit after review\n');
        const preflightPath = classifyCurrent(f);
        const expired = loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
        assert.equal(expired.status, 'stale');
        assert.equal(expired.command, null, 'an expired selection is never reused silently');
        assert.equal(expired.previousSelection?.reason, reason);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath,
            compileNotApplicableReason: 'The JavaScript fixture has no separate compile phase.', emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));

        const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
        assert.equal(route.next_gate, 'task-test-selection', JSON.stringify(route));
        assert.ok(route.commands[0].command.includes(`--task-test-command "node --test ${TARGET}"`), route.commands[0].command);
        // The changed test file may no longer match its earlier description, so the agent writes a new one.
        assert.equal(route.commands[0].command.includes(`--reason "${reason}"`), !editsTest, route.commands[0].command);
        assert.equal(/--reason "\S+ verifies <new description of what the changed tests check/u.test(route.commands[0].command), editsTest);
        assert.ok(route.commands[0].command.includes(`--focused-required-test-path "${TARGET}"`));
        assert.match(route.reason, editsTest ? /previous selection still covers every changed test, but its test files changed since then/u
            : /previous selection still covers every changed test: the command re-confirms its test command, targets and reason/u);

        // Running the offered values records a new audited selection for the current preflight.
        assert.ok(select(f.root, { reason })?.action === 'set');
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
    } finally { f.cleanup(); }
});

test('next-step offered selection progresses while the live quality baseline is older than shipped', async () => {
    // The automatic baseline stamp must not count as a second requested setting.
    const staleBaseline = '2026-07-21.t969';
    const f = fixture({ disableQuality: true, afterCompile: true, baselineVersion: staleBaseline });
    try {
        const preflightPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath,
            compileNotApplicableReason: 'The JavaScript fixture has no separate compile phase.', emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
        assert.equal(route.next_gate, 'task-test-selection', JSON.stringify(route));
        const offered = route.commands[0].command
            .replace('<command that runs only this task\'s tests and required regressions>', `node --test ${TARGET}`)
            .replace('<task behavior and regression relationships>', `${TASK_ID} ${TARGET} covers ${SOURCE} behavior`);
        const tokens = parseCommandChain(offered)[0];
        const args = tokens.slice(tokens.indexOf('set'));
        const before = fs.readFileSync(f.configPath, 'utf8');
        const result = capture(() => handleWorkflow(args, PACKAGE_JSON));
        assert.ok(result && result.action === 'set' && result.audit_path, JSON.stringify(result));
        assert.deepEqual(result.requested_fields, ['full_suite_validation.command']);
        assert.deepEqual(result.changed_fields, ['task_test_selection.command']);
        assert.equal(fs.readFileSync(f.configPath, 'utf8'), before, 'a selection never rewrites the live config or its baseline');
        assert.equal(JSON.parse(before).optional_quality_checks.baseline_version, staleBaseline);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
        const progressed = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
        assert.notEqual(progressed.next_gate, 'task-test-selection', JSON.stringify(progressed));
        // A real second operator-requested setting is still refused by the single-setting rule.
        assert.throws(() => select(f.root, { extra: ['--compile-gate-command', 'node --check src/widget.js'] }),
            /only full_suite_validation\.command may be requested/u);
    } finally { f.cleanup(); }
});

test('product targets are refused as tests while unknown-stack test targets remain selectable', () => {
    const f = fixture();
    try {
        for (const product of [SOURCE, 'src/engine.qz']) {
            fs.appendFileSync(path.join(f.root, product), '// changed product\n');
            classifyCurrent(f);
            assert.throws(() => select(f.root, { command: `quartz-run ${product} ${TARGET}`, targets: [product, TARGET],
                reason: `${TASK_ID} verifies ${product} behavior` }), /product code.*test target.*focused-required-test-path/isu);
        }
        // A refused command gets its own diagnostic, not a mapping. A plan kept in a file stays in that file.
        const piped = { command: `node ${SOURCE} | cat`, targets: [SOURCE, TARGET], reason: `${TASK_ID} verifies ${SOURCE} behavior` };
        assert.throws(() => select(f.root, piped), (error: Error) => !(error instanceof TypeError) && /pipe|shell|argv/iu.test(error.message));
        fs.writeFileSync(path.join(f.root, 'garda-agent-orchestrator/plan.json'), '{}');
        assert.throws(() => select(f.root, { ...piped, command: `node ${SOURCE} ${TARGET}`, extra: ['--task-test-plan', '@garda-agent-orchestrator/plan.json'] }),
            /First save this plan in garda-agent-orchestrator\/plan\.json: \{"targets".*--task-test-plan "?@garda-agent-orchestrator\/plan\.json/su);
        fs.mkdirSync(path.join(f.root, 'qa'), { recursive: true });
        const target = 'qa/engine.qt';
        fs.writeFileSync(path.join(f.root, target), 'assert engine behavior\n');
        classifyCurrent(f);
        const accepted = select(f.root, { command: `quartz-run ${target} ${TARGET}`, targets: [target, TARGET],
            reason: `${TASK_ID} verifies ${SOURCE} behavior` });
        assert.ok(accepted && accepted.action === 'set');
    } finally { f.cleanup(); }
});

for (const exact of [true, false]) {
    test('free selection keeps CODE off for ' + (exact ? 'a named target' : 'an opaque runner'), () => {
        const f = fixture({ free: true, noPlanned: true });
        try {
            fs.appendFileSync(path.join(f.root, SOURCE), '// local edit\n');
            const preflightPath = classifyCurrent(f);
            const entrypoint = exact ? TARGET : 'check';
            const plan = { targets: [{ path: TARGET, entrypoint, reason: 'Runs the widget tests.' }] };
            select(f.root, { command: exact ? 'node --test ' + TARGET : 'make check',
                extra: ['--task-test-plan', JSON.stringify(plan)] });
            classifyCurrent(f);
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
            assert.equal(preflight.required_reviews.code, false);
            assert.equal(preflight.required_reviews.test, false);
            assert.equal(preflight.effective_review_snapshot.required_reviews.test, false);
            const review = checkRequiredReviews({ repoRoot: f.root,
                validatedPreflight: validatePreflightForReview(preflightPath, TASK_ID), preflightPayload: preflight });
            const completion = runCompletionGate({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.doesNotMatch([...review.violations, ...completion.violations].join('\n'), /semantic mapping requires/u);
        } finally { f.cleanup(); }
    });
}

test('free keeps a recipe case reviewer when security is explicitly required', () => {
    const f = fixture({ free: true, noPlanned: true, caseReview: 'recipe', notes: 'Required reviews: security' });
    try {
        fs.appendFileSync(path.join(f.root, 'frontend/widget.js'), '// updated behavior\n');
        const preflight = JSON.parse(fs.readFileSync(classifyCurrent(f), 'utf8'));
        assert.equal(preflight.mode, 'FAST_PATH');
        assert.equal(preflight.required_reviews.security, true);
        assert.equal(preflight.required_reviews.code, false);
        assert.equal(preflight.required_reviews.test, true);
        assert.deepEqual(taskValidationSemanticReviewLanes(preflight.effective_review_snapshot.lanes), ['test']);
    } finally { f.cleanup(); }
});

for (const caseReview of ['expected-red', 'recipe'] as const) {
    test(`free selection keeps CODE off but retains TEST for ${caseReview} cases`, () => {
        const f = fixture({ free: true, noPlanned: true, caseReview });
        try {
            const preflightPath = prepareChangedTestPreflight(f);
            const assertCaseReview = () => {
                const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
                assert.equal(preflight.required_reviews.code, false);
                assert.equal(preflight.required_reviews.test, true);
                assert.deepEqual(taskValidationSemanticReviewLanes(preflight.effective_review_snapshot.lanes), ['test']);
            };
            assertCaseReview();
            const plan = { targets: [{ path: TARGET, entrypoint: 'check', reason: 'Runs the widget tests.' }] };
            select(f.root, { command: 'make check', extra: ['--task-test-plan', JSON.stringify(plan)] });
            classifyCurrent(f);
            assertCaseReview();
        } finally { f.cleanup(); }
    });
}

for (const mapping of ['symbolic', 'support'] as const) {
    test(`${mapping} mapping requires test review at classification, review gate and completion`, () => {
        const f = fixture({ noPlanned: true, suppressTestReview: true });
        try {
            fs.appendFileSync(path.join(f.root, SOURCE), '// changed product behavior\n');
            if (mapping === 'support') fs.appendFileSync(path.join(f.root, SECOND_TARGET), '// changed runnable test claimed as fixture\n');
            const preflightPath = classifyCurrent(f);
            const plan = mapping === 'symbolic'
                ? { targets: [{ path: TARGET, entrypoint: 'check', reason: 'Runs unchanged widget regression.' }] }
                : { support: [{ path: SECOND_TARGET, role: 'fixture', targets: [TARGET] }] };
            const selected = select(f.root, { command: mapping === 'symbolic' ? 'make check' : `node --test ${TARGET}`,
                reason: `${TASK_ID} ${TARGET} verifies ${SOURCE} behavior`, extra: ['--task-test-plan', JSON.stringify(plan)] });
            assert.ok(selected && selected.action === 'set');
            if (mapping === 'support') assert.deepEqual(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.plan?.support.map(item => item.path), [SECOND_TARGET]);
            // Old preflights (or policies suppressing the lane) cannot bypass either consumer.
            const preflight = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
            assert.equal(preflight.required_reviews.test, false);
            const validated = validatePreflightForReview(preflightPath, TASK_ID);
            const review = checkRequiredReviews({ repoRoot: f.root, validatedPreflight: { ...validated,
                required_reviews: { ...validated.required_reviews, test: false } }, preflightPayload: preflight });
            assert.match(review.violations.join('\n'), /semantic.*test review.*restart-coherent-cycle/isu);
            const completion = runCompletionGate({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.match(completion.violations.join('\n'), /semantic.*test review.*restart-coherent-cycle/isu);
            // A native refresh incorporates the requirement into the frozen review snapshot.
            classifyCurrent(f);
            const refreshed = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
            assert.equal(refreshed.required_reviews.test, true);
            assert.equal(refreshed.effective_review_snapshot.required_reviews.test, true);
        } finally { f.cleanup(); }
    });
}

test('native compile gate runs the configured mandatory build and an additional task build', async () => {
    const f = fixture({ noPlanned: true });
    try {
        const preflightPath = prepareChangedTestPreflight(f);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const additional = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath,
            compileCommand: `node --check ${SOURCE}`, emitMetrics: false });
        assert.equal(additional.exitCode, 0, additional.outputLines.join('\n'));
        const evidencePath = path.join(f.root, 'garda-agent-orchestrator/runtime/reviews', `${TASK_ID}-compile-gate.json`);
        assert.deepEqual(JSON.parse(fs.readFileSync(evidencePath, 'utf8')).compile_commands,
            [f.config.compile_gate.command, `node --check ${SOURCE}`]);
        const accepted = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath,
            compileCommand: f.config.compile_gate.command, emitMetrics: false });
        assert.equal(accepted.exitCode, 0, accepted.outputLines.join('\n'));
        assert.deepEqual(JSON.parse(fs.readFileSync(evidencePath, 'utf8')).compile_commands, [f.config.compile_gate.command]);
    } finally { f.cleanup(); }
});

test('renamed test selection drops the stale path and old command', async () => {
    const f = fixture({ compileSource: true, noPlanned: true, disableQuality: true, afterCompile: true });
    try {
        prepareChangedTestPreflight(f);
        select(f.root);
        const renamed = 'tests/renamed.test.js';
        fs.renameSync(path.join(f.root, TARGET), path.join(f.root, renamed));
        const preflightPath = classifyCurrent(f);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath,
            compileCommand: f.config.compile_gate.command, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
        assert.equal(route.next_gate, 'task-test-selection', JSON.stringify(route));
        const suggested = route.commands[0].command;
        assert.ok(!suggested.includes(TARGET), suggested);
        assert.ok(suggested.includes(`--focused-required-test-path "${renamed}"`), suggested);
        assert.equal(select(f.root, { command: `node --test ${renamed}`, targets: [renamed],
            reason: `${TASK_ID} ${renamed} covers ${SOURCE} behavior` })?.action, 'set');
    } finally { f.cleanup(); }
});

test('without planned files a current changed test is selected and native validation proceeds', async () => {
    const f = fixture({ noPlanned: true });
    try {
        let preflightPath = prepareChangedTestPreflight(f);
        const before = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
        assert.deepEqual(before.changed_files, [TARGET]);
        assert.equal(getFullSuiteTestSelectionViolations(f.root, f.config.full_suite_validation.command, before.changed_files).length, 1);
        const routed = buildTaskTestSelectionCommand('node garda.js', TASK_ID, [TARGET], false)
            .replace('<command that runs only this task\'s tests and required regressions>', `node --test ${TARGET}`)
            .replace('<task behavior and regression relationships>', 'the current widget test behavior');
        const result = capture(() => handleWorkflow(parseCommandChain(routed)[0].slice(3), PACKAGE_JSON));
        assert.ok(result && result.action === 'set' && result.audit_path);
        const audit = JSON.parse(fs.readFileSync(result.audit_path, 'utf8').trim().split('\n').at(-1)!).details;
        assert.match(audit.task_test_selection_authority.preflight_sha256, /^[a-f0-9]{64}$/u);
        assert.deepEqual(getFullSuiteTestSelectionViolations(f.root, `node --test ${TARGET}`, before.changed_files), []);
        preflightPath = classifyCurrent(f);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
        assert.equal(suite.exitCode, 0, suite.outputText);
    } finally { f.cleanup(); }
});

/** Declares a baseline check that leaves marker.txt when it runs, so a refused validation can show it ran nothing. */
const DECLARE_MARKER_CHECK = "const p = 'garda-agent-orchestrator/live/config/workflow-config.json'; "
    + "const c = JSON.parse(require('node:fs').readFileSync(p, 'utf8')); c.baseline_checks = { commands: ['node garda-agent-orchestrator/marker.cjs'] }; "
    + "require('node:fs').writeFileSync(p, JSON.stringify(c, null, 2) + '\\n');";

for (const branch of ['before the run', 'after a selected test changed it'] as const) {
    test(`a refused workflow-config authority check ${branch} runs no declared baseline check`, async () => {
        const f = fixture({ noPlanned: true });
        try {
            fs.writeFileSync(path.join(f.bundle, 'marker.cjs'), "require('node:fs').writeFileSync('marker.txt', 'ran');\n");
            if (branch === 'after a selected test changed it') {
                fs.writeFileSync(path.join(f.root, TARGET), `const test = require('node:test'); test('widget', () => { ${DECLARE_MARKER_CHECK} });\n`);
            }
            prepareChangedTestPreflight(f);
            const routed = buildTaskTestSelectionCommand('node garda.js', TASK_ID, [TARGET], false)
                .replace('<command that runs only this task\'s tests and required regressions>', `node --test ${TARGET}`)
                .replace('<task behavior and regression relationships>', 'the current widget test behavior');
            capture(() => handleWorkflow(parseCommandChain(routed)[0].slice(3), PACKAGE_JSON));
            const preflightPath = classifyCurrent(f);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            if (branch === 'before the run') {
                const config = JSON.parse(fs.readFileSync(f.configPath, 'utf8'));
                config.baseline_checks = { commands: ['node garda-agent-orchestrator/marker.cjs'] };
                fs.writeFileSync(f.configPath, JSON.stringify(config, null, 2) + '\n');
            }
            // Inside this test runner a nested `node --test` would only report to it; the selected test must really run.
            const testContext = process.env.NODE_TEST_CONTEXT;
            delete process.env.NODE_TEST_CONTEXT;
            let suite: Awaited<ReturnType<typeof runFullSuiteValidationCommand>>;
            try {
                suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            } finally {
                if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
            }
            assert.notEqual(suite.exitCode, 0, suite.outputText);
            assert.match(suite.outputText, /workflow-config/u);
            assert.match(fs.readFileSync(f.configPath, 'utf8'), /marker\.cjs/u, 'The check is declared');
            assert.equal(fs.existsSync(path.join(f.root, 'marker.txt')), false, 'No declared check ran after the refusal');
            assert.doesNotMatch(suite.outputText, /BaselineCheck/u);
        } finally { f.cleanup(); }
    });
}

test('a clean failure recheck accepts only its exact recorded bracketed test', t => {
    const f = fixture({ noPlanned: true });
    try {
        const target = 'tests/[id].test.js';
        const command = 'node --test "' + target + '"';
        fs.copyFileSync(path.join(f.root, TARGET), path.join(f.root, target));
        assert.equal(runGit(f.root, ['add', '--', target]).status, 0);
        assert.equal(runGit(f.root, ['commit', '-qm', 'Track route test']).status, 0);
        const queue = path.join(f.root, 'TASK.md');
        fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('| fixture |\n', '| out_of_scope_follow_up=grouped |\n'));
        t.mock.method(followUps, 'readRecordedFailureRecheck', () => ({ command, targets: [target] }));
        const preflight = JSON.parse(fs.readFileSync(classifyCurrent(f), 'utf8'));
        assert.deepEqual(preflight.changed_files, []);
        assert.deepEqual(preflight.recorded_failure_recheck.targets, [target]);
        const choose = (file: string) => select(f.root, { command, targets: [file], reason: 'Recheck route test ' + file });
        for (const pattern of ['tests/*.test.js', 'tests/[ix].test.js'])
            assert.throws(() => choose(pattern), /without traversal or globs/u);
        assert.equal(choose(target)?.action, 'set');
    } finally { f.cleanup(); }
});

test('a changed bracketed test can use its basename in the selected working directory', () => {
    const root = createTempRepo();
    try {
        const conflict = (command: string) => testBasenameConflict(root, buildTaskValidationPlan(command,
            [{ path: 'app/[id]/page.test.cjs', sha256: 'a'.repeat(64) }]));
        assert.equal(conflict('node --test page.test.cjs'), undefined);
        fs.mkdirSync(path.join(root, 'other'));
        fs.writeFileSync(path.join(root, 'other/page.test.cjs'), 'throw new Error();\n');
        assert.match(conflict('npm --prefix other test -- page.test.cjs') ?? '', /other\/page.test.cjs/u);
        fs.writeFileSync(path.join(root, 'page.test.cjs'), 'throw new Error();\n');
        assert.match(conflict('node -C "app/[id]" --test page.test.cjs') ?? '', /full repository-relative path/u);
        assert.equal(conflict('pnpm --filter "./app/[id]" test page.test.cjs'), undefined);
        assert.equal(conflict('yarn workspace web test page.test.cjs'), undefined);
        assert.equal(conflict('vitest --root "app/[id]" page.test.cjs'), undefined);
        const retry = buildTaskValidationPlan('node --test page.test.cjs',
            [{ path: 'app/[id]/page.test.cjs', sha256: 'a'.repeat(64) }]);
        assert.match(testBasenameConflict(root, retry, true) ?? '', /retrying the recorded command/u);
        assert.equal(conflict('npm --workspace "app/[id]" test -- page.test.cjs'), undefined);
        assert.equal(conflict('npm --prefix "app/[id]" test -- page.test.cjs'), undefined);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a changed bracketed test runs by exact path and glob selection stays refused', async () => {
    const f = fixture({ noPlanned: true });
    try {
        const target = 'app/[id]/page.test.cjs';
        fs.mkdirSync(path.join(f.root, 'app/[id]'), { recursive: true });
        fs.mkdirSync(path.join(f.root, 'app/i'));
        fs.writeFileSync(path.join(f.root, target), "require('node:test')('literal route', () => {});\n");
        fs.writeFileSync(path.join(f.root, 'app/i/page.test.cjs'), "throw new Error('matched a glob');\n");
        const classify = () => classifyCurrent(f, { changedFiles: [target] });
        classify();
        const choose = (file: string, selector = file) => select(f.root, { command: 'node --test "' + selector + '"', targets: [file],
            reason: 'Check the changed route test ' + file });
        assert.equal(choose(target, 'page.test.cjs')?.action, 'set');
        fs.writeFileSync(path.join(f.root, 'page.test.cjs'), "throw new Error('ran the root test');\n");
        const stale = loadTaskFullSuiteConfig(f.root, TASK_ID).selection;
        assert.equal(stale.status, 'stale');
        assert.match(stale.reason ?? '', /full repository-relative path/u);
        assert.equal(stale.previousSelection, undefined);
        assert.throws(() => choose(target, 'page.test.cjs'), /full repository-relative path/u);
        for (const pattern of ['tests/*.test.ts', 'app/[ix]/page.test.cjs'])
            assert.throws(() => choose(pattern), /without traversal or globs/u);
        assert.equal(choose(target)?.action, 'set');
        const preflightPath = classify();
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
        assert.equal(suite.exitCode, 0, suite.outputText);
    } finally { f.cleanup(); }
});

test('a changed production path with literal route brackets does not block selecting an ordinary test (OP-051)', async () => {
    const f = fixture({ noPlanned: true });
    try {
        const route = 'src/app/api/auth/[...nextauth]/route.js';
        fs.mkdirSync(path.join(f.root, path.dirname(route)), { recursive: true });
        fs.writeFileSync(path.join(f.root, route), 'export const handler = 1;\n');
        let preflightPath = prepareChangedTestPreflight(f);
        const before = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
        assert.deepEqual([...before.changed_files].sort(), [route, TARGET].sort());
        const result = select(f.root, { reason: `${TASK_ID} ${TARGET} covers ${route} behavior` });
        assert.ok(result && result.action === 'set' && result.audit_path);
        preflightPath = classifyCurrent(f);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
        assert.equal(suite.exitCode, 0, suite.outputText);
    } finally { f.cleanup(); }
});

test('a module command is task-scoped, runs in the gate, and expires when changed tests differ',
    { skip: process.platform !== 'win32' }, async () => {
        const f = fixture({ noPlanned: true, disableQuality: true });
        try {
            const target = 'backend/application/src/test/java/example/PartnerIsolationPostgresIntegrationTest.java';
            const other = 'backend/application/src/test/java/example/OtherIntegrationTest.java';
            fs.mkdirSync(path.dirname(path.join(f.root, target)), { recursive: true });
            fs.mkdirSync(path.join(f.root, 'backend/other'), { recursive: true });
            fs.writeFileSync(path.join(f.root, 'backend/pom.xml'), '<project><modules><module>application</module><module>other</module></modules></project>');
            fs.writeFileSync(path.join(f.root, 'backend/application/pom.xml'), '<project></project>');
            fs.writeFileSync(path.join(f.root, 'backend/other/pom.xml'), '<project></project>');
            fs.appendFileSync(path.join(f.root, '.gitignore'), '\n**/target/\n');
            fs.writeFileSync(path.join(f.root, 'backend/write-report.cjs'), `const fs = require('node:fs'); if (fs.existsSync('garda-agent-orchestrator/runtime/maven-proof-enabled')) { fs.mkdirSync('backend/application/target/surefire-reports', {recursive:true}); fs.writeFileSync('backend/application/target/surefire-reports/TEST-example.PartnerIsolationPostgresIntegrationTest.xml', '<testsuite><testcase classname="example.PartnerIsolationPostgresIntegrationTest" name="regression" time="' + process.hrtime.bigint() + '"/></testsuite>'); }\n`);
            fs.writeFileSync(path.join(f.root, 'backend/mvnw.cmd'), '@echo off\r\necho %* > garda-agent-orchestrator\\runtime\\maven-invocation.txt\r\nnode backend/write-report.cjs\r\n');
            fs.writeFileSync(path.join(f.root, target), 'package example; class PartnerIsolationPostgresIntegrationTest {}\n');
            assert.equal(capture(() => loadTaskEntryRulePack(f.root, TASK_ID)).exitCode, 0);
            capture(() => runHandshakeForTask(f.root, TASK_ID));
            capture(() => runShellSmokeForTask(f.root, TASK_ID));
            let preflightPath = classifyCurrent(f);
            const configBefore = fs.readFileSync(f.configPath);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const initialCompile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(initialCompile.exitCode, 0, initialCompile.outputLines.join('\n'));
            const selectionRoute = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(selectionRoute.next_gate, 'task-test-selection', JSON.stringify(selectionRoute));
            assert.match(selectionRoute.commands[0].command, /workflow set.*--task-id.*--focused-required-test-path/u);
            assert.ok(!selectionRoute.commands[0].command.includes(f.config.full_suite_validation.command));
            assert.ok(!selectionRoute.reason.includes(f.config.full_suite_validation.command), "the shared command is not this task's selection");
            assert.ok(selectionRoute.commands[0].command.includes(target));
            const command = 'backend/mvnw.cmd -f backend/pom.xml -pl application -am -Dtest=PartnerIsolationPostgresIntegrationTest verify';
            const reason = `${TASK_ID} verifies partner isolation behavior`;
            for (const invalid of [
                'backend/mvnw.cmd -f backend/pom.xml -pl other -am verify',
                command.replace('PartnerIsolationPostgresIntegrationTest', 'OtherTest'),
                'backend/mvnw.cmd -f backend/pom.xml -pl application -am package'
            ]) assert.throws(() => select(f.root, { command: invalid, targets: [target], reason }), /rejected/i, invalid);
            const selection = select(f.root, { command, targets: [target], reason });
            assert.ok(selection && selection.action === 'set');
            assert.deepEqual(fs.readFileSync(f.configPath), configBefore);
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).config.command, command);
            assert.equal(loadTaskFullSuiteConfig(f.root, 'T-OTHER-TASK').config.command, f.config.full_suite_validation.command);
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
            const missingProof = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(missingProof.exitCode, 0, 'Generic process PASS does not require an adapter report');
            assert.match(missingProof.outputText, /Maven adapter finding/u);
            fs.writeFileSync(path.join(f.bundle, 'runtime/maven-proof-enabled'), 'enabled');
            const suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
            assert.equal(suite.exitCode, 0, suite.outputText);
            assert.match(fs.readFileSync(path.join(f.bundle, 'runtime/maven-invocation.txt'), 'utf8'), /-pl application -am -Dtest=PartnerIsolationPostgresIntegrationTest verify/u);
            const artifact = JSON.parse(fs.readFileSync(path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-full-suite-validation.json`), 'utf8'));
            assert.equal(artifact.command, command);
            assert.equal(artifact.command_provenance.source, 'task_scoped_test_selection');
            assert.equal(artifact.task_test_execution_proof.length, 1);
            const review = buildFullSuiteValidationEvidence({ repoRoot: f.root, taskId: TASK_ID, reviewType: 'test',
                preflightPath, preflightSha256: fileSha256(preflightPath) });
            assert.equal(review?.command, command);
            assert.equal(review?.cycle_binding_valid, true, review?.mismatch_reason || '');
            const detail = buildReportTaskDetail({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(detail.full_suite_validation.command, command);
            assert.equal(detail.full_suite_validation.freshness, 'current');
            const errors: string[] = [];
            const completedSuite = collectFullSuiteValidationEvidence({ enabled: true, required: true,
                reviewsRoot: path.join(f.bundle, 'runtime/reviews'), taskId: TASK_ID, repoRoot: f.root,
                timelinePath: f.timeline, orderedEvents: collectOrderedTimelineEvents(f.timeline, errors),
                expectedPreflightPath: preflightPath, expectedPreflightSha256: fileSha256(preflightPath)!,
                expectedCompileGateTimestamp: artifact.cycle_binding.compile_gate_timestamp,
                expectedCommand: loadTaskFullSuiteConfig(f.root, TASK_ID).config.command,
                fullSuiteNotRequiredForDocsOnly: false, errors });
            assert.equal(completedSuite.status, 'PASSED');
            assert.deepEqual(errors, []);
            fs.writeFileSync(path.join(f.root, other), 'class OtherIntegrationTest {}\n');
            preflightPath = classifyCurrent(f);
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
            assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
            const recompile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
            assert.equal(recompile.exitCode, 0, recompile.outputLines.join('\n'));
            const route = resolveNextStep({ repoRoot: f.root, taskId: TASK_ID });
            assert.equal(route.next_gate, 'task-test-selection', JSON.stringify(route));
            assert.ok(route.commands.some(item => item.command.includes('--focused-required-test-path') && item.command.includes(other)));
            assert.deepEqual(fs.readFileSync(f.configPath), configBefore);
        } finally { f.cleanup(); }
    });

test('without planned files an added untracked test is a current task target', () => {
    const f = fixture({ noPlanned: true });
    try {
        const target = 'tests/new-widget.test.js';
        const preflightPath = prepareChangedTestPreflight(f, target);
        assert.deepEqual(JSON.parse(fs.readFileSync(preflightPath, 'utf8')).changed_files, [target]);
        const result = select(f.root, { command: `node --test ${target}`, targets: [target],
            reason: `${TASK_ID} verifies the new widget behavior` });
        assert.ok(result && result.action === 'set' && result.audit_path);
        const audit = JSON.parse(fs.readFileSync(result.audit_path, 'utf8').trim().split('\n').at(-1)!).details;
        assert.match(audit.task_test_selection_authority.preflight_sha256, /^[a-f0-9]{64}$/u);
    } finally { f.cleanup(); }
});

test('explicitly keeping the configured command needs one selection and survives an unchanged preflight', async () => {
    const f = fixture({ noPlanned: true, disableQuality: true });
    try {
        fs.appendFileSync(path.join(f.root, SOURCE), '// Task source-only change.\n');
        classifyCurrent(f);
        const before = fs.readFileSync(f.configPath);
        assert.throws(() => select(f.root, { command: f.config.full_suite_validation.command, targets: [],
            reason: `${TASK_ID} verifies the widget behavior against the configured regression suite` }), /at least one/u);
        const result = select(f.root, { command: f.config.full_suite_validation.command, targets: [SECOND_TARGET],
            reason: `${TASK_ID} ${SECOND_TARGET} verifies ${SOURCE} against the configured regression suite` });
        assert.ok(result && result.action === 'set');
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
        classifyCurrent(f);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
        assert.deepEqual(fs.readFileSync(f.configPath), before);
        assert.throws(() => select(f.root, { command: 'node --test --test-skip-pattern=widget tests/another.test.js',
            targets: [], reason: `${TASK_ID} verifies widget regressions` }), /at least one/i);
        const preflightPath = path.join(f.bundle, 'runtime/reviews', `${TASK_ID}-preflight.json`);
        assert.equal(capture(() => loadPostPreflightRulePack(f.root, TASK_ID, preflightPath)).exitCode, 0);
        const compile = await runCompileGateCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath, emitMetrics: false });
        assert.equal(compile.exitCode, 0, compile.outputLines.join('\n'));
        const suite = await runFullSuiteValidationCommand({ repoRoot: f.root, taskId: TASK_ID, preflightPath });
        assert.equal(suite.exitCode, 0, suite.outputText);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
        assert.deepEqual(fs.readFileSync(f.configPath), before);
        fs.writeFileSync(path.join(f.root, 'README.md'), '# Current task documentation\n');
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current',
            'An ordinary documentation extension preserves the task selection on unchanged code.');
        assert.deepEqual(fs.readFileSync(f.configPath), before);
        fs.appendFileSync(path.join(f.root, SOURCE), '// A production edit still expires the selection.\n');
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale',
            'A documentation extension cannot hide a simultaneous production edit.');
    } finally { f.cleanup(); }
});

registerValidationFailureTests();
registerReplacementEvidenceTests();
registerFollowUpTests();

test('a production scope or content change re-asks selection; an equivalent preflight refresh keeps it', () => {
    const f = fixture();
    try {
        select(f.root);
        classifyCurrent(f);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'current');
        fs.writeFileSync(path.join(f.root, 'src/extra.js'), 'export const extra = 1;\n');
        classifyCurrent(f);
        withNextStepMeasurement(() => withInvocationReadObservation(() => {
            assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
        }), measurement => {
            assert.equal(Object.entries(measurement.work).filter(([key]) => /^subprocess\..*\.git$/u.test(key))
                .reduce((sum, [, count]) => sum + count, 0), 0, 'An already changed preflight rejects without Git.');
        });
        assert.equal(resolveNextStep({ repoRoot: f.root, taskId: TASK_ID }).task_id, TASK_ID);
        select(f.root);
        fs.appendFileSync(path.join(f.root, 'src/extra.js'), '// revised production behavior\n');
        classifyCurrent(f);
        assert.equal(loadTaskFullSuiteConfig(f.root, TASK_ID).selection.status, 'stale');
    } finally { f.cleanup(); }
});

registerSelectionFreshnessTests();
registerSelectionAdmissionTests();
