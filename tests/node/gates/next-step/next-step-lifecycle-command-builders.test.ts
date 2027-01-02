import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceSnapshotRequest } from '../../../../src/gates/workspace/workspace-snapshot-cache';

import {
    buildClassifyChangeInvocation,
    buildOrchestratorWorkRestartCommand,
    buildEnterTaskModeCommand,
    buildPostPreflightRulePackBindInvocation,
    buildPostPreflightRulePackCommandForFiles,
    getPostPreflightRuleFileNames,
    buildReviewPolicyAdoptionCommand,
    withNextStepCommandWorkspaceReadSnapshot
} from '../../../../src/gates/next-step/next-step-lifecycle-command-builders';

describe('gates/next-step lifecycle command builders', () => {
    it('includes the complete post-preflight pack after a depth increase even without required reviews', () => {
        const files = getPostPreflightRuleFileNames({ risk_aware_depth: { effective_depth: 2 },
            required_reviews: { code: false, test: false } }, { effective_depth: 1 });
        const command = buildPostPreflightRulePackCommandForFiles(process.cwd(), 'garda', 'T-EXAMPLE', files, null);
        assert.deepEqual(files, ['00-core.md', '15-project-memory.md', '40-commands.md', '80-task-workflow.md', '90-skill-catalog.md']);
        for (const file of files) assert.ok(command.includes(file));
    });

    it('uses the current provider on re-entry and asks for it when undetected', () => {
        const root = process.cwd();
        const taskMode = { provider: 'Antigravity', routed_to: 'antigravity-reviewer', requested_depth: 2,
            start_banner: 'Original task banner' };
        for (const provider of ['Codex', null]) {
            const commands = [
                buildEnterTaskModeCommand(root, 'garda', 'T-496', null, provider, taskMode, [], ['src/file.ts']),
                buildReviewPolicyAdoptionCommand(root, 'garda', 'T-496', null, provider, taskMode, 'digest'),
                buildOrchestratorWorkRestartCommand(root, 'garda', 'T-496', taskMode, [], false, provider)
            ];
            for (const command of commands) {
                assert.ok(command.includes(`--provider "${provider || '<provider>'}"`));
                assert.doesNotMatch(command, /--routed-to|Antigravity/u);
                assert.match(command, /--start-banner "Original task banner"/u);
            }
        }
    });
    it('keeps a not-yet-written planned file and a planned deletion in a mid-implementation classify', (context) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-unmaterialized-plan-'));
        context.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
        git('init');
        fs.writeFileSync(path.join(root, 'deleted.txt'), 'tracked\n');
        git('add', 'deleted.txt');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-m', 'seed');
        fs.unlinkSync(path.join(root, 'deleted.txt'));
        fs.writeFileSync(path.join(root, 'created.txt'), 'new\n');
        const invocation = buildClassifyChangeInvocation({
            repoRoot: root, cliPrefix: 'garda', taskId: 'T-446', taskModePath: null,
            preflightCommandPath: 'preflight.json', includePlannedScope: true, taskIntent: 'Update files',
            taskMode: { planned_changed_files: ['absent.txt', 'created.txt', 'deleted.txt'] }
        });
        assert.deepEqual(invocation.arguments?.changed_files, ['absent.txt', 'created.txt', 'deleted.txt']);
    });
    it('keeps not-yet-written planned files at task start and in a mid-implementation restart', (context) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-unwritten-plan-'));
        context.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
        git('init');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
            'commit', '--allow-empty', '-m', 'seed');
        const taskMode = { planned_changed_files: ['first.txt', 'second.txt'] };
        const initial = buildClassifyChangeInvocation({
            repoRoot: root, cliPrefix: 'garda', taskId: 'T-446', taskModePath: null,
            preflightCommandPath: 'preflight.json', includePlannedScope: true, taskIntent: 'Add files', taskMode
        });
        assert.deepEqual(initial.arguments?.changed_files, ['first.txt', 'second.txt']);
        fs.writeFileSync(path.join(root, 'first.txt'), 'new\n');
        const restart = buildOrchestratorWorkRestartCommand(root, 'garda', 'T-446', taskMode);
        assert.match(restart, /--planned-changed-file "first\.txt"/u);
        assert.match(restart, /--planned-changed-file "second\.txt"/u);
    });
    it('builds an operator-confirmed scope upgrade while preserving planned files and protected authorizations', () => {
        const command = buildEnterTaskModeCommand(process.cwd(), 'garda', 'T-UPGRADE', null, 'Codex', {
            planned_changed_files: ['tests/task.test.ts'], task_summary: 'Verify task behavior', provider: 'Codex',
            requested_depth: 2, orchestrator_work: true, workflow_config_work: true
        }, [], ['tests/task.test.ts', 'src/approved-repair.ts']);
        for (const flag of ['--upgrade-existing-task-mode', '--orchestrator-work', '--workflow-config-work',
            '--operator-confirmed yes', '--operator-confirmed-at-utc',
            '--planned-changed-file "tests/task.test.ts"', '--planned-changed-file "src/approved-repair.ts"']) {
            assert.ok(command.includes(flag), command);
        }
        assert.equal(command.split('--planned-changed-file "tests/task.test.ts"').length, 2);
    });
    it('declares the authenticated follow-up files, never a scope placeholder, in a fresh protected overlap entry', () => {
        const plannedFiles = ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts'];
        const command = buildEnterTaskModeCommand(process.cwd(), 'garda', 'T-FOLLOW-UP', null, 'Codex', null, ['T-OTHER'],
            undefined, { protectedFiles: ['src/gates/review/example.ts'], workflowConfigFiles: [], plannedFiles });
        assert.doesNotMatch(command, /<task-owned-file>/u, command);
        for (const file of plannedFiles) assert.equal(command.split(`--planned-changed-file "${file}"`).length, 2, command);
        for (const flag of ['--allow-active-task "T-OTHER"', '--orchestrator-work', '--operator-confirmed yes']) {
            assert.ok(command.includes(flag), command);
        }
        assert.equal(command.split('--operator-confirmed yes').length, 2, 'The confirmation is requested once: ' + command);
    });
    it('builds the POST_PREFLIGHT reload and bind for the preflight the navigator evaluated', () => {
        const custom = 'garda-agent-orchestrator/runtime/reviews/T-CUSTOM-custom-preflight.json';
        const load = buildPostPreflightRulePackCommandForFiles(process.cwd(), 'garda', 'T-CUSTOM', ['00-core.md'], null, custom);
        const bind = buildPostPreflightRulePackBindInvocation(process.cwd(), 'garda', 'T-CUSTOM', null, custom);
        for (const command of [load, bind.command]) {
            assert.ok(command.includes(`--preflight-path "${custom}"`), command);
            assert.ok(!command.includes('T-CUSTOM-preflight.json'), command);
        }
        assert.equal(bind.arguments.preflight_path, custom);
    });
    it('retains Git failure fallback within an invocation and retries in the next invocation', (context) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-command-read-failure-'));
        context.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const childProcess = require('node:child_process') as typeof import('node:child_process');
        const original = childProcess.execFileSync;
        let failed = true;
        let reads = 0;
        context.mock.method(childProcess, 'execFileSync', (file: string, args: string[], options: unknown) => {
            if (file !== 'git' || (!args.includes('--name-only') && !args.includes('--others'))) {
                return original(file, args, options as never);
            }
            reads++;
            if (failed) throw new Error('unavailable Git');
            return 'src/app.ts\n';
        });
        const build = () => buildOrchestratorWorkRestartCommand(root, 'node bin/garda.js', 'T-123', {
            planned_changed_files: ['src'], task_summary: 'Fallback test'
        }, [], false);
        const fallback = withNextStepCommandWorkspaceReadSnapshot(() => [build(), build()]);
        assert.equal(fallback[0], fallback[1]);
        assert.match(fallback[0], /--planned-changed-file "src"/u);
        assert.equal(reads, 2);
        failed = false;
        const recovered = withNextStepCommandWorkspaceReadSnapshot(build);
        assert.match(recovered, /--planned-changed-file "src\/app.ts"/u);
        assert.equal(reads, 4);
    });

    it('shares command workspace reads only within one invocation and repository', () => {
        const roots = [0, 1].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'garda-command-snapshot-')));
        const childProcess = require('node:child_process') as typeof import('node:child_process');
        const original = childProcess.execFileSync;
        const commands: string[][] = [];
        try {
            for (const root of roots) {
                execFileSync('git', ['init', root], { stdio: 'ignore' });
                fs.mkdirSync(path.join(root, 'src'));
                fs.writeFileSync(path.join(root, 'src', 'first.ts'), 'export {};\n');
                execFileSync('git', ['-C', root, 'add', '.']);
                execFileSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'seed'], { stdio: 'ignore' });
                fs.appendFileSync(path.join(root, 'src', 'first.ts'), '// changed\n');
            }
            childProcess.execFileSync = ((file: string, args: string[], options: unknown) => {
                if (file === 'git') commands.push(args);
                return original(file, args, options as never);
            }) as typeof original;
            const build = (root: string) => buildOrchestratorWorkRestartCommand(root, 'node bin/garda.js', 'T-123', {
                task_summary: 'Snapshot test', planned_changed_files: ['src']
            }, [], false);
            withNextStepCommandWorkspaceReadSnapshot(() => {
                const first = build(roots[0]);
                assert.match(first, /--planned-changed-file "src\/first.ts"/u);
                assert.equal(build(roots[0]), first);
                build(roots[1]);
                build(roots[1]);
            });
            assert.equal(commands.filter((args) => args.includes('--name-only')).length, 2);
            assert.equal(commands.filter((args) => args.includes('--others')).length, 2);
            fs.writeFileSync(path.join(roots[0], 'src', 'second.ts'), 'export {};\n');
            withNextStepCommandWorkspaceReadSnapshot(() => {
                assert.match(build(roots[0]), /--planned-changed-file "src\/second.ts"/u);
            });
            assert.equal(commands.filter((args) => args.includes('--others')).length, 3);
            assert.throws(() => withNextStepCommandWorkspaceReadSnapshot(() => {
                build(roots[0]);
                throw new Error('abort');
            }), /abort/u);
            build(roots[0]);
            assert.equal(commands.filter((args) => args.includes('--others')).length, 5);
            const request = createWorkspaceSnapshotRequest(roots[0]);
            request.read('git_auto', true, []);
            const beforeReuse = commands.length;
            withNextStepCommandWorkspaceReadSnapshot(() => {
                assert.match(build(roots[0]), /--planned-changed-file "src\/second.ts"/u);
                // A branded request for another repository cannot supply its scope.
                assert.doesNotMatch(build(roots[1]), /--planned-changed-file "src\/second.ts"/u);
            }, request);
            assert.equal(commands.slice(beforeReuse).filter(args => args.includes('--name-only') || args.includes('--others')).length, 0);
        } finally {
            childProcess.execFileSync = original;
            for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('keeps a protected task\'s authorization and scope in the review-policy adoption command', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-policy-adoption-command-'));
        try {
            const digest = 'a'.repeat(64);
            const protectedTask = {
                task_id: 'T-123', entry_mode: 'EXPLICIT_TASK_EXECUTION', effective_depth: 2, task_summary: 'Adopt lanes',
                provider: 'Codex', orchestrator_work: true, workflow_config_work: true,
                planned_changed_files: ['src/app.ts', 'garda-agent-orchestrator/live/config/workflow-config.json']
            };
            const command = buildReviewPolicyAdoptionCommand(repoRoot, 'node bin/garda.js', 'T-123', null, 'Codex', protectedTask, digest);
            for (const part of ['--orchestrator-work', '--workflow-config-work', '--planned-changed-file "src/app.ts"',
                '--planned-changed-file "garda-agent-orchestrator/live/config/workflow-config.json"',
                `--adopt-changed-review-policy "${digest}"`, '--operator-confirmed yes', '--operator-confirmed-at-utc "<ISO-8601 timestamp>"']) {
                assert.ok(command.includes(part), `${part} missing from ${command}`);
            }
            assert.ok(command.endsWith('--repo-root "."'), command);
            assert.equal(command.match(/--repo-root/gu)?.length, 1, command);

            // An ordinary task keeps its usual re-entry scope and gains only the approval parts.
            const ordinary = buildReviewPolicyAdoptionCommand(repoRoot, 'node bin/garda.js', 'T-123', null, 'Codex',
                { ...protectedTask, orchestrator_work: false, workflow_config_work: false }, digest);
            assert.ok(!ordinary.includes('--planned-changed-file') && !ordinary.includes('--orchestrator-work'), ordinary);
            assert.ok(ordinary.includes(`--adopt-changed-review-policy "${digest}"`), ordinary);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('omits workflow-config planned files from protected task-mode restart commands without workflow-config authorization', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-task-mode-restart-omit-config-'));
        try {
            const command = buildOrchestratorWorkRestartCommand(
                repoRoot,
                'node bin/garda.js',
                'T-123',
                {
                    task_id: 'T-123',
                    entry_mode: 'EXPLICIT_TASK_EXECUTION',
                    requested_depth: 2,
                    task_summary: 'Repair protected restart scope',
                    provider: 'Codex',
                    planned_changed_files: [
                        'src/app.ts',
                        'garda-agent-orchestrator/live/config/workflow-config.json'
                    ]
                },
                [],
                false
            );

            assert.ok(command.includes('--orchestrator-work'), command);
            assert.ok(command.includes('--upgrade-existing-task-mode'), command);
            assert.ok(!command.includes('--workflow-config-work'), command);
            assert.ok(command.includes('--planned-changed-file "src/app.ts"'), command);
            assert.ok(!command.includes('garda-agent-orchestrator/live/config/workflow-config.json'), command);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('preserves workflow-config planned files from protected task-mode restart commands with workflow-config authorization', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-task-mode-restart-keep-config-'));
        try {
            const command = buildOrchestratorWorkRestartCommand(
                repoRoot,
                'node bin/garda.js',
                'T-123',
                {
                    task_id: 'T-123',
                    entry_mode: 'EXPLICIT_TASK_EXECUTION',
                    requested_depth: 2,
                    task_summary: 'Repair protected restart scope',
                    provider: 'Codex',
                    planned_changed_files: [
                        'src/app.ts',
                        'garda-agent-orchestrator/live/config/workflow-config.json'
                    ]
                },
                [],
                true
            );

            assert.ok(command.includes('--orchestrator-work'), command);
            assert.ok(command.includes('--workflow-config-work'), command);
            assert.ok(command.includes('--upgrade-existing-task-mode'), command);
            assert.ok(command.includes('--planned-changed-file "src/app.ts"'), command);
            assert.ok(command.includes('--planned-changed-file "garda-agent-orchestrator/live/config/workflow-config.json"'), command);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });
});
