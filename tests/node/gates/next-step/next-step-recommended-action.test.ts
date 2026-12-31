import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import fsNative from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { NextStepResult } from '../../../../src/gates/next-step';
import { attachNextStepCommandExecution, type NextStepCommandOperation } from '../../../../src/gates/next-step/next-step-command-execution';
import { selectTaskCompositeAction } from '../../../../src/gates/next-step/next-step-composite-action';
import { projectNextStepJson, selectNextStepRecommendedAction } from '../../../../src/gates/next-step/next-step-recommended-action';
import { formatNextStepCompactText, formatNextStepText } from '../../../../src/gates/next-step/next-step-command-formatters';
import { runTaskComposite, TASK_COMPOSITE_MAX_SUBGATES } from '../../../../src/cli/commands/task-composite/task-composite-runner';
import { attachNextStepCompositeRecommendationContext, taskCompositeExecutableStateKey } from '../../../../src/gates/next-step/next-step-composite-recommendation-context';
import { joinOrchestratorPath } from '../../../../src/core/orchestrator-paths';
import { formatTaskCompositeText } from '../../../../src/cli/commands/task-composite/task-composite-command';
import { assertCompactKeepsMandatoryNextStepLines } from './next-step-compact-invariant';
import { buildResult, buildReviewCycleBlock } from './next-step-presentation-fixture';
import { attachNextStepHints, COMPACTION_CHECKPOINT_HINT } from '../../../../src/gates/next-step/next-step-hints';

const TASK_ID = 'T-TEXT-1';
const operation: NextStepCommandOperation = { operation_id: 'handshake-diagnostics', arguments: { task_id: TASK_ID } };
const commandText = `node bin/garda.js gate handshake-diagnostics --task-id "${TASK_ID}" --repo-root "."`;
const mechanical = (op: NextStepCommandOperation = operation) => attachNextStepCommandExecution(
    { label: 'Run handshake diagnostics', command: commandText }, 'mechanical', op);
/** The handshake step as the navigator prints it: the command itself asks for the reviewer launch answer. */
const handshakeText = `node bin/garda.js gate handshake-diagnostics --task-id "${TASK_ID}" --can-launch-subagents "<yes|no>" --repo-root "."`;
const handshake = () => attachNextStepCommandExecution({ label: 'Run handshake diagnostics', command: handshakeText }, 'mechanical', operation);
const entry: NextStepCommandOperation = { operation_id: 'enter-task-mode', arguments: {
    task_id: TASK_ID, entry_mode: 'EXPLICIT_TASK_EXECUTION', requested_depth: '2', task_summary: 'Summary'
} };
const effects = (effect_kinds: string[]): NextStepCommandOperation => ({ operation_id: 'execute-next-step-effects',
    arguments: { task_id: TASK_ID, plan_sha256: 'a'.repeat(64), effect_kinds } });

