import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { runClassifyChangeCommand, runRequiredReviewsCheckCommand } from '../../../../../../src/cli/commands/gates';
import { serializeTaskPlan } from '../../../../../../src/schemas/task-plan';
import { computeReviewReuseCodeScopeFingerprint } from '../../../../../../src/gates/review-reuse/review-reuse';
import { resolveInitialReviewCoverageChangedFiles } from '../../../../../../src/gates/review-context/review-coverage-scope';
import { resolveNextStep } from '../../../../../../src/gates/next-step';
import { projectNextStepJson } from '../../../../../../src/gates/next-step/next-step-recommended-action';
import { SAFE_EXIT_LABEL } from '../../../../../../src/gates/next-step/next-step-progress-invariant';
import { readLaneValidationEntryBlock } from '../../../../../../src/gates/next-step/next-step-startup-entry';
import { splitCommandLine } from '../../../../../../src/core/command-line';
import { readTaskQueueEntries } from '../../../../../../src/core/task-queue-read';
import { runCliWithCapturedOutput, writeReviewFollowUpMaterializationArtifact } from '../../gate-test-helpers';
import { recordFieldDecision } from '../../../../synthetic/engine/walk-routes';
import {
    captureExpectedError,
    createTempRepo,
    getReviewsRoot,
    loadTaskEntryRulePack,
    runEnterTaskMode,
    runHandshakeForTask,
    runShellSmokeForTask,
    seedInitAnswers,
    seedTaskQueue
} from './gates-preflight-fixtures';

function seedBalancedProfileConfig(
    repoRoot: string,
    apiCapability: boolean,
    profileName = 'balanced',
    reviewPolicyOverrides: Record<string, unknown> = {}
): void {
    const configDir = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'review-capabilities.json'), JSON.stringify({
        code: true,
        db: true,
        security: true,
        refactor: true,
        api: apiCapability,
        test: true,
        performance: true,
        infra: true,
        dependency: true
    }, null, 2), 'utf8');
    fs.writeFileSync(path.join(configDir, 'profiles.json'), JSON.stringify({
        version: 1,
        active_profile: profileName,
        built_in_profiles: {
            [profileName]: {
                description: 'Balanced',
                depth: 2,
                review_policy: {
                    code: true,
                    db: 'auto',
                    security: 'auto',
                    refactor: 'auto',
                    api: profileName === 'fast' ? false : 'auto',
                    test: 'auto',
                    performance: 'auto',
                    infra: 'auto',
                    dependency: 'auto',
                    ...reviewPolicyOverrides
                },
                token_economy: {
                    enabled: true,
                    strip_examples: true,
                    strip_code_blocks: true,
                    scoped_diffs: true,
                    compact_reviewer_output: true
                },
                skills: { auto_suggest: true }
            }
        },
        user_profiles: {}
    }, null, 2), 'utf8');
}

