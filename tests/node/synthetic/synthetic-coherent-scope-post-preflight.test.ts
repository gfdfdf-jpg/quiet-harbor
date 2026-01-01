import test, { after } from 'node:test';
import { recordFieldDecision } from './engine/walk-routes';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries } from '../../../src/gate-runtime/task-events';
import { readPostPreflightRulePackReadiness } from '../../../src/gates/next-step/next-step-preflight-recovery';
import { resolveNextStep } from '../../../src/gates/next-step/next-step';
import {
    cli, createCompositeFixture, PROVIDER_ARGS, runPrintedCommand, TASK_ID, TASK_TITLE, writeTaskEdit
} from '../cli/commands/task-composite-test-fixture';
import { runGit } from '../cli/commands/gate-test-helpers';
import { cliArgs, fillAnswers, run, statedCommands } from './engine/default-text-consumer';

const runtime = DEFAULT_BUNDLE_NAME + '/runtime';
const timeline = (root: string) => path.join(root, runtime, 'task-events', TASK_ID + '.jsonl');
type RecordedEvent = { event_type: string; details?: Record<string, unknown> };
const events = (root: string) => readTaskTimelineJsonlEntries(timeline(root)).map(entry => entry.record as RecordedEvent);
const fixture = createCompositeFixture();
after(async () => (await fixture).dispose());

const own = 'tests/app.test.cjs';
const outside = 'tests/unrelated.test.cjs';
const helper = 'scripts/node-foundation/e2e/friction-meter.ts';
const testRunner = 'scripts/report-tests.cjs';
const broad = `node ${testRunner} ${own} ${outside}`;
const selectionReason = `${TASK_ID} verifies ${own} against the behavior exported by src/app.ts`;

async function reachOutsideFailure(root: string): Promise<string> {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(root, helper)), { recursive: true });
    fs.writeFileSync(path.join(root, own), "require('node:test')('status regression', () => {});\n");
    fs.writeFileSync(path.join(root, outside), "require('node:test')('reports navigator mode failure', () => { throw new Error('fixture regression'); });\n");
    fs.writeFileSync(path.join(root, helper), 'export const fixture = true;\n');
    fs.writeFileSync(path.join(root, testRunner), [
        'const env = { ...process.env };',
        'delete env.NODE_TEST_CONTEXT;',
        "const run = require('node:child_process').spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...process.argv.slice(2)], { env, stdio: 'inherit' });",
        'process.exitCode = run.status ?? 1;'
    ].join('\n'));
    await run(root, ['workflow', 'set', '--target-root', '.', '--full-suite-command', broad,
        '--full-suite-enabled', 'true', '--full-suite-placement', 'after_compile_before_reviews',
        '--full-suite-out-of-scope-failure-policy', 'AUDIT_AND_BLOCK',
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()]);
    assert.equal(runGit(root, ['add', 'tests', helper, testRunner]).status, 0);
    assert.equal(runGit(root, ['commit', '-qm', 'Seed task and unrelated test']).status, 0);
    await run(root, ['task', TASK_ID, 'start', ...PROVIDER_ARGS, '--planned-changed-file', 'src/app.ts', '--planned-changed-file', own]);
    await runPrintedCommand(root, 'load-rule-pack');
    writeTaskEdit(root);
    fs.appendFileSync(path.join(root, own), '// Current fixture regression.\n');
    await run(root, ['task', TASK_ID, 'advance', '--can-launch-subagents', 'yes']);
    await runPrintedCommand(root, 'load-rule-pack');
    fillAnswers(root, runtime + '/tmp/' + TASK_ID + '-quality-checklist-answers.json');
    await run(root, ['task', TASK_ID, 'advance']);
    await run(root, ['workflow', 'set', '--target-root', '.', '--task-id', TASK_ID, '--task-test-command', broad,
        '--focused-required-test-path', own, '--reason', selectionReason]);
    const beforeValidation = await run(root, ['task', TASK_ID, 'advance']);
    const validate = statedCommands(beforeValidation).find(value => value.includes('gate task-test-validation '));
    assert.ok(validate, beforeValidation);
    const failed = await cli(root, cliArgs(validate));
    assert.notEqual(failed.exitCode, 0, failed.text);
    return await run(root, ['next-step', TASK_ID]);
}

function currentCycle(root: string): { entry: RecordedEvent; classifications: RecordedEvent[]; postPreflight: RecordedEvent[] } {
    const recorded = events(root);
    const entryIndex = recorded.map(event => event.event_type).lastIndexOf('TASK_MODE_ENTERED');
    const cycle = recorded.slice(entryIndex + 1);
    return {
        entry: recorded[entryIndex],
        classifications: cycle.filter(event => event.event_type === 'PREFLIGHT_CLASSIFIED'),
        postPreflight: cycle.filter(event => event.event_type === 'RULE_PACK_LOADED' && event.details?.stage === 'POST_PREFLIGHT')
    };
}