const rewritten = mechanical();
rewritten.command += ' --rewritten';
const cases: Array<[string, Partial<NextStepResult>, boolean]> = [
    ['mechanical', { commands: [mechanical()] }, true],
    ['default allowed effect', { commands: [mechanical(effects(['materialize-quality-checklist-answers']))] }, true],
    ['mixed effects', { commands: [mechanical(effects(['materialize-quality-checklist-answers', 'unknown']))] }, false],
    ['empty effects', { commands: [mechanical(effects([]))] }, false],
    ['operator', { commands: [attachNextStepCommandExecution({ label: 'Approve', command: 'approve' }, 'operator')] }, false],
    ['agent with operation', { commands: [attachNextStepCommandExecution({ label: 'Choose', command: 'choose' }, 'agent', operation)] }, false],
    ['unclassified', { commands: [{ label: 'Run', command: commandText }] }, false],
    ['ready mechanical step', { status: 'READY', commands: [mechanical()] }, true],
    ['terminal descriptor', { commands: [attachNextStepCommandExecution({ label: 'End', command: 'end' }, 'terminal')] }, false],
    ['mechanical without operation', { commands: [attachNextStepCommandExecution({ label: 'Run', command: commandText }, 'mechanical')] }, false],
    ['split', { status: 'SPLIT_REQUIRED', commands: [mechanical()] }, false],
    ['decomposed', { status: 'DECOMPOSED', commands: [mechanical()] }, false],
    ['terminal', { status: 'DONE', commands: [] }, false],
    ['terminal with command', { status: 'DONE', commands: [mechanical()] }, false],
    ['zero commands', { commands: [] }, false],
    ['several commands', { commands: [mechanical(), mechanical()] }, false],
    ['copied descriptor lost', { commands: [{ ...mechanical() }] }, false],
    ['rewritten descriptor lost', { commands: [rewritten] }, false],
    ['ordinary fresh entry', { next_gate: 'enter-task-mode', commands: [attachNextStepCommandExecution(
        { label: 'Enter', command: 'enter --provider Codex --planned-changed-file src/a.ts' }, 'agent', entry)] }, false],
    ['protected fresh entry', { next_gate: 'enter-task-mode', commands: [attachNextStepCommandExecution(
        { label: 'Protected entry', command: 'enter --orchestrator-work --operator-confirmed yes' }, 'operator', entry)] }, false],
];

for (const [name, overrides, eligible] of cases) {
    test(`recommendation, all presentations and runner first decision agree: ${name}`, async () => {
        const result = buildResult(overrides);
        const recommendation = selectNextStepRecommendedAction(result);
        assert.equal(selectTaskCompositeAction(result, 'advance', null).kind === 'execute', eligible);
        assert.equal(Boolean(recommendation), eligible);
        const compact = formatNextStepCompactText(result);
        const verbose = formatNextStepText(result);
        const json = projectNextStepJson(result);
        assert.equal(compact.includes('Run mechanical steps:'), eligible);
        for (const text of [compact, verbose]) assert.equal(text.includes('May build or run tests.'), eligible);
        assert.equal(verbose.includes('Single-step alternative:'), eligible);
        assert.deepEqual(json.recommended_action, recommendation ?? undefined);
        const { recommended_action: _displayOnly, ...existing } = json;
        assert.deepEqual(existing, result, 'every existing field, including commands, is unchanged');
        assert.doesNotMatch(JSON.stringify(json), /"(?:operation_id|effect_kinds|rendered_command|boundary)":/u);
        assertCompactKeepsMandatoryNextStepLines(result);
        if (recommendation) {
            assert.ok(verbose.indexOf(recommendation.command) < verbose.indexOf('Single-step alternative:'));
            for (const command of result.commands) {
                assert.equal(verbose.split(command.command).length - 1, 1);
                assert.ok(!compact.includes(command.command));
            }
        }
        let resolutions = 0;
        const executed: NextStepCommandOperation[] = [];
        const run = await runTaskComposite({ taskId: TASK_ID, repoRoot: '.', mode: 'advance', entryInputs: null,
            resolve: () => resolutions++ === 0 ? result : buildResult({ status: 'DONE', commands: [] }),
            execute: async (selected) => { executed.push(selected); return { passed: true, outputLines: [] }; } });
        assert.equal(executed.length, eligible ? 1 : 0, 'the first runner decision must match the recommendation');
        if (!eligible) {
            assert.equal(run.counters.subgates_attempted, 0);
            // Reinspect the same state after a zero-execution stop: it cannot recommend another empty advance.
            assert.equal(selectNextStepRecommendedAction(result), null);
            assert.equal(projectNextStepJson(result).recommended_action, undefined);
            const output = formatTaskCompositeText(run);
            if (result.commands[0]) assert.ok(output.includes(result.commands[0].command));
            else if (result.status === 'DONE') assert.doesNotMatch(output, /^Next action:/mu);
            else assert.match(output, /^Instruction: /mu);
        }
    });
}

