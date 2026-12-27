import test, { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    compareWalk, createWalkTemplate, runCommand, walkTask, walkTaskFamily, type WalkResult, type WalkScenario
} from '../../../../synthetic/engine/navigator-walk';
import { NativeWalkOwner } from '../../../../synthetic/engine/walk-native-owner';
import { interruptPublication } from '../../../../synthetic/engine/walk-publication-interrupt';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import { readNextStepCommandExecution } from '../../../../../../src/gates/next-step/next-step-command-execution';
import { WALK_SCENARIOS } from '../../../../synthetic/engine/walk-scenarios';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';
import { recordFieldDecision } from '../../../../synthetic/engine/walk-routes';
import { inspectTaskEventFile } from '../../../../../../src/gate-runtime/timeline/task-events-integrity';

test('real review gates keep the unaffected result and restore a corrupt output',
    { timeout: 7_200_000 }, async t => {
        const baseline = WALK_SCENARIOS.find(entry => entry.id === 'clean-pass');
        assert.ok(baseline);
        const variants: WalkScenario[] = [
            { ...baseline, id: 'kept-test-after-lost-code-disposition', expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 27, gate: 'required-reviews-check',
                    disturbances: [{ kind: 'delete-artifact', artifact: {
                        path: 'garda-agent-orchestrator/runtime/reviews/T-WALK-code-findings-disposition.json', kind: 'report'
                    } }] } },
            { ...baseline, id: 'corrupt-open-code-review-output', expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 20, gate: 'record-review-result',
                    disturbances: [{ kind: 'corrupt-artifact', artifact: {
                        path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/code/review-output-aaaaaaaaaaaaaaaa.md', kind: 'report'
                    } }] } },
            { ...baseline, id: 'deleted-open-code-review-output', expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 20, gate: 'record-review-result',
                    disturbances: [{ kind: 'delete-artifact', artifact: {
                        path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/code/review-output-aaaaaaaaaaaaaaaa.md', kind: 'report'
                    } }] } },
            { ...baseline, id: 'corrupt-test-output-and-test-edit', expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 26, gate: 'record-review-result',
                    disturbances: [{ kind: 'corrupt-artifact', artifact: {
                        path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/test/review-output-aaaaaaaaaaaaaaaa.md', kind: 'report'
                    } }, { kind: 'edit-test' }] } },
            { ...baseline, id: 'restored-test-output-retouched-after-test-edit', expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 26, gate: 'record-review-result',
                    disturbances: [{ kind: 'corrupt-artifact', artifact: {
                        path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/test/review-output-aaaaaaaaaaaaaaaa.md', kind: 'report'
                    } }, { kind: 'edit-test' }] },
                execute: async (root, step) => {
                    if (step.index === 27 && step.gate === 'record-review-result') {
                        const launch = JSON.parse(fs.readFileSync(path.join(root,
                            'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/test/reviewer-launch.json'), 'utf8')) as {
                                review_output_sha256: string; review_output_path: string;
                            };
                        const copy = path.join(root, 'garda-agent-orchestrator/runtime/tmp/.reviewer-output-cache/T-WALK', launch.review_output_sha256);
                        // Model a previous restoration followed by a retry: the file's new mtime is not its original authorship time.
                        fs.copyFileSync(copy, launch.review_output_path);
                        const retouched = new Date(Date.now() + 60_000);
                        fs.utimesSync(launch.review_output_path, retouched, retouched);
                    }
                    return false;
                } },
            ...(['missing', 'tampered'] as const).map(kind => ({
                ...baseline, id: `${kind}-test-output-copy`, expectedReviews: {}, expectedModes: [],
                injection: { seed: 1785881697, baseline: baseline.id, step: 26, gate: 'record-review-result',
                    disturbances: [{ kind: 'corrupt-artifact' as const, artifact: {
                        path: 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/test/review-output-aaaaaaaaaaaaaaaa.md',
                        kind: 'report' as const
                    } }] },
                execute: async (root: string, step: { index: number; gate: string | null }) => {
                    if (step.index === 27 && step.gate === 'record-review-result') {
                        const launch = JSON.parse(fs.readFileSync(path.join(root,
                            'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK/test/reviewer-launch.json'), 'utf8')) as { review_output_sha256: string };
                        assert.match(launch.review_output_sha256, /^[a-f0-9]{64}$/u);
                        const copy = path.join(root, 'garda-agent-orchestrator/runtime/tmp/.reviewer-output-cache/T-WALK', launch.review_output_sha256);
                        if (kind === 'missing') fs.unlinkSync(copy); else fs.writeFileSync(copy, 'tampered');
                    }
                    return false;
                }
            }))
        ];
        const template = await createWalkTemplate(path.resolve('.'));
        try {
            for (const step of [...new Set(variants.map(variant => variant.injection!.step))]) {
                const group = variants.filter(variant => variant.injection!.step === step);
                const results = await walkTaskFamily(template, baseline, group);
                for (const variant of group) {
                    await t.test(variant.id, () => {
                        const result = results.find(entry => entry.scenarioId === variant.id);
                        assert.ok(result);
                        assert.equal(result.outcome, 'done', result.detail);
                        const kept = variant.id.startsWith('kept-');
                        const lostCopy = variant.id.endsWith('-test-output-copy');
                        const edited = variant.id === 'corrupt-test-output-and-test-edit'
                            || variant.id === 'restored-test-output-retouched-after-test-edit';
                        assert.deepEqual(result.reviewsByLane, kept ? { code: 2, test: 1 }
                            : lostCopy || edited ? { code: 1, test: 2 } : { code: 1, test: 1 });
                        if (!lostCopy && !edited && !variant.id.startsWith('deleted-')) {
                            assert.deepEqual(compareWalk(variant, result).map(finding => finding.id + ': ' + finding.summary), []);
                        }
                        if (kept) {
                            assert.ok(result.steps.some(step => step.gate === 'restart-review-cycle'
                                && step.command?.includes('--review-evidence-only')));
                            assert.equal(result.steps.filter(step => step.gate === 'completion-gate').length, 1);
                        } else if (lostCopy) {
                            assert.ok(result.events.some(event => event.type === 'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'));
                            const launches = result.events.filter(event => event.type === 'REVIEWER_DELEGATION_STARTED'
                                && event.details?.review_type === 'test');
                            assert.equal(launches.length, 2);
                            assert.notEqual(launches[0].details.reviewer_identity, launches[1].details.reviewer_identity);
                        } else {
                            assert.ok(!result.events.some(event => event.type === 'REVIEW_OUTPUT_CORRECTION_REQUIRED'));
                            assert.ok(!result.events.some(event => event.type === 'REVIEW_OUTPUT_CORRECTION_FULL_REVIEW_REQUIRED'));
                            if (edited) {
                                const testRecorded = result.events.findIndex(event => event.type === 'REVIEW_RECORDED'
                                    && event.details?.review_type === 'test');
                                const restart = result.events.findIndex(event => event.type === 'REVIEW_CYCLE_RESTARTED');
                                assert.ok(testRecorded >= 0 && restart > testRecorded, 'record the completed review before classifying the edit');
                            }
                        }
                    });
                }
            }
        } finally {
            removeWalkDirectory(template);
        }
    });

