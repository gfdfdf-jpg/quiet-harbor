import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnifiedDiff } from '../../../src/gate-runtime/scoped-diff';
import { scanTaskStubSignals } from '../../../src/core/task-stub-signals';

test('reports emptied arrow functions only for matching bindings', () => {
    for (const binding of ['const handler =', 'onClick = async', 'save:']) {
        const diff = (before: string) => parseUnifiedDiff([
            'diff --git a/app.js b/app.js', '--- a/app.js', '+++ b/app.js', '@@ -1 +1 @@',
            `-${before} () => { save(); };`, `+${binding} () => {};`, ''
        ].join('\n'));
        assert.equal(scanTaskStubSignals(diff(binding)).length, 1, binding);
        assert.equal(scanTaskStubSignals(diff('other =')).length, 0, binding);
    }
});

test('reports new stubs with their postimage lines and adjacent explanations', () => {
    const diff = [
        'diff --git a/src/main.js b/src/main.js',
        '--- a/src/main.js', '+++ b/src/main.js', '@@ -4,8 +4,10 @@',
        ' // TODO unchanged',
        '-// TODO removed',
        '+// Leave this for T-123 to preserve compatibility.',
        '+// FIXME finish migration',
        '-function ready() { return true; }',
        '+function ready() {}',
        '+function other() { throw new Error("not implemented"); }',
        ' function forgotten() {',
        '-    return true;',
        ' }',
        '+function newCallback() {}',
        '+if (ready()) {}',
        'diff --git a/src/run.py b/src/run.py',
        '--- a/src/run.py', '+++ b/src/run.py', '@@ -8,4 +8,6 @@',
        ' def run():',
        '-    return 42',
        '+    # Kept for the API contract.',
        '+    pass',
        '+def completed():',
        '+    pass',
        '+    return 1',
        'diff --git a/src/main.rs b/src/main.rs',
        '--- a/src/main.rs', '+++ b/src/main.rs', '@@ -0,0 +1,3 @@',
        '+fn f() {',
        '+    todo!();',
        '+}',
        ''
    ].join('\n');
    assert.deepEqual(scanTaskStubSignals(parseUnifiedDiff(diff)), [
        { file: 'src/main.js', line: 6, reason: 'TODO or FIXME placeholder', explanation: 'Leave this for T-123 to preserve compatibility.' },
        { file: 'src/main.js', line: 7, reason: 'Empty function body replaced code', explanation: null },
        { file: 'src/main.js', line: 8, reason: 'Not implemented body', explanation: null },
        { file: 'src/main.js', line: 9, reason: 'Empty function body replaced code', explanation: null },
        { file: 'src/run.py', line: 10, reason: 'Pass-only body', explanation: 'Kept for the API contract.' },
        { file: 'src/main.rs', line: 2, reason: 'Not implemented body', explanation: null }
    ]);
});

test('flags only empty bodies that replaced the same function and keeps explicit stubs', () => {
    const diff = [
        'diff --git a/src/Point.java b/src/Point.java',
        '--- a/src/Point.java', '+++ b/src/Point.java', '@@ -1,6 +1,6 @@',
        '-    private int legacyCounter;',
        '+    record Point(int x, int y) {}',
        '-    record Range(int from) {}',
        '+    record Range(int from, int to) {}',
        '-    int total() {',
        '-        return a + b;',
        '-    }',
        '+    int total() {}',
        '-    int size() { return items.size(); }',
        '+    int other() {}',
        '+    void load() { throw new UnsupportedOperationException("not implemented"); }',
        '+    // TODO wire the cache',
        'diff --git a/src/Point.kt b/src/Point.kt',
        '--- a/src/Point.kt', '+++ b/src/Point.kt', '@@ -1,4 +1,3 @@',
        '-val legacy = load()',
        '+data class Point(val x: Int, val y: Int) {}',
        ' fun reset() {',
        '-    counter = 0',
        ' }',
        'diff --git a/src/merge.js b/src/merge.js',
        '--- a/src/merge.js', '+++ b/src/merge.js', '@@ -1,5 +1,2 @@',
        ' function first() {',
        '-}',
        '-function second() {',
        '-    run();',
        ' }',
        ''
    ].join('\n');
    assert.deepEqual(scanTaskStubSignals(parseUnifiedDiff(diff)), [
        { file: 'src/Point.java', line: 3, reason: 'Empty function body replaced code', explanation: null },
        { file: 'src/Point.java', line: 5, reason: 'Not implemented body', explanation: null },
        { file: 'src/Point.java', line: 6, reason: 'TODO or FIXME placeholder', explanation: null },
        { file: 'src/Point.kt', line: 2, reason: 'Empty function body replaced code', explanation: null }
    ]);
});
