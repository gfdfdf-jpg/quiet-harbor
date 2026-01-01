import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { splitCommandLine } from '../../../../src/core/command-line';
import { createWalkTemplate, walkTask } from '../../synthetic/engine/navigator-walk';
import { r144FieldCase as policyRecoveryCase } from '../../synthetic/engine/walk-field-r144-scenarios';
import { LEGACY_BROAD_COMMAND, LEGACY_TASK_TARGET } from '../../synthetic/engine/walk-legacy-task-contract';
import { captureWalkOutput } from '../../synthetic/engine/walk-output';
import { formatNextStepCompactText } from '../../../../src/gates/next-step/next-step-command-formatters';

test('required-lane recovery reaches DONE and approved lane adoption keeps passed code and test reviews', async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    try {
        for (const id of ['field-r144-unavailable-required-lane', 'field-r144-lane-enable-keeps-passed-reviews'] as const) {
            const result = await walkTask(template, policyRecoveryCase(id));
            assert.equal(result.outcome, 'done', result.detail);
            assert.equal(result.reviewsByLane.code, 1, 'approved lane adoption keeps the passed code review');
            assert.equal(result.reviewsByLane.test, 1, 'approved lane adoption keeps the passed test review');
            assert.equal(result.reviewsByLane.api, 1, 'the newly enabled required lane runs once');
            const adoption = result.steps.findIndex(step => step.command?.includes('--adopt-changed-review-policy'));
            assert.ok(adoption >= 0, 'the navigator offers the existing policy adoption route');
            assert.equal(result.steps[adoption].exitCode, 0, result.steps[adoption].output);
            assert.ok(result.steps.slice(adoption + 1).some(step => step.exitCode === 0 && step.gate !== 'enter-task-mode'),
                'navigation makes progress after the approved command');
            if (id === 'field-r144-lane-enable-keeps-passed-reviews') {
                for (const lane of ['code', 'test']) assert.ok(result.steps.slice(0, adoption)
                    .some(step => step.gate === 'record-review-result' && step.exitCode === 0
                        && step.command?.includes(`--review-type "${lane}"`)), `${lane} passed before adoption`);
            }
        }
    } finally { fs.rmSync(template, { recursive: true, force: true }); }
});

