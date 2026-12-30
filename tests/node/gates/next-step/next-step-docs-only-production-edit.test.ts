import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { splitCommandLine } from '../../../../src/core/command-line';
import { compareWalk, createWalkTemplate, walkTask, type WalkScenario } from '../../synthetic/engine/navigator-walk';
import { WALK_SCENARIOS } from '../../synthetic/engine/walk-scenarios';

// A code edit during a docs-only task needs a code review. The task gets that review by itself, whatever its profile
// says. Only a project that has the code review switched off refuses the edit, with a command that keeps it out.
const documentOnly = WALK_SCENARIOS.find(entry => entry.id === 'document-only')!;
const codeEdit = (id: string, gate: string, extra: Partial<WalkScenario> = {}): WalkScenario => ({
    ...documentOnly, id, expectedReviews: {}, expectedModes: [], ...extra,
    injection: { seed: 1, baseline: 'document-only', step: -1, checkpoint: {}, gate, disturbances: [{ kind: 'edit-production' }] }
});

test('a code edit in a docs-only task adds one code review, or names the command that keeps it out', { timeout: 900_000, concurrency: false }, async t => {
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        for (const gate of ['handshake-diagnostics', 'completion-gate']) {
            await t.test('edit at ' + gate, async () => {
                const scenario = codeEdit('docs-only-production-edit-' + gate, gate);
                const result = await walkTask(template, scenario);
                assert.equal(result.outcome, 'done', result.detail);
                // Changed code also needs selected task tests, and every task with selected tests has the test review.
                assert.deepEqual(result.reviews.map(review => review.lane + ':' + review.mode), ['code:FULL', 'test:FULL']);
                assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id), []);
            });
        }
        await t.test('edit in a project without the code review', async () => {
            const scenario = codeEdit('docs-only-production-edit-no-code-review', 'handshake-diagnostics', {
                codeReviewSwitchedOff: true,
                setup: root => {
                    const file = path.join(root, 'garda-agent-orchestrator/live/config/review-capabilities.json');
                    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')) as object, code: false }));
                },
                inspectResult: (root, result) => {
                    const refused = result.steps.at(-1)!;
                    const keepOut = /run git (stash push --include-untracked -- "src\/app\.ts") and then next-step\./u.exec(refused.output);
                    assert.ok(keepOut, refused.output);
                    execFileSync('git', splitCommandLine(keepOut[1]), { cwd: root, windowsHide: true });
                    execFileSync(process.execPath, splitCommandLine(refused.command!).slice(1), { cwd: root, windowsHide: true });
                }
            });
            const result = await walkTask(template, scenario);
            assert.equal(result.outcome, 'blocked', result.detail);
            assert.equal(result.steps.filter(step => step.gate === 'classify-change' && step.exitCode).length, 1, 'The refusal is not repeated');
            assert.deepEqual(compareWalk(scenario, result).map(finding => finding.id), []);
        });
    } finally {
        fs.rmSync(template, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});