test('a returned review is recorded by one stated command in the default and the full text', () => {
    const record = attachNextStepCommandExecution({ label: 'Record review result', command: 'node bin/garda.js gate record-review-result' }, 'agent', {
        operation_id: 'record-review-result', arguments: { task_id: TASK_ID, preflight_path: 'preflight.json', task_mode_path: null,
            review_type: 'code', launch_artifact_path: 'launch.json', reviewer_identity: 'agent:fixture',
            provider_invocation_id: 'fixture-launch', controller_invocation_id: null, attestation_source: 'fixture-provider',
            launch_input_mode: 'launch_artifact_path', launch_input_sha256: 'a'.repeat(64),
            launch_input_artifact_path: 'launch-input.json', review_output_path: 'review.md' } });
    const failedLaunch = { label: 'Record failed launch', command: 'node bin/garda.js gate record-reviewer-launch-failed' };
    for (const commands of [[record], [record, failedLaunch]]) {
        const result = buildResult({ next_gate: 'record-review-result', commands });
        assert.match(selectNextStepRecommendedAction(result)?.command ?? '', / advance --reviewer-phase returned /u);
        for (const text of [formatNextStepCompactText(result), formatNextStepText(result)]) {
            assert.equal(text.split('--reviewer-phase returned').length - 1, 1, text);
            assert.ok(!text.includes(record.command), text);
            assert.equal(text.includes(failedLaunch.command), commands.length > 1, text);
            assert.doesNotMatch(text, /choose one of/u, 'the hidden gate command is not counted as a choice');
        }
        assertCompactKeepsMandatoryNextStepLines(result);
    }
});

test('compact eligible real gate invocations never grow and preserve warnings, hints and navigation', () => {
    const operations: NextStepCommandOperation[] = [operation,
        { operation_id: 'shell-smoke-preflight', arguments: { task_id: TASK_ID } },
        { operation_id: 'compile-gate', arguments: { task_id: TASK_ID, preflight_path: 'reviews/preflight.json', task_mode_path: null } }
    ];
    for (const op of operations) {
        const command = attachNextStepCommandExecution({ label: `Run ${op.operation_id}`,
            command: op === operation ? handshakeText
                : `node bin/garda.js gate ${op.operation_id} --task-id "${TASK_ID}" --repo-root "."` }, 'mechanical', op);
        const result = buildResult({ next_gate: op.operation_id, commands: [command], warnings: ['Keep this warning.'] });
        // Losing only the descriptor produces the old compact presentation for exactly the same state.
        const previous = formatNextStepCompactText({ ...result, commands: [{ ...command }] });
        const compact = formatNextStepCompactText(result);
        assert.ok(compact.length <= previous.length, `${op.operation_id}: ${compact.length} > ${previous.length}`);
        assert.ok(compact.split('\n').length <= previous.split('\n').length);
        assertCompactKeepsMandatoryNextStepLines(result);
    }
});

test('an unsupported navigator invocation falls back to the single-step command without throwing', () => {
    const result = buildResult({ commands: [mechanical()], navigator_command: 'unsupported invocation' });
    assert.equal(selectNextStepRecommendedAction(result), null);
    assert.equal(projectNextStepJson(result).recommended_action, undefined);
    assert.ok(formatNextStepCompactText(result).includes(commandText));
    assert.ok(formatNextStepText(result).includes(commandText));
});

test('non-default resolution roots suppress advice without changing JSON or the single step', () => {
    const result = buildResult({ commands: [mechanical()] });
    const before = JSON.stringify(result);
    attachNextStepCompositeRecommendationContext(result, '.', false);
    assert.equal(selectNextStepRecommendedAction(result), null);
    assert.equal(projectNextStepJson(result).recommended_action, undefined);
    assert.ok(formatNextStepCompactText(result).includes(commandText));
    assert.ok(formatNextStepText(result).includes(commandText));
    assert.equal(JSON.stringify(projectNextStepJson(result)), before, 'the resolution marker never serializes');
    assert.equal(selectNextStepRecommendedAction({ ...result }), null, 'a shallow copy keeps its commands and root constraint');
    assertCompactKeepsMandatoryNextStepLines(result);
});

