import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleSet } from '../../../../src/cli/commands/workflow/workflow-command-set';
import { resolveLocalCommitAvailability } from '../../../../src/core/auth/local-commit-availability';
import { buildFinalReportOrder } from '../../../../src/gates/next-step/next-step-closeout-status-readers';

import {
    fs,
    path,
    execFileSync,
    buildTaskAuditSummary,
    formatFinalCloseoutMarkdown,
    writeEvent,
    writePreflight,
    writeWorkflowConfig,
    initGitRepo,
    makeTempDir} from './task-audit-summary-fixtures';


describe('gates/task-audit-summary', () => {
    let tmpDir: string;
    let eventsDir: string;
    let reviewsDir: string;
    const TASK_ID = 'T-AUDIT-1';

    beforeEach(() => {
        tmpDir = makeTempDir();
        eventsDir = path.join(tmpDir, 'garda-agent-orchestrator', 'runtime', 'task-events');
        reviewsDir = path.join(tmpDir, 'garda-agent-orchestrator', 'runtime', 'reviews');
        fs.mkdirSync(eventsDir, { recursive: true });
        fs.mkdirSync(reviewsDir, { recursive: true });
        writeWorkflowConfig(tmpDir, false);
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    describe('buildTaskAuditSummary', () => {

        it('retains a task-bound commit suggestion and suppresses the question with an authentic ON grant', () => {
            const source = path.join(tmpDir, 'src', 'feature.ts');
            fs.mkdirSync(path.dirname(source), { recursive: true });
            fs.writeFileSync(source, 'export const feature = 1;\n');
            initGitRepo(tmpDir);
            fs.writeFileSync(source, 'export const feature = 2;\n');
            handleSet({ targetRoot: tmpDir, localCommitEnabled: 'true', json: true,
                operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
            assert.equal(resolveLocalCommitAvailability(tmpDir).enabled, true);
            writePreflight(reviewsDir, TASK_ID, { changed_files: ['src/feature.ts'],
                metrics: { changed_lines_total: 2 }, required_reviews: {} });
            const result = buildTaskAuditSummary({ taskId: TASK_ID, repoRoot: tmpDir, eventsRoot: eventsDir, reviewsRoot: reviewsDir });
            assert.match(result.final_report_contract.commit_command_suggestion, /human-commit --task-id "T-AUDIT-1"/);
            assert.equal(result.final_report_contract.commit_question, '');
            assert.equal(result.final_closeout.commit_question, '');
            assert.ok(!result.final_report_contract.required_order.some(item => /question|confirm/i.test(item)));
            assert.deepEqual(buildFinalReportOrder(result), [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed',
                'git add -- "src/feature.ts"',
                result.final_report_contract.commit_command_suggestion
            ]);
        });

        it('names the exact task-file staging step and the checkout CLI before the local commit command', () => {
            const source = path.join(tmpDir, 'src', 'feature.ts');
            fs.mkdirSync(path.dirname(source), { recursive: true });
            fs.writeFileSync(source, 'export const feature = 1;\n');
            fs.writeFileSync(path.join(tmpDir, 'README.md'), 'readme\n');
            fs.mkdirSync(path.join(tmpDir, 'bin'), { recursive: true });
            fs.writeFileSync(path.join(tmpDir, 'bin', 'garda.js'), '#!/usr/bin/env node\n');
            initGitRepo(tmpDir);
            fs.writeFileSync(source, 'export const feature = 2;\n');
            // An unrelated user edit and runtime output are never part of the task's staging step.
            fs.writeFileSync(path.join(tmpDir, 'README.md'), 'readme edited by the operator\n');
            fs.writeFileSync(path.join(reviewsDir, `${TASK_ID}-note.json`), '{}\n');
            handleSet({ targetRoot: tmpDir, localCommitEnabled: 'true', json: true,
                operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
            writePreflight(reviewsDir, TASK_ID, { changed_files: ['src/feature.ts'],
                metrics: { changed_lines_total: 2 }, required_reviews: {} });
            const result = buildTaskAuditSummary({ taskId: TASK_ID, repoRoot: tmpDir, eventsRoot: eventsDir, reviewsRoot: reviewsDir });

            assert.match(result.final_report_contract.commit_command_suggestion,
                /^node bin\/garda\.js gate human-commit --task-id "T-AUDIT-1"/u);
            assert.deepEqual(buildFinalReportOrder(result), [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed',
                'git add -- "src/feature.ts"',
                result.final_report_contract.commit_command_suggestion
            ]);
        });

        it('stages the exact audited scope including documents accepted after preflight', () => {
            const tracked = ['CHANGELOG.md', 'README.md', 'src/feature.ts', 'storefront/README.md'];
            for (const file of tracked) {
                fs.mkdirSync(path.dirname(path.join(tmpDir, file)), { recursive: true });
                fs.writeFileSync(path.join(tmpDir, file), 'before\n');
            }
            initGitRepo(tmpDir);
            // README.md was already edited before the task and no gate accepted it.
            for (const file of tracked) fs.writeFileSync(path.join(tmpDir, file), 'after\n');
            writePreflight(reviewsDir, TASK_ID, { changed_files: ['src/feature.ts'],
                metrics: { changed_lines_total: 2 }, required_reviews: {},
                triggers: { dirty_workspace_task_owned_files: ['src/feature.ts'],
                    dirty_workspace_untouched_baseline_files: ['README.md'] } });
            fs.writeFileSync(path.join(reviewsDir, `${TASK_ID}-doc-impact.json`), JSON.stringify({
                task_id: TASK_ID, status: 'PASSED', outcome: 'PASS', decision: 'DOCS_UPDATED', behavior_changed: true,
                changelog_updated: true, docs_updated: ['CHANGELOG.md', 'storefront/README.md'] }));
            const result = buildTaskAuditSummary({ taskId: TASK_ID, repoRoot: tmpDir, eventsRoot: eventsDir, reviewsRoot: reviewsDir });
            const accepted = [...result.changed_files].sort((left, right) => left.localeCompare(right));
            assert.deepEqual(accepted, ['CHANGELOG.md', 'src/feature.ts', 'storefront/README.md']);
            for (const order of [result.final_report_contract.required_order, buildFinalReportOrder(result)]) {
                assert.equal(order.find(item => item.startsWith('git add ')),
                    `git add -- ${accepted.map(file => `"${file}"`).join(' ')}`);
            }
        });

        it('names ignored explicit task files instead of suggesting a partial commit', () => {
            initGitRepo(tmpDir);
            fs.appendFileSync(path.join(tmpDir, '.gitignore'), 'bin/\n');
            fs.mkdirSync(path.join(tmpDir, 'src/bin'), { recursive: true });
            const source = 'src/bin/main.txt';
            fs.writeFileSync(path.join(tmpDir, source), 'entry\n');
            fs.writeFileSync(path.join(tmpDir, 'src/bin/unrelated.txt'), 'local\n');
            fs.writeFileSync(path.join(tmpDir, 'src/lib.txt'), 'lib\n');
            for (const files of [[source], [source, 'src/lib.txt']]) {
                writePreflight(reviewsDir, TASK_ID, { detection_source: 'explicit_changed_files',
                    changed_files: files, metrics: { changed_lines_total: 2 }, required_reviews: {} });
                const result = buildTaskAuditSummary({ taskId: TASK_ID, repoRoot: tmpDir, eventsRoot: eventsDir, reviewsRoot: reviewsDir });
                const order = buildFinalReportOrder(result).join('\n');
                assert.match(order, /Git ignores audited task files: .*src\/bin\/main.txt/u);
                assert.doesNotMatch(order, /git add|human-commit|unrelated\.txt/u);
            }
            execFileSync('git', ['add', '-f', '--', source], { cwd: tmpDir });
            const refreshed = buildTaskAuditSummary({ taskId: TASK_ID, repoRoot: tmpDir, eventsRoot: eventsDir, reviewsRoot: reviewsDir });
            const order = buildFinalReportOrder(refreshed).join('\n');
            assert.match(order, /git add -- "src\/bin\/main.txt" "src\/lib.txt"/u);
            assert.doesNotMatch(order, /Git ignores|unrelated\.txt/u);
        });

        it('suggests the scope of the changed files and asks for the actual change instead of using the task title', () => {
            const now = new Date().toISOString();
            fs.writeFileSync(path.join(tmpDir, 'TASK.md'), [
                '# TASK.md',
                '',
                '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
                '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
                '| T-AUDIT-1 | 🟩 DONE | P2 | ux/conventional-commit-suggestion | Make the final agent report suggest conventional-style commit messages by default | gpt-5.4 | 2026-04-15 | balanced | |'
            ].join('\n'), 'utf8');
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: [
                    'src/gates/task-audit-summary.ts',
                    'template/docs/agent-rules/80-task-workflow.md'
                ],
                metrics: { changed_lines_total: 42 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.equal(result.final_report_contract.commit_command_template, 'node garda-agent-orchestrator/bin/garda.js gate human-commit --task-id "T-AUDIT-1" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>" --message "<type>(<scope>): <summary>"');
            assert.equal(result.final_report_contract.commit_command_suggestion, 'node garda-agent-orchestrator/bin/garda.js gate human-commit --task-id "T-AUDIT-1" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>" --message "<type>(orchestration): <describe the actual change in plain words, without task numbers>"');
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed',
                'git add -- "src/gates/task-audit-summary.ts" "template/docs/agent-rules/80-task-workflow.md"',
                'Do you want me to commit now? (yes/no)'
            ]);
        });

        it('initializes git fixtures without inheriting global commit signing or hooks', () => {
            const hooksDir = path.join(tmpDir, 'global-hooks');
            fs.mkdirSync(hooksDir, { recursive: true });
            fs.writeFileSync(path.join(hooksDir, 'pre-commit'), '#!/bin/sh\nexit 42\n', { encoding: 'utf8', mode: 0o755 });
            const globalConfigPath = path.join(tmpDir, 'global-gitconfig');
            fs.writeFileSync(globalConfigPath, [
                '[commit]',
                '    gpgsign = true',
                '[core]',
                `    hooksPath = ${hooksDir.replace(/\\/g, '/')}`,
                ''
            ].join('\n'), 'utf8');

            const previousGlobalConfigPath = process.env.GIT_CONFIG_GLOBAL;
            process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
            try {
                initGitRepo(tmpDir);
            } finally {
                if (previousGlobalConfigPath === undefined) {
                    delete process.env.GIT_CONFIG_GLOBAL;
                } else {
                    process.env.GIT_CONFIG_GLOBAL = previousGlobalConfigPath;
                }
            }

            const latestSubject = execFileSync('git', ['log', '--format=%s', '-1'], { cwd: tmpDir, encoding: 'utf8' }).trim();
            const status = execFileSync('git', ['status', '--short'], { cwd: tmpDir, encoding: 'utf8' }).trim();
            assert.equal(latestSubject, 'baseline');
            assert.equal(status, '');
        });

        it('keeps commit guidance when tracked worktree changes are still committable', () => {
            const sourceFile = path.join(tmpDir, 'src', 'gates', 'task-audit-summary.ts');
            fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
            fs.writeFileSync(sourceFile, 'export const before = true;\n', 'utf8');
            fs.writeFileSync(path.join(tmpDir, 'TASK.md'), [
                '# TASK.md',
                '',
                '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
                '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
                '| T-AUDIT-1 | 🟩 DONE | P2 | ux/final-chat-commit-guidance-regression | Enforce final chat commit guidance | gpt-5.4 | 2026-04-15 | balanced | |'
            ].join('\n'), 'utf8');
            initGitRepo(tmpDir);
            fs.writeFileSync(sourceFile, 'export const after = true;\n', 'utf8');
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: ['src/gates/task-audit-summary.ts'],
                metrics: { changed_lines_total: 8 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.match(result.final_report_contract.commit_command_suggestion, /human-commit .*--message "/);
            assert.equal(result.final_report_contract.commit_question, 'Do you want me to commit now? (yes/no)');
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed',
                'git add -- "src/gates/task-audit-summary.ts"',
                'Do you want me to commit now? (yes/no)'
            ]);
        });

        it('keeps commit guidance when untracked source files are still committable', () => {
            initGitRepo(tmpDir);
            const untrackedTestFile = path.join(tmpDir, 'tests', 'node', 'gates', 'new-task.test.ts');
            fs.mkdirSync(path.dirname(untrackedTestFile), { recursive: true });
            fs.writeFileSync(untrackedTestFile, 'test("new task", () => {});\n', 'utf8');
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: ['tests/node/gates/new-task.test.ts'],
                metrics: { changed_lines_total: 1 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.match(result.final_report_contract.commit_command_suggestion, /human-commit .*--message "/);
            assert.equal(result.final_report_contract.commit_question, 'Do you want me to commit now? (yes/no)');
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed',
                'git add -- "tests/node/gates/new-task.test.ts"',
                'Do you want me to commit now? (yes/no)'
            ]);
        });

        it('builds commit guidance from task-owned dirty-baseline scope instead of untouched baseline files', () => {
            fs.writeFileSync(path.join(tmpDir, 'TASK.md'), [
                '# TASK.md',
                '',
                '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
                '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
                '| T-AUDIT-1 | 🟩 DONE | P1 | workflow/dirty-baseline-recovery-commit-scope | Keep restart recovery compile remediation and commit scope bound to current task-owned files | gpt-5.4 | 2026-07-13 | balanced | |'
            ].join('\n'), 'utf8');
            const taskOwnedFile = path.join(tmpDir, 'src', 'gates', 'review-context', 'task-owned.ts');
            const untouchedRuntimeOne = path.join(tmpDir, 'src', 'gate-runtime', 'local-one.ts');
            const untouchedRuntimeTwo = path.join(tmpDir, 'src', 'gate-runtime', 'local-two.ts');
            for (const filePath of [taskOwnedFile, untouchedRuntimeOne, untouchedRuntimeTwo]) {
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.writeFileSync(filePath, 'export const value = "before";\n', 'utf8');
            }
            initGitRepo(tmpDir);
            fs.writeFileSync(taskOwnedFile, 'export const value = "task-owned";\n', 'utf8');
            fs.writeFileSync(untouchedRuntimeOne, 'export const value = "local one";\n', 'utf8');
            fs.writeFileSync(untouchedRuntimeTwo, 'export const value = "local two";\n', 'utf8');
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: [
                    'src/gates/review-context/task-owned.ts',
                    'src/gate-runtime/local-one.ts',
                    'src/gate-runtime/local-two.ts'
                ],
                triggers: {
                    dirty_workspace_task_owned_files: ['src/gates/review-context/task-owned.ts'],
                    dirty_workspace_untouched_baseline_files: [
                        'src/gate-runtime/local-one.ts',
                        'src/gate-runtime/local-two.ts'
                    ]
                },
                metrics: { changed_lines_total: 9 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.equal(
                result.final_report_contract.commit_command_suggestion,
                'node garda-agent-orchestrator/bin/garda.js gate human-commit --task-id "T-AUDIT-1" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>" --message "<type>(orchestration): <describe the actual change in plain words, without task numbers>"'
            );
        });

        it('suppresses commit suggestions when dirty-baseline filtering excludes every committable file', () => {
            fs.writeFileSync(path.join(tmpDir, 'TASK.md'), [
                '# TASK.md',
                '',
                '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
                '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
                '| T-AUDIT-1 | 🟩 DONE | P1 | workflow/dirty-baseline-recovery-commit-scope | Keep restart recovery compile remediation and commit scope bound to current task-owned files | gpt-5.4 | 2026-07-13 | balanced | |'
            ].join('\n'), 'utf8');
            const untouchedRuntimeOne = path.join(tmpDir, 'src', 'gate-runtime', 'local-one.ts');
            const untouchedRuntimeTwo = path.join(tmpDir, 'src', 'gate-runtime', 'local-two.ts');
            for (const filePath of [untouchedRuntimeOne, untouchedRuntimeTwo]) {
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.writeFileSync(filePath, 'export const value = "before";\n', 'utf8');
            }
            initGitRepo(tmpDir);
            fs.writeFileSync(untouchedRuntimeOne, 'export const value = "local one";\n', 'utf8');
            fs.writeFileSync(untouchedRuntimeTwo, 'export const value = "local two";\n', 'utf8');
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: [
                    'src/gate-runtime/local-one.ts',
                    'src/gate-runtime/local-two.ts'
                ],
                triggers: {
                    dirty_workspace_task_owned_files: [],
                    dirty_workspace_untouched_baseline_files: [
                        'src/gate-runtime/local-one.ts',
                        'src/gate-runtime/local-two.ts'
                    ]
                },
                metrics: { changed_lines_total: 6 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });
            const renderedMarkdown = formatFinalCloseoutMarkdown(result.final_closeout);

            assert.equal(result.final_report_contract.commit_command_template, 'No commit command required.');
            assert.equal(
                result.final_report_contract.commit_command_suggestion,
                'No commit required: no committable changes are present.'
            );
            assert.equal(result.final_report_contract.commit_question, 'No commit confirmation required.');
            assert.ok(!renderedMarkdown.includes('node garda-agent-orchestrator/bin/garda.js gate human-commit --task-id "T-AUDIT-1" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of the answer>" --message "'));
            assert.ok(renderedMarkdown.includes('No commit required: no committable changes are present.'));
        });

        it('suppresses commit suggestions when the tracked worktree is already clean', () => {
            const sourceFile = path.join(tmpDir, 'src', 'gates', 'task-audit-summary.ts');
            fs.mkdirSync(path.dirname(sourceFile), { recursive: true });
            fs.writeFileSync(sourceFile, 'export const clean = true;\n', 'utf8');
            initGitRepo(tmpDir);
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: ['src/gates/task-audit-summary.ts'],
                metrics: { changed_lines_total: 8 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });
            const renderedMarkdown = formatFinalCloseoutMarkdown(result.final_closeout);

            assert.equal(result.final_report_contract.commit_command_template, 'No commit command required.');
            assert.equal(result.final_report_contract.commit_command_suggestion, 'No commit required: no committable changes are present.');
            assert.equal(result.final_report_contract.commit_question, 'No commit confirmation required.');
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed'
            ]);
            assert.ok(!renderedMarkdown.includes('git commit -m "'));
            assert.ok(renderedMarkdown.includes('Commit guidance:'));
            assert.ok(renderedMarkdown.includes('No commit required: no committable changes are present.'));
        });

        it('suppresses commit suggestions when only ignored runtime control-plane files changed', () => {
            initGitRepo(tmpDir);
            fs.writeFileSync(path.join(reviewsDir, 'local-only.md'), 'ignored local artifact\n', 'utf8');
            const now = new Date().toISOString();
            writeEvent(eventsDir, TASK_ID, {
                timestamp_utc: now,
                task_id: TASK_ID,
                event_type: 'COMPLETION_GATE_PASSED',
                outcome: 'PASS',
                actor: 'gate',
                message: 'Completion gate passed.'
            });
            writePreflight(reviewsDir, TASK_ID, {
                changed_files: ['garda-agent-orchestrator/runtime/reviews/local-only.md'],
                metrics: { changed_lines_total: 1 },
                required_reviews: {}
            });

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.equal(result.final_report_contract.commit_command_suggestion, 'No commit required: no committable changes are present.');
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed'
            ]);
            assert.ok(!result.final_report_contract.required_order.join('\n').includes('git commit -m "'));
            assert.ok(!result.final_report_contract.required_order.join('\n').includes('Do you want me to commit now?'));
        });
    });

    describe('final closeout materialization', () => {
        it('suppresses commit command and question when the worktree is already clean', () => {
            const execSync = require('node:child_process').execSync;
            execSync('git init', { cwd: tmpDir, stdio: 'ignore' });
            const configPath = path.join(tmpDir, '.git', 'config');
            if (fs.existsSync(configPath)) {
                const userConfig = '\n[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[user]\n\tname = Test\n\temail = test@example.com\n';
                fs.appendFileSync(configPath, userConfig, 'utf8');
            }
            execSync('git commit --allow-empty -m "Initial commit"', { cwd: tmpDir, stdio: 'ignore' });

            writePreflight(reviewsDir, TASK_ID, {
                changed_files: ['docs/landing.md'],
                metrics: { changed_lines_total: 10 },
                required_reviews: {}
            });
            fs.writeFileSync(path.join(eventsDir, `${TASK_ID}.jsonl`), '', 'utf8');

            const result = buildTaskAuditSummary({
                taskId: TASK_ID,
                repoRoot: tmpDir,
                eventsRoot: eventsDir,
                reviewsRoot: reviewsDir
            });

            assert.equal(
                result.final_closeout.commit_question,
                'No commit confirmation required.'
            );
            assert.equal(
                result.final_report_contract.commit_question,
                'No commit confirmation required.'
            );
            assert.equal(
                result.final_report_contract.commit_command_suggestion,
                'No commit required: no committable changes are present.'
            );
            assert.deepEqual(result.final_report_contract.required_order, [
                'verbatim Garda final user report',
                'short agent-authored summary of what changed'
            ]);
            assert.ok(!result.final_report_contract.required_order.join('\n').includes('git commit -m "'));
            assert.ok(!result.final_report_contract.required_order.join('\n').includes('Do you want me to commit now?'));
        });
    });

    describe('formatTaskAuditSummaryText', () => {

    });
});
