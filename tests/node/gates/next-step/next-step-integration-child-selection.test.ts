import assert from 'node:assert/strict';
import test from 'node:test';

import {
    extractExplicitLinkedChildTaskIds,
    isTodoParentWithChildTasks,
    resolveDecomposedChildBeforeStart,
    resolveDecomposedParentCompletionState,
    resolveNextUnfinishedChildRoute,
    type TaskQueueEntry
} from '../../../../src/gates/next-step/next-step-task-queue';

const parent = 'T-117';
const review = 'Review follow-up tasks materialized: T-117-F1';

function row(taskId: string, status = 'TODO', notes: string | null = null): TaskQueueEntry {
    return { taskId, status, notes, title: null, profile: null, area: null };
}

/** A TODO parent with child links becomes DECOMPOSED first, then routes to its first open child (no own parent work). */
function childAtStart(entries: Map<string, TaskQueueEntry>, taskId: string) {
    if (!isTodoParentWithChildTasks(entries, taskId)) return null;
    const decomposed = new Map(entries).set(taskId, { ...entries.get(taskId)!, status: 'DECOMPOSED' });
    return resolveDecomposedChildBeforeStart(decomposed, taskId);
}

function queue(notes: string, ...children: TaskQueueEntry[]): Map<string, TaskQueueEntry> {
    return new Map([row(parent, '🟦 TODO', notes), ...children].map(entry => [entry.taskId, entry]));
}

test('split prefixes preserve colonless headings and never consume identifiers or neighboring lists', () => {
    for (const prefix of ['Split into:', 'Continue via', 'Linked:', 'Create', 'Created', 'Execute']) {
        const notes = `${prefix} child tasks T-LINKED and T-2, ${review}, leaf tasks: T-3.`;
        const entries = queue(notes, row('T-3'), row('T-117-F1'), row('T-2'), row('T-LINKED'));
        assert.deepEqual(extractExplicitLinkedChildTaskIds(notes, entries.keys(), parent),
            ['T-LINKED', 'T-2', 'T-117-F1', 'T-3'], prefix);
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-LINKED');
        entries.set('T-LINKED', row('T-LINKED', 'DONE'));
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-2');
        entries.set('T-2', row('T-2', 'DONE'));
        // Once DECOMPOSED, the parent's own review follow-up is one of its children in declaration order.
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-117-F1');
        entries.set('T-117-F1', row('T-117-F1', 'DONE'));
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-3');
    }
    const ids = ['T-LINKED', 'T-CHILDREN', 'T-CREATE', 'T-2', 'T-3'];
    assert.deepEqual(extractExplicitLinkedChildTaskIds('Child tasks: T-LINKED, T-CHILDREN, T-CREATE, T-2, leaf tasks: T-3.', ids), ids);
    assert.deepEqual(extractExplicitLinkedChildTaskIds('T-LINKED child tasks T-2. See T-3.', ids), []);
    assert.deepEqual(extractExplicitLinkedChildTaskIds('Split into: child tasks T-117-1 and T-117-2.', []), ['T-117-1', 'T-117-2']);
});

test('continuation prose cannot inherit a list introduction or truncate a semantic ID', () => {
    const entries = queue('Execute child tasks T-A, then continue with a report on unrelated child tasks T-B.',
        row('T-A', 'DONE'), row('T-B'), row('T-THEN'));
    assert.equal(childAtStart(entries, parent), null);
    for (const notes of [
        'Child tasks: T-A and T-THEN continue in parallel.',
        'Execute child tasks T-A, T-THEN, then continue with T-B.',
        'Execute child tasks T-A, then continue with a report. Linked: leaf tasks T-THEN.'
    ]) {
        entries.set(parent, row(parent, 'TODO', notes));
        assert.deepEqual(extractExplicitLinkedChildTaskIds(notes, entries.keys()), ['T-A', 'T-THEN']);
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-THEN', notes);
    }
});

test('a fresh introduction after a continuation qualifies its own child list', () => {
    for (const notes of [
        'Execute setup, then continue via: child tasks T-A and T-B.',
        'Create setup, then continue via leaf tasks T-A and T-B.',
        'Execute setup, then continue with a report. Split into: child tasks T-A and T-B.'
    ]) {
        const entries = queue(notes, row('T-B'), row('T-A', 'DONE'));
        assert.deepEqual(extractExplicitLinkedChildTaskIds(notes, entries.keys()), ['T-A', 'T-B'], notes);
        assert.equal(childAtStart(entries, parent)?.taskId, 'T-B', notes);
    }
    const report = queue('Execute setup, then continue with a report on unrelated child tasks T-B.', row('T-B'));
    assert.equal(childAtStart(report, parent), null);
});