function advisoryFixture(t: TestContext) {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-composite-record-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const file = joinOrchestratorPath(repoRoot, path.join('runtime', 'tmp', `${TASK_ID}-composite-recommendation-stop.json`));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const state = () => buildResult({ commands: [handshake()], next_gate: 'handshake-diagnostics' });
    const record = { schema_version: 1, state_sha256: taskCompositeExecutableStateKey(state(), operation), stop_kind: 'repeated-state' };
    return { repoRoot, file, state, record };
}

function assertRecordRecommendation(fixture: ReturnType<typeof advisoryFixture>, expected: boolean): void {
    const result = attachNextStepCompositeRecommendationContext(fixture.state(), fixture.repoRoot, true);
    assert.equal(Boolean(selectNextStepRecommendedAction(result)), expected);
    assert.equal(Boolean(projectNextStepJson(result).recommended_action), expected);
    assert.equal(formatNextStepCompactText(result).includes('Run mechanical steps:'), expected);
    assert.equal(formatNextStepText(result).includes('Single-step alternative:'), expected);
    assertCompactKeepsMandatoryNextStepLines(result);
}

const recordCases: Array<[string, (record: ReturnType<typeof advisoryFixture>['record']) => string, boolean]> = [
    ['matching', (record) => JSON.stringify(record), false],
    ['matching step-limit', (record) => JSON.stringify({ ...record, stop_kind: 'step-limit' }), false],
    ['different state', (record) => JSON.stringify({ ...record, state_sha256: 'b'.repeat(64) }), true],
    ['oversized', (record) => JSON.stringify(record) + ' '.repeat(4097), true],
    ['unparseable', () => '{', true],
    ['wrong schema', (record) => JSON.stringify({ ...record, schema_version: 2 }), true],
    ['missing digest', (record) => JSON.stringify({ ...record, state_sha256: null }), true],
    ['invalid digest', (record) => JSON.stringify({ ...record, state_sha256: 'invalid' }), true],
    ['invalid stop kind', (record) => JSON.stringify({ ...record, stop_kind: 'agent' }), true],
    ['null', () => 'null', true],
    ['array', (record) => JSON.stringify([record]), true]
];
for (const [name, content, expected] of recordCases) {
    test(`stall record ${name}: ${expected ? 'recommendation remains available' : 'only matching state is suppressed'}`, (t) => {
        const fixture = advisoryFixture(t);
        fs.writeFileSync(fixture.file, content(fixture.record));
        assertRecordRecommendation(fixture, expected);
    });
}

test('an unreadable advisory record counts as absent', (t) => {
    const fixture = advisoryFixture(t);
    fs.writeFileSync(fixture.file, JSON.stringify(fixture.record));
    const readFile = fsNative.readFileSync;
    t.mock.method(fsNative, 'readFileSync', (...args: Parameters<typeof fsNative.readFileSync>) => {
        if (args[0] === fixture.file) throw Object.assign(new Error('Record is unreadable.'), { code: 'EACCES' });
        return readFile(...args);
    });
    assertRecordRecommendation(fixture, true);
});

test('only a contained matching record suppresses advice', async (t) => {
    const fixture = advisoryFixture(t);
    fs.writeFileSync(fixture.file, JSON.stringify(fixture.record));
    assertRecordRecommendation(fixture, false);
    fs.unlinkSync(fixture.file);
    fs.rmdirSync(path.dirname(fixture.file));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-composite-outside-'));
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
    fs.writeFileSync(path.join(outside, path.basename(fixture.file)), JSON.stringify(fixture.record));
    await t.test('an external directory link makes the record absent', (linkTest) => {
        try {
            fs.symlinkSync(outside, path.dirname(fixture.file), process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException).code;
            if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EINVAL'].includes(code || '')) {
                linkTest.skip(`Directory links are unavailable on this platform: ${code}.`);
                return;
            }
            throw error;
        }
        assertRecordRecommendation(fixture, true);
    });
});