function assertCurrentBinding(root: string, classification: RecordedEvent | undefined): void {
    const preflightPath = path.resolve(root, String(classification?.details?.output_path ?? ''));
    const readiness = readPostPreflightRulePackReadiness(root, TASK_ID, preflightPath, '', '');
    assert.equal(readiness.ready, true, readiness.reason);
}

test('field: a resumed scope expansion keeps its current POST_PREFLIGHT binding instead of recording it again', async () => {
    const root = await (await fixture).clone();
    const build = path.join(root, 'scripts/build-check.cjs');
    fs.writeFileSync(build, "if (require('node:fs').existsSync('.git/fail-restart-compile')) process.exit(1);\n");
    assert.equal(runGit(root, ['add', 'scripts/build-check.cjs']).status, 0);
    assert.equal(runGit(root, ['commit', '-qm', 'Allow a transient compile interruption']).status, 0);
    const stopped = await reachOutsideFailure(root);
    const command = statedCommands(stopped).find(value => value.includes('gate restart-coherent-cycle'));
    assert.ok(command, stopped);
    const args = cliArgs(command.replace('<operator-approved repair source path>', helper)
        .replace('<operator-stated task intent>', TASK_TITLE).replace('<ISO-8601 timestamp>', new Date().toISOString()));

    const marker = path.join(root, '.git/fail-restart-compile');
    // Change a real build input so the previous successful compile cannot be reused.
    fs.appendFileSync(path.join(root, helper), '// Repair in the expanded scope.\n');
    fs.writeFileSync(marker, '');
    const failed = await cli(root, args);
    assert.notEqual(failed.exitCode, 0, failed.text);
    assert.match(failed.text, /compile-gate/iu);
    const interrupted = currentCycle(root);
    assert.ok(interrupted.entry.details?.coherent_scope_approval, failed.text);
    assert.equal(interrupted.classifications.length, 1, failed.text);
    assert.ok(interrupted.postPreflight.length >= 1, failed.text);
    assert.ok(interrupted.postPreflight.length <= 2, 'one retained stage and at most one fresh binding');
    assertCurrentBinding(root, interrupted.classifications[0]);

    const pending = await run(root, ['next-step', TASK_ID]);
    const resume = statedCommands(pending).find(value => value.includes('--resume-pending-scope'));
    assert.ok(resume, pending);
    const ready = resolveNextStep({ repoRoot: root, taskId: TASK_ID });
    assert.equal(ready.next_gate, 'restart-coherent-cycle');
    assert.match(ready.title, /Resume the approved coherent scope restart/u);
    recordFieldDecision(ready);
    const smoke = path.join(root, runtime, 'reviews', TASK_ID + '-shell-smoke.json');
    const retainedSmoke = smoke + '.stand-retained';
    const currentTimeline = fs.readFileSync(timeline(root));
    fs.renameSync(smoke, retainedSmoke);
    try {
        const refused = resolveNextStep({ repoRoot: root, taskId: TASK_ID });
        assert.equal(refused.next_gate, 'task-reset', refused.reason);
        recordFieldDecision(refused);
        assert.equal(refused.status, 'WAITING_FOR_OPERATOR');
        assert.equal(refused.route_decision, 'operator');
        assert.match(refused.reason, /The protected classification requires its current startup evidence/u);
        assert.ok(!refused.commands.some(command => command.command.includes('--resume-pending-scope')));
        assert.deepEqual(fs.readFileSync(timeline(root)), currentTimeline, 'Missing startup records no new lifecycle authority.');
    } finally { fs.renameSync(retainedSmoke, smoke); }
    // The entry before the widening is a valid artifact too. It is replaced first, then the same restart goes on.
    const taskMode = path.join(root, runtime, 'reviews', TASK_ID + '-task-mode.json');
    const admittedEntry = fs.readFileSync(taskMode);
    const previousEntry = events(root).filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-2);
    fs.copyFileSync(taskMode.replace(/\.json$/u, `-${String(previousEntry?.details?.artifact_sha256)}.json`), taskMode);
    assert.notDeepEqual(fs.readFileSync(taskMode), admittedEntry);
    const restore = resolveNextStep({ repoRoot: root, taskId: TASK_ID });
    assert.equal(restore.next_gate, 'next-step-effect', restore.reason);
    await run(root, cliArgs(restore.commands[0].command));
    assert.deepEqual(fs.readFileSync(taskMode), admittedEntry);
    assert.deepEqual(statedCommands(await run(root, ['next-step', TASK_ID])).filter(value => value.includes('--resume-pending-scope')), [resume]);
    fs.unlinkSync(marker);
    assert.match(await run(root, cliArgs(resume)), /COHERENT_CYCLE_RESTARTED/u);

    const resumed = currentCycle(root);
    assert.deepEqual(resumed.entry, interrupted.entry, 'the new cycle anchor is retained');
    assert.deepEqual(resumed.classifications, interrupted.classifications, 'resumption does not classify again');
    assert.deepEqual(resumed.postPreflight, interrupted.postPreflight, 'resumption does not record POST_PREFLIGHT again');
    assertCurrentBinding(root, resumed.classifications[0]);
    assert.equal(inspectTaskEventFile(timeline(root), TASK_ID).status, 'PASS');
});
