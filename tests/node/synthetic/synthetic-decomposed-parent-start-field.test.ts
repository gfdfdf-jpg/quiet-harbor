import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test, { after } from 'node:test';

import { splitCommandLine } from '../../../src/core/command-line';
import { replaceTaskMdTableCell } from '../../../src/core/task-md-table';
import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { cli, createCompositeFixture, PROVIDER_ARGS, timelineEvents, writeTaskEdit } from '../cli/commands/task-composite-test-fixture';
import { runGit } from '../cli/commands/gate-test-helpers';
import { appendTaskEvent, getOrchestratorRoot, prepareCurrentReviewPhase, writeCompilePassEvidence,
    writePreflight, writeReceiptBackedReviewArtifact } from '../cli/commands/gates/review-result/gates-command-review-result-fixtures';
import { completeAuthenticatedHistoryFixture } from '../gates/next-step/next-step-authenticated-history-fixture';

const fixture = createCompositeFixture();
after(async () => (await fixture).dispose());

const defaultChildren = ['T-117-1', 'T-117-2', 'T-117-3', 'T-117-4'];
const links = 'Child tasks: T-117-1 through T-117-4.';

type Branch = 'ordinary' | 'reopened' | 'missing' | 'legacy';

/** Status cell of every TASK.md row, by task id. */
function statuses(root: string): Map<string, string> {
    const rows = fs.readFileSync(path.join(root, 'TASK.md'), 'utf8').split(/\r?\n/u)
        .map(line => line.split('|').map(cell => cell.trim()))
        .filter(cells => cells.length > 3 && /^T-/u.test(cells[1]));
    return new Map(rows.map(cells => [cells[1], cells[2]]));
}