test('a follow-up list alone makes no parent; a decomposed parent runs its own follow-ups in declaration order', () => {
    assert.equal(isTodoParentWithChildTasks(queue(`${review}.`, row('T-117-F1')), parent), false);
    const links = 'Child tasks: T-117-1, T-117-2';
    for (const [notes, order] of [[`Linked ${review}, ${links}.`, ['T-117-F1', 'T-117-2']],
        [`Linked ${links}, ${review}.`, ['T-117-2', 'T-117-F1']]] as const) {
        const entries = queue(notes, row('T-117-F1'), row('T-117-2'), row('T-117-1', 'DONE'));
        for (const childTaskId of order) {
            assert.equal(childAtStart(entries, parent)?.taskId, childTaskId, notes);
            entries.set(childTaskId, row(childTaskId, 'DONE'));
        }
        assert.equal(childAtStart(entries, parent), null, 'every child is DONE: the parent completes, no own work');
    }
    const manual = queue('Decomposition source: manual-operator; Child tasks: T-117-1, T-117-F1.',
        row('T-117-1', 'DONE'), row('T-117-F1'));
    assert.equal(childAtStart(manual, parent)?.taskId, 'T-117-F1');
    assert.equal(childAtStart(queue('See T-117-1. Child tasks: see T-117-1.', row('T-117-1')), parent), null);
});

test('only an existing TODO row with child links is a parent that still needs DECOMPOSED', () => {
    const notes = 'Child tasks: T-A.';
    const entries = queue(notes, row('T-A'));
    const resolve = () => childAtStart(entries, parent);
    assert.equal(resolve()?.taskId, 'T-A');
    for (const status of ['IN_PROGRESS', 'DECOMPOSED', 'DONE', 'BLOCKED', 'DRAFT']) {
        entries.set(parent, row(parent, status, notes));
        assert.equal(resolve(), null, status);
    }
    for (const empty of [null, '', '  ']) {
        entries.set(parent, row(parent, 'TODO', empty));
        assert.equal(resolve(), null);
    }
    entries.delete(parent);
    assert.equal(resolve(), null);
});

test('default traversal skips completed branches while startup follows reopened leaves', () => {
    const entries = queue('Child tasks: T-A, T-B.', row('T-A', 'DONE', 'Child tasks: T-A-1.'), row('T-A-1'), row('T-B'));
    assert.deepEqual(resolveNextUnfinishedChildRoute(entries, parent)?.chain, ['T-B']);
    assert.deepEqual(childAtStart(entries, parent)?.chain, ['T-A', 'T-A-1']);
    entries.set('T-B', row('T-B', 'DONE'));
    assert.equal(resolveNextUnfinishedChildRoute(entries, parent), null);
});

test('a decomposed child with a missing leaf yields to its next sibling until the leaf exists', () => {
    const entries = queue('Child tasks: T-A, T-B.', row('T-A', 'DECOMPOSED', 'Child tasks: T-A-1.'), row('T-B'));
    entries.set(parent, row(parent, 'DECOMPOSED', 'Child tasks: T-A, T-B.'));
    assert.deepEqual(resolveDecomposedChildBeforeStart(entries, parent)?.chain, ['T-B']);
    assert.deepEqual(resolveNextUnfinishedChildRoute(entries, parent)?.chain, ['T-B']);
    entries.set('T-A-1', row('T-A-1'));
    assert.deepEqual(resolveDecomposedChildBeforeStart(entries, parent)?.chain, ['T-A', 'T-A-1']);
});

