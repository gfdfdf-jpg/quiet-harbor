import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { compare, formatReport, inspectArchitecture, measureModule, measurements } from '../../../scripts/node-foundation/check-architecture';

function scan(files: Record<string, string>) {
    return measurements(new Map(Object.entries(files).map(([file, source]) => [file, measureModule(file, source)])));
}

test('size thresholds are strict and ignore the final newline and test suite callbacks', () => {
    const input = {
        'src/a.ts': '// x\r\n'.repeat(500),
        'src/b.ts': 'class B {\n' + '\n'.repeat(299) + '}\n',
        'tests/node/c.test.ts': 'test("case", () => {\n' + '\n'.repeat(999) + '});\n'
    };
    assert.deepEqual(compare(scan(input)).map(m => [m.rule, m.value]), [['class', 301], ['test', 1001]]);
});

test('measure methods, arrows and nesting without counting else-if chains or inheriting caller depth', () => {
    const result = scan({ 'src/a.ts': [
        'class A { run() {',
        'if (a) {} else if (b) { while (c) { try { for (;;) { if (d) {',
        'const nested = () => { if (e) {} };',
        '} } } finally {} } } } }',
        'const long = () => {' + '\n'.repeat(80) + '};'
    ].join('\n') });
    assert.deepEqual(result.filter(m => m.rule === 'nesting').map(m => [m.symbol, m.value]),
        [['A.run', 5], ['A.run.nested', 1], ['long', 0]]);
    assert.deepEqual(compare(result).map(m => [m.rule, m.value]), [['nesting', 5], ['function', 81]]);
});

test('flag only distinct static module dependencies above the limit', () => {
    const files: Record<string, string> = { 'src/index.ts': "import './d0'; import('untracked');" };
    for (let i = 0; i < 21; i++) {
        files['src/d' + i + '.ts'] = 'export {};';
        files['src/index.ts'] += "import './d" + i + "';";
        if (i === 19) assert.deepEqual(compare(scan(files)), []);
    }
    assert.deepEqual(compare(scan(files)).map(m => [m.rule, m.value]), [['dependencies', 21]]);
});

test('resolve static local imports and reexports once, excluding type-only edges from cycles but applying layer policy', () => {
    const files = {
        'src/core/a.ts': "import type { C } from '../gates/c'; export * from './b'; import './b/index.js';",
        'src/core/b/index.ts': "import '../a';",
        'src/gates/c.ts': "import '../core/a'; import('unrelated');",
        'src/gates/d.ts': "import { type X } from './e';",
        'src/gates/e.ts': "import './d';"
    };
    const results = scan(files);
    assert.equal(results.find(m => m.file === 'src/core/a.ts' && m.rule === 'dependencies')?.value, 1);
    const findings = compare(results);
    assert.deepEqual(findings.map(m => m.rule), ['cycle', 'boundary']);
    assert.equal(findings[0].symbol, 'src/core/a.ts, src/core/b/index.ts');
    assert.equal(findings[1].symbol, 'src/gates/c.ts');
    assert.deepEqual(compare(results, results), []);
});

test('report changed measurements by symbol even when a declaration moves to another line', () => {
    const source = (n: number) => scan({ 'src/a.ts': '\n'.repeat(n) + 'function work() {' + '\n'.repeat(n - 1) + '}' });
    const baseline = source(91);
    assert.deepEqual(compare(source(94), baseline).map(m => [m.status, m.before, m.value]), [['worse', 91, 94]]);
    assert.equal(compare(source(90), baseline)[0].status, 'improved');
    assert.equal(compare(source(80), baseline)[0].status, 'resolved');
    assert.equal(compare(source(81), source(80))[0].status, 'new');
    assert.equal(compare([], baseline)[0].status, 'removed');
});

test('CLI reports staged, unstaged, untracked and removed files without failing the task or touching the index', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'architecture-'));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const write = (file: string, lines: number) => fs.writeFileSync(path.join(root, 'src', file), '// a\n'.repeat(lines));
    git('init', '-q');
    fs.mkdirSync(path.join(root, 'src'));
    for (const file of ['one.ts', 'two.ts', 'remove.ts', 'same.ts']) write(file, 550);
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
        '-c', 'core.hooksPath=empty-hooks', 'commit', '-qm', 'Fixture baseline');
    write('one.ts', 560);
    git('add', 'src/one.ts');
    write('two.ts', 400);
    write('new.ts', 520);
    fs.unlinkSync(path.join(root, 'src/remove.ts'));
    const index = git('ls-files', '--stage');
    const output = execFileSync(process.execPath, [require.resolve('../../../scripts/node-foundation/check-architecture'),
        '--changed', '--json'], { cwd: root, encoding: 'utf8' });
    const report: ReturnType<typeof inspectArchitecture> = JSON.parse(output);
    assert.equal(report.files, 4);
    assert.deepEqual(report.findings.map(m => m.status).sort(), ['new', 'removed', 'resolved', 'worse']);
    assert.match(formatReport(report, false), /advisory only/u);
    assert.equal(git('ls-files', '--stage'), index);
});