test('confirmed task profile adoption keeps passed reviews and defers the next MEDIUM finding', async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    const bundle = 'garda-agent-orchestrator';
    const bundlePath = (root: string, file: string) => path.join(root, bundle, file);
    const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
    let profileEdited = false;
    try {
        const result = await walkTask(template, {
            id: 'running-task-profile-adoption', mode: 'strict_sequential',
            edits: [{ path: 'src/app.ts', append: '// Profile adoption fixture.\n' },
                { path: 'tests/app.test.ts', append: '// Keep the passed test review.\n' }],
            selectionTargets: [LEGACY_TASK_TARGET], testSelectionCommand: LEGACY_BROAD_COMMAND,
            requiredLanes: ['api'],
            dependencyGraph: {
                preparation_order: ['code', 'test', 'db', 'security', 'refactor', 'api', 'performance', 'infra', 'dependency'],
                dependencies: { code: [], test: ['code'], db: [], security: [], refactor: [], api: ['code', 'test'],
                    performance: [], infra: [], dependency: [] }
            },
            failures: { api: 1 }, findingSeverity: 'medium',
            expectedReviews: { code: 1, test: 1, api: 1 },
            expectedModes: ['code:FULL', 'test:FULL', 'api:FULL'],
            configure: root => {
                const file = bundlePath(root, 'live/config/profiles.json');
                const profiles = readJson(file);
                const balanced = profiles.built_in_profiles.balanced;
                balanced.review_finding_policy.findings.medium = 'fix_now';
                const deferMedium = structuredClone(balanced);
                deferMedium.depth = 1;
                deferMedium.review_finding_policy.findings.medium = 'create_follow_up';
                profiles.user_profiles['defer-medium'] = deferMedium;
                profiles.user_profiles['alternate-medium'] = deferMedium;
                fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
            },
            prepare: async (root, steps) => {
                const last = steps.at(-1);
                if (profileEdited || last?.gate !== 'record-review-result' || last.exitCode !== 0
                    || !last.command?.includes('--review-type "test"')) return;
                const file = path.join(root, 'TASK.md');
                const before = fs.readFileSync(file, 'utf8');
                const after = before.replace('| balanced |', '| defer-medium |');
                assert.notEqual(after, before);
                fs.writeFileSync(file, after);
                profileEdited = true;
            },
            inspectNavigation: (navigation, steps) => {
                if (!profileEdited || steps.some(step => step.userApproval && step.command?.includes('--adopt-changed-review-policy'))) return;
                assert.equal(navigation.next_gate, 'enter-task-mode', navigation.reason);
                assert.match(navigation.reason, /effective_profile: "balanced" -> "defer-medium"/u);
                assert.doesNotMatch(navigation.reason, /\bdepth: 2 -> 1/u);
                assert.match(navigation.reason, /finding_policy\.active_findings\.medium: "block_until_resolved" -> "create_follow_up"/u);
                assert.match(navigation.reason, /review_finding_policy\.findings\.medium: "fix_now" -> "create_follow_up"/u);
                assert.doesNotMatch(navigation.reason, /\b(?:finding_policy|review_finding_policy): \{|review_finding_policy_diagnostics|critical[=:]/u);
                assert.match(navigation.commands[0].command, /--requested-depth "2"/u);
                assert.match(navigation.commands[0].command, /--adopt-changed-review-policy "[a-f0-9]{64}" --operator-confirmed yes/u);
            },
            execute: async (root, step) => {
                if (!step.command?.includes('--adopt-changed-review-policy')) return false;
                const modePath = bundlePath(root, 'runtime/reviews/T-WALK-task-mode.json');
                const timelinePath = bundlePath(root, 'runtime/task-events/T-WALK.jsonl');
                const modeBefore = fs.readFileSync(modePath);
                const timelineBefore = fs.readFileSync(timelinePath);
                const command = step.command.replace('<ISO-8601 timestamp>', new Date().toISOString());
                const args = splitCommandLine(command);
                const gateArgs = args.slice(args.indexOf('gate') + 1);
                const noConfirmation = gateArgs.indexOf('--operator-confirmed');
                await assert.rejects(() => handleGate(gateArgs.filter((_, i) => i !== noConfirmation && i !== noConfirmation + 1)),
                    /--operator-confirmed requires the exact value "yes"/u);
                const queuePath = path.join(root, 'TASK.md');
                const queue = fs.readFileSync(queuePath, 'utf8');
                fs.writeFileSync(queuePath, queue.replace('| defer-medium |', '| alternate-medium |'));
                try {
                    await assert.rejects(() => handleGate([...gateArgs]), /differs from the one approved[\s\S]*alternate-medium/u);
                } finally {
                    fs.writeFileSync(queuePath, queue);
                }
                assert.deepEqual(fs.readFileSync(modePath), modeBefore);
                assert.deepEqual(fs.readFileSync(timelinePath), timelineBefore);

                const output: string[] = [];
                await captureWalkOutput(output, () => handleGate(gateArgs));
                const mode = readJson(modePath);
                assert.equal(mode.requested_depth, 2);
                assert.equal(mode.effective_depth, 2);
                const snapshot = mode.profile_policy_snapshot;
                assert.equal(snapshot.source.effective_profile, 'defer-medium');
                assert.equal(snapshot.depth, 1);
                assert.equal(snapshot.review_finding_policy.findings.medium, 'create_follow_up');
                step.command = command;
                step.userApproval = true;
                step.exitCode = Number(process.exitCode ?? 0);
                step.output = output.join('\n');
                return true;
            },
            inspectResult: (root, walk) => {
                assert.equal(walk.outcome, 'done', walk.detail);
                const adoption = walk.steps.findIndex(step => step.command?.includes('--adopt-changed-review-policy'));
                assert.ok(adoption > 0);
                for (const lane of ['code', 'test']) {
                    assert.ok(walk.steps.slice(0, adoption).some(step => step.gate === 'record-review-result' && step.exitCode === 0
                        && step.command?.includes(`--review-type "${lane}"`)), `${lane} passed before the switch`);
                    assert.equal(walk.reviewsByLane[lane], 1, `${lane} was reused after the switch`);
                }
                const disposition = readJson(bundlePath(root, 'runtime/reviews/T-WALK-api-findings-disposition.json'));
                assert.ok(disposition.items.some((item: { severity: string; action: string }) =>
                    item.severity === 'medium' && item.action === 'create_follow_up'));
                assert.ok(walk.steps.some(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0));
                assert.match(fs.readFileSync(path.join(root, 'TASK.md'), 'utf8'), /\| T-WALK-F\d* \|/u);
            }
        });
        assert.equal(result.outcome, 'done', result.detail);
    } finally { fs.rmSync(template, { recursive: true, force: true }); }
});