test('an unwritable record leaves the stop unchanged and warns how to override a repeated recommendation', async (t) => {
    const fixture = advisoryFixture(t);
    fs.mkdirSync(fixture.file);
    fs.writeFileSync(path.join(fixture.file, 'keep.txt'), 'Keep this directory.');
    const current = () => attachNextStepCompositeRecommendationContext(
        { ...fixture.state(), warnings: ['Keep navigator warning.'] }, fixture.repoRoot, true);
    const run = await runTaskComposite({ taskId: TASK_ID, repoRoot: fixture.repoRoot, mode: 'advance', entryInputs: null,
        canLaunchSubagents: 'yes', resolve: current, execute: async () => ({ passed: true, outputLines: [] }) });
    assert.deepEqual(run.stop, { kind: 'repeated-state', reason: "'handshake-diagnostics' passed but the navigator still requires it unchanged." });
    assert.equal(run.outcome, 'STOPPED');
    assert.equal(run.failed, null);
    assert.equal(run.counters.subgates_attempted, 1);
    assert.equal(run.counters.subgates_succeeded, 1);
    assert.equal(run.next?.warnings[0], 'Keep navigator warning.');
    const warning = run.next?.warnings[1];
    assert.ok(warning);
    assert.match(warning, /^Could not retain the composite stall advisory:/u);
    assert.ok(warning.endsWith('If the navigator recommends advance again for this unchanged state, run the single-step command (--verbose) instead.'));
    assert.ok(formatTaskCompositeText(run).includes(`  - ${warning}`));
    assert.deepEqual(JSON.parse(JSON.stringify(run)).next.warnings, ['Keep navigator warning.', warning]);
    assertRecordRecommendation(fixture, true);
    assert.equal(fs.readFileSync(path.join(fixture.file, 'keep.txt'), 'utf8'), 'Keep this directory.');
});

for (const kind of ['repeated-state', 'step-limit'] as const) {
    test(`a fresh navigator suppresses unchanged advance after ${kind}`, async (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-composite-advice-'));
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        let executed = 0;
        const state = (index: number) => buildResult({ commands: [mechanical()], reason: `Mechanical state ${index}.` });
        const current = () => state(kind === 'repeated-state' ? 0 : executed);
        const run = await runTaskComposite({ taskId: TASK_ID, repoRoot, mode: 'advance', entryInputs: null,
            canLaunchSubagents: 'yes', resolve: current, execute: async () => { executed++; return { passed: true, outputLines: [] }; } });
        assert.equal(run.stop?.kind, kind);
        assert.equal(run.counters.subgates_attempted, kind === 'repeated-state' ? 1 : TASK_COMPOSITE_MAX_SUBGATES);
        const fresh = attachNextStepCompositeRecommendationContext(current(), repoRoot, true);
        assert.equal(selectTaskCompositeAction(fresh, 'advance', null).kind, 'execute', 'runner execution permissions are unchanged');
        assert.equal(selectNextStepRecommendedAction(fresh), null);
        assert.equal(projectNextStepJson(fresh).recommended_action, undefined);
        assert.doesNotMatch(formatNextStepCompactText(fresh) + formatNextStepText(fresh), /Run mechanical steps|Single-step alternative:/u);
        assertCompactKeepsMandatoryNextStepLines(fresh);
        const changed = attachNextStepCompositeRecommendationContext(state(executed + 1), repoRoot, true);
        assert.ok(selectNextStepRecommendedAction(changed), 'a different state is not suppressed by the old advisory');
    });
}

test('a review-cycle block suppresses recommendations even on a mechanical descriptor', () => {
    const result = buildResult({ commands: [mechanical()], review_cycle_block: buildReviewCycleBlock() });
    assert.equal(selectTaskCompositeAction(result, 'advance', null).kind, 'execute', 'runner permissions stay unchanged');
    assert.equal(selectNextStepRecommendedAction(result), null);
    assert.equal(projectNextStepJson(result).recommended_action, undefined);
    assert.doesNotMatch(formatNextStepCompactText(result) + formatNextStepText(result), /Run mechanical steps|Single-step alternative:/u);
    assertCompactKeepsMandatoryNextStepLines(result);
});