function prepareTask(
    repoRoot: string,
    taskId: string,
    notes: string,
    apiCapability: boolean,
    profileName = 'balanced',
    planRequiredReviews: string[] | null = null,
    reviewPolicyOverrides: Record<string, unknown> = {},
    plannedChangedFiles?: string[]
): void {
    seedBalancedProfileConfig(repoRoot, apiCapability, profileName, reviewPolicyOverrides);
    fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'export const suite = true;\n', 'utf8');
    seedTaskQueue(
        repoRoot,
        taskId,
        'TODO',
        profileName,
        notes,
        'Add guarded local UI policy API flow'
    );
    seedInitAnswers(repoRoot);
    let planPath: string | undefined;
    const validationLane = notes.includes('Lane:');
    if (planRequiredReviews || validationLane) {
        planPath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-plan.json`);
        fs.mkdirSync(path.dirname(planPath), { recursive: true });
        fs.writeFileSync(planPath, serializeTaskPlan({
            schema_version: 1,
            task_id: taskId,
            status: 'approved',
            goal: 'Add guarded local profile preview flow',
            scope_files: ['src/app.ts', 'tests/app.test.ts'],
            risk_level: 'medium',
            ...(planRequiredReviews ? { required_reviews: planRequiredReviews } : {}),
            ...(validationLane ? { required_validation_commands: ['node --test tests/app.test.ts'] } : {}),
            steps: [{ id: 'implement', title: 'Implement the flow' }]
        }), 'utf8');
    }
    const entry = runEnterTaskMode({
        repoRoot,
        taskId,
        requestedDepth: 2,
        effectiveDepth: 2,
        taskSummary: 'Add guarded local profile preview flow',
        plannedChangedFiles,
        ...(planPath ? { planPath } : {})
    });
    assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
    assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    if (!plannedChangedFiles) {
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), '\nconsole.log(a);\n');
        fs.appendFileSync(path.join(repoRoot, 'tests', 'app.test.ts'), 'export const addedCase = true;\n');
    }
}

const DOCS_PATH = 'docs/guide.md';

function writeDocsOnlyChange(repoRoot: string): void {
    fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, DOCS_PATH), '# Guide\n\nDescribe the flow.\n', 'utf8');
}

describe('classify-change task required-review metadata', () => {
    for (const hasPreflight of [false, true]) {
        it(`navigator adopts an enabled task-required lane with existing preflight=${hasPreflight}`, async () => {
            const repoRoot = createTempRepo(), taskId = 'T-enable-required-api';
            try {
                prepareTask(repoRoot, taskId, hasPreflight ? 'Required reviews: code, test.'
                    : 'Required reviews: code, api, test.', false);
                if (hasPreflight) {
                    classify(repoRoot, taskId);
                    const taskPath = path.join(repoRoot, 'TASK.md');
                    fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8')
                        .replace('Required reviews: code, test.', 'Required reviews: code, api, test.'));
                }
                const refusal = resolveNextStep({ repoRoot, taskId });
                assert.equal(refusal.next_gate, 'task-metadata-validation');
                assert.match(refusal.reason, /review-capabilities enable/u);
                // The operator decision carries only the read-only reopen preview, never a refused classify-change.
                assert.deepEqual(refusal.commands.map(entry => entry.label), [SAFE_EXIT_LABEL]);
                const skillDir = path.join(repoRoot, 'garda-agent-orchestrator/live/skills/api-review');
                fs.mkdirSync(skillDir, { recursive: true });
                fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '# API review\n');
                const enabled = await runCliWithCapturedOutput(
                    ['review-capabilities', 'enable', 'api', '--target-root', repoRoot, '--json'], { cwd: repoRoot });
                assert.equal(enabled.exitCode, 0, [...enabled.logs, ...enabled.errors].join('\n'));
                const offered = resolveNextStep({ repoRoot, taskId });
                assert.equal(offered.next_gate, 'enter-task-mode', offered.reason);
                assert.equal(offered.commands.length, 1);
                if (!hasPreflight) {
                    // A row returned to TODO with a new lane cannot attach a plan to the old freeform entry.
                    const taskPath = path.join(repoRoot, 'TASK.md');
                    const queue = fs.readFileSync(taskPath, 'utf8');
                    fs.writeFileSync(taskPath, queue.replace(/\|[^|]*IN_PROGRESS[^|]*\|/u, '| TODO |')
                        .replace('Required reviews: code, api, test.', 'Required reviews: code, api, test. Lane: package.'));
                    const blocked = resolveNextStep({ repoRoot, taskId });
                    assert.equal(blocked.next_gate, 'task-plan-integrity', blocked.reason);
                    assert.match(blocked.commands[0].command, /task-reset .*--dry-run/u);
                    recordFieldDecision(blocked);
                    fs.writeFileSync(taskPath, queue);
                }
                // Re-entry asks for the current provider when none is detected; the agent fills its own.
                const command = offered.commands[0].command.replace('--provider "<provider>"', '--provider "Codex"');
                assert.match(command, /--adopt-changed-review-policy "[a-f0-9]{64}"/u);
                assert.match(command, /--operator-confirmed-at-utc "<ISO-8601 timestamp>"/u);
                const unapproved = await runCliWithCapturedOutput(splitCommandLine(command
                    .replace('--operator-confirmed yes', '--operator-confirmed no')
                    .replace('<ISO-8601 timestamp>', new Date().toISOString())).slice(2), { cwd: repoRoot });
                assert.notEqual(unapproved.exitCode, 0, 'the policy still needs fresh operator approval');
                const adopted = await runCliWithCapturedOutput(splitCommandLine(command
                    .replace('<ISO-8601 timestamp>', new Date().toISOString())).slice(2), { cwd: repoRoot });
                assert.equal(adopted.exitCode, 0, [...adopted.logs, ...adopted.errors].join('\n'));
                const next = resolveNextStep({ repoRoot, taskId });
                assert.notEqual(next.next_gate, 'enter-task-mode', next.reason);
                assert.notEqual(next.next_gate, 'task-metadata-validation', next.reason);
                const progress = await runCliWithCapturedOutput(splitCommandLine(next.commands[0].command).slice(2), { cwd: repoRoot });
                assert.equal(progress.exitCode, 0, [...progress.logs, ...progress.errors].join('\n'));
            } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
        });
    }

    it('navigator progresses when the operator changes the unavailable task requirement', async () => {
        const repoRoot = createTempRepo(), taskId = 'T-change-required-api';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, test.', false);
            classify(repoRoot, taskId);
            const taskPath = path.join(repoRoot, 'TASK.md');
            const original = fs.readFileSync(taskPath, 'utf8');
            fs.writeFileSync(taskPath, original.replace('Required reviews: code, test.', 'Required reviews: code, api, test.'));
            const refusal = resolveNextStep({ repoRoot, taskId });
            assert.match(refusal.reason, /operator.*change.*task's required reviews/u);
            // The operator decision carries only the read-only reopen preview, never a refused classify-change.
            assert.deepEqual(refusal.commands.map(entry => entry.label), [SAFE_EXIT_LABEL]);
            fs.writeFileSync(taskPath, original);
            const next = resolveNextStep({ repoRoot, taskId });
            assert.notEqual(next.next_gate, 'task-metadata-validation', next.reason);
            const progress = await runCliWithCapturedOutput(splitCommandLine(next.commands[0].command).slice(2), { cwd: repoRoot });
            assert.equal(progress.exitCode, 0, [...progress.logs, ...progress.errors].join('\n'));
            assert.notEqual(resolveNextStep({ repoRoot, taskId }).next_gate, 'task-metadata-validation');
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    for (const previouslySelected of [false, true]) {
        it(`navigator refuses an unavailable required lane with retained preflight selection=${previouslySelected}`, () => {
            const repoRoot = createTempRepo(), taskId = 'T-navigate-api-disabled';
            try {
                prepareTask(repoRoot, taskId, previouslySelected
                    ? 'Reviews: api; Required reviews: code, test.' : 'Required reviews: code, test.', true);
                const preflight = classify(repoRoot, taskId);
                assert.equal(preflight.required_reviews.api, previouslySelected);
                seedBalancedProfileConfig(repoRoot, false);
                const taskPath = path.join(repoRoot, 'TASK.md');
                if (!previouslySelected) fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8')
                    .replace('Required reviews: code, test.', 'Reviews: api; Required reviews: code, test.'));
                const preflightPath = path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`);
                const retained = fs.readFileSync(preflightPath, 'utf8');
                const notes = fs.readFileSync(taskPath, 'utf8');
                for (let call = 0; call < 2; call++) {
                    const result = resolveNextStep({ repoRoot, taskId });
                    assert.equal(result.status, 'WAITING_FOR_OPERATOR');
                    assert.equal(result.next_gate, 'task-metadata-validation');
                    assert.match(result.title, /unavailable required review capability/u);
                    assert.match(result.reason, /review lane 'api' is unavailable/u);
                    assert.match(result.reason, /review-capabilities enable/u);
                    assert.match(result.reason, /operator.*change.*task's required reviews/u);
                    assert.deepEqual(result.commands.map(entry => entry.label), [SAFE_EXIT_LABEL], 'do not offer a classify-change that must fail');
                }
                assert.equal(fs.readFileSync(preflightPath, 'utf8'), retained);
                assert.equal(fs.readFileSync(taskPath, 'utf8'), notes);
            } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
        });
    }

    it('adds specialist reviews from task Notes with reasons without duplicating automatic reviews', () => {
        const repoRoot = createTempRepo(), taskId = 'T-specialist';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: api (response schema), security (session expiry). '
                + 'Required reviews: security (cookie lifetime).', true);
            const payload = classify(repoRoot, taskId);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['api', 'security']);
            assert.deepEqual(payload.budget_forecast.required_reviews.sort(), ['api', 'code', 'security', 'test']);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('navigator refreshes omitted task review lanes and progresses on the next call', async () => {
        const repoRoot = createTempRepo(), taskId = 'T-navigate-api';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, test.', true);
            classify(repoRoot, taskId);
            const taskPath = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('Required reviews: code, test.',
                'Reviews: api; Required reviews: code, test.'));
            const first = resolveNextStep({ repoRoot, taskId });
            assert.equal(first.next_gate, 'classify-change');
            assert.equal(first.commands.length, 1);
            assert.match(first.commands[0].command, /gate classify-change/u);
            const recovery = await runCliWithCapturedOutput(splitCommandLine(first.commands[0].command).slice(2), { cwd: repoRoot });
            assert.equal(recovery.exitCode, 0, [...recovery.logs, ...recovery.errors].join('\n'));
            const refreshed = JSON.parse(fs.readFileSync(path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`), 'utf8'));
            assert.equal(refreshed.required_reviews.api, true);
            const second = resolveNextStep({ repoRoot, taskId });
            assert.notEqual(second.next_gate, 'task-metadata-validation', second.reason);
            assert.ok(second.review.required_reviews.includes('api'));
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('native required-reviews gate refuses an old preflight that omitted a current legacy requirement', { concurrency: false }, () => {
        const repoRoot = createTempRepo(), taskId = 'T-old-preflight-api';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, test.', true);
            const payload = classify(repoRoot, taskId);
            assert.notEqual(payload.required_reviews.api, true);
            const taskPath = path.join(repoRoot, 'TASK.md');
            fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8').replace('Required reviews: code, test.',
                'Reviews: api; Required reviews: code, test.'));
            const error = captureExpectedError(() => runRequiredReviewsCheckCommand({ repoRoot, taskId,
                preflightPath: path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`), emitMetrics: false }));
            assert.match(error.message, /preflight omits currently declared required reviews: api/u);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('requires explicit lane commands before entry, without starting or changing the task', async () => {
        const repoRoot = createTempRepo(), taskId = 'T-lane';
        try {
            seedBalancedProfileConfig(repoRoot, true);
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced', 'Reviews: code; Lane: package:integration.');
            seedInitAnswers(repoRoot);
            const enter = () => runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Check the package' });
            const queue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
            const missing = enter();
            assert.notEqual(missing.exitCode, 0);
            assert.match(missing.outputLines.join('\n'), /required_validation_commands/u);
            const assertEntryNotOffered = () => {
                const next = resolveNextStep({ repoRoot, taskId });
                assert.equal(next.next_gate, 'task-plan-integrity', next.reason);
                assert.match(next.reason, /required_validation_commands/u);
                assert.ok(!next.commands.some(entry => /enter-task-mode/u.test(entry.command)), next.reason);
                assert.deepEqual(next.commands.map(entry => entry.command.replace(/^.*?garda(?:\.js)? /u, '')),
                    [`task plan save "${taskId}" --input "<approved-plan.json>" --repo-root "."`]);
                assert.equal(projectNextStepJson(next).recommended_action, undefined, 'the refused start is never the stated action');
                return next;
            };
            recordFieldDecision(assertEntryNotOffered());
            const planPath = path.join(getReviewsRoot(repoRoot), `${taskId}-task-plan.json`);
            fs.mkdirSync(path.dirname(planPath), { recursive: true });
            const plan = { schema_version: 1, task_id: taskId, status: 'approved', goal: 'Check the package',
                scope_files: ['src/app.ts'], risk_level: 'low', steps: [{ id: 'check', title: 'Check package' }],
                validation_strategy: { approach: 'Run checks', commands: ['node check.cjs'] } };
            fs.writeFileSync(planPath, JSON.stringify(plan));
            const advisory = enter();
            assert.notEqual(advisory.exitCode, 0);
            assert.match(advisory.outputLines.join('\n'), /required_validation_commands/u);
            assertEntryNotOffered();
            fs.writeFileSync(planPath, '{');
            assertEntryNotOffered();
            assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), queue);
            fs.writeFileSync(path.join(repoRoot, 'approved-plan.json'), JSON.stringify({ ...plan, acceptance_criteria: ['Works'],
                verification_expectations: ['The check passes'], out_of_scope: ['Other files'],
                required_validation_commands: ['node check.cjs'] }));
            const save = splitCommandLine(resolveNextStep({ repoRoot, taskId }).commands[0].command
                .replace('<approved-plan.json>', 'approved-plan.json'));
            const saved = await runCliWithCapturedOutput(save.slice(save.indexOf('task')), { cwd: repoRoot });
            assert.equal(saved.exitCode, 0, [...saved.logs, ...saved.errors].join('\n'));
            const offered = resolveNextStep({ repoRoot, taskId });
            assert.equal(offered.next_gate, 'enter-task-mode', offered.reason);
            const ready = enter();
            assert.equal(ready.exitCode, 0, ready.outputLines.join('\n'));
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    const readLaneBlock = (repoRoot: string, taskId: string, flags = '') => readLaneValidationEntryBlock(repoRoot, taskId,
        readTaskQueueEntries(repoRoot).get(taskId) ?? null,
        [{ label: 'Enter task mode', command: `garda gate enter-task-mode --task-id "${taskId}"${flags} --repo-root "."` }]);

    it('checks the explicit plan that the offered lane entry would attach', () => {
        const repoRoot = createTempRepo(), taskId = 'T-lane-plan-path';
        try {
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced', 'Reviews: code; Lane: package.');
            const planPath = path.join(repoRoot, 'docs', "owner's plan.json");
            fs.mkdirSync(path.dirname(planPath), { recursive: true });
            const plan = { schema_version: 1, task_id: taskId, status: 'approved', goal: 'Check the package',
                scope_files: ['src/app.ts'], risk_level: 'low', steps: [{ id: 'check', title: 'Check package' }] };
            const flags = [` --plan-path '${planPath.replace(/'/gu, "''")}'`, ` --plan-path "${planPath.replace(/\\/gu, '\\\\')}"`];
            fs.writeFileSync(planPath, JSON.stringify(plan));
            for (const flag of flags) assert.equal(readLaneBlock(repoRoot, taskId, flag)?.nextGate, 'task-plan-integrity');
            fs.writeFileSync(planPath, JSON.stringify({ ...plan, required_validation_commands: ['node check.cjs'] }));
            for (const flag of flags) assert.equal(readLaneBlock(repoRoot, taskId, flag), null);
            assert.equal(readLaneBlock(repoRoot, taskId, ' --task-summary "example --plan-path \'missing.json\'"' + flags[0]), null);
            assert.equal(readLaneBlock(repoRoot, taskId)?.nextGate, 'task-plan-integrity');
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('offers the entry with an explicit plan when earlier history no longer allows saving one', () => {
        const repoRoot = createTempRepo(), taskId = 'T-lane-reset';
        try {
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced', 'Reviews: code; Lane: package.');
            const timeline = path.join(path.dirname(getReviewsRoot(repoRoot)), 'task-events', `${taskId}.jsonl`);
            fs.mkdirSync(path.dirname(timeline), { recursive: true });
            fs.writeFileSync(timeline, '');
            assert.deepEqual(readLaneBlock(repoRoot, taskId)?.commands.map(entry => entry.command),
                [`garda gate enter-task-mode --task-id "${taskId}" --plan-path "<approved-plan.json>" --repo-root "."`]);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('keeps a running freeform task when its row gains a lane', () => {
        const repoRoot = createTempRepo(), taskId = 'T-lane-running';
        try {
            prepareTask(repoRoot, taskId, 'Scope: local edit.', true);
            const taskPath = path.join(repoRoot, 'TASK.md');
            const queue = fs.readFileSync(taskPath, 'utf8').replace('Scope: local edit.', 'Scope: local edit. Lane: package.');
            assert.match(queue, /IN_PROGRESS[^|]*\|.*Lane: package\./u);
            fs.writeFileSync(taskPath, queue);
            assert.equal(readLaneBlock(repoRoot, taskId), null);
            fs.writeFileSync(taskPath, queue.replace(/\|[^|]*IN_PROGRESS[^|]*\|/u, '| TODO |'));
            assert.equal(readLaneBlock(repoRoot, taskId)?.nextGate, 'task-plan-integrity');
            assert.match(readLaneBlock(repoRoot, taskId)?.commands[0]?.command ?? '', /task-reset .*--dry-run/u);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('keeps legacy API requirements when a narrower canonical declaration is added', { concurrency: false }, () => {
        const repoRoot = createTempRepo(), taskId = 'T-legacy-api';
        try {
            prepareTask(repoRoot, taskId,
                'Depends on: T-previous; Reviews: security, api; Lane: B:application. Required reviews: code, security, test.', true, 'fast');
            const payload = classify(repoRoot, taskId);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['security', 'api', 'code', 'test']);
            assert.equal(payload.required_reviews.api, true);
            assert.ok(payload.budget_forecast.required_reviews.includes('api'));
            assert.equal(payload.effective_review_snapshot.lanes.find((lane: Record<string, unknown>) => lane.id === 'api').selection, 'required');
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('refuses an unavailable lane from legacy review notes beside a canonical declaration without publishing a preflight', { concurrency: false }, () => {
        const repoRoot = createTempRepo(), taskId = 'T-legacy-api-disabled';
        try {
            prepareTask(repoRoot, taskId,
                'Depends on: T-previous; Reviews: security, api; Lane: B:application. Required reviews: code, security, test.', false);
            const error = captureExpectedError(() => classify(repoRoot, taskId));
            assert.match(error.message, /review-capabilities.api is not enabled/u);
            assert.match(error.message, /Do not remove or narrow/u);
            assert.equal(fs.existsSync(path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`)), false);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('keeps an explicit API lane even when fast profile defaults disable it', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-required-api-fast';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, api, test.', true, 'fast');
            const result = runClassifyChangeCommand({
                repoRoot,
                taskId,
                taskIntent: 'Change local diagnostics',
                changedFiles: ['src/app.ts', 'tests/app.test.ts'],
                outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`),
                emitMetrics: false
            });
            const payload = JSON.parse(result.outputText) as Record<string, any>;
            assert.equal(payload.required_reviews.api, true);
            const apiLane = payload.effective_review_snapshot.lanes.find((lane: Record<string, unknown>) => lane.id === 'api');
            assert.equal(apiLane.profile.state, 'disabled');
            assert.equal(apiLane.selection, 'required');
            assert.ok(payload.effective_review_snapshot.review_dependency_graph.nodes.includes('api'));
            assert.ok(payload.budget_forecast.required_reviews.includes('api'));
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('keeps explicit available lanes under balanced profile policy', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-979-33-3-shaped';
        try {
            prepareTask(
                repoRoot,
                taskId,
                'Scope: local UI action flow. Required reviews: code, api, test. Parent guard preserved.',
                true
            );

            const result = runClassifyChangeCommand({
                repoRoot,
                taskId,
                taskIntent: 'Add guarded local profile preview flow',
                changedFiles: ['src/app.ts', 'tests/app.test.ts'],
                outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`),
                emitMetrics: false
            });
            const payload = JSON.parse(result.outputText) as Record<string, any>;

            assert.equal(payload.triggers.api_intent, false);
            assert.deepEqual(payload.task_required_review_declaration, {
                source: 'task_queue_notes',
                declared_reviews: ['code', 'api', 'test'],
                applied_reviews: ['code', 'api', 'test']
            });
            assert.equal(payload.required_reviews.code, true);
            assert.equal(payload.required_reviews.api, true);
            assert.equal(payload.required_reviews.test, true);
            assert.equal(
                payload.profile_guardrails.decisions.find(
                    (decision: Record<string, unknown>) => decision.review_type === 'api'
                )?.decision,
                'preflight_required'
            );
            assert.deepEqual(payload.budget_forecast.required_reviews.sort(), ['api', 'code', 'test']);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('fails preflight with the unavailable lane reason instead of dropping it', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-required-api-unavailable';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, api, test.', false);

            const error = captureExpectedError(() => runClassifyChangeCommand({
                repoRoot,
                taskId,
                taskIntent: 'Add guarded local profile preview flow',
                changedFiles: ['src/app.ts', 'tests/app.test.ts'],
                outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`),
                emitMetrics: false
            }));

            assert.match(
                error.message,
                /Task 'T-required-api-unavailable' required-review declaration cannot be honored: review lane 'api' is unavailable because review-capabilities\.api is not enabled\./
            );
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
    function classify(repoRoot: string, taskId: string, changedFiles = ['src/app.ts', 'tests/app.test.ts']): Record<string, any> {
        return JSON.parse(runClassifyChangeCommand({
            repoRoot,
            taskId,
            taskIntent: 'Add guarded local profile preview flow',
            changedFiles,
            outputPath: path.join(getReviewsRoot(repoRoot), `${taskId}-preflight.json`),
            emitMetrics: false
        }).outputText) as Record<string, any>;
    }

    it('selects specialists from the follow-up diff and its own Notes without inheriting parent reviews', () => {
        const repoRoot = createTempRepo(), parentTaskId = 'T-901', taskId = parentTaskId + '-F1';
        try {
            fs.writeFileSync(path.join(repoRoot, '.gitignore'), '/TASK.md\n');
            seedBalancedProfileConfig(repoRoot, true, 'balanced', { refactor: true });
            const artifactRelativePath = 'garda-agent-orchestrator/runtime/reviews/T-901-review-follow-up-tasks.json';
            const groupFingerprint = 'd'.repeat(64);
            const binding = writeReviewFollowUpMaterializationArtifact(repoRoot, {
                parentTaskId, taskId, artifactRelativePath, groupFingerprint, itemFingerprint: 'e'.repeat(64)
            });
            const notes = 'Child of `T-901`. review_follow_up_group_fingerprint=' + groupFingerprint + '. ' + binding;
            seedTaskQueue(repoRoot, taskId, 'TODO', 'balanced', notes, 'Adjust the displayed amount');
            const queue = path.join(repoRoot, 'TASK.md');
            fs.appendFileSync(queue, '\n| T-901 | DONE | P2 | app | Parent | team | 2026-01-01 | balanced | Required reviews: infra. '
                + 'Review follow-up tasks materialized: `T-901-F1`; artifact `' + artifactRelativePath + '`. |\n');
            seedInitAnswers(repoRoot);
            const entry = runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Adjust the displayed amount' });
            assert.equal(entry.exitCode, 0, entry.outputLines.join('\n'));
            assert.equal(loadTaskEntryRulePack(repoRoot, taskId).exitCode, 0);
            runHandshakeForTask(repoRoot, taskId);
            runShellSmokeForTask(repoRoot, taskId);
            fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '\nexport const amount = 2;\n');
            fs.mkdirSync(path.join(repoRoot, 'tests'), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, 'tests/app.test.ts'), 'export const originalCase = true;\n');
            fs.mkdirSync(path.join(repoRoot, 'src/db/migrations'), { recursive: true });
            const migration = 'src/db/migrations/001_init.sql';
            fs.writeFileSync(path.join(repoRoot, migration), 'create table totals (amount int);\n');
            const files = ['src/app.ts', 'tests/app.test.ts', migration];
            const before = classify(repoRoot, taskId, files);
            assert.equal(before.triggers.db, true);
            assert.deepEqual(before.effective_review_snapshot.required_review_ids, ['code', 'test']);
            const hint = resolveNextStep({ repoRoot, taskId });
            assert.match(hint.reason, /Selected reviews: .*follow-up independently.*task diff.*TASK\.md Notes.*Required reviews:/u);
            assert.match(hint.reason, /Optional suggestions: .*\bdb\b/u);
            const declaration = 'Required reviews: security (input boundary), performance (bounded work).';
            fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace(notes, notes + ' ' + declaration));
            const refresh = resolveNextStep({ repoRoot, taskId });
            assert.equal(refresh.next_gate, 'classify-change', refresh.reason);
            const after = classify(repoRoot, taskId, files);
            assert.deepEqual(after.task_required_review_declaration.applied_reviews, ['security', 'performance']);
            assert.deepEqual([...after.effective_review_snapshot.required_review_ids].sort(),
                ['code', 'performance', 'security', 'test']);
            assert.deepEqual(after.required_reviews, after.effective_review_snapshot.required_reviews);
            const next = resolveNextStep({ repoRoot, taskId });
            assert.deepEqual([...next.review.required_reviews].sort(), ['code', 'performance', 'security', 'test']);
            assert.notEqual(next.next_gate, 'classify-change', next.reason);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('skips routine reviews under free but keeps declared lanes', { concurrency: false }, () => {
        for (const declared of [false, true]) {
            const repoRoot = createTempRepo();
            const taskId = 'T-free';
            try {
                prepareTask(repoRoot, taskId, declared ? 'Required reviews: api.' : 'Scope: local edit.',
                    true, 'free', null, { code: 'auto' });
                const payload = classify(repoRoot, taskId, ['src/app.ts']);
                if (declared) assert.equal(payload.required_reviews.api, true);
                else assert.deepEqual(Object.keys(payload.required_reviews).filter(lane => payload.required_reviews[lane]), []);
            } finally {
                fs.rmSync(repoRoot, { recursive: true, force: true });
            }
        }
    });

    it('refuses entry under free when the follow-up scope cannot be authenticated', () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-parent-F1';
        try {
            const parent = 'T-parent';
            seedBalancedProfileConfig(repoRoot, true, 'free', { code: 'auto' });
            seedTaskQueue(repoRoot, taskId, 'TODO', 'free',
                'Child of `T-parent`. review_follow_up_fingerprint=' + 'a'.repeat(64) + '.', 'Correct the status');
            fs.appendFileSync(path.join(repoRoot, 'TASK.md'),
                `\n| ${parent} | DONE | P2 | app | Parent | team | 2026-01-01 | balanced | `
                + `Review follow-up tasks materialized: \`${taskId}\`; artifact \`reviews/parent.json\`. |\n`);
            seedInitAnswers(repoRoot);
            const entry = runEnterTaskMode({ repoRoot, taskId, taskSummary: 'Correct the status' });
            assert.notEqual(entry.exitCode, 0);
            assert.match(entry.outputLines.join('\n'), /Restore the original authenticated grouped follow-up publication/u);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('applies review lanes declared in the approved attached task plan', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-plan-required-api';
        try {
            prepareTask(repoRoot, taskId, 'Scope: local UI action flow.', true, 'balanced', ['code', 'api', 'test']);
            const payload = classify(repoRoot, taskId);
            assert.equal(payload.triggers.api_intent, false);
            assert.deepEqual(payload.task_required_review_declaration, {
                source: 'task_plan',
                declared_reviews: ['code', 'api', 'test'],
                applied_reviews: ['code', 'api', 'test']
            });
            assert.equal(payload.required_reviews.api, true);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('combines Notes and plan declarations', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-plan-and-notes-required';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, test.', true, 'balanced', ['api']);
            const payload = classify(repoRoot, taskId);
            assert.equal(payload.task_required_review_declaration.source, 'task_queue_notes_and_task_plan');
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['code', 'test', 'api']);
            for (const lane of ['code', 'test', 'api']) assert.equal(payload.required_reviews[lane], true, lane);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('honors a specialist requested for documentation in an independent sentence', () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-doc-declared';
        try {
            prepareTask(repoRoot, taskId, 'Review the guide. Required reviews: security (operator guidance).', true);
            writeDocsOnlyChange(repoRoot);
            const payload = classify(repoRoot, taskId, [DOCS_PATH]);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['security']);
            assert.equal(payload.effective_review_snapshot.required_reviews.security, true);
            assert.equal(payload.required_reviews.code, false);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    for (const profile of ['balanced', 'free']) {
        it('keeps balanced churn advisory through profile selection under ' + profile, () => {
            const repoRoot = createTempRepo(), taskId = 'T-churn-' + profile;
            const files = ['a', 'b', 'c'].map(name => 'src/' + name + '.ts');
            const writeFiles = (value: number) => {
                for (const file of files) fs.writeFileSync(path.join(repoRoot, file),
                    Array.from({ length: 16 }, (_, i) => 'const n' + i + ' = ' + value + ';\n').join(''));
            };
            try {
                writeFiles(1);
                prepareTask(repoRoot, taskId, 'Update constants.', true, profile, null, { code: 'auto' }, files);
                writeFiles(2);
                const result = classify(repoRoot, taskId, files);
                assert.equal(result.triggers.refactor_heuristic, true);
                assert.equal(result.required_reviews.refactor, false);
                assert.ok(result.triggers.review_suggestions.some((hint: { lane: string }) => hint.lane === 'refactor'));
            } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
        });
    }

    for (const profile of ['balanced', 'fast', 'free']) {
        it('offers a document hint and accepts the executor choice under ' + profile, () => {
            const repoRoot = createTempRepo();
            const taskId = 'T-doc-' + profile;
            try {
                fs.writeFileSync(path.join(repoRoot, '.gitignore'), '/TASK.md\n');
                prepareTask(repoRoot, taskId, 'Review the guide.', true, profile, null, {}, [DOCS_PATH]);
                writeDocsOnlyChange(repoRoot);
                fs.appendFileSync(path.join(repoRoot, DOCS_PATH), 'Describe the API endpoint.\n');
                const before = classify(repoRoot, taskId, [DOCS_PATH]);
                assert.equal(before.required_reviews.api, false);
                assert.ok(before.triggers.review_suggestions.some((hint: { lane: string }) => hint.lane === 'api'));
                const choice = resolveNextStep({ repoRoot, taskId });
                assert.match(choice.reason, /Optional suggestions: .*api.*guide\.md/u, choice.next_gate + ': ' + choice.reason);
                const taskPath = path.join(repoRoot, 'TASK.md');
                fs.writeFileSync(taskPath, fs.readFileSync(taskPath, 'utf8')
                    .replace('Review the guide.', 'Review the guide. Required reviews: api (public contract).'));
                const after = classify(repoRoot, taskId, [DOCS_PATH]);
                assert.equal(after.required_reviews.api, true);
                assert.equal(after.effective_review_snapshot.required_reviews.api, true);
            } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
        });
    }

    it('binds mixed documents only to the explicitly selected specialist', () => {
        const repoRoot = createTempRepo();
        try {
            const taskId = 'T-doc-content';
            prepareTask(repoRoot, taskId, 'Required reviews: api (public contract).', true);
            writeDocsOnlyChange(repoRoot);
            const preflight = classify(repoRoot, taskId, ['src/app.ts', DOCS_PATH]);
            const scope = (reviewType: string) => computeReviewReuseCodeScopeFingerprint(reviewType, preflight, repoRoot);
            const files = (reviewType: string) => resolveInitialReviewCoverageChangedFiles({ repoRoot, preflight, reviewType });
            assert.deepEqual(files('api'), [DOCS_PATH, 'src/app.ts']);
            assert.deepEqual(files('code'), ['src/app.ts']);
            const api = scope('api'), code = scope('code');
            fs.appendFileSync(path.join(repoRoot, DOCS_PATH), 'Changed public behavior.\n');
            assert.notEqual(scope('api').code_scope_sha256, api.code_scope_sha256);
            assert.equal(scope('code').code_scope_sha256, code.code_scope_sha256);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    it('records an empty test lane declared only in the approved task plan', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-plan-empty-test';
        try {
            prepareTask(repoRoot, taskId, 'Scope: local UI action flow.', true, 'balanced', ['code', 'test']);
            writeDocsOnlyChange(repoRoot);
            const payload = classify(repoRoot, taskId, [DOCS_PATH]);
            assert.deepEqual(payload.changed_files, [DOCS_PATH]);
            assert.deepEqual(payload.task_required_review_declaration, {
                source: 'task_plan',
                declared_reviews: ['code', 'test'],
                applied_reviews: ['code'],
                skipped_empty_scope_reviews: ['test']
            });
            assert.equal(payload.required_reviews.code, true);
            assert.equal(payload.required_reviews.test, false);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('requires a declared test lane when only source files change because tests can live inside them', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-plan-source-test';
        try {
            prepareTask(repoRoot, taskId, 'Scope: local UI action flow.', true, 'balanced', ['code', 'test']);
            const payload = classify(repoRoot, taskId, ['src/app.ts']);
            assert.deepEqual(payload.changed_files, ['src/app.ts']);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['code', 'test']);
            assert.equal(payload.task_required_review_declaration.skipped_empty_scope_reviews, undefined);
            assert.equal(payload.required_reviews.test, true);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('keeps the code safety floor when a declared code lane has no code-scope files', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-declared-code-benchmark';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code.', true);
            fs.mkdirSync(path.join(repoRoot, 'benchmarks'), { recursive: true });
            fs.writeFileSync(path.join(repoRoot, 'benchmarks', 'load.ts'), 'export const load = 1;\n', 'utf8');
            const payload = classify(repoRoot, taskId, ['benchmarks/load.ts']);
            assert.deepEqual(payload.changed_files, ['benchmarks/load.ts']);
            assert.equal(payload.required_reviews.code, true);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['code']);
            assert.equal(payload.task_required_review_declaration.skipped_empty_scope_reviews, undefined);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('keeps the profile-required test lane when the row declares code and test without test files', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-profile-test-source';
        try {
            prepareTask(repoRoot, taskId, 'Required reviews: code, test.', true, 'balanced', null, { test: true });
            const payload = classify(repoRoot, taskId, ['src/app.ts']);
            assert.deepEqual(payload.changed_files, ['src/app.ts']);
            assert.equal(payload.required_reviews.test, true);
            assert.deepEqual(payload.task_required_review_declaration.applied_reviews, ['code', 'test']);
            assert.equal(payload.task_required_review_declaration.skipped_empty_scope_reviews, undefined);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('fails preflight when the plan declares an unavailable lane', { concurrency: false }, () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-plan-required-api-unavailable';
        try {
            prepareTask(repoRoot, taskId, 'Scope: local UI action flow.', false, 'balanced', ['code', 'api']);
            const error = captureExpectedError(() => classify(repoRoot, taskId));
            assert.match(error.message, /review lane 'api' is unavailable because review-capabilities.api is not enabled./);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});

