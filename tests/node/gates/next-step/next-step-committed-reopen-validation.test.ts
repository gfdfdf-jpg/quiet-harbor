import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';

import { createWalkTemplate, fillProviderValues, walkTask, WALK_TASK_ID } from '../../synthetic/engine/navigator-walk';
import { splitCommandLine } from '../../../../src/core/command-line';
import { runCompletionGate } from '../../../../src/gates/completion';
import { resolveNextStep } from '../../../../src/gates/next-step';
import { runGit } from '../../cli/commands/gate-test-helpers';
import { removeWalkDirectory } from '../../synthetic/engine/walk-checkpoint';
import { NODE_WALK_FIXTURE } from '../../synthetic/engine/walk-fixture';

test('a committed DONE task requires fresh compile and task tests after an operator reopens it', async t => {
    const { primarySource, primaryTest } = NODE_WALK_FIXTURE;
    const compileCommand = `node --check ${primarySource}`;
    const testCommand = `node --test ${primaryTest}`;
    const fixture = { ...NODE_WALK_FIXTURE, compileCommand, projectTestCommand: testCommand, taskTestCommand: testCommand };
    const template = await createWalkTemplate(path.resolve('.'), fixture);
    t.after(() => removeWalkDirectory(template));

    const taskId = WALK_TASK_ID;
    let reopenStep = -1;
    let checkedMissingCompile = false;
    let checkedMissingTests = false;
    const result = await walkTask(template, {
        id: 'committed-reopen-validation',
        fixture,
        taskTitle: `${primaryTest} verifies the status renderer in ${primarySource}`,
        edits: [
            { path: primarySource, append: 'export const firstChange = true;\n' },
            { path: primaryTest, append: '// Initial task test change.\n' }
        ],
        selectionTargets: [primaryTest],
        requiredLanes: ['code', 'test'],
        fullSuitePlacement: 'after_compile_before_reviews',
        expectedReviews: { code: 2, test: 2 },
        expectedModes: ['code:FULL', 'test:FULL', 'code:FULL', 'test:FULL'],
        prepare: async (repoRoot, steps, run) => {
            const last = steps.at(-1);
            if (reopenStep < 0 && last?.gate === 'completion-gate' && last.exitCode === 0) {
                const done = resolveNextStep({ repoRoot, taskId });
                assert.equal(done.status, 'DONE', done.reason);
                const originalHead = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
                runGit(repoRoot, ['add', '--', primarySource, primaryTest]);
                runGit(repoRoot, ['commit', '-m', 'test: commit the first completed task cycle']);
                const committedHead = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
                assert.notEqual(committedHead, originalHead);
                assert.match(runGit(repoRoot, ['show', `HEAD:${primarySource}`]).stdout, /firstChange/u);

                await run(['task-reset', '--task-id', taskId, '--reopen', '--confirm', '--one-action',
                    '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString(), '--repo-root', '.']);
                const reopened = resolveNextStep({ repoRoot, taskId });
                assert.equal(reopened.next_gate, 'enter-task-mode', reopened.reason);
                assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim(), committedHead);
                // The agent runs the offered entry with the reopened scope here. Dispatched as a walk step, its argv
                // and semantic state (clean tree after the commit, evidence cleared by the reopen) equal the first
                // entry's, and the walk's dispatch guard would report a loop before the gate ran.
                // Without a detected provider the entry names the environment reference the agent's shell expands.
                const entry = splitCommandLine(fillProviderValues(
                    reopened.commands.find(item => item.command.includes(' gate enter-task-mode '))?.command ?? '', 'walk-task-0', []));
                assert.ok(entry.length, reopened.reason);
                await run([...entry.slice(entry.indexOf('gate') + 1), '--planned-changed-file', primarySource]);
                assert.notEqual(resolveNextStep({ repoRoot, taskId }).next_gate, 'enter-task-mode');
                reopenStep = steps.length;
            }
            if (reopenStep >= 0 && last?.gate === 'shell-smoke-preflight' && last.index >= reopenStep && last.exitCode === 0) {
                fs.appendFileSync(path.join(repoRoot, primarySource), 'export const reopenedChange = true;\n');
                assert.equal(runGit(repoRoot, ['diff', 'HEAD', '--name-only', '--', primarySource, primaryTest]).stdout.trim(), primarySource);
            }
        },
        execute: async (repoRoot, step) => {
            if (reopenStep < 0 || step.index < reopenStep) return false;
            if (step.gate === 'compile-gate' || step.gate === 'full-suite-validation') {
                const preflightPath = `garda-agent-orchestrator/runtime/reviews/${taskId}-preflight.json`;
                const premature = runCompletionGate({ repoRoot, taskId, preflightPath });
                assert.equal(premature.outcome, 'FAIL', premature.violations.join('\n'));
                assert.match(premature.violations.join('\n'), /missing full-suite validation lifecycle evidence/u);
                if (step.gate === 'compile-gate') {
                    assert.match(premature.violations.join('\n'), /missing COMPILE_GATE_PASSED/u);
                    checkedMissingCompile = true;
                } else {
                    assert.doesNotMatch(premature.violations.join('\n'), /missing COMPILE_GATE_PASSED/u);
                    assert.ok(splitCommandLine(step.command ?? '').includes('task-test-validation'), step.reason);
                    checkedMissingTests = true;
                }
            }
            return false;
        }
    });

    assert.equal(result.outcome, 'done', result.detail);
    assert.ok(checkedMissingCompile && checkedMissingTests, 'both missing-evidence completion attempts must be exercised');
    const reopenedGates = result.steps.slice(reopenStep)
        .filter(step => step.exitCode === 0)
        .map(step => step.gate);
    let previous = -1;
    for (const gate of ['compile-gate', 'task-test-selection', 'full-suite-validation', 'build-review-context', 'completion-gate']) {
        const index = reopenedGates.indexOf(gate);
        assert.ok(index > previous, `Expected ${gate} in order after reopen. Observed: ${reopenedGates.join(', ')}`);
        previous = index;
    }
});