test('a serialized recommendation never survives loss of its typed descriptor', () => {
    const original = buildResult({ commands: [mechanical()] });
    const json = JSON.stringify(projectNextStepJson(original));
    assert.ok(JSON.parse(json).recommended_action);
    const replayed = JSON.parse(json) as NextStepResult;
    assert.equal(selectNextStepRecommendedAction(replayed), null);
    assert.equal(projectNextStepJson(replayed).recommended_action, undefined);
    assert.doesNotMatch(formatNextStepCompactText(replayed) + formatNextStepText(replayed), /Run mechanical steps|Single-step alternative:/u);
    assert.ok(formatNextStepCompactText(replayed).includes(commandText), 'the single step remains visible');
});

test('an eligible rebinding keeps the identity-bound compaction hint without growing compact text', () => {
    const result = attachNextStepHints(buildResult({ next_gate: 'bind-rule-pack-to-preflight', commands: [mechanical({
        operation_id: 'bind-rule-pack-to-preflight', arguments: { task_id: TASK_ID, preflight_path: 'reviews/preflight.json', task_mode_path: null }
    })] }), { taskId: TASK_ID, repoRoot: '.', taskModePlanAttached: false, preflightChangedFileCount: 1 });
    assert.ok(selectNextStepRecommendedAction(result));
    assert.ok(formatNextStepCompactText(result).split('\n').includes(COMPACTION_CHECKPOINT_HINT));
    assertCompactKeepsMandatoryNextStepLines(result);
});

test('a fresh entry states task start with the printed entry flags start forwards', () => {
    const enter = (command: string, boundary: 'agent' | 'operator' = 'agent') => buildResult({ next_gate: 'enter-task-mode',
        commands: [attachNextStepCommandExecution({ label: 'Enter task mode', command }, boundary, entry)] });
    const base = `node bin/garda.js gate enter-task-mode --task-id "${TASK_ID}" --entry-mode "EXPLICIT_TASK_EXECUTION" `
        + '--requested-depth "2" --task-summary "Summary"';
    const ordinary = enter(`${base} --provider "Codex" --repo-root "."`);
    assert.deepEqual(selectNextStepRecommendedAction(ordinary),
        { mode: 'start', kind: 'entry', command: `node bin/garda.js task "${TASK_ID}" start --provider "Codex" --repo-root "."` });
    const compact = formatNextStepCompactText(ordinary);
    assert.ok(compact.includes(`Start the task: node bin/garda.js task "${TASK_ID}" start --provider "Codex"`), compact);
    assert.ok(!compact.includes('gate enter-task-mode'), 'the gate command is only in --verbose and JSON');
    assertCompactKeepsMandatoryNextStepLines(ordinary);
    const unnamed = enter(`${base} --provider "<provider>" --repo-root "."`);
    assert.match(selectNextStepRecommendedAction(unnamed)!.command, /start --provider "<provider>" /u);
    const scoped = enter(`${base} --provider "Codex" --orchestrator-work --planned-changed-file "AGENTS.md" `
        + '--operator-confirmed "<yes>" --operator-confirmed-at-utc "<ts>" --repo-root "."');
    assert.equal(selectNextStepRecommendedAction(scoped)?.command, `node bin/garda.js task "${TASK_ID}" start --provider "Codex" `
        + '--orchestrator-work --planned-changed-file "AGENTS.md" --operator-confirmed "<yes>" --operator-confirmed-at-utc "<ts>" --repo-root "."');
    assert.equal(selectNextStepRecommendedAction(enter(`${base} --provider "Codex" --allow-active-task "T-2" --repo-root "."`)), null,
        'a flag start does not take keeps the gate command');
    assert.equal(selectNextStepRecommendedAction(enter(`${base} --provider "Codex" --repo-root "."`, 'operator')), null,
        'an operator-declared entry is not a composite step');
});