test('two successive lost dispositions preserve the later completed review', { timeout: 7_200_000 }, async () => {
    const baseline = WALK_SCENARIOS.find(entry => entry.id === 'clean-pass');
    assert.ok(baseline);
    let disturbance = 0;
    let tamperedHistoryRejected = false;
    const scenario: WalkScenario = { ...baseline, id: 'two-evidence-only-restarts', mode: 'strict_sequential', requiredLanes: ['security'],
        expectedReviews: { code: 2, security: 2, test: 1 }, expectedModes: [],
        disturbanceReason: 'Lose code and then security disposition after each retained test review is authenticated.',
        prepare: async (root, _steps, run) => {
            const timeline = path.join(root, 'garda-agent-orchestrator/runtime/task-events/T-WALK.jsonl');
            if (!fs.existsSync(timeline)) return;
            const originalTimeline = fs.readFileSync(timeline, 'utf8');
            const events = originalTimeline.trim().split('\n').map(line => JSON.parse(line) as {
                event_type: string; actor?: string; details?: { review_type?: string };
            });
            const last = (type: string, lane?: string) => {
                for (let index = events.length - 1; index >= 0; index -= 1) {
                    if (events[index].event_type === type && (!lane || events[index].details?.review_type === lane)) return index;
                }
                return -1;
            };
            const reviews = path.join(root, 'garda-agent-orchestrator/runtime/reviews');
            if (disturbance === 0 && ['code', 'security', 'test'].every(lane => last('REVIEW_RECORDED', lane) >= 0)) {
                fs.unlinkSync(path.join(reviews, 'T-WALK-code-findings-disposition.json'));
                disturbance = 1;
            } else if (disturbance === 1 && last('REVIEW_CYCLE_RESTARTED') >= 0
                && last('REVIEW_RECORDED', 'code') > last('REVIEW_CYCLE_RESTARTED')
                && last('REVIEW_CONTEXT_REUSE_ACCEPTED', 'test') > last('REVIEW_RECORDED', 'code')) {
                fs.unlinkSync(path.join(reviews, 'T-WALK-security-findings-disposition.json'));
                disturbance = 2;
            } else if (disturbance === 2 && !tamperedHistoryRejected
                && events.filter(entry => entry.event_type === 'REVIEW_CYCLE_RESTARTED').length === 2
                && last('REVIEW_RECORDED', 'security') > last('REVIEW_CYCLE_RESTARTED')
                && last('REVIEW_CONTEXT_REUSE_ACCEPTED', 'test') > last('REVIEW_RECORDED', 'security')) {
                // Keep the original event hash while modifying its actor: the real gate must refuse this chain.
                const restart = events.find(entry => entry.event_type === 'REVIEW_CYCLE_RESTARTED');
                assert.ok(restart);
                restart.actor = 'tampered';
                fs.writeFileSync(timeline, events.map(entry => JSON.stringify(entry)).join('\n') + '\n');
                try {
                    assert.equal(inspectTaskEventFile(timeline, 'T-WALK').status, 'FAILED');
                    await assert.rejects(run(['required-reviews-check', '--task-id', 'T-WALK',
                        '--preflight-path', 'garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json',
                        '--repo-root', root]), /started before upstream review|task timeline.*(?:integrity|mismatch)/iu);
                    tamperedHistoryRejected = true;
                } finally {
                    fs.writeFileSync(timeline, originalTimeline);
                }
            }
        } };
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const result = await walkTask(template, scenario);
        assert.equal(disturbance, 2);
        assert.equal(result.outcome, 'done', result.detail + '\n' + JSON.stringify(result.steps.slice(-8).map(step => ({
            index: step.index, gate: step.gate, exitCode: step.exitCode, reason: step.reason, output: step.output
        }))));
        assert.equal(tamperedHistoryRejected, true, JSON.stringify(result.events
            .filter(event => ['REVIEW_CYCLE_RESTARTED', 'REVIEW_RECORDED', 'REVIEW_CONTEXT_REUSE_ACCEPTED'].includes(event.type))
            .map(event => ({ type: event.type, lane: event.details?.review_type }))));
        assert.deepEqual(result.reviewsByLane, scenario.expectedReviews);
        assert.equal(result.steps.filter(step => step.gate === 'restart-review-cycle' && step.exitCode === 0).length, 2);
    } finally { removeWalkDirectory(template); }
});

