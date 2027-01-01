import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { splitCommandLine } from '../../../../src/core/command-line';
import type { WalkScenario } from './navigator-walk';
import { NODE_WALK_FIXTURE } from './walk-fixture';
import { legacySourceRoute } from './walk-legacy-task-contract';

export const T032_UNRESOLVED_CASE_FIELD_CASE_ID = 'field-onlinesample-t032-unresolved-case';

const GATE_MESSAGE = 'selected case remains UNRESOLVED; source coverage is not result closure.';

/**
 * OnlineSample T-032 (GitHub Copilot): the test reviewer left its selected native cases UNRESOLVED (it cited the test
 * source, not the retained result). Self-check and record-review-result accepted that report, required-reviews-check
 * refused it, and next-step looped on rebuilding the upstream code context. The record refuses the report for its own
 * content with the gate's message, before any gate sees it; only the test reviewer corrects it, other lanes are untouched.
 */
export function unresolvedCaseFieldScenario(): WalkScenario {
    const { scenario } = plantUnresolvedCases();
    return scenario;
}

/**
 * Honest negative control: the same UNRESOLVED case together with the reviewer's own blocking finding. The review
 * already fails by its findings, so it is recorded as FAIL and goes to remediation as before, with no correction.
 */
export function unresolvedCaseWithBlockingFindingScenario(): WalkScenario {
    const { scenario, plantedAt } = plantUnresolvedCases();
    return { ...scenario, id: T032_UNRESOLVED_CASE_FIELD_CASE_ID + '-with-blocking-finding',
        disturbanceReason: 'OnlineSample T-032 control: the failing test reviewer leaves each selected native case UNRESOLVED.',
        failures: { test: 1 }, findingSeverity: 'high', fix: [{ path: 'tests/app.test.ts', append: '// covers the reported case\n' }],
        expectedFailingGates: [], enforceReviewExpectations: false,
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const planted = plantedAt();
            assert.ok(planted !== undefined, 'The failing test reviewer output carried selected native cases');
            const recorded = result.steps.find(entry => entry.index > planted && entry.gate === 'record-review-result'
                && entry.command?.includes('--review-type "test"'));
            assert.ok(recorded && recorded.exitCode === 0 && !recorded.output.includes(GATE_MESSAGE),
                'The honest negative report records as FAIL.\n' + (recorded?.output ?? ''));
            assert.ok(!result.events.some(event => event.type === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'), 'No report correction');
            assert.ok(result.events.filter(event => event.type === 'REVIEW_RECORDED' && event.details.review_type === 'test').length >= 2,
                'The failed test review goes to remediation and a fresh test review follows');
        } };
}

function plantUnresolvedCases(): { scenario: WalkScenario; plantedAt: () => number | undefined } {
    let planted: number | undefined, cases = 0;
    const scenario: WalkScenario = {
        id: T032_UNRESOLVED_CASE_FIELD_CASE_ID,
        disturbanceReason: 'OnlineSample T-032: the test reviewer leaves each selected native case UNRESOLVED.',
        // The trust-boundary change binds the fixture's selected native case to the terminal test review.
        edits: [{ path: 'src/auth/session.ts', append: 'export const session = "s";\n' }, { path: 'tests/app.test.ts', append: '// covered\n' }],
        // The refused report is corrected by its own reviewer through the authenticated correction route.
        expectedModes: ['code:FULL', 'security:FULL', 'test:FULL'],
        expectedReviews: { code: 1, security: 1, test: 1 }, enforceReviewExpectations: true,
        expectedFailingGates: ['record-review-result'],
        configure: () => { planted = undefined; cases = 0; },
        execute: (root, step) => {
            if (planted !== undefined || step.gate !== 'complete-reviewer-launch' || !step.command?.includes('--review-type "test"'))
                return Promise.resolve(false);
            const argv = splitCommandLine(String(step.command));
            const launchPath = path.resolve(root, argv[argv.indexOf('--reviewer-launch-artifact-path') + 1]);
            const output = (JSON.parse(fs.readFileSync(launchPath, 'utf8')) as { review_output_path: string }).review_output_path;
            const report = JSON.parse(fs.readFileSync(output, 'utf8')) as {
                coverage_ledger: { entries: Array<{ case_resolution?: { outcome: string } }> } };
            for (const entry of report.coverage_ledger.entries) {
                if (!entry.case_resolution) continue;
                entry.case_resolution.outcome = 'UNRESOLVED';
                cases += 1;
            }
            // The reviewer wrote this report; keep its write time so only the content differs.
            const written = fs.statSync(output).mtime;
            fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
            fs.utimesSync(output, written, written);
            if (cases > 0) planted = step.index;
            return Promise.resolve(false);
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            assert.ok(planted !== undefined && cases > 0, 'The test reviewer output carried selected native cases');
            const refused = result.steps.find(entry => entry.index > planted! && entry.gate === 'record-review-result'
                && entry.command?.includes('--review-type "test"'));
            assert.ok(refused && refused.exitCode !== 0 && refused.output.includes(GATE_MESSAGE),
                'The record refuses the UNRESOLVED terminal case with the gate message.\n' + (refused?.output ?? ''));
            assert.ok(!result.events.some(event => event.type === 'REVIEW_GATE_FAILED'), 'required-reviews-check never sees the report');
            for (const lane of ['code', 'security']) {
                assert.ok(!result.steps.some(entry => entry.index > planted! && entry.gate === 'build-review-context'
                    && entry.command?.includes(`--review-type "${lane}"`)), `The ${lane} context is never rebuilt`);
                assert.equal(result.events.filter(event => event.type === 'REVIEWER_LAUNCH_COMPLETED' && event.details.review_type === lane).length, 1,
                    `No ${lane} relaunch`);
            }
            assert.ok(result.events.some(event => event.type === 'REVIEW_OUTPUT_CORRECTION_ACCEPTED' && event.details.review_type === 'test'),
                'The test reviewer corrects its own report');
            assert.ok(result.events.some(event => event.type === 'REVIEW_GATE_PASSED'), 'The corrected report passes required-reviews-check');
        }
    };
    return { scenario, plantedAt: () => planted };
}

/** The first selected command really passes, but its quiet reporter doesn't identify the selected case. */
export function unresolvedQuietCaseScenario(recover: boolean): WalkScenario {
    const { scenario } = plantUnresolvedCases();
    const target = NODE_WALK_FIXTURE.cases[0];
    const file = 'scripts/run-selected-check.cjs';
    const marker = '.git/use-detailed-case-report';
    const command = 'node ' + file + ' ' + target.source + ' ' + JSON.stringify(target.selector);
    let captured = false, guidance = '';
    return {
        ...scenario, id: 'coverage-live-quiet-selected-case-' + (recover ? 'fresh-evidence' : 'manual-capture'),
        fixture: { ...NODE_WALK_FIXTURE, caseCommand: command,
            files: { ...NODE_WALK_FIXTURE.files, '.gitignore': '\n/reports/\n', [file]: [
                'const fs = require("node:fs");',
                'const [source, selector] = process.argv.slice(2);',
                'const reporter = fs.existsSync(' + JSON.stringify(marker) + ') ? "tap" : "dot";',
                'const child = require("node:child_process").spawnSync(process.execPath,',
                '  ["--test", "--test-reporter=" + reporter, "--test-name-pattern=" + selector, source], {stdio:"inherit"});',
                'process.exitCode = child.status ?? 1;',
                'console.log("Selected check process finished.");'
            ].join('\n') },
            // The first modeled reviewer explicitly leaves this process-only quote UNRESOLVED;
            // it is not admitted as a passing case or silently changed into test proof.
            passedCaseQuote: (root, source, selector, output) =>
                NODE_WALK_FIXTURE.passedCaseQuote?.(root, source, selector, output)
                ?? output.split(/\r?\n/u).find(line => line === 'Selected check process finished.') },
        // The new execution lets a fresh reviewer resolve the case: the test review runs a second time, no other one.
        expectedModes: ['code:FULL', 'security:FULL', 'test:FULL', 'test:FULL'],
        expectedReviews: { code: 1, security: 1, test: 2 },
        expectedRoutes: [legacySourceRoute('src/gates/next-step/' + (recover
            ? 'next-step-review-reuse-routing.ts' : 'next-step-case-evidence-recovery.ts'),
            recover ? 'context with fresh case evidence.' : 'Collect the remaining case results.')],
        disturbanceReason: 'A real test process ran with a quiet reporter, so its independent reviewer cannot identify the selected case.',
        configure: root => { captured = false; scenario.configure?.(root); },
        prepare: async (root, steps, run) => {
            const last = steps.at(-1);
            if (!recover || captured || last?.gate !== 'record-review-result' || last.exitCode === 0
                || !last.output.includes(GATE_MESSAGE)) return;
            fs.writeFileSync(path.join(root, marker), '');
            await run(['run-intermediate-command', '--task-id', 'T-WALK', '--command-source', 'targeted-test',
                '--command', command, '--selected-case', JSON.stringify(target),
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json', '--repo-root', '.']);
            captured = true;
        },
        inspectNavigation: result => { guidance = result.reason; },
        // The step asks for a focused selection with its report path: the agent runs the same case with a report.
        act: async (root, gate, steps, run) => {
            if (recover || captured || gate !== 'run-intermediate-command'
                || !steps.some(step => step.gate === 'record-review-result' && step.output.includes(GATE_MESSAGE))) return false;
            assert.match(guidance, /No automatic report mapping.*Supply a focused selection with its report path/su);
            const report = 'reports/selected-case.xml';
            fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
            await run(['run-intermediate-command', '--task-id', 'T-WALK', '--command-source', 'targeted-test',
                '--command', 'node --test --test-reporter=junit --test-reporter-destination=' + report
                    + ' --test-reporter=tap --test-reporter-destination=stdout --test-name-pattern=' + JSON.stringify(target.selector) + ' ' + target.source,
                '--selected-case', JSON.stringify(target), '--report-file', JSON.stringify({ path: report, max_bytes: 1048576 }),
                '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json', '--repo-root', '.']);
            captured = true;
            return true;
        },
        inspectResult: (_root, result) => {
            assert.equal(result.outcome, 'done', result.detail);
            const testResult = result.steps.filter(step => step.gate === 'record-review-result' && step.command?.includes('--review-type "test"'));
            assert.equal(testResult.length, 2, 'An unresolved case cannot be accepted by the terminal record gate.');
            assert.notEqual(testResult[0].exitCode, 0, testResult[0].output);
            assert.match(testResult[0].output, /selected case remains UNRESOLVED/u);
            assert.ok(captured, 'The agent ran the case again with a result that names it.');
            assert.ok(!result.steps.some(step => step.index < testResult[1].index && step.gate === 'required-reviews-check'));
            const restart = result.steps.find(step => step.gate === 'restart-review-cycle');
            assert.match(restart?.reason ?? '', /new focused execution captured the missing case.*fresh independent reviewer/su);
        }
    };
}

/** The reviewed command really ran; its original attempt record became unavailable only after terminal UNRESOLVED. */
export function unresolvedMissingAttemptRecord(): WalkScenario {
    const original = unresolvedQuietCaseScenario(false);
    let unavailable: { file: string; retained: string; bytes: Buffer } | undefined;
    return {
        ...original, id: 'coverage-live-unresolved-attempt-record-unavailable',
        disturbanceReason: 'The current targeted attempt record disappears after the terminal evidence refusal; stdout alone cannot prove it.',
        configure: root => { unavailable = undefined; original.configure?.(root); },
        prepare: async (root, steps, run) => {
            await original.prepare?.(root, steps, run);
            const last = steps.at(-1);
            if (unavailable || last?.gate !== 'record-review-result' || last.exitCode === 0 || !last.output.includes(GATE_MESSAGE)) return;
            const timeline = path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl');
            const records = fs.readFileSync(timeline, 'utf8').trim().split(/\r?\n/u).map(line => JSON.parse(line) as {
                event_type: string; details?: { command_source?: string; artifact_path?: string }
            });
            const used = records.filter(entry => entry.event_type === 'INTERMEDIATE_COMMAND_RUN'
                && entry.details?.command_source === 'targeted-test').at(-1)?.details?.artifact_path;
            assert.ok(used && used.endsWith('.json'));
            const file = path.resolve(root, used), relative = path.relative(root, file);
            assert.ok(relative.startsWith('garda-agent-orchestrator' + path.sep) && !path.isAbsolute(relative));
            unavailable = { file, retained: file + '.stand-retained', bytes: fs.readFileSync(file) };
            fs.renameSync(file, unavailable.retained);
        },
        cleanup: async () => {
            if (unavailable && fs.existsSync(unavailable.retained)) {
                assert.ok(!fs.existsSync(unavailable.file));
                fs.renameSync(unavailable.retained, unavailable.file);
                assert.ok(fs.readFileSync(unavailable.file).equals(unavailable.bytes));
            }
        },
        inspectResult: (root, result) => {
            assert.ok(unavailable);
            original.inspectResult?.(root, result);
            const attempts = result.events.filter(event => event.type === 'INTERMEDIATE_COMMAND_RUN');
            assert.equal(attempts.length, 3, 'The lost attempt is run again, then once more with a report that names the case.');
            assert.equal(new Set(attempts.map(event => event.details.artifact_path)).size, 3, 'The fixture never treats the lost attempt as rerun.');
        }
    };
}