test('a prepared reviewer launch and a returned review state the advance reviewer phase with its exact flags', () => {
    const bookkeeping = (operationId: 'record-reviewer-delegation-started' | 'complete-reviewer-launch', overrides = {}) => ({
        operation_id: operationId, arguments: {
            task_id: TASK_ID, preflight_path: 'p.json', task_mode_path: null, review_type: 'code', launch_artifact_path: 'l.json',
            reviewer_identity: null, provider_invocation_id: null, controller_invocation_id: null,
            launch_input_mode: 'launch_artifact_path', launch_input_sha256: 'b'.repeat(64), launch_input_artifact_path: 'input.json',
            review_output_path: null, ...overrides
        }
    }) as NextStepCommandOperation;
    const started = buildResult({ next_gate: 'record-reviewer-delegation-started', commands: [
        attachNextStepCommandExecution({ label: 'Artifact', command: 'record artifact' }, 'agent', bookkeeping('record-reviewer-delegation-started')),
        attachNextStepCommandExecution({ label: 'Prompt', command: 'record prompt' }, 'agent', bookkeeping('record-reviewer-delegation-started',
            { launch_input_mode: 'copy_paste_prompt', launch_input_artifact_path: null }))
    ] });
    const action = selectNextStepRecommendedAction(started);
    assert.deepEqual([action?.mode, action?.kind], ['advance', 'reviewer-started']);
    assert.equal(action?.command, `node bin/garda.js task "${TASK_ID}" advance --reviewer-phase started --review-type "code" `
        + '--reviewer-identity "<actual delegated reviewer identity>" '
        + '--provider-invocation-id "<provider-owned invocation id from delegated reviewer launch result>" '
        + '--attestation-source "<provider-owned attestation source from delegated reviewer launch result>" '
        + '--reviewer-provider "<client that runs the reviewer>" --fork-context false '
        + `--launch-input-mode launch_artifact_path --launch-input-sha256 ${'b'.repeat(64)} --launch-input-artifact-path "input.json" --repo-root "."`);
    const compact = formatNextStepCompactText(started);
    assert.ok(!compact.includes('record artifact') && !compact.includes('record prompt'), 'no list of alternatives');
    assertCompactKeepsMandatoryNextStepLines(started);
    const returned = buildResult({ next_gate: 'complete-reviewer-launch', commands: [attachNextStepCommandExecution(
        { label: 'Complete', command: 'complete' }, 'agent', bookkeeping('complete-reviewer-launch',
            { reviewer_identity: 'agent:reviewer', provider_invocation_id: 'inv-1', review_output_path: 'out.json' }))] });
    assert.match(selectNextStepRecommendedAction(returned)!.command,
        /advance --reviewer-phase returned --review-type "code" --reviewer-identity "agent:reviewer" --provider-invocation-id "inv-1" .* --review-output-path "out\.json" --repo-root "\."$/u);
});

test('a recovered delegation start repeats the values its persisted launch recorded instead of placeholders', () => {
    const recovered = buildResult({ next_gate: 'record-reviewer-delegation-started', commands: [attachNextStepCommandExecution(
        { label: 'Record start', command: 'record start' }, 'agent', { operation_id: 'record-reviewer-delegation-started', arguments: {
            task_id: TASK_ID, preflight_path: 'p.json', task_mode_path: null, review_type: 'code', launch_artifact_path: 'l.json',
            reviewer_identity: 'agent:recorded', provider_invocation_id: 'inv-recorded', controller_invocation_id: null,
            launch_input_mode: 'launch_artifact_path', launch_input_sha256: 'c'.repeat(64), launch_input_artifact_path: 'input.json',
            review_output_path: null, attestation_source: 'test_provider_controller'
        } })] });
    const command = selectNextStepRecommendedAction(recovered)!.command;
    assert.match(command, /--reviewer-identity "agent:recorded" --provider-invocation-id "inv-recorded" --attestation-source "test_provider_controller" /u);
    assert.doesNotMatch(command, /<provider-owned|<actual delegated/u);
    assert.ok(formatNextStepCompactText(recovered).includes(command));
});