interface InterruptedReviewCase {
    scenario: Partial<WalkScenario>;
    reviews: Record<string, number>;
    verify: (result: WalkResult) => void;
}

const REVIEW_LAUNCHES = 'garda-agent-orchestrator/runtime/tmp/reviews/T-WALK';
const EVIDENCE_RESTART = 'node bin/garda.js gate restart-review-cycle --task-id "T-WALK" '
    + '--preflight-path "garda-agent-orchestrator/runtime/reviews/T-WALK-preflight.json" '
    + '--review-type "code" --review-evidence-only --repo-root "."';

function reviewLane(command: string | null): string {
    const argv = splitCommandLine(command ?? '');
    return argv[argv.indexOf('--review-type') + 1] ?? '';
}

function boundReport(root: string, lane: string): string {
    return (JSON.parse(fs.readFileSync(path.join(root, REVIEW_LAUNCHES, lane, 'reviewer-launch.json'), 'utf8')) as {
        review_output_path: string;
    }).review_output_path;
}

async function runAccepted(step: { exitCode: number | null; output: string }, command: string): Promise<void> {
    const run = await runCommand(command);
    step.exitCode = run.exitCode; step.output = run.output;
    assert.equal(run.exitCode, 0, command + '\n' + run.output);
}

/** The agent takes the navigator's second command, as printed, for the first `failures` launches of the code review. */
function failedLaunches(failures: number, reason: string): Pick<WalkScenario, 'inspectNavigation' | 'execute'> {
    let failed = 0;
    let recordFailure: string | undefined;
    return {
        inspectNavigation: result => {
            recordFailure = result.commands.find(entry => entry.command.includes(' record-reviewer-launch-failed '))?.command;
        },
        execute: async (_root, step) => {
            if (step.gate !== 'complete-reviewer-launch' || reviewLane(step.command) !== 'code' || failed >= failures) return false;
            failed += 1;
            assert.ok(recordFailure, 'the started launch offers the failed-launch record');
            step.command = recordFailure.replace(/--failure-reason (?:"<[^"]*>"|'<[^']*>')/u, `--failure-reason "${reason}"`);
            assert.doesNotMatch(step.command, /<[^>]+>/u, 'only the reason is left to the agent');
            await runAccepted(step, step.command);
            return true;
        }
    };
}

function launchFailures(result: WalkResult) {
    return result.events.filter(event => event.type === 'REVIEWER_LAUNCH_FAILED');
}

function countOperatorStop(result: Parameters<NonNullable<WalkScenario['inspectNavigation']>>[0]): number {
    if (!['restart-review-cycle', 'prepare-reviewer-launch'].includes(String(result.next_gate)) || !/Ask the operator/u.test(result.reason)) return 0;
    assert.equal(result.status, 'WAITING_FOR_OPERATOR');
    assert.equal(readNextStepCommandExecution(result.commands[0])?.boundary, 'operator');
    recordFieldDecision(result);
    return 1;
}

function interruptedReviewCases(): Record<string, InterruptedReviewCase> {
    let silenced = 0;
    let silentStops = 0;
    let operatorStops = 0;
    let secondReport = false;
    let retracted = false;
    let owner: NativeWalkOwner | undefined;
    const twice = failedLaunches(2, 'The provider closed the reviewer before it returned a report.');
    return {
        'report retracted before completion': {
            reviews: { code: 2, test: 1 },
            scenario: failedLaunches(1, 'The reviewer retracted its saved report and writing the corrected one was denied.'),
            verify: result => {
                const [failure] = launchFailures(result);
                assert.match(String(failure.details?.unused_review_output_sha256), /^[a-f0-9]{64}$/u);
                assert.equal(failure.details?.unused_review_output_status, 'valid_report');
            }
        },
        'second failed launch': {
            reviews: { code: 3, test: 1 },
            scenario: {
                ...twice,
                // The modeled operator approves one more attempt, which finishes the review.
                inspectNavigation: (result, steps) => {
                    twice.inspectNavigation?.(result, steps);
                    operatorStops += countOperatorStop(result);
                }
            },
            verify: result => {
                assert.equal(launchFailures(result).length, 2);
                assert.equal(operatorStops, 1, 'the first failure repeats the review, the second one asks the operator');
            }
        },
        // Each new session repeats the startup check, which restarts the cycle and leaves the silent launch behind.
        // The second silence uses up the same allowance as any other failed launch.
        'two silent reviewers of the last review and new sessions': {
            reviews: { code: 1, test: 3 },
            scenario: {
                // Each new session is a separate phase: its startup check refreshes the evidence before the review.
                progressBoundary: () => 'sessions-' + silenced,
                inspectNavigation: result => { silentStops += countOperatorStop(result); },
                execute: async (root, step) => {
                    if (silenced >= 2 || step.gate !== 'complete-reviewer-launch' || reviewLane(step.command) !== 'test') return false;
                    silenced += 1;
                    fs.unlinkSync(boundReport(root, 'test'));
                    await runAccepted(step, 'node bin/garda.js gate shell-smoke-preflight --task-id "T-WALK" --repo-root "."');
                    return true;
                }
            },
            verify: result => {
                assert.equal(silenced, 2);
                assert.equal(silentStops, 1, 'the second silent reviewer asks the operator');
                const launches = result.events.filter(event => event.type === 'REVIEWER_DELEGATION_STARTED'
                    && event.details?.review_type === 'test');
                assert.equal(new Set(launches.map(event => event.details.reviewer_identity)).size, 3);
            }
        },
        'report retracted after completion': {
            reviews: { code: 2, test: 1 },
            scenario: {
                execute: async (root, step) => {
                    if (secondReport || step.gate !== 'record-review-result' || reviewLane(step.command) !== 'code') return false;
                    secondReport = true;
                    const corrected = JSON.parse(fs.readFileSync(boundReport(root, 'code'), 'utf8')) as { validation_notes: Array<{ note: string }> };
                    corrected.validation_notes[0].note += ' The completed report is retracted.';
                    const other = path.join(root, REVIEW_LAUNCHES, 'code', 'corrected-report.md');
                    fs.writeFileSync(other, JSON.stringify(corrected));
                    const argv = splitCommandLine(step.command!);
                    argv[argv.indexOf('--review-output-path') + 1] = other;
                    const refused = await runCommand(argv.map(arg => JSON.stringify(arg)).join(' '));
                    fs.unlinkSync(other);
                    assert.notEqual(refused.exitCode, 0);
                    const restart = /with a fresh reviewer: (.+)$/mu.exec(refused.output)?.[1];
                    assert.ok(restart, refused.output);
                    await runAccepted(step, restart);
                    return true;
                }
            },
            verify: result => {
                assert.equal(secondReport, true);
                assert.equal(result.events.filter(event => event.type === 'REVIEW_RECORDED' && event.details?.review_type === 'code').length, 1);
            }
        },
        'report retracted after recording': {
            reviews: { code: 2, test: 1 },
            scenario: {
                execute: async (_root, step) => {
                    if (retracted || step.gate !== 'build-review-context' || reviewLane(step.command) !== 'test') return false;
                    retracted = true;
                    await runAccepted(step, EVIDENCE_RESTART);
                    return true;
                }
            },
            verify: result => {
                assert.equal(retracted, true);
                assert.equal(result.events.filter(event => event.type === 'REVIEW_RECORDED' && event.details?.review_type === 'code').length, 2);
            }
        },
        'process killed while recording a result': {
            reviews: { code: 1, test: 1 },
            scenario: {
                boundedRetries: [{ gate: 'record-review-result', attempts: 1 }],
                execute: async (root, step) => {
                    if (owner || step.gate !== 'record-review-result' || reviewLane(step.command) !== 'code') return false;
                    const argv = splitCommandLine(step.command!);
                    owner = new NativeWalkOwner(root, argv.slice(argv.indexOf('gate') + 1), true);
                    // The review files are written; the event that makes them a recorded review is not.
                    const boundary = await interruptPublication(owner, require.resolve(
                        '../../../../../../src/cli/commands/gate-review-handlers/result/review-receipt-persistence'),
                    'const recordedEvent = await');
                    step.output = 'Native owner interrupted at ' + boundary + '.';
                    return true;
                },
                cleanup: async () => { await owner?.killTree(); }
            },
            verify: result => {
                assert.ok(owner?.closed);
                assert.equal(result.events.filter(event => event.type === 'REVIEW_RECORDED' && event.details?.review_type === 'code').length, 1);
            }
        }
    };
}

describe('an interrupted review ends in a finished task and repeats only the affected review', { timeout: 7_200_000 }, () => {
    const baseline = WALK_SCENARIOS.find(entry => entry.id === 'clean-pass');
    assert.ok(baseline);
    let template: string;
    before(async () => { template = await createWalkTemplate(path.resolve('.')); });
    after(() => { if (template) removeWalkDirectory(template); });
    for (const [name, entry] of Object.entries(interruptedReviewCases())) {
        it(name, async () => {
            const result = await walkTask(template, { ...baseline, id: 'interrupted-' + name.replaceAll(' ', '-'),
                disturbanceReason: name, ...entry.scenario });
            assert.equal(result.outcome, 'done', result.detail + '\n' + JSON.stringify(result.steps.slice(-6).map(step => ({
                index: step.index, gate: step.gate, exitCode: step.exitCode, reason: step.reason, command: step.command, output: step.output
            })), null, 1));
            assert.deepEqual(result.reviewsByLane, entry.reviews);
            assert.ok(!result.steps.some(step => /task-reset/u.test(step.command || '')));
            entry.verify(result);
        });
    }
});
