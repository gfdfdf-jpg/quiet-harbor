import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// The walk engine installs its route observer, so it must load before any next-step module.
import { createWalkTemplate, walkTask, type WalkScenario } from '../../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../../synthetic/engine/walk-checkpoint';
import { F_TASK_LOW_FIELD_CASE_IDS, followUpTaskLowFieldScenario } from '../../synthetic/engine/walk-recovery-coverage-scenarios';
import {
    buildBaselineOnlyPreImplementationRoute
} from '../../../../src/gates/next-step/next-step-pre-implementation-routing';
import { resolveNextStep } from '../../../../src/gates/next-step';
import { splitCommandLine } from '../../../../src/core/command-line';
import { hasTestFirstExpectedRedDeclaration } from '../../../../src/gates/test-first/test-first-declaration';
import { appendParentFollowUpNote } from '../../../../src/gates/review/review-follow-up-queue-rows';

const TASK_ID = 'T-1013-2-3-1-1-2';
const IMPLEMENTATION_SUMMARY =
    '[security] Complete selection, invocation, and acceptance provenance with exact single-consumption bindings';

import { isRiskOnlyFollowUp } from '../../../../src/gates/next-step/next-step-pre-implementation-routing';

it('offers the audit hint only for populated risk-only lanes', () => {
    const risk = { source_item_kind: 'residual_risk' };
    assert.equal(isRiskOnlyFollowUp(new Map([['code', [risk]], ['test', [risk]]])), true);
    assert.equal(isRiskOnlyFollowUp(new Map([['code', [risk, { source_item_kind: 'finding' }]]])), false);
    assert.equal(isRiskOnlyFollowUp(new Map([['code', [risk]], ['test', []]])), false);
    assert.equal(isRiskOnlyFollowUp(new Map()), false);
});

function buildBaselineOnlyPreflight(): Record<string, unknown> {
    return {
        changed_files: [],
        zero_diff_guard: {
            zero_diff_detected: true,
            completion_requires_audited_no_op: true
        }
    };
}

