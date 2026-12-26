import test from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';

// The walk engine observes navigator modules, so it loads before them.
import { createWalkTemplate, fillProviderValues, walkTask, type WalkResult, type WalkScenario } from '../../../../synthetic/engine/navigator-walk';
import { handleSet } from '../../../../../../src/cli/commands/workflow/workflow-command-set';
import { runHumanCommitCommand } from '../../../../../../src/cli/commands/gates';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import { resolveNextStep } from '../../../../../../src/gates/next-step/next-step';
import { buildTaskAuditSummary } from '../../../../../../src/gates/task-audit/task-audit-summary';
import { isLocalControlPlaneCommitPath } from '../../../../../../src/gates/task-audit/task-audit-summary-drift';
import { readNativeChildSourceAcceptance } from '../../../../../../src/gates/task-audit/task-audit-summary-decomposed-parent-proofs';
import { removeWalkDirectory } from '../../../../synthetic/engine/walk-checkpoint';
import { NativeWalkOwner } from '../../../../synthetic/engine/walk-native-owner';
import { interruptPublication } from '../../../../synthetic/engine/walk-publication-interrupt';
import { mutateSweepFile } from '../../../../synthetic/engine/walk-sweep';
import { runGit } from '../../gate-test-helpers';

const TASK = 'T-WALK';
const HANDSHAKE = 'garda-agent-orchestrator/runtime/reviews/T-WALK-handshake.json';
const COMMIT_FLOW = require.resolve('../../../../../../src/cli/commands/gate-flows/completion/completion-flow');
const RESTART_EVIDENCE = require.resolve('../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-restart-evidence');

// Each owner dies between two of its own writes, so one half of the evidence exists and the other does not.
const KILLS: Readonly<Record<string, readonly [string, string]>> = {
    'compile-gate': [require.resolve('../../../../../../src/cli/commands/gate-flows/compile/compile-flow'), 'writeCompileEvidence)(paths.evidencePath'],
    'quality-checklist': [require.resolve('../../../../../../src/cli/commands/gate-flows/quality-checklist/quality-checklist-flow'),
        'appendMandatoryTaskEvent)('],
    'restart-coherent-cycle': [RESTART_EVIDENCE, 'const admittedRestart = '],
    'restart-review-cycle': [RESTART_EVIDENCE, 'const admittedRestart = '],
    'doc-impact-gate': [require.resolve('../../../../../../src/cli/commands/gate-flows/review/doc-impact-flow'), 'appendMandatoryTaskEvent)('],
    'completion-gate': [require.resolve('../../../../../../src/cli/commands/gate-flows/completion/completion-finalization'),
        'emitMandatoryCompletionGateEventAsync)(target']
};

const describe = (result: WalkResult): string => result.outcome + ' ' + result.detail.slice(0, 1200)
    + ' routes=' + result.steps.map(step => step.gate + (step.exitCode ? '(exit ' + step.exitCode + ')' : '')).join(' > ');

async function killAt(root: string, argv: string[], [modulePath, statement]: readonly [string, string]): Promise<string> {
    const owner = new NativeWalkOwner(root, argv, true);
    try { return await interruptPublication(owner, modulePath, statement); }
    catch (error) { throw new Error(String(error) + '\n' + owner.output.slice(-4000), { cause: error }); }
    finally { await owner.killTree(); }
}

/** The commit exists, its acceptance does not. The same command finishes the acceptance without another commit. */
async function killAndRepeatCommit(root: string): Promise<void> {
    const files = buildTaskAuditSummary({ taskId: TASK, repoRoot: root }).final_closeout.implementation_summary.changed_files!
        .filter(file => !isLocalControlPlaneCommitPath(file));
    const head = () => runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
    const argv = ['--task-id', TASK, '-m', 'test: interrupted commit'];
    const before = head();
    runGit(root, ['add', '--', ...files]);
    await killAt(root, ['human-commit', ...argv, '--repo-root', '.'], [COMMIT_FLOW, 'publishedCommit = commit;']);
    const commit = head();
    assert.notEqual(commit, before, 'The interrupted command had already created its commit.');
    assert.throws(() => readNativeChildSourceAcceptance(root, TASK), /missing TASK_SOURCE_COMMIT_ACCEPTED/u);
    assert.equal(await runHumanCommitCommand(argv, { cwd: root }), 0);
    assert.equal(head(), commit);
    assert.equal(readNativeChildSourceAcceptance(root, TASK).commitSha, commit);
}

test('a task reaches DONE and its accepted commit after each owning process was killed once', { timeout: 1_800_000 }, async () => {
    const killed = new Map<string, string>();
    let handshakeLost = false;
    const scenario: WalkScenario = {
        id: 'killed-gate-owners', edits: [{ path: 'src/app.ts', append: '// killed owner\n' }, { path: 'tests/app.test.ts', append: '// killed owner\n' }],
        failures: { code: 1 }, findingDescription: 'The status renderer omits the status prefix from its response.',
        fix: [{ path: 'src/app.ts', replace: { before: 'return "ready";', after: 'return "status: ready";' }, append: '' }],
        // The killed review restart leaves no accepted base for a delta, so the repeated code review reads the whole change.
        expectedReviews: { code: 2, test: 1 }, expectedModes: ['code:FULL', 'code:FULL', 'test:FULL'],
        boundedRetries: Object.keys(KILLS).map(gate => ({ gate, attempts: 1 })),
        disturbanceReason: 'Kill the owning process of each listed gate once, between its evidence writes.',
        // Lost startup evidence is what makes the coherent cycle restart necessary.
        prepare: async (root, steps) => {
            if (!steps.length) handleSet({ targetRoot: root, localCommitEnabled: 'true', json: true,
                operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
            const last = steps.at(-1);
            if (handshakeLost || last?.gate !== 'compile-gate' || last.exitCode !== 0) return;
            mutateSweepFile(root, { kind: 'delete-artifact', artifact: { path: HANDSHAKE, kind: 'report' } });
            handshakeLost = true;
        },
        execute: async (root, step) => {
            const gate = String(step.gate);
            if (!KILLS[gate] || killed.has(gate)) return false;
            // The navigator leaves some values of the command to the agent.
            const filled = (command: string | undefined) => fillProviderValues(command ?? '', 'reviewer');
            const argv = splitCommandLine(filled(step.command!));
            killed.set(gate, await killAt(root, argv.slice(argv.indexOf('gate') + 1), KILLS[gate]));
            // The navigator reads the state the killed owner left. The same step runs now, any other one is a new step.
            const next = resolveNextStep({ repoRoot: root, taskId: TASK });
            if (next.next_gate === gate && filled(next.commands[0]?.command) === filled(step.command!)) return false;
            step.exitCode = 1;
            step.output = 'Native owner interrupted at ' + killed.get(gate) + '. No evidence was edited.';
            return true;
        },
        inspectResult: async (root, result) => { if (result.outcome === 'done') await killAndRepeatCommit(root); }
    };
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        const result = await walkTask(template, scenario);
        assert.equal(result.outcome, 'done', describe(result));
        assert.deepEqual([...killed.keys()].sort(), Object.keys(KILLS).sort(), describe(result));
        // No kill costs an extra review, and the task completes exactly once.
        assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), scenario.expectedModes, describe(result));
        assert.equal(result.events.filter(event => event.type === 'COMPLETION_GATE_PASSED').length, 1, describe(result));
        assert.ok(!result.steps.some(step => step.gate === 'task-reset'), describe(result));
    } finally { removeWalkDirectory(template); }
});
