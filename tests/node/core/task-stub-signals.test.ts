import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnifiedDiff } from '../../../src/gate-runtime/scoped-diff';
import { scanTaskStubSignals } from '../../../src/core/task-stub-signals';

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