describe('next-step baseline-only pre-implementation routing', () => {
    it('routes a complete-provenance implementation task before audited no-op', () => {
        const result = buildBaselineOnlyPreImplementationRoute({
            repoRoot: process.cwd(),
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId: TASK_ID,
                status: 'IN_PROGRESS',
                area: 'workflow/review-output-correction-response-provenance',
                title: IMPLEMENTATION_SUMMARY,
                profile: 'strict',
                notes: 'Bind selection, invocation, and accepted response evidence.'
            },
            taskMode: {
                task_id: TASK_ID,
                task_summary: IMPLEMENTATION_SUMMARY
            },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false
        });

        assert.equal(result?.nextGate, 'implementation');
        assert.match(result?.reason || '', /task has implementation intent/u);
    });

    it('routes a close-retry-continuity implementation task before audited no-op', () => {
        const taskId = 'T-1013-2-3-1-1-3';
        const taskSummary =
            '[security] Close historical retry continuity through the next rejection package and transport selection';
        const result = buildBaselineOnlyPreImplementationRoute({
            repoRoot: process.cwd(),
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId,
                status: 'IN_PROGRESS',
                area: 'workflow/review-output-correction-retry-provenance',
                title: taskSummary,
                profile: 'strict',
                notes: 'Bind retry rejection to the next selection predecessor package and exact next attempt.'
            },
            taskMode: {
                task_id: taskId,
                task_summary: taskSummary
            },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false
        });

        assert.equal(result?.nextGate, 'implementation');
        assert.match(result?.reason || '', /task has implementation intent/u);
    });

    it('routes a backlog implementation task without a whitelisted action before audited no-op', () => {
        const taskId = 'T-1013-2-3-1-2';
        const taskSummary =
            '[security] Isolate current and historical correction artifact-chain integrity validation';
        const result = buildBaselineOnlyPreImplementationRoute({
            repoRoot: process.cwd(),
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId,
                status: 'IN_PROGRESS',
                area: 'workflow/review-output-correction-artifact-integrity',
                title: taskSummary,
                profile: 'strict',
                notes: 'Keep current and historical validators independently reviewable.'
            },
            taskMode: {
                task_id: taskId,
                task_summary: taskSummary
            },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false
        });

        assert.equal(result?.nextGate, 'implementation');
        assert.match(result?.reason || '', /task has implementation intent/u);
    });

    it('does not treat an ordinary decomposed F child as a review follow-up', (context) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-ordinary-f-child-'));
        context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const taskId = 'T-ORDINARY-F1';
        const taskSummary = 'Implement the first ordinary decomposed work package';
        const route = () => buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId,
                status: 'IN_PROGRESS',
                area: 'workflow/decomposition',
                title: taskSummary,
                profile: 'balanced',
                notes: 'Child work package with no review follow-up provenance.'
            },
            taskMode: {
                task_id: taskId,
                task_summary: taskSummary
            },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false
        });

        assert.equal(route()?.nextGate, 'implementation');

        const runtime = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime');
        const reviewsRoot = path.join(runtime, 'reviews');
        fs.mkdirSync(reviewsRoot, { recursive: true });
        const survivingArtifact = path.join(reviewsRoot, 'T-ORDINARY-code-findings-follow-ups.json');
        fs.writeFileSync(survivingArtifact, '{}\n');
        assert.equal(route()?.nextGate, 'follow-up-scope-evidence', 'a surviving publication requires its parent history');
        fs.unlinkSync(survivingArtifact);

        const eventsRoot = path.join(runtime, 'task-events');
        fs.mkdirSync(eventsRoot);
        fs.writeFileSync(path.join(eventsRoot, 'T-ORDINARY.jsonl'), '{invalid\n');
        assert.equal(route()?.nextGate, 'follow-up-scope-evidence', 'an invalid timeline is not absent history');
    });

    it('requires the exact case-sensitive expected-red Notes marker', () => {
        assert.equal(hasTestFirstExpectedRedDeclaration({ notes: 'Test-first: expected-red.' }), true);
        assert.equal(hasTestFirstExpectedRedDeclaration({ notes: 'Prefix; Test-first: expected-red; suffix.' }), true);
        const publish = (notes: string, id: string) => appendParentFollowUpNote(notes, [id], 'reviews/' + id + '.json');
        const notes = publish(publish('Prefix. Test-first: expected-red', 'T-1-F1'), 'T-1-F2');
        assert.equal(hasTestFirstExpectedRedDeclaration({ notes }), true);
        assert.equal(hasTestFirstExpectedRedDeclaration({ notes: publish('No marker', 'T-1-F1') }), false);
        for (const notes of [
            'test-first: expected-red.',
            'TEST-FIRST: EXPECTED-RED.',
            'Test-first : expected-red.',
            'Test-first:  expected-red.',
            'Test-first: expected-red Review follow-up tasks materialized: unrelated prose.',
            'Test-first: expected-red-extra.'
        ]) {
            assert.equal(hasTestFirstExpectedRedDeclaration({ notes }), false, notes);
        }
    });

    it('tells an expected-red task to write only the failing test before any implementation', () => {
        const route = (notes: string, plannedChangedFiles: string[] = []) => buildBaselineOnlyPreImplementationRoute({
            repoRoot: process.cwd(),
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId: TASK_ID,
                status: 'IN_PROGRESS',
                area: 'workflow/test-first',
                title: 'Fix the checkout total rounding',
                profile: 'balanced',
                notes
            },
            taskMode: { task_id: TASK_ID, task_summary: 'Fix the checkout total rounding', planned_changed_files: plannedChangedFiles },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false,
            preflightCommandPath: 'garda-agent-orchestrator/runtime/reviews/T-1-preflight.json',
            rulePackCommandPath: 'garda-agent-orchestrator/runtime/reviews/T-1-rule-pack.json'
        });

        const expectedRed = route('Reproduce first. Test-first: expected-red');
        assert.equal(expectedRed?.nextGate, 'implementation');
        assert.equal(expectedRed?.title, 'Write the failing test first for this expected-red task.');
        assert.match(expectedRed?.reason || '', /Test-first: expected-red: write only the failing test first, with no implementation, then rerun next-step\./u);
        assert.match(expectedRed?.reason || '', /classified as code.*--expect-failure.*--selected-case.*Record RED, and only then implement the fix\./u);
        assert.doesNotMatch(expectedRed?.reason || '', /Implement or create the planned files first|Adapt the method/u);
        assert.deepEqual(expectedRed?.commands, []);

        const ordinary = route('Reproduce first.');
        assert.equal(ordinary?.nextGate, 'implementation');
        assert.equal(ordinary?.title, 'Implement task changes before compile.');
        assert.match(ordinary?.reason || '', /Implement or create the planned files first if still needed, then rerun next-step/u);
        assert.doesNotMatch(ordinary?.reason || '', /expected-red|--expect-failure/u);

        // Planned product files would widen a refreshed preflight, so the planned variant classifies the test alone.
        const planned = ['src/checkout.ts', 'tests/checkout.test.ts'];
        const plannedRed = route('Test-first: expected-red', planned);
        assert.equal(plannedRed?.nextGate, 'materialize-planned-scope');
        assert.equal(plannedRed?.title, 'Write the failing test first for this expected-red task.');
        assert.match(plannedRed?.reason || '', /then classify only that test with the command below, not the other planned files\. .*--expect-failure/u);
        assert.doesNotMatch(plannedRed?.reason || '', /Implement or create the planned files first|Adapt the method|rerun next-step\./u);
        assert.deepEqual(plannedRed?.commands, [{ label: 'Classify only the failing task test',
            command: `node bin/garda.js gate classify-change --task-id "${TASK_ID}" --changed-files "<task-test-source>"`
                + ' --output-path "garda-agent-orchestrator/runtime/reviews/T-1-preflight.json"'
                + ' --rule-pack-path "garda-agent-orchestrator/runtime/reviews/T-1-rule-pack.json" --repo-root "."' }]);

        const plannedOrdinary = route('Reproduce first.', planned);
        assert.equal(plannedOrdinary?.nextGate, 'materialize-planned-scope');
        assert.equal(plannedOrdinary?.title, 'Materialize planned task changes before compile.');
        assert.match(plannedOrdinary?.reason || '', /Adapt the method without approval.*scope expansion.*respect explicit limits/u);
        assert.deepEqual(plannedOrdinary?.commands, []);
    });

    it('expands a confirmed review follow-up at its baseline: project configuration and tests by diagnosis',
        { timeout: 1_800_000 }, async () => {
            const child = 'T-WALK-F1';
            const regression = 'tests/status-regression.test.ts';
            const configFiles = ['tests/.gitconfig', 'tests/status-encoding.test.ts'];
            const base = followUpTaskLowFieldScenario(F_TASK_LOW_FIELD_CASE_IDS[0]);
            let checked = false;
            const scenario: WalkScenario = { ...base, id: 'follow-up-baseline-scope-expansion', inspectResult: undefined,
                act: async (root, gate, steps, run) => {
                    if (gate !== 'materialize-planned-scope' || base.inspectTask?.(steps) !== child) return false;
                    const runtime = path.join(root, 'garda-agent-orchestrator', 'runtime');
                    const preflight = () => createHash('sha256')
                        .update(fs.readFileSync(path.join(runtime, 'reviews', child + '-preflight.json'))).digest('hex');
                    const timeline = () => fs.readFileSync(path.join(runtime, 'task-events', child + '.jsonl'), 'utf8');
                    const restart = (files: string[], ...proof: string[]) => ['restart-coherent-cycle', '--task-id', child,
                        ...files.flatMap(file => ['--planned-changed-file', file]), ...proof, '--repo-root', '.'];
                    const diagnose = (files: string[], sha256 = preflight()) => restart(files, '--allow-plan-drift-reason',
                        JSON.stringify(Object.fromEntries(files.map(file => [file, {
                            preflight: sha256, reason: 'The finding has no regression test', change: 'Add the focused case'
                        }]))));
                    const refuse = async (argv: string[], cue: RegExp) => {
                        const before = timeline();
                        await run(argv, 1);
                        const output = steps.at(-1)?.preparation?.at(-1)?.output ?? '';
                        assert.match(output, cue);
                        assert.equal(timeline(), before, 'a refusal records nothing');
                        return output;
                    };
                    const latestApproval = () => {
                        const entry = timeline().trim().split('\n').map(line => JSON.parse(line))
                            .filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
                        return entry.details.coherent_scope_approval;
                    };

                    // The agent can name project files before the first edit.
                    const reason = steps.at(-1)?.reason ?? '';
                    assert.match(reason, /Edit files already in scope directly.*Only to add files outside the current scope/u);
                    assert.match(reason, /--planned-changed-file "<related path>"/u);
                    assert.doesNotMatch(reason, /--operator-confirmed|--allow-plan-drift-reason/u);
                    await refuse(diagnose(['.git/config', regression]), /Git metadata/u);
                    const existing = 'tests/auth.test.cjs';
                    assert.ok(fs.existsSync(path.join(root, existing)));
                    await run(diagnose([existing]));
                    assert.deepEqual(latestApproval().added_files, [existing]);
                    assert.doesNotMatch(timeline(), /"event_type":"(?:IMPLEMENTATION_STARTED|COMPILE_GATE_[A-Z]+)"/u);
                    const attributes = 'tests/.gitattributes';
                    const ordinary = [regression, 'packages/other/tests/other.test.ts', 'src/config/new-status.ts', attributes];
                    await refuse(diagnose([regression], '0'.repeat(64)), /diagnosis per exact added path/u);

                    await run(diagnose(ordinary));
                    const automatic = latestApproval();
                    assert.deepEqual(automatic.added_files, [...ordinary].sort());
                    assert.match(automatic.agent_scope_expansion.follow_up_publication_sha256, /^[a-f0-9]{64}$/u);
                    assert.equal(automatic.approved_at_utc, undefined);

                    await run(restart(configFiles));
                    assert.deepEqual(latestApproval().added_files, configFiles);
                    assert.equal(latestApproval().approved_at_utc, undefined);

                    // The expanded plan must not hide the source file the finding names.
                    fs.appendFileSync(path.join(root, 'src/app.ts'), '// follow-up fix\n');
                    fs.writeFileSync(path.join(root, configFiles[0]), '[core]\n\tautocrlf = false\n');
                    fs.writeFileSync(path.join(root, attributes), '*.txt text eol=lf\n');
                    for (const file of [...ordinary.filter(file => file !== attributes), existing, configFiles[1]]) {
                        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
                        fs.writeFileSync(path.join(root, file), 'import test from "node:test";\n\ntest("status", () => undefined);\n');
                    }
                    const next = resolveNextStep({ repoRoot: root, taskId: child });
                    // Nothing was compiled for the files that did not exist yet, so an ordinary classification follows.
                    assert.equal(next.next_gate, 'classify-change', next.reason);
                    assert.doesNotMatch(timeline(), /"event_type":"(?:IMPLEMENTATION_STARTED|COMPILE_GATE_[A-Z]+)"/u);
                    const command = splitCommandLine(next.commands[0].command);
                    await run(command.slice(command.indexOf('classify-change')));
                    const refreshed = JSON.parse(fs.readFileSync(path.join(runtime, 'reviews', child + '-preflight.json'), 'utf8'));
                    assert.deepEqual([...refreshed.changed_files].sort(), ['src/app.ts', existing, ...ordinary, ...configFiles].sort());
                    checked = true;
                    return false;
                } };
            const template = await createWalkTemplate(path.resolve('.'));
            try {
                const result = await walkTask(template, scenario);
                assert.equal(checked, true, result.detail);
                // The scenario stops here on purpose; other tests cover the rest of the follow-up.
                assert.equal(result.outcome, 'agent_stuck', result.detail);
            } finally { removeWalkDirectory(template); }
        });

    it('preserves explicit audit-only metadata as a no-op candidate', () => {
        const result = buildBaselineOnlyPreImplementationRoute({
            repoRoot: process.cwd(),
            cliPrefix: 'node bin/garda.js',
            taskEntry: {
                taskId: TASK_ID,
                status: 'IN_PROGRESS',
                area: 'workflow/audit-only',
                title: 'Audit-only: validate current closeout evidence',
                profile: 'strict',
                notes: null
            },
            taskMode: {
                task_id: TASK_ID,
                task_summary: 'Audit-only: validate current closeout evidence'
            },
            preflight: buildBaselineOnlyPreflight(),
            auditedNoOpPassed: false
        });

        assert.equal(result, null);
    });
});