test('a strict-to-balanced TASK.md edit lets a started review finish on strict', async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    let profileEdited = false;
    try {
        const result = await walkTask(template, {
            id: 'unadoptable-running-task-profile-edit', profile: 'strict', mode: 'strict_sequential',
            taskTitle: 'tests/app.test.ts verifies the local change to src/app.ts',
            edits: [{ path: 'src/app.ts', append: '// Keep the running review on strict.\n' }],
            selectionTargets: [LEGACY_TASK_TARGET], testSelectionCommand: LEGACY_BROAD_COMMAND,
            expectedReviews: { code: 1 }, expectedModes: ['code:FULL'],
            configure: root => {
                // Match the walk template's balanced setting so the fixture can reach the review.
                const file = path.join(root, 'garda-agent-orchestrator/live/config/profiles.json');
                const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
                profiles.built_in_profiles.strict.task_decomposition = { enabled: false };
                fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
            },
            prepare: async (root, steps) => {
                const last = steps.at(-1);
                if (profileEdited || last?.gate !== 'record-reviewer-delegation-started' || last.exitCode !== 0) return;
                assert.match(last.command ?? '', /--review-type "code"/u);
                const file = path.join(root, 'TASK.md');
                const before = fs.readFileSync(file, 'utf8');
                const after = before.replace('| strict |', '| balanced |');
                assert.notEqual(after, before);
                fs.writeFileSync(file, after);
                profileEdited = true;
            },
            inspectNavigation: (navigation, steps) => {
                if (!profileEdited || steps.some(step => step.gate === 'record-review-result' && step.exitCode === 0)) return;
                const text = formatNextStepCompactText(navigation);
                assert.match(text, /TASK\.md Profile for T-WALK changed from strict to balanced/u);
                assert.match(text, /cannot be adopted by a running task because [^;]*review_follow_up_policy[^;]*token_economy[^;]* differ/u);
                assert.match(text, /revert the Profile cell in TASK\.md \(the task keeps strict\)/u);
                assert.ok(navigation.commands.every(({ command }) => !command.includes('--adopt-changed-review-policy')));
                if (steps.at(-1)?.gate === 'record-reviewer-delegation-started') {
                    assert.equal(navigation.next_gate, 'complete-reviewer-launch', navigation.reason);
                    assert.match(text, /^Record the returned review: .* advance --reviewer-phase returned /mu);
                }
            },
            inspectResult: (root, walk) => {
                const modePath = path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-task-mode.json');
                assert.equal(JSON.parse(fs.readFileSync(modePath, 'utf8')).profile_policy_snapshot.source.effective_profile, 'strict');
                assert.ok(walk.steps.some(step => step.gate === 'record-review-result' && step.exitCode === 0));
            }
        });
        assert.equal(result.outcome, 'done', result.detail);
        assert.ok(profileEdited, 'the Profile cell was edited after delegation started');
    } finally { fs.rmSync(template, { recursive: true, force: true }); }
});

test('a profile depth change does not stop a task entered with an explicit depth', async () => {
    const template = await createWalkTemplate(path.resolve('.'));
    let depthChanged = false;
    try {
        const result = await walkTask(template, {
            id: 'explicit-depth-profile-depth-change', mode: 'strict_sequential',
            taskTitle: 'tests/app.test.ts verifies the local change to src/app.ts',
            edits: [{ path: 'src/app.ts', append: '// An explicit depth keeps the task running.\n' }],
            selectionTargets: [LEGACY_TASK_TARGET], testSelectionCommand: LEGACY_BROAD_COMMAND,
            expectedReviews: { code: 1 }, expectedModes: ['code:FULL'],
            prepare: async (root, steps) => {
                if (depthChanged || !steps.some(step => step.gate === 'enter-task-mode' && step.exitCode === 0)) return;
                const file = path.join(root, 'garda-agent-orchestrator/live/config/profiles.json');
                const profiles = JSON.parse(fs.readFileSync(file, 'utf8'));
                const balanced = profiles.built_in_profiles.balanced;
                balanced.depth = balanced.depth === 3 ? 2 : 3;
                fs.writeFileSync(file, JSON.stringify(profiles, null, 2));
                depthChanged = true;
            },
            inspectNavigation: navigation => {
                if (!depthChanged) return;
                assert.notEqual(navigation.next_gate, 'enter-task-mode', navigation.reason);
                assert.ok(navigation.commands.every(({ command }) => !command.includes('--adopt-changed-review-policy')));
            },
            inspectResult: (root, walk) => {
                const modePath = path.join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-task-mode.json');
                assert.equal(JSON.parse(fs.readFileSync(modePath, 'utf8')).requested_depth_source, 'explicit');
                // Review preparation and launch ran after the change without a policy refusal.
                for (const gate of ['build-review-context', 'record-reviewer-delegation-started', 'record-review-result']) {
                    assert.ok(walk.steps.some(step => step.gate === gate && step.exitCode === 0), gate);
                }
            }
        });
        assert.equal(result.outcome, 'done', result.detail);
        assert.ok(depthChanged, 'the profile depth changed after task-mode entry');
    } finally { fs.rmSync(template, { recursive: true, force: true }); }
});