async function workspace(
    notes = links, done = 0, parentStatus = '🟦 TODO', branch: Branch = 'ordinary',
    followUpStatus = '🟦 TODO', children = defaultChildren, blocked: readonly string[] = []
) {
    const root = (await fixture).clone();
    const queuePath = path.join(root, 'TASK.md');
    const header = fs.readFileSync(queuePath, 'utf8').split(/\r?\n/u).slice(0, 2);
    const queue = [
        ...header,
        `| T-117 | ${parentStatus} | P1 | workflow | Parent of the children | fixture | 2026-12-12 | balanced | ${notes} |`,
        ...children.map((id, i) => {
            if (i === 0 && branch === 'legacy') {
                return '| T-117-1 | 🟥 BLOCKED | P1 | workflow | Split component | fixture | 2026-12-12 | balanced | Paused for split. Child tasks: T-117-1-1, T-117-1-2. |';
            }
            const childNotes = i === 0 && branch !== 'ordinary' ? 'Child tasks: T-117-1-1.' : 'Parent: T-117.';
            const status = blocked.includes(id) ? '🟥 BLOCKED' : i < done ? '🟩 DONE' : '🟦 TODO';
            return `| ${id} | ${status} | P1 | workflow | Implement component ${i + 1} | fixture | 2026-12-12 | balanced | ${childNotes} |`;
        }).reverse(),
        ...(branch === 'reopened' ? ['| T-117-1-1 | 🟦 TODO | P1 | workflow | Reopened work | fixture | 2026-12-12 | balanced | Parent: T-117-1. |'] : []),
        ...(branch === 'legacy' ? [1, 2].map(i =>
            `| T-117-1-${i} | 🟩 DONE | P1 | workflow | Completed work | fixture | 2026-12-12 | balanced | Parent: T-117-1. |`) : []),
        `| T-117-F1 | ${followUpStatus} | P2 | workflow | Review follow-up | fixture | 2026-12-12 | balanced | Review follow-up for T-117. |`,
        ''
    ].join('\n');
    fs.writeFileSync(queuePath, queue);
    const initial = statuses(root);
    /** Only the parent row may change, and only to the given status; no child is entered or touched. */
    const childrenUntouched = (parent = initial.get('T-117')) => {
        assert.deepEqual(statuses(root), new Map([...initial, ['T-117', parent!]]));
        for (const id of ['T-117', ...children, 'T-117-F1', 'T-117-1-1', 'T-117-1-2']) {
            if (id !== 'T-117') assert.deepEqual(timelineEvents(root, id), []);
            for (const suffix of ['task-mode', 'preflight']) {
                assert.equal(fs.existsSync(path.join(root, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', `${id}-${suffix}.json`)), false);
            }
        }
    };
    return { root, childrenUntouched };
}

const DECOMPOSED = '🟪 DECOMPOSED';

/** Next-step inspection plans the parent's status write; the agent runs the printed effect command, as for any effect. */
async function executeParentTransition(root: string, effect = 'Transition T-117 to DECOMPOSED') {
    const plan = JSON.parse((await cli(root, ['next-step', 'T-117', '--as-json'])).text);
    assert.equal(plan.next_gate, 'next-step-effect', plan.reason);
    assert.ok(plan.reason.includes(`contains 1 ordered effect(s): ${effect}`), plan.reason);
    const argv = splitCommandLine(plan.commands[0].command);
    const executed = await cli(root, argv.slice(argv.indexOf('gate')));
    assert.equal(executed.exitCode, 0, executed.text);
    return executed;
}

test('field: starting a TODO parent with open children marks it DECOMPOSED and names the first open child', async () => {
    const { root, childrenUntouched } = await workspace();
    // The composite runs the parent's DECOMPOSED write itself and continues to the child route in one go.
    const start = await cli(root, ['task', 'T-117', 'start', ...PROVIDER_ARGS]);
    assert.match(start.text, /NextGate: child-task/u);
    assert.match(start.text, /next-step "T-117-1"/u);
    assert.doesNotMatch(start.text, /enter-task-mode: PASS|operator confirmation is required to start/u);
    childrenUntouched(DECOMPOSED);
    assert.deepEqual(timelineEvents(root, 'T-117'), ['STATUS_CHANGED:INFO']);
    const next = await cli(root, ['next-step', 'T-117', '--as-json']);
    assert.equal(next.exitCode, 0, next.text);
    const route = JSON.parse(next.text);
    assert.equal(route.next_gate, 'child-task');
    assert.match(route.commands[0].command, /next-step "T-117-1"/u);
    childrenUntouched(DECOMPOSED);
    assert.deepEqual(timelineEvents(root, 'T-117'), ['STATUS_CHANGED:INFO'], 'the transition is written once');
});

async function assertRefusal(status: string, done: number, branch: Branch, expected: string) {
    await assertChildRoute(await workspace(links, done, status, branch), expected);
}

async function assertChildRoute({ root, childrenUntouched }: Awaited<ReturnType<typeof workspace>>, expected: string) {
    const todo = statuses(root).get('T-117') === '🟦 TODO';
    const direct = await cli(root, ['gate', 'enter-task-mode', '--task-id', 'T-117', '--entry-mode', 'EXPLICIT_TASK_EXECUTION',
        '--requested-depth', '2', '--task-summary', 'Parent of the children', ...PROVIDER_ARGS, '--repo-root', '.']);
    assert.notEqual(direct.exitCode, 0, direct.text);
    assert.match(direct.text, /TASK_MODE_ENTRY_REFUSED/u);
    assert.ok(direct.text.includes(todo ? 'has child tasks. Run next-step "T-117"' : `Continue with ${expected} first.`), direct.text);
    childrenUntouched();
    const next = todo ? await executeParentTransition(root) : await cli(root, ['next-step', 'T-117']);
    assert.equal(next.exitCode, 0, next.text);
    assert.match(next.text, /NextGate: child-task/u);
    assert.ok(next.text.includes(`next-step "${expected}"`), next.text);
    childrenUntouched(DECOMPOSED);
}

test('field: a BLOCKED child is skipped while a later child is open and chosen only when no other remains', async () => {
    for (const status of ['🟦 TODO', DECOMPOSED]) {
        await assertChildRoute(await workspace(links, 0, status, 'ordinary', '🟦 TODO', defaultChildren, ['T-117-1']), 'T-117-2');
        // Only BLOCKED children remain: the existing route to the first BLOCKED child is kept.
        await assertChildRoute(await workspace(links, 4, status, 'ordinary', '🟦 TODO', defaultChildren, ['T-117-2', 'T-117-3']),
            'T-117-2');
    }
});

test('field: direct entry refuses open parents and skips completed children in link order', async () => {
    for (const status of ['🟦 TODO', DECOMPOSED]) {
        await assertRefusal(status, 2, 'ordinary', 'T-117-3');
    }
});

test('field: reopened descendants under DONE children take priority over later siblings', async () => {
    for (const status of ['🟦 TODO', DECOMPOSED]) {
        await assertRefusal(status, 1, 'reopened', 'T-117-1-1');
        await assertRefusal(status, 4, 'reopened', 'T-117-1-1');
    }
});

test('field: incomplete and legacy branches cannot hide a later open sibling', async () => {
    for (const status of ['🟦 TODO', DECOMPOSED]) {
        await assertRefusal(status, 1, 'missing', 'T-117-2');
        await assertRefusal(status, 1, 'legacy', 'T-117-2');
    }
});

test('field: manual child links preserve F-suffixed ids when validating decomposition provenance', async () => {
    const manual = 'Decomposition source: manual-operator; Child tasks: T-117-1, T-117-F1.';
    await assertChildRoute(await workspace(manual, 0, '🟦 TODO', 'ordinary', '🟩 DONE'), 'T-117-1');
    await assertChildRoute(await workspace(manual, 1), 'T-117-F1');
});

test('field: adjacent review and child lists retain their own membership in either order', async () => {
    const review = 'Review follow-up tasks materialized: T-117-F1';
    const explicit = 'Child tasks: T-117-1, T-117-2';
    // Once DECOMPOSED, the parent's own review follow-up is one of its children, in declaration order.
    await assertChildRoute(await workspace(`${explicit}, ${review}.`, 1), 'T-117-2');
    await assertChildRoute(await workspace(`${review}, ${explicit}.`, 1), 'T-117-F1');
    for (const notes of [`${explicit}, ${review}.`, `${review}, ${explicit}.`]) {
        await assertChildRoute(await workspace(notes, 2), 'T-117-F1');
        await assertChildRoute(await workspace(notes, 1, '🟦 TODO', 'ordinary', '🟩 DONE'), 'T-117-2');
    }
});

test('field: linked prefixes cannot swallow adjacent review and leaf lists', async () => {
    const review = 'Review follow-up tasks materialized: T-117-F1';
    await assertChildRoute(await workspace(`Linked ${review}, Child tasks: T-117-1, T-117-2.`), 'T-117-F1');
    await assertChildRoute(await workspace(`Linked ${review}, Child tasks: T-117-1, T-117-2.`, 0, '🟦 TODO', 'ordinary', '🟩 DONE'),
        'T-117-1');
    const mixed = `Linked child tasks: T-117-1, ${review}, leaf tasks: T-117-2.`;
    await assertChildRoute(await workspace(mixed), 'T-117-1');
    await assertChildRoute(await workspace(mixed, 1), 'T-117-F1');
});

test('field: prefixed lists and continuation words in child IDs survive direct entry and navigation', async () => {
    const ids = ['T-LINKED', 'T-THEN', 'T-117-3'];
    const split = 'Split into: child tasks T-LINKED, T-THEN, then continue with T-117-3.';
    const continuation = 'Execute setup, then continue via: child tasks T-LINKED and T-THEN.';
    await assertChildRoute(await workspace(split, 0, '🟦 TODO', 'ordinary', '🟦 TODO', ids), 'T-LINKED');
    await assertChildRoute(await workspace(continuation, 1, '🟦 TODO', 'ordinary', '🟦 TODO', ids), 'T-THEN');
});

test('field: ranges preserve declaration order before later literals and respect earlier mentions', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => `T-${i + 1}`);
    const range = (notes: string) => workspace(notes, 15, '🟦 TODO', 'ordinary', '🟦 TODO', [...ids, 'T-30']);
    await assertChildRoute(await range('Child tasks: T-1 to T-20, T-30.'), 'T-16');
    await assertChildRoute(await range('Child tasks: T-17, T-1 to T-20, T-30.'), 'T-17');
});

async function workspaceWithAcceptedChild(): Promise<string> {
    const taskId = defaultChildren[0];
    const { root } = await workspace(`Child tasks: ${taskId}.`, 0, '🟦 TODO', 'ordinary', '🟩 DONE', [taskId]);
    // TASK.md is local operational state rather than a fixture source change.
    fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\n/TASK.md\n', 'utf8');
    if (runGit(root, ['ls-files', '--', 'TASK.md']).stdout.trim()) {
        runGit(root, ['rm', '--cached', '--', 'TASK.md']);
        runGit(root, ['commit', '-m', 'test: keep the synthetic queue local']);
    }
    writeTaskEdit(root);
    const preflightPath = writePreflight(root, taskId, { scope_category: 'code', required_reviews: { code: true } });
    prepareCurrentReviewPhase(root, taskId, preflightPath);
    appendTaskEvent(getOrchestratorRoot(root), taskId, 'IMPLEMENTATION_STARTED', 'INFO', 'Synthetic child fixture implementation.', {});
    writeCompilePassEvidence(root, taskId, preflightPath);
    writeReceiptBackedReviewArtifact(root, taskId, 'code', 'REVIEW PASSED');
    await completeAuthenticatedHistoryFixture({ repoRoot: root, taskId, preflightPath, lanes: ['code'] });
    assert.match(statuses(root).get(taskId) ?? '', /\bDONE\b/u);
    assert.ok(timelineEvents(root, taskId).includes('COMPLETION_GATE_PASSED:PASS'));
    return root;
}

test('field: a TODO parent whose children are all DONE becomes DECOMPOSED and DONE in one composite run', async () => {
    const root = await workspaceWithAcceptedChild();
    const start = await cli(root, ['task', 'T-117', 'start', ...PROVIDER_ARGS]);
    assert.doesNotMatch(start.text, /enter-task-mode: PASS/u);
    assert.equal(statuses(root).get('T-117'), '🟩 DONE', start.text);
    assert.deepEqual(timelineEvents(root, 'T-117'),
        ['STATUS_CHANGED:INFO', 'STATUS_CHANGED:INFO', 'DECOMPOSED_PARENT_COMPLETED:INFO'], start.text);
    for (const suffix of ['task-mode', 'preflight']) {
        assert.equal(fs.existsSync(path.join(root, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', `T-117-${suffix}.json`)), false);
    }
    // Plain next-step stays side-effect free on the DONE parent.
    const queue = fs.readFileSync(path.join(root, 'TASK.md'), 'utf8');
    await cli(root, ['next-step', 'T-117']);
    assert.equal(fs.readFileSync(path.join(root, 'TASK.md'), 'utf8'), queue);
});

test('field: plain next-step only plans the DONE write for a DECOMPOSED parent whose children are all DONE', async () => {
    const root = await workspaceWithAcceptedChild();
    const queuePath = path.join(root, 'TASK.md');
    // Set up the preexisting decomposed display without publishing parent acceptance.
    const lines = fs.readFileSync(queuePath, 'utf8').split('\n');
    const parentIndex = lines.findIndex(line => /^\|\s*T-117\s*\|/u.test(line));
    assert.notEqual(parentIndex, -1);
    lines[parentIndex] = replaceTaskMdTableCell(lines[parentIndex], 1, ` ${DECOMPOSED} `)!;
    fs.writeFileSync(queuePath, lines.join('\n'), 'utf8');
    const before = fs.readFileSync(queuePath);
    const acceptedChildTimeline = timelineEvents(root, defaultChildren[0]);
    const plan = JSON.parse((await cli(root, ['next-step', 'T-117', '--as-json'])).text);
    assert.equal(plan.next_gate, 'next-step-effect', plan.reason);
    assert.ok(plan.reason.includes('Mark completed decomposed task chain for T-117 as DONE'), plan.reason);
    assert.deepEqual(fs.readFileSync(queuePath), before);
    assert.deepEqual(timelineEvents(root, 'T-117'), []);
    // The printed effect command publishes after the navigator's read snapshot and succeeds.
    const executed = await executeParentTransition(root, 'Mark completed decomposed task chain for T-117 as DONE');
    assert.equal(statuses(root).get('T-117'), '🟩 DONE', executed.text);
    assert.deepEqual(timelineEvents(root, 'T-117'), ['STATUS_CHANGED:INFO', 'DECOMPOSED_PARENT_COMPLETED:INFO']);
    assert.deepEqual(timelineEvents(root, defaultChildren[0]), acceptedChildTimeline);
});

test('field: a DECOMPOSED parent whose children were all marked DONE by hand is not closed by the composite', async () => {
    const { root } = await workspace(links, 4, DECOMPOSED, 'ordinary', '🟩 DONE');
    const queue = fs.readFileSync(path.join(root, 'TASK.md'));
    const start = await cli(root, ['task', 'T-117', 'start', ...PROVIDER_ARGS]);
    assert.doesNotMatch(start.text, /enter-task-mode: PASS|repeated-state|snapshot changed while reading/u);
    assert.match(start.text, /Task timeline snapshot is unavailable|no authenticated native completion/u);
    assert.equal(statuses(root).get('T-117'), DECOMPOSED, start.text);
    assert.deepEqual(fs.readFileSync(path.join(root, 'TASK.md')), queue);
    assert.deepEqual(timelineEvents(root, 'T-117'), []);
    for (const suffix of ['task-mode', 'preflight']) {
        assert.equal(fs.existsSync(path.join(root, DEFAULT_BUNDLE_NAME, 'runtime', 'reviews', `T-117-${suffix}.json`)), false);
    }
});

test('field: unrelated references and review follow-up lists do not make a task a parent', async () => {
    const { root } = await workspace('See T-117-1. Review follow-up tasks materialized: T-117-F1.');
    const result = await cli(root, ['task', 'T-117', 'start', ...PROVIDER_ARGS]);
    assert.equal(result.exitCode, 0, result.text);
    assert.match(result.text, /enter-task-mode: PASS/u);
    assert.ok(timelineEvents(root, 'T-117').includes('TASK_MODE_ENTERED:PASS'));
});
