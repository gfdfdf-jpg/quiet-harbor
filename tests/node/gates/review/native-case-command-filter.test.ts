import assert from 'node:assert/strict';
import test from 'node:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runClassifyChangeCommand, runIntermediateCommandCommand } from '../../../../src/cli/commands/gates';
import { validationDigest } from '../../../../src/core/project-validation-identity';
import { inspectQualityValidationPhases } from '../../../../src/gates/quality-checklist/quality-checklist-validation-phases';
import { omitsNamedCase } from '../../../../src/gates/review/native-case-command-filter';
import { readRecordedCaseInvocation } from '../../../../src/gates/next-step/next-step-test-first-routing';
import { readFocusedCommandHints } from '../../../../src/gates/test-first/expected-red-evidence';
import { prepareFixture, SOURCE, TASK } from './native-case-fixtures';

const source = 'custom/cart.test.mjs';
const ids = ['diagnoses missing items', 'accepts a quantity', 'diagnoses excessive quantities', 'rejects malformed entries', 'nested example', 'nested skipped'];
const cases = ids.map(case_id => ({ source, case_id }));

test('Node filters match partial titles in retry hints without affecting other runners or explicit selections', () => {
    const selection = { schema_version: 1 as const, cases: [],
        sources: [{ path: source, sha256: 'a'.repeat(64), size: 1, identity: 'test' }] };
    const included = (command: string) => ids.filter(id => !omitsNamedCase(selection, command, source, id, cases));
    assert.deepEqual(included(`node --test --test-name-pattern=diagnoses ${source}`), [ids[0], ids[2]]);
    assert.deepEqual(included(`node.exe --test --test-name-pattern "^diagnoses missing" --test-name-pattern entries$ ${source}`),
        [ids[0], ids[3]]);
    assert.deepEqual(included(`node --test --test-name-pattern=diagnoses --test-skip-pattern excessive ${source}`), [ids[0]]);
    assert.deepEqual(included(`node --test --test-name-pattern=unrelated ${source}`), []);
    assert.deepEqual(included(`node --test ${source}`), ids);
    assert.deepEqual(included(`runner --test --test-name-pattern=diagnoses ${source}`), ids);
    const duplicate = { source: 'other.test.mjs', case_id: ids[0] };
    const reported = new Set([ids[0]]);
    const both = { ...selection, sources: [...selection.sources, { ...selection.sources[0], path: duplicate.source }] };
    assert.equal(omitsNamedCase(both, '', source, ids[0], [...cases, duplicate], reported), true);
    assert.equal(omitsNamedCase(selection, '', source, ids[0], [...cases, duplicate], reported), false);
    const selected = { ...selection, cases: [{ ...cases[0], selector: 'suite' }] };
    assert.equal(omitsNamedCase(selected, `node --test --test-name-pattern=suite ${source}`, source, ids[0], cases), false);
});

test('a Node filter binds only executed cases, including across a second run with a different pattern', async t => {
    // The subprocess must run as an independent Node test runner, not as this worker's child reporter.
    const context = process.env.NODE_TEST_CONTEXT;
    delete process.env.NODE_TEST_CONTEXT;
    t.after(() => { if (context !== undefined) process.env.NODE_TEST_CONTEXT = context; });
    const { repoRoot, preflightPath } = prepareFixture();
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    fs.unlinkSync(path.join(repoRoot, SOURCE));
    fs.writeFileSync(path.join(repoRoot, source), [
        "import test from 'node:test';",
        "import { existsSync } from 'node:fs';",
        "if (existsSync('fail-once')) throw new Error('test setup failed');",
        ...ids.slice(0, 4).map((id, i) => `test${i === 2 ? '.skip' : ''}('${id}', () => {});`),
        "test('nested', async t => {",
        "  await t.test('nested example', () => {});",
        "  await t.test('nested skipped', { skip: true }, () => {});",
        "});"
    ].join('\n'));
    runClassifyChangeCommand({ repoRoot, taskId: TASK, taskIntent: 'Native case source and report',
        changedFiles: [source], outputPath: preflightPath });
    const bytes = fs.readFileSync(preflightPath);
    const matrix = [{ boundary_id: 'TB-FILTER', boundary: 'Command to native case evidence',
        authority_source: 'Task preflight', mutable_inputs: ['source and output'], integrity_evidence: ['source hashes'],
        canonical_reconstruction: 'Read genuine command evidence.', toctou_replay: 'Reject superseded executions.',
        negative_paths: [{ kind: 'other', scenario: 'Partial filter', expected_behavior: 'Request missing cases.',
            evidence_files: ids.map(id => `${source}#${id}`) }] }];
    const observed = () => inspectQualityValidationPhases({ repoRoot, taskId: TASK, matrix, matrixRequired: true,
        preflight: JSON.parse(bytes.toString('utf8')), preflightSha256: validationDigest(bytes) })!.phases.obligations
        .filter(item => item.execution === 'OBSERVED').map(item => item.target_id).sort();
    const run = async (pattern: string, claimed: string[] = [], reporter = 'tap', fails = false) => {
        const result = await runIntermediateCommandCommand({ repoRoot, taskId: TASK, commandSource: 'targeted-test',
            selectedCases: claimed.map(case_id => ({ source, case_id, selector: pattern })),
            command: `node --test --test-reporter=${reporter} --test-name-pattern="${pattern}" ${source}`, preflightPath });
        assert.equal(result.exitCode === 0, !fails, result.outputLines.join('\n'));
    };
    const marker = path.join(repoRoot, 'fail-once');
    fs.writeFileSync(marker, '');
    await run('diagnoses', ids.slice(0, 3), 'tap', true);
    fs.unlinkSync(marker);
    await run('diagnoses');
    assert.deepEqual(observed(), [ids[0]]);
    assert.equal(readFocusedCommandHints(repoRoot, TASK, { sources: [source], cases }), null);
    await run('diagnoses', ids.slice(0, 3));
    assert.deepEqual(observed(), [ids[0]], 'a declared selector cannot add a skipped or absent case to TAP');
    assert.equal(readFocusedCommandHints(repoRoot, TASK, { sources: [source], cases: cases.slice(0, 3) }), null);
    const hint = (index: number) => readRecordedCaseInvocation(repoRoot, TASK, preflightPath, [cases[index]]);
    assert.equal(hint(1), null);
    assert.equal(hint(2), null);
    assert.ok(hint(0));
    await run('diagnoses', ids.slice(0, 3), 'spec');
    assert.deepEqual(observed(), [ids[0]]);
    assert.equal(hint(2), null);
    await run('^(accepts|rejects)', [], 'spec');
    assert.deepEqual(observed(), [ids[0], ids[1], ids[3]].sort());
    await run('nested', ids.slice(4));
    assert.deepEqual(observed(), [ids[0], ids[1], ids[3], ids[4]].sort());
    assert.equal(hint(5), null);
});