test('legacy split and decomposed parents follow only their own materialized review links', () => {
    const notes = 'Paused for split. Child tasks: T-A. Review follow-up tasks materialized: T-118-F1, T-117-F1.';
    const entries = queue(notes, row('T-A', 'DONE'), row('T-118-F1'), row('T-117-F1'));
    assert.deepEqual(childAtStart(entries, parent)?.chain, ['T-117-F1']);
    for (const status of ['BLOCKED', 'DECOMPOSED']) {
        entries.set(parent, row(parent, status, notes));
        entries.set('T-117-F1', row('T-117-F1'));
        assert.deepEqual(resolveDecomposedChildBeforeStart(entries, parent)?.chain, ['T-117-F1'], status);
        entries.set('T-117-F1', row('T-117-F1', 'DONE'));
        assert.equal(resolveDecomposedChildBeforeStart(entries, parent), null, status);
    }
});

test('range members stay ahead of later references and repeated IDs keep their first position', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `T-${i + 1}`);
    const entries = queue('Child tasks: T-1 to T-20, T-30.', row('T-30'), ...ids.map((id, i) => row(id, i < 15 ? 'DONE' : 'TODO')));
    assert.equal(childAtStart(entries, parent)?.taskId, 'T-16');
    assert.deepEqual(extractExplicitLinkedChildTaskIds('Children: T-20 through T-1, T-30.', ids), [...ids].reverse().concat('T-30'));
    assert.deepEqual(extractExplicitLinkedChildTaskIds('Child range T-17, T-1 to T-20, T-30.', ids),
        ['T-17', ...ids.filter(id => id !== 'T-17'), 'T-30']);
});

test('reopened descendants take precedence and missing or legacy branches yield to later siblings', () => {
    for (const status of ['TODO', 'DECOMPOSED']) {
        const entries = queue('Child tasks: T-A, T-B.', row('T-B'), row('T-A', 'DONE', 'Child tasks: T-A-1.'));
        entries.set(parent, row(parent, status, 'Child tasks: T-A, T-B.'));
        const resolve = () => status === 'TODO' ? childAtStart(entries, parent)
            : resolveDecomposedChildBeforeStart(entries, parent);
        assert.equal(resolve()?.taskId, 'T-B');
        entries.set('T-A-1', row('T-A-1'));
        assert.deepEqual(resolve()?.chain, ['T-A', 'T-A-1']);
        entries.set('T-A', row('T-A', 'BLOCKED', 'Paused for split. Child tasks: T-A-1.'));
        entries.set('T-A-1', row('T-A-1', 'DONE'));
        assert.equal(resolve()?.taskId, 'T-B');
    }
});

test('a BLOCKED child yields to a later open sibling and is chosen only when no other child remains', () => {
    const notes = 'Child tasks: T-A, T-B, T-C.';
    const entries = queue(notes, row('T-A', 'BLOCKED'), row('T-B'), row('T-C'));
    entries.set(parent, row(parent, 'DECOMPOSED', notes));
    assert.equal(resolveDecomposedChildBeforeStart(entries, parent)?.taskId, 'T-B');
    assert.equal(resolveNextUnfinishedChildRoute(entries, parent)?.taskId, 'T-B');
    assert.equal(resolveDecomposedParentCompletionState(entries, parent).unfinishedRoute?.taskId, 'T-B');
    entries.set('T-B', row('T-B', 'DONE'));
    assert.equal(resolveDecomposedChildBeforeStart(entries, parent)?.taskId, 'T-C');
    entries.set('T-C', row('T-C', 'DONE'));
    const onlyBlocked = resolveDecomposedParentCompletionState(entries, parent);
    assert.equal(onlyBlocked.complete, false, 'a BLOCKED child keeps the parent open');
    assert.equal(onlyBlocked.unfinishedRoute?.taskId, 'T-A');
    assert.equal(resolveDecomposedChildBeforeStart(entries, parent)?.taskId, 'T-A');
    assert.equal(resolveNextUnfinishedChildRoute(entries, parent)?.taskId, 'T-A');
    // A nested branch whose only open leaf is BLOCKED also yields to a later open sibling.
    const nested = queue('Child tasks: T-A, T-B.', row('T-A', 'DECOMPOSED', 'Child tasks: T-A-1.'), row('T-A-1', 'BLOCKED'), row('T-B'));
    nested.set(parent, row(parent, 'DECOMPOSED', 'Child tasks: T-A, T-B.'));
    assert.deepEqual(resolveDecomposedChildBeforeStart(nested, parent)?.chain, ['T-B']);
    nested.set('T-B', row('T-B', 'DONE'));
    assert.deepEqual(resolveDecomposedChildBeforeStart(nested, parent)?.chain, ['T-A', 'T-A-1']);
});
