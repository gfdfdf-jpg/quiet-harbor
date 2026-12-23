import './engine/walk-route-observer';
import { recordFieldStep } from './engine/walk-routes';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { splitCommandLine } from '../../../src/core/command-line';
import { compareWalk, createWalkTemplate, walkTask, type WalkResult, type WalkScenario } from './engine/navigator-walk';
import { removeWalkDirectory } from './engine/walk-checkpoint';
import { NODE_WALK_FIXTURE, type WalkFixtureDescriptor } from './engine/walk-fixture';
import { legacySourceRoute } from './engine/walk-legacy-task-contract';
import { unresolvedQuietCaseScenario } from './engine/walk-unresolved-case-field-scenario';

const TEST_SOURCE = 'tests/auth.test.cjs';
const CTEST_DIRECTORY = 'ctest-fixture';
const CASE_IDS = ['a', 'b'].map(suffix => `${TEST_SOURCE}-stand-case-${suffix}`);
const SELECTED_CASES = CASE_IDS.map(case_id => ({ source: TEST_SOURCE, case_id, selector: TEST_SOURCE }));
const CASE_COMMAND = `ctest --test-dir ${CTEST_DIRECTORY} -R ${JSON.stringify(TEST_SOURCE)} --no-tests=error`;
const HANDOFF_ROUTE = legacySourceRoute('src/gates/next-step/next-step-case-evidence-recovery.ts',
    'Collect missing case evidence before fresh review.');
const JUNIT_NAME = 'garda-T-WALK-1.xml';

function buildFixture(): WalkFixtureDescriptor {
    const nodeTestSource = [
        'const test = require("node:test");',
        'const assert = require("node:assert/strict");',
        ...CASE_IDS.map((id, index) => `test(${JSON.stringify(id)}, () => assert.equal(Number("${21 + index}"), ${21 + index}));`)
    ].join('\n');
    const ctestDeclarations = CASE_IDS.map(id =>
        `add_test(${JSON.stringify(id)} "node" "--test" "--test-name-pattern=${id}" "../${TEST_SOURCE}")`).join('\n');
    const boundary = (NODE_WALK_FIXTURE.trustBoundaryMatrix[0] ?? {}) as Record<string, unknown>;
    return {
        ...NODE_WALK_FIXTURE,
        id: 'real-ctest-case-evidence',
        files: { ...NODE_WALK_FIXTURE.files,
            [TEST_SOURCE]: nodeTestSource + '\n',
            [`${CTEST_DIRECTORY}/CTestTestfile.cmake`]: ctestDeclarations + '\n',
            '.gitignore': (NODE_WALK_FIXTURE.files['.gitignore'] ?? '') + `\n/${CTEST_DIRECTORY}/Testing/\n/${CTEST_DIRECTORY}/*.xml\n`
        },
        caseCommand: CASE_COMMAND,
        cases: SELECTED_CASES,
        trustBoundaryMatrix: [{ ...boundary,
            negative_paths: CASE_IDS.map(id => ({ kind: 'replaced', scenario: id,
                expected_behavior: 'Observe the case and report its real outcome.', evidence_files: [`${TEST_SOURCE}#${id}`] }))
        }],
        passedCaseQuote: (_root, _source, selector, output) =>
            output.split(/\r?\n/u).find(line => line.includes(selector) && /Passed/u.test(line))
    };
}

function assertEvidenceGroup(result: WalkResult): void {
    const hits = result.steps.filter(step => step.routes?.includes(HANDOFF_ROUTE));
    assert.equal(hits.length, 1, 'One exact grouped recovery decision');
    const [recover] = hits;
    assert.equal(recover.status, 'READY', 'The initial fully specified recovery command is runnable');
    assert.equal(recover.gate, 'run-intermediate-command');
    recordFieldStep(recover);
    assert.equal(recover.exitCode, 0, recover.output);
    assert.match(recover.reason, /Missing retained result.*A report correction cannot supply missing execution evidence/su);
    const argv = splitCommandLine(recover.command ?? '');
    assert.equal(argv.filter(argument => argument === '--group').length, 1);
    const group = JSON.parse(argv[argv.indexOf('--group') + 1]) as {
        command: string; selected_cases: typeof SELECTED_CASES; report_files: Array<{ path: string }>;
    };
    const byCase = (left: typeof SELECTED_CASES[number], right: typeof SELECTED_CASES[number]) => left.case_id.localeCompare(right.case_id);
    assert.deepEqual(group.selected_cases.slice().sort(byCase), SELECTED_CASES.slice().sort(byCase));
    assert.deepEqual(group.report_files.map(file => file.path), [`${CTEST_DIRECTORY}/${JUNIT_NAME}`]);
    assert.match(group.command, / --output-junit garda-T-WALK-1\.xml$/u);
}

function assertReviewLineage(result: WalkResult): void {
    const refused = result.steps.filter(step => step.gate === 'record-review-result'
        && step.command?.includes('--review-type "test"') && step.exitCode === 1);
    const recovery = result.steps.find(step => step.routes?.includes(HANDOFF_ROUTE));
    assert.equal(refused.length, 1);
    assert.equal(refused[0].output.match(/selected case remains UNRESOLVED/gu)?.length, 2);
    assert.ok(recovery && refused[0].index < recovery.index);
    assert.equal(result.events.filter(event => event.type === 'INTERMEDIATE_COMMAND_RUN').length, 2);
    assert.equal(result.events.filter(event => event.type === 'REVIEW_RECORDED' && event.details.review_type === 'test').length, 1);
    assert.ok(result.events.some(event => event.type === 'REVIEW_GATE_PASSED'));
}

test('live CTest closes two unresolved cases through one exact JUnit recovery group', async t => {
    const ctest = spawnSync('ctest', ['--help'], { encoding: 'utf8', windowsHide: true });
    if ((ctest.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        t.skip('This focused suite needs real CTest with --output-junit.');
        return;
    }
    assert.equal(ctest.status, 0, ctest.stderr || String(ctest.error));
    if (!ctest.stdout.includes('--output-junit')) {
        t.skip('Installed CTest does not provide --output-junit.');
        return;
    }
    const original = unresolvedQuietCaseScenario(false);
    const scenario: WalkScenario = {
        ...original, id: 'coverage-live-ctest-recovery-group', fixture: buildFixture(),
        disturbanceReason: 'Two real CTest cases passed without case report evidence; the independent reviewer records both as unresolved.',
        expectedBlockedGate: undefined, expectedGuidance: undefined, expectedTerminalStatus: undefined,
        expectedReviews: { code: 1, security: 1, test: 2 },
        expectedModes: ['code:FULL', 'security:FULL', 'test:FULL', 'test:FULL'],
        expectedRoutes: [HANDOFF_ROUTE],
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assertEvidenceGroup(result);
            assertReviewLineage(result);
        }
    };
    const root = await createWalkTemplate(process.cwd(), scenario.fixture);
    try {
        const result = await walkTask(root, scenario);
        const findings = compareWalk(scenario, result);
        assert.deepEqual(findings, []);
        t.diagnostic(HANDOFF_ROUTE + ': one real grouped CTest, two selected cases, fresh test review, DONE.');
    } finally {
        removeWalkDirectory(root);
    }
});
