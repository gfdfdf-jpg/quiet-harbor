import test, { describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { writeBudgetOutputFilters } from '../../gate-test-helpers';

import { handleCompletionGate } from '../../../../../../src/cli/commands/gate-task-handlers';
import * as taskQueueSync from '../../../../../../src/cli/commands/gate-flows/task/task-queue-sync';
import {
    runCompileGateCommand,
    runDocImpactGateCommand,
    runHumanCommitCommand
} from '../../../../../../src/cli/commands/gates';
import { handleSet } from '../../../../../../src/cli/commands/workflow/workflow-command-set';
import { runCliMain } from '../../../../../../src/cli/main';
import { beginValidationOutputRun, VALIDATION_REPO_ROOT_ENV, VALIDATION_TASK_ID_ENV } from '../../../../../../src/core/validation-output-retention';
import { rethrowAuditReadError, runTaskAuditSummaryCommand } from '../../../../../../src/cli/commands/gate-flows/task/task-summary-flow';
import { registerParentCompletionContract } from '../../../../../../src/gates/parent-audit/parent-audit-contract';
import { inspectParentCompletion } from '../../../../../../src/gates/parent-audit/parent-audit-state';
import { reconcileSuccessfulCompletionFinalizationAsync } from '../../../../../../src/cli/commands/gate-flows/completion/completion-finalization';
import { prepareParentAuditReview, recordParentReviewerStarted } from '../../../../../../src/gates/parent-audit/parent-audit-inputs';
import { completeParentAuditReview } from '../../../../../../src/gates/parent-audit/parent-audit-review';
import { parentRecordDigest } from '../../../../../../src/gates/parent-audit/parent-audit-auth';
import * as taskAudit from '../../../../../../src/gates/task-audit/task-audit-summary';
import * as closeoutSync from '../../../../../../src/gates/task-audit/task-audit-summary-closeout-sync';
import { parentFixture, cleanupParentFixtures, PARENT_ID, outputFor, publishChild } from '../../../../gates/parent-audit/parent-audit-test-support';
import { readAcceptedParentChildren } from '../../../../../../src/gates/parent-audit/parent-audit-graph';
import { runParentValidation } from '../../../../../../src/gates/parent-audit/parent-audit-validation';
import { transitionDecomposedParentsToDone } from '../../../../../../src/gates/next-step/next-step-task-queue-transitions';
import { resolveLocalCommitAvailability } from '../../../../../../src/core/auth/local-commit-availability';
import { buildTaskAuditSummary } from '../../../../../../src/gates/task-audit/task-audit-summary';
import { appendMandatoryTaskEvent } from '../../../../../../src/gate-runtime/task-events';
import { formatTaskQueueStatusCell } from '../../../../../../src/core/active-task-state';
import { replaceTaskMdTableCell } from '../../../../../../src/core/task-md-table';

import {
    captureExpectedAsyncError,
    createTempRepo,
    initializeGitRepo,
    loadTaskEntryRulePack,
    loadTaskEventsIoModule,
    loadPostPreflightRulePack,
    readTaskQueueStatusFromTaskFile,
    readTaskTimelineEvents,
    runRequiredReviewsCheckCommand,
    runEnterTaskMode,
    runHandshakeForTask,
    runShellSmokeForTask,
    runGit,
    seedInitAnswers,
    seedTaskQueue,
    writeCleanReviewArtifact,
    writePreflight
} from './gates-completion-fixtures';

function writeTaskQueueRows(repoRoot: string, rows: string[]): void {
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        ...rows
    ].join('\n'), 'utf8');
}

function createFailedValidationRun(repoRoot: string, taskId: string): ReturnType<typeof beginValidationOutputRun> {
    const previousRoot = process.env[VALIDATION_REPO_ROOT_ENV];
    const previousTask = process.env[VALIDATION_TASK_ID_ENV];
    try {
        process.env[VALIDATION_REPO_ROOT_ENV] = repoRoot;
        process.env[VALIDATION_TASK_ID_ENV] = taskId;
        const run = beginValidationOutputRun(repoRoot, 'node-tests');
        fs.writeFileSync(path.join(run.scratchDir, 'failed-attempt.log'), 'previous failed attempt');
        run.finish(1);
        return run;
    } finally {
        if (previousRoot === undefined) delete process.env[VALIDATION_REPO_ROOT_ENV];
        else process.env[VALIDATION_REPO_ROOT_ENV] = previousRoot;
        if (previousTask === undefined) delete process.env[VALIDATION_TASK_ID_ENV];
        else process.env[VALIDATION_TASK_ID_ENV] = previousTask;
    }
}

async function prepareCompletionReadyTask(repoRoot: string, taskId: string, taskSummary: string, changedFile?: string,
    staged = false): Promise<string> {
    seedInitAnswers(repoRoot);
    // Keep this fixture's local queue and generated task command outside its Git source scope.
    const gitignore = path.join(repoRoot, '.gitignore');
    const ignored = fs.existsSync(gitignore) ? fs.readFileSync(gitignore, 'utf8').split(/\r?\n/u) : [];
    const localFiles = ['/TASK.md', `/${taskId}-commands.md`].filter(file => !ignored.includes(file));
    if (localFiles.length) fs.appendFileSync(gitignore, '\n' + localFiles.join('\n') + '\n', 'utf8');
    const preflightPath = writePreflight(repoRoot, taskId, changedFile ? {
        changed_files: [changedFile], ...(staged ? { detection_source: 'git_staged_only', use_staged: true } : {})
    } : {});
    const commandsPath = path.join(repoRoot, `${taskId}-commands.md`);
    const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
    fs.writeFileSync(commandsPath, [
        '### Compile Gate (Mandatory)',
        '```bash',
        'node -e "console.log(\'build ok\')"',
        '```'
    ].join('\n'), 'utf8');

    runEnterTaskMode({
        repoRoot,
        taskId,
        taskSummary,
        ...(changedFile ? { plannedChangedFiles: [changedFile] } : {})
    });
    loadTaskEntryRulePack(repoRoot, taskId);
    runHandshakeForTask(repoRoot, taskId);
    runShellSmokeForTask(repoRoot, taskId);
    loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

    await runCompileGateCommand({
        repoRoot,
        taskId,
        preflightPath,
        commandsPath,
        outputFiltersPath,
        emitMetrics: false
    });
    writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

    const reviewResult = runRequiredReviewsCheckCommand({
        repoRoot,
        taskId,
        preflightPath,
        codeReviewVerdict: 'REVIEW PASSED',
        outputFiltersPath,
        emitMetrics: false
    });
    assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

    const docImpactResult = runDocImpactGateCommand({
        repoRoot,
        taskId,
        preflightPath,
        decision: 'NO_DOC_UPDATES',
        behaviorChanged: false,
        changelogUpdated: false,
        rationale: 'Completion task queue sync regression fixture only.',
        emitMetrics: false
    });
    assert.equal(docImpactResult.exitCode, 0);
    return preflightPath;
}

function readOptionalTaskTimelineEvents(repoRoot: string, taskId: string): Array<Record<string, unknown>> {
    const timelinePath = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events', `${taskId}.jsonl`);
    if (!fs.existsSync(timelinePath)) {
        return [];
    }
    return readTaskTimelineEvents(repoRoot, taskId);
}

describe('completion gate TASK.md sync', () => {
    test('invalidated audit reads request a separate fresh task-specific run', () => {
        const conflict = new Error('Review artifact read snapshot was invalidated by a concurrent review publication.');
        assert.throws(() => rethrowAuditReadError(conflict, 'T-901'), /Discard this result.*task-audit-summary --task-id T-901/u);
        const other = new Error('Invalid timeline');
        assert.throws(() => rethrowAuditReadError(other, 'T-901'), error => error === other);
    });

    test('completion-gate updates the TASK.md row to DONE through the CLI handler', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-completion-status-sync';
        seedTaskQueue(repoRoot, taskId, '🟦 TODO');
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId);
        const commandsPath = path.join(repoRoot, 'commands-completion-status-sync.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Sync TASK.md status to DONE from completion-gate'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');
        assert.match(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), /\|\s*T-903-completion-status-sync\s*\|\s*🟧 IN_REVIEW\s*\|/);

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Completion status sync regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        const validationRun = createFailedValidationRun(repoRoot, taskId);
        const validationResultPath = path.join(validationRun.reportsDir, 'result.json');
        const validationResultBefore = fs.readFileSync(validationResultPath, 'utf8');

        const previousExitCode = process.exitCode;
        const previousCwd = process.cwd();
        process.exitCode = 0;
        let observedExitCode = 0;
        try {
            process.chdir(repoRoot);
            await runCliMain([
                'gate',
                'completion-gate',
                '--preflight-path', preflightPath,
                '--task-id', taskId,
                '--repo-root', repoRoot
            ]);
            observedExitCode = process.exitCode ?? 0;
        } finally {
            process.chdir(previousCwd);
            process.exitCode = previousExitCode;
        }

        assert.equal(observedExitCode, 0);
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.match(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), /\|\s*T-903-completion-status-sync\s*\|\s*🟩 DONE\s*\|/);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-final-closeout.json`)), true);
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-final-closeout.md`)), true);
        assert.equal(fs.existsSync(path.join(reviewsRoot, `${taskId}-final-user-report.md`)), true);
        assert.equal(fs.existsSync(validationRun.scratchDir), false, 'canonical completion must clean earlier failed test scratch');
        assert.equal(fs.readFileSync(validationResultPath, 'utf8'), validationResultBefore);
        const stage = runGit(repoRoot, ['add', '--', 'src/app.ts', 'TASK.md']);
        assert.equal(stage.status, 0, `${stage.stdout}\n${stage.stderr}`);
        const commit = runGit(repoRoot, ['commit', '-m', 'Close the validation retention fixture task']);
        assert.equal(commit.status, 0, `${commit.stdout}\n${commit.stderr}`);
        const audit = runTaskAuditSummaryCommand({ repoRoot, taskId, asJson: true });
        assert.equal(audit.exitCode, 0, audit.rendered);
        // Publish a different task's artifact in a second process after this audit has
        // entered its read barrier. No invalidated snapshot may be used for closeout.
        const index = require('../../../../../../src/gate-runtime/review/reviews-index') as typeof import('../../../../../../src/gate-runtime/review/reviews-index');
        const read = index.withTaskIndexReadSnapshot;
        const publish = mock.method(index, 'withTaskIndexReadSnapshot', (...args: unknown[]) => {
            execFileSync(process.execPath, ['-e',
                "require(process.argv[1]).writeReviewArtifactText(process.argv[2], 'published\\n')",
                require.resolve('../../../../../../src/gate-runtime/review-artifacts'),
                path.join(reviewsRoot, 'T-902-code.md')], { cwd: repoRoot, timeout: 15000 });
            return Reflect.apply(read, index, args);
        }, { times: 4 });
        try {
            await assert.rejects(() => runCliMain(['gate', 'task-audit-summary', '--task-id', taskId, '--repo-root', repoRoot]),
                /invalidated by a concurrent review publication.*task-audit-summary --task-id T-903-completion-status-sync/u);
            assert.equal(publish.mock.callCount(), 3);
            // The fourth publication invalidates the first snapshot of a new audit. Its fresh read must succeed.
            assert.equal(runTaskAuditSummaryCommand({ repoRoot, taskId }).exitCode, 0);
            assert.ok(publish.mock.callCount() >= 4);
        } finally { publish.mock.restore(); }
        assert.equal(runTaskAuditSummaryCommand({ repoRoot, taskId }).exitCode, 0);
        const report = path.join(reviewsRoot, taskId + '-final-user-report.md');
        const saved = fs.readFileSync(report);
        fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '\n// Later change\n');
        const later = runTaskAuditSummaryCommand({ repoRoot, taskId, asJson: true });
        assert.equal(later.exitCode, 0, later.rendered);
        const summary = JSON.parse(later.rendered);
        assert.equal(summary.status, 'PASS');
        assert.equal(summary.historical_source_acceptance, undefined);
        assert.deepEqual(fs.readFileSync(report), saved);

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate auto-completes a linked decomposed parent when the final child closes', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-parent-auto-close-child';
        const parentTaskId = 'T-903-parent-auto-close';
        writeTaskQueueRows(repoRoot, [
            `| ${parentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${taskId}\` through normal gates. |`,
            `| ${taskId} | 🟦 TODO | P1 | workflow | Child | gpt-5.5 | 2026-05-06 | default | Complete the child. |`
        ]);
        const preflightPath = await prepareCompletionReadyTask(
            repoRoot,
            taskId,
            'Auto-close linked decomposed parent after child completion'
        );

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parentTaskId), 'DONE');
        const parentEvents = readTaskTimelineEvents(repoRoot, parentTaskId);
        assert.equal(
            parentEvents.some((event) => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
            true
        );
        assert.equal(
            parentEvents.some((event) => (
                event.event_type === 'STATUS_CHANGED'
                && String((event.details as Record<string, unknown> | undefined)?.new_status || '').toUpperCase() === 'DONE'
            )),
            true
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('final native child completion closes a registered parent with local commits disabled', async () => {
        const repoRoot = createTempRepo();
        const parent = 'T-903-child-completion-parent', first = parent + '-1', last = parent + '-2';
        const outer = 'T-903-child-completion-outer', outerLast = outer + '-2';
        const retainedValidation = 'T-903-child-completion-original-check';
        try {
            writeTaskQueueRows(repoRoot, [
                `| ${outer} | DECOMPOSED | P1 | workflow | Outer parent | local | 2026-10-22 | default | Decomposition source: manual-operator; child tasks: ${parent}, ${outerLast}; |`,
                `| ${outerLast} | TODO | P1 | workflow | Outer sibling | local | 2026-10-22 | default | Complete the outer child. |`,
                `| ${retainedValidation} | DECOMPOSED | P1 | workflow | Existing command | local | 2026-10-22 | default | Decomposition source: manual-operator; child tasks: ${first}, ${last}; |`,
                `| ${parent} | DECOMPOSED | P1 | workflow | Parent | local | 2026-10-22 | default | Decomposition source: manual-operator; child tasks: ${first}, ${last}; |`,
                `| ${first} | TODO | P1 | workflow | First | local | 2026-10-22 | default | First required child. |`,
                `| ${last} | TODO | P1 | workflow | Last | local | 2026-10-22 | default | Last required child. |`
            ]);
            const close = async (id: string, preflightPath: string) => handleCompletionGate([
                '--preflight-path', preflightPath, '--task-id', id, '--repo-root', repoRoot
            ]);
            // Match the native local queue and keep only this test's generated command files out of fixture Git.
            fs.appendFileSync(path.join(repoRoot, '.gitignore'), `\n/TASK.md\n/garda-agent-orchestrator/\n/${first}-commands.md\n/${last}-commands.md\n/${outerLast}-commands.md\n`);
            const secondSource = 'src/second.ts', outerSource = 'src/third.ts';
            fs.writeFileSync(path.join(repoRoot, outerSource), 'export const third = 1;\n');
            fs.writeFileSync(path.join(repoRoot, secondSource), 'export const second = 1;\n');
            initializeGitRepo(repoRoot);
            fs.appendFileSync(path.join(repoRoot, 'src/app.ts'), '\nexport const first = 2;\n');
            runGit(repoRoot, ['add', '--', 'src/app.ts']);
            const firstPreflight = await prepareCompletionReadyTask(repoRoot, first, 'Finish the first required child', 'src/app.ts', true);
            registerParentCompletionContract(repoRoot, parent);
            registerParentCompletionContract(repoRoot, outer);
            // A historical successful check freezes a requirement; it is not current combined-source evidence.
            appendMandatoryTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), retainedValidation,
                'FULL_SUITE_VALIDATION_PASSED', 'PASS', 'Isolated prior validation fixture.',
                { command: 'node original-check.cjs' }, { actor: 'gate' });
            const retainedContract = registerParentCompletionContract(repoRoot, retainedValidation);
            assert.deepEqual(retainedContract.original_commands, ['node original-check.cjs']);
            assert.deepEqual(retainedContract.unresolved_failures, []);
            const eventsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events');
            const parentTimeline = path.join(eventsRoot, parent + '.jsonl');
            const beforeParentPublication = fs.readFileSync(parentTimeline);
            assert.equal(resolveLocalCommitAvailability(repoRoot).enabled, false);
            const head = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
            await close(first, firstPreflight);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, first), 'DONE');
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parent), 'DECOMPOSED');
            const earlierAudit = buildTaskAuditSummary({ repoRoot, taskId: first });
            assert.equal(earlierAudit.status, 'PASS', JSON.stringify(earlierAudit.blockers));
            assert.equal(earlierAudit.point_in_time_snapshot.status, 'STABLE');
            const earlierScope = earlierAudit.final_closeout.implementation_summary;
            assert.notEqual(earlierScope.scope_content_sha256, earlierScope.worktree_scope_content_sha256);
            fs.writeFileSync(path.join(repoRoot, secondSource), 'export const second = 2;\n');
            const lastPreflight = await prepareCompletionReadyTask(repoRoot, last, 'Finish the last required child', secondSource);
            await close(last, lastPreflight);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, last), 'DONE');
            const parentStatus = readTaskQueueStatusFromTaskFile(repoRoot, parent);
            assert.equal(parentStatus, 'DONE', parentStatus === 'DONE' ? undefined
                : inspectParentCompletion(repoRoot, parent, { requireChildCompletion: true })?.violations.join(' | '));
            const completionEvents = (id: string) => readTaskTimelineEvents(repoRoot, id)
                .filter(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED');
            assert.equal(completionEvents(parent).length, 1);
            const parentDetails = completionEvents(parent)[0].details as Record<string, unknown>;
            const directChildRefs = [first, last].map(taskId => {
                const childEvent = readTaskTimelineEvents(repoRoot, taskId).find(event => event.event_type === 'COMPLETION_GATE_PASSED');
                const integrity = childEvent?.integrity as Record<string, unknown> | undefined;
                assert.ok(integrity?.event_sha256);
                return { taskId, sequence: integrity.task_sequence, sha256: integrity.event_sha256 };
            });
            assert.deepEqual(parentDetails.native_child_completions, directChildRefs);
            const parentAudit = buildTaskAuditSummary({ repoRoot, taskId: parent });
            assert.equal(parentAudit.status, 'PASS', JSON.stringify(parentAudit.blockers));
            assert.deepEqual(parentAudit.final_closeout.aggregate_acceptance?.accepted_children, directChildRefs.map(child => ({
                task_id: child.taskId, basis: 'native-completion', completion_event_sha256: child.sha256
            })));
            const reviews = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
            const earlierReport = path.join(reviews, first + '-final-closeout.json');
            const earlierBytes = fs.readFileSync(earlierReport);
            try {
                fs.copyFileSync(path.join(reviews, last + '-final-closeout.json'), earlierReport);
                assert.equal(inspectParentCompletion(repoRoot, parent)?.ready, false);
            } finally { fs.writeFileSync(earlierReport, earlierBytes); }
            const firstSource = path.join(repoRoot, 'src/app.ts');
            const firstSourceBytes = fs.readFileSync(firstSource);
            try {
                fs.appendFileSync(firstSource, '\n// Later edit of another task\n');
                const later = inspectParentCompletion(repoRoot, parent);
                assert.equal(later?.ready, true, later?.violations.join(' | '));
            } finally { fs.writeFileSync(firstSource, firstSourceBytes); }
            const publishParent = () => transitionDecomposedParentsToDone({
                repoRoot, eventsRoot, rootTaskId: parent, taskIds: [parent],
                nativeAutoClose: { requireChildCompletion: true }
            });
            assert.equal(publishParent().outcome, 'already_synced');
            assert.equal(completionEvents(parent).length, 1);
            // Recreate both interruption boundaries using only the isolated fixture.
            const queue = path.join(repoRoot, 'TASK.md');
            const signedParent = fs.readFileSync(parentTimeline);
            const markParentDecomposed = (queueText: string) => queueText.split(/\r?\n/u).map(line => {
                if (!line.includes('| ' + parent + ' |')) return line;
                const replaced = replaceTaskMdTableCell(line, 1, formatTaskQueueStatusCell(line.split('|')[2], 'DECOMPOSED'));
                assert.ok(replaced);
                return replaced;
            }).join(queueText.includes('\r\n') ? '\r\n' : '\n');
            fs.writeFileSync(queue, markParentDecomposed(fs.readFileSync(queue, 'utf8')));
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parent), 'DECOMPOSED');
            const restoredDisplay = publishParent();
            assert.equal(restoredDisplay.outcome, 'updated', restoredDisplay.error_message ?? undefined);
            assert.deepEqual(fs.readFileSync(parentTimeline), signedParent);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parent), 'DONE');

            fs.writeFileSync(parentTimeline, beforeParentPublication);
            assert.equal(completionEvents(parent).length, 0);
            const io = require('../../../../../../src/gate-runtime/timeline/task-events-io') as
                typeof import('../../../../../../src/gate-runtime/timeline/task-events-io');
            const originalAppend = io.appendMandatoryTaskEvent;
            const interleave = mock.method(io, 'appendMandatoryTaskEvent', (...args: Parameters<typeof originalAppend>) => {
                if (args[1] === parent && args[2] === 'DECOMPOSED_PARENT_COMPLETED') {
                    // The proof of a finished child is replaced just before the canonical append.
                    fs.copyFileSync(path.join(reviews, last + '-final-closeout.json'), earlierReport);
                }
                return originalAppend(...args);
            });
            try {
                assert.equal(publishParent().outcome, 'write_failed');
                assert.equal(completionEvents(parent).length, 0);
            } finally { interleave.mock.restore(); fs.writeFileSync(earlierReport, earlierBytes); }
            const restoredReceipt = publishParent();
            assert.equal(restoredReceipt.outcome, 'updated', restoredReceipt.error_message ?? undefined);
            assert.equal(completionEvents(parent).length, 1);
            assert.deepEqual(completionEvents(parent)[0].details && (completionEvents(parent)[0].details as Record<string, unknown>).native_child_completions,
                directChildRefs);
            assert.equal(publishParent().outcome, 'already_synced');
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, retainedValidation), 'DECOMPOSED');
            assert.equal(completionEvents(retainedValidation).length, 0);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, outer), 'DECOMPOSED');
            fs.writeFileSync(path.join(repoRoot, outerSource), 'export const third = 2;\n');
            const outerPreflight = await prepareCompletionReadyTask(repoRoot, outerLast, 'Finish the independently scoped outer sibling', outerSource);
            await close(outerLast, outerPreflight);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, outerLast), 'DONE');
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, outer), 'DONE',
                inspectParentCompletion(repoRoot, outer, { requireChildCompletion: true })?.violations.join(' | '));
            assert.equal(completionEvents(outer).length, 1);
            const outerAudit = buildTaskAuditSummary({ repoRoot, taskId: outer });
            assert.equal(outerAudit.status, 'PASS', JSON.stringify(outerAudit.blockers));
            for (const id of [first, last, outerLast]) {
                const timeline = readTaskTimelineEvents(repoRoot, id);
                assert.equal(timeline.filter(event => event.event_type === 'COMPLETION_GATE_PASSED').length, 1);
                assert.equal(timeline.some(event => event.event_type === 'TASK_SOURCE_COMMIT_ACCEPTED'), false);
            }
            assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim(), head);

            // A leaf's revoked acceptance cannot be reused even if its queue display still says DONE.
            const leafTimeline = path.join(eventsRoot, first + '.jsonl');
            const acceptedLeafTimeline = fs.readFileSync(leafTimeline);
            try {
                appendMandatoryTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), first,
                    'STATUS_CHANGED', 'INFO', 'Isolated canonical child status reversal.',
                    { previous_status: 'DONE', new_status: 'IN_PROGRESS' }, { actor: 'orchestrator' });
                assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, first), 'DONE');
                const revokedLeaf = inspectParentCompletion(repoRoot, parent, { requireChildCompletion: true });
                assert.equal(revokedLeaf?.ready, false);
                assert.match(revokedLeaf?.violations.join(' ') ?? '', /Child completion was revoked/u);
            } finally { fs.writeFileSync(leafTimeline, acceptedLeafTimeline); }

            // Unlike a stale display, signed canonical revocation cannot reuse the old receipt.
            appendMandatoryTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), parent,
                'STATUS_CHANGED', 'INFO', 'Isolated canonical parent status reversal.',
                { previous_status: 'DONE', new_status: 'DECOMPOSED' }, { actor: 'orchestrator' });
            fs.writeFileSync(queue, markParentDecomposed(fs.readFileSync(queue, 'utf8')));
            const revokedTimeline = fs.readFileSync(parentTimeline);
            const refused = publishParent();
            assert.equal(refused.outcome, 'write_failed');
            assert.match(refused.error_message ?? '', /revoked by a later native lifecycle event/u);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parent), 'DECOMPOSED');
            assert.equal(buildTaskAuditSummary({ repoRoot, taskId: parent }).status, 'BLOCKED');
            assert.equal(buildTaskAuditSummary({ repoRoot, taskId: outer }).status, 'BLOCKED');
            assert.deepEqual(fs.readFileSync(parentTimeline), revokedTimeline);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    test('final native child closes a mixed parent with previously accepted SOURCE and no new commit', async () => {
        const repoRoot = createTempRepo();
        const outer = 'T-904-mixed-parent', legacy = outer + '-1', sibling = outer + '-2';
        const first = legacy + '-1', second = legacy + '-2';
        const bundle = path.join(repoRoot, 'garda-agent-orchestrator');
        const eventsRoot = path.join(bundle, 'runtime', 'task-events');
        const sourceFiles = ['src/legacy-first.cjs', 'src/legacy-second.cjs', 'src/native-peer.cjs'];
        const children = [first, second, sibling];
        const row = (id: string, title: string) => `| ${id} | TODO | P1 | workflow | ${title} | local | 2026-10-22 | default | Complete through the normal gates. |`;
        const parentRow = (id: string, title: string, links: string[]) =>
            `| ${id} | DECOMPOSED | P1 | workflow | ${title} | local | 2026-10-22 | default | Decomposition source: manual-operator; child tasks: ${links.join(', ')}; |`;
        const timeline = (id: string) => readTaskTimelineEvents(repoRoot, id);
        try {
            const leaves = [row(first, 'First previous child'), row(second, 'Second previous child'), row(sibling, 'Native peer')];
            writeTaskQueueRows(repoRoot, leaves);
            // Use the real checkout's local-bundle ignore boundary before the fixture baseline.
            fs.appendFileSync(path.join(repoRoot, '.gitignore'), '\n/TASK.md\n/garda-agent-orchestrator/\n'
                + children.map(id => `/${id}-commands.md`).join('\n') + '\n');
            for (const name of sourceFiles) fs.writeFileSync(path.join(repoRoot, name), 'module.exports = 1;\n');
            seedInitAnswers(repoRoot);
            initializeGitRepo(repoRoot);
            const setFixtureCommitPermission = (enabled: boolean) => handleSet({ targetRoot: repoRoot, localCommitEnabled: String(enabled),
                json: true, operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
            setFixtureCommitPermission(true);
            const close = async (id: string, file: string) => {
                fs.writeFileSync(path.join(repoRoot, file), 'module.exports = 2;\n');
                const preflightPath = await prepareCompletionReadyTask(repoRoot, id, `Close isolated child ${id}`, file);
                await handleCompletionGate(['--preflight-path', preflightPath, '--task-id', id, '--repo-root', repoRoot]);
                assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, id), 'DONE');
            };
            for (const [index, id] of [first, second].entries()) {
                const file = sourceFiles[index];
                await close(id, file);
                runGit(repoRoot, ['add', '--', file]);
                const ready = buildTaskAuditSummary({ repoRoot, taskId: id });
                assert.equal(ready.status, 'PASS', JSON.stringify(ready.blockers));
                assert.equal(await runHumanCommitCommand(['--task-id', id, '-m', `test: accepted ${id}`], { cwd: repoRoot }), 0);
                assert.ok(timeline(id).some(event => event.event_type === 'TASK_SOURCE_COMMIT_ACCEPTED'));
            }
            fs.appendFileSync(path.join(repoRoot, 'TASK.md'), '\n'
                + parentRow(legacy, 'Previously accepted SOURCE parent', [first, second]) + '\n'
                + parentRow(outer, 'Mixed parent', [legacy, sibling]) + '\n');
            appendMandatoryTaskEvent(bundle, legacy, 'FULL_SUITE_VALIDATION_FAILED', 'FAIL', 'Isolated previous original validation failure.',
                { command: `node --check ${sourceFiles[0]}` }, { actor: 'gate' });
            const legacyContract = registerParentCompletionContract(repoRoot, legacy);
            registerParentCompletionContract(repoRoot, outer);
            assert.equal((await runParentValidation(repoRoot, legacy, 0)).status, 'PASSED');
            const prior = transitionDecomposedParentsToDone({ repoRoot, eventsRoot, rootTaskId: legacy, taskIds: [legacy],
                nativeAutoClose: { sourceOnly: true } });
            assert.equal(prior.outcome, 'updated', prior.error_message ?? undefined);
            const priorReceipt = timeline(legacy).find(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED');
            assert.ok(priorReceipt);
            assert.equal((priorReceipt.details as Record<string, unknown>).native_child_completions, undefined);
            const queue = path.join(repoRoot, 'TASK.md');
            const originalQueue = fs.readFileSync(queue, 'utf8');
            fs.writeFileSync(queue, originalQueue.split(/\r?\n/u).map(line => {
                if (!line.includes('| ' + legacy + ' |')) return line;
                const changed = replaceTaskMdTableCell(line, 1, formatTaskQueueStatusCell(line.split('|')[2], 'DECOMPOSED'));
                assert.ok(changed);
                return changed;
            }).join(originalQueue.includes('\r\n') ? '\r\n' : '\n'));
            const mirror = transitionDecomposedParentsToDone({ repoRoot, eventsRoot, rootTaskId: legacy, taskIds: [legacy] });
            assert.equal(mirror.outcome, 'updated', mirror.error_message ?? undefined);
            assert.deepEqual(timeline(legacy).filter(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), [priorReceipt]);
            const head = runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim();
            await close(sibling, sourceFiles[2]);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, outer), 'DONE',
                inspectParentCompletion(repoRoot, outer, { requireChildCompletion: true })?.violations.join(' | '));
            assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']).stdout.trim(), head);
            assert.equal(timeline(sibling).some(event => event.event_type === 'TASK_SOURCE_COMMIT_ACCEPTED'), false);
            assert.deepEqual(timeline(legacy).filter(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), [priorReceipt]);
            assert.equal(buildTaskAuditSummary({ repoRoot, taskId: outer }).status, 'PASS');

            runGit(repoRoot, ['add', '--', sourceFiles[2]]);
            assert.equal(inspectParentCompletion(repoRoot, outer, { requireChildCompletion: true })?.ready, false);
            runGit(repoRoot, ['restore', '--staged', '--', sourceFiles[2]]);
            assert.equal(inspectParentCompletion(repoRoot, outer, { requireChildCompletion: true })?.ready, true);
            setFixtureCommitPermission(false);
            assert.throws(() => readAcceptedParentChildren(repoRoot, legacyContract), /requires current audited workspace authority/u);
            assert.equal(inspectParentCompletion(repoRoot, outer, { requireChildCompletion: true })?.ready, false);
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    test('the native finalization of an aggregate correction considers its authenticated parent without a row link', async (t) => {
        const fixture = await parentFixture({ enabled: true });
        try {
            registerParentCompletionContract(fixture.root, PARENT_ID);
            const input = prepareParentAuditReview(fixture.root, PARENT_ID);
            const identity = 'agent:isolated-correction-finalization';
            recordParentReviewerStarted(fixture.root, PARENT_ID, identity, parentRecordDigest(input), 'collaboration.spawn_agent');
            fs.writeFileSync(input.output_path, JSON.stringify(outputFor(input, true)));
            const correction = completeParentAuditReview(fixture.root, PARENT_ID, identity).follow_up_task_id;
            assert.ok(correction);
            const queue = path.join(fixture.root, 'TASK.md');
            const text = fs.readFileSync(queue, 'utf8');
            assert.ok(!text.split('\n').find(line => line.startsWith('| ' + PARENT_ID + ' |'))?.includes(correction));
            fs.writeFileSync(queue, text.split('\n').map(line => {
                if (!line.startsWith('| ' + correction + ' |')) return line;
                const changed = replaceTaskMdTableCell(line, 1, formatTaskQueueStatusCell(line.split('|')[2], 'IN_REVIEW'));
                assert.ok(changed);
                return changed;
            }).join('\n'));
            const preflightPath = path.join(fixture.reviews, correction + '-preflight.json');
            const completionEventDetails = { status: 'PASSED', outcome: 'PASS', preflight_path: preflightPath,
                timeline_path: path.join(fixture.bundle, 'runtime/task-events', correction + '.jsonl'), violations: [] };
            appendMandatoryTaskEvent(fixture.bundle, correction, 'COMPLETION_GATE_PASSED', 'PASS',
                'Isolated earlier completion before queue publication.', completionEventDetails);
            await publishChild(fixture.root, correction, 'first.ts', 'export const first = 3;\n');
            // Isolate report rendering while exercising the same authenticated legacy SOURCE retry and queue transition.
            t.mock.method(taskAudit, 'buildTaskAuditSummary', () => ({ status: 'PASS', final_closeout: {
                status: 'READY', artifact_state: 'MATERIALIZED', artifact_paths: {}
            } }));
            t.mock.method(closeoutSync, 'synchronizeFinalCloseoutArtifacts', () => undefined);
            const result = await reconcileSuccessfulCompletionFinalizationAsync({
                repoRoot: fixture.root, taskId: correction, preflightPath, completionEventDetails
            });
            assert.deepEqual(result.decomposed_parent_status_sync.updated_task_ids, [PARENT_ID]);
            assert.equal(readTaskQueueStatusFromTaskFile(fixture.root, correction), 'DONE');
            assert.equal(readTaskQueueStatusFromTaskFile(fixture.root, PARENT_ID), 'DONE');
        } finally { t.mock.restoreAll(); cleanupParentFixtures(); }
    });

    test('completion-gate does not count a handwritten DONE sibling as accepted', async () => {
        const repoRoot = createTempRepo();
        const parentTaskId = 'T-903-native-pending-parent', taskId = `${parentTaskId}-1`, sibling = `${parentTaskId}-2`;
        const retained = 'T-903-retained-pending-parent';
        try {
            writeTaskQueueRows(repoRoot, [
                `| ${parentTaskId} | DECOMPOSED | P1 | workflow | Parent | local | 2026-10-22 | default | Decomposition source: manual-operator; child tasks: ${taskId}, ${sibling}; |`,
                `| ${retained} | DECOMPOSED | P1 | workflow | Retained parent | local | 2026-10-22 | default | Execute child tasks \`${taskId}\`, \`${sibling}\` through normal gates. |`,
                `| ${taskId} | TODO | P1 | workflow | Child | local | 2026-10-22 | default | Complete the child. |`,
                `| ${sibling} | DONE | P1 | workflow | Sibling | local | 2026-10-22 | default | Prior child. |`
            ]);
            const preflightPath = await prepareCompletionReadyTask(repoRoot, taskId, 'Do not accept an unrelated handwritten child state');
            registerParentCompletionContract(repoRoot, parentTaskId);
            await handleCompletionGate(['--preflight-path', preflightPath, '--task-id', taskId, '--repo-root', repoRoot]);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
            assert.equal(readTaskTimelineEvents(repoRoot, taskId).some(event => event.event_type === 'COMPLETION_GATE_PASSED'), true);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parentTaskId), 'DECOMPOSED');
            assert.equal(inspectParentCompletion(repoRoot, parentTaskId)?.ready, false);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, retained), 'DECOMPOSED');
            for (const id of [parentTaskId, retained]) {
                assert.equal(readOptionalTaskTimelineEvents(repoRoot, id).some(event => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'), false);
            }
        } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
    });

    test('completion-gate leaves a linked decomposed parent open when another explicit child is not DONE', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-parent-incomplete-child';
        const siblingTaskId = 'T-903-parent-incomplete-sibling';
        const parentTaskId = 'T-903-parent-incomplete';
        writeTaskQueueRows(repoRoot, [
            `| ${parentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${taskId}\` and \`${siblingTaskId}\` through normal gates. |`,
            `| ${taskId} | 🟦 TODO | P1 | workflow | Child | gpt-5.5 | 2026-05-06 | default | Complete the child. |`,
            `| ${siblingTaskId} | 🟦 TODO | P1 | workflow | Sibling child | gpt-5.5 | 2026-05-06 | default | Still pending. |`
        ]);
        const preflightPath = await prepareCompletionReadyTask(
            repoRoot,
            taskId,
            'Keep parent decomposed while a sibling child remains open'
        );

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, siblingTaskId), 'TODO');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parentTaskId), 'DECOMPOSED');
        assert.equal(
            readOptionalTaskTimelineEvents(repoRoot, parentTaskId)
                .some((event) => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
            false
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate auto-completes nested decomposed parents after the leaf child closes', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-nested-leaf';
        const nestedParentTaskId = 'T-903-nested-parent';
        const rootParentTaskId = 'T-903-root-parent';
        writeTaskQueueRows(repoRoot, [
            `| ${rootParentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Root parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${nestedParentTaskId}\` through normal gates. |`,
            `| ${nestedParentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Nested parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${taskId}\` through normal gates. |`,
            `| ${taskId} | 🟦 TODO | P1 | workflow | Leaf child | gpt-5.5 | 2026-05-06 | default | Complete the leaf child. |`
        ]);
        const preflightPath = await prepareCompletionReadyTask(
            repoRoot,
            taskId,
            'Auto-close nested decomposed parents after leaf completion'
        );

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, nestedParentTaskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, rootParentTaskId), 'DONE');
        for (const parentTaskId of [nestedParentTaskId, rootParentTaskId]) {
            assert.equal(
                readTaskTimelineEvents(repoRoot, parentTaskId)
                    .some((event) => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
                true
            );
        }

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate rolls back child finalization when decomposed parent auto-close cannot append mandatory evidence', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-parent-auto-close-rollback-child';
        const parentTaskId = 'T-903-parent-auto-close-rollback';
        writeTaskQueueRows(repoRoot, [
            `| ${parentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${taskId}\` through normal gates. |`,
            `| ${taskId} | 🟦 TODO | P1 | workflow | Child | gpt-5.5 | 2026-05-06 | default | Complete the child. |`
        ]);
        const preflightPath = await prepareCompletionReadyTask(
            repoRoot,
            taskId,
            'Rollback child completion when parent auto-close evidence fails'
        );
        const validationRun = createFailedValidationRun(repoRoot, taskId);
        const parentValidationRun = createFailedValidationRun(repoRoot, parentTaskId);
        const validationResultPath = path.join(validationRun.reportsDir, 'result.json');
        const validationResultBefore = fs.readFileSync(validationResultPath, 'utf8');
        const parentTimelinePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${parentTaskId}.jsonl`
        );
        const mutableFs = require('node:fs') as typeof fs;
        const originalOpenSync = mutableFs.openSync;
        mutableFs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
            const opensForAppend = typeof flags === 'number'
                ? (flags & fs.constants.O_APPEND) !== 0
                : String(flags).includes('a');
            if (opensForAppend && typeof filePath === 'string' && path.resolve(filePath) === path.resolve(parentTimelinePath)) {
                throw new Error('Injected decomposed parent event append failure');
            }
            return originalOpenSync(filePath, flags, mode);
        }) as typeof fs.openSync;

        try {
            const error = await captureExpectedAsyncError(async () => {
                await handleCompletionGate([
                    '--preflight-path', preflightPath,
                    '--task-id', taskId,
                    '--repo-root', repoRoot
                ]);
            });
            assert.match(error.message, /mandatory decomposed parent auto-close failed/i);
        } finally {
            mutableFs.openSync = originalOpenSync;
        }

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parentTaskId), 'DECOMPOSED');
        assert.equal(fs.existsSync(validationRun.scratchDir), true, 'rollback must preserve failed validation scratch');
        assert.equal(fs.existsSync(parentValidationRun.scratchDir), true);
        const failedAttemptEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            failedAttemptEvents.some((event) => event.event_type === 'COMPLETION_GATE_PASSED'),
            false
        );

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, parentTaskId), 'DONE');
        assert.equal(fs.existsSync(validationRun.scratchDir), false);
        assert.equal(fs.existsSync(parentValidationRun.scratchDir), false);
        assert.equal(fs.readFileSync(validationResultPath, 'utf8'), validationResultBefore);
        assert.equal(
            readTaskTimelineEvents(repoRoot, parentTaskId)
                .some((event) => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
            true
        );

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate rolls back earlier nested parent evidence when a later parent auto-close fails', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-nested-rollback-leaf';
        const nestedParentTaskId = 'T-903-nested-rollback-parent';
        const rootParentTaskId = 'T-903-root-rollback-parent';
        writeTaskQueueRows(repoRoot, [
            `| ${rootParentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Root parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${nestedParentTaskId}\` through normal gates. |`,
            `| ${nestedParentTaskId} | 🟪 DECOMPOSED | P1 | workflow | Nested parent | gpt-5.5 | 2026-05-06 | default | Execute child tasks \`${taskId}\` through normal gates. |`,
            `| ${taskId} | 🟦 TODO | P1 | workflow | Leaf child | gpt-5.5 | 2026-05-06 | default | Complete the leaf child. |`
        ]);
        const preflightPath = await prepareCompletionReadyTask(
            repoRoot,
            taskId,
            'Rollback nested parent evidence when root parent auto-close fails'
        );
        const rootParentTimelinePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${rootParentTaskId}.jsonl`
        );
        const mutableFs = require('node:fs') as typeof fs;
        const originalOpenSync = mutableFs.openSync;
        mutableFs.openSync = ((filePath: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode): number => {
            const opensForAppend = typeof flags === 'number'
                ? (flags & fs.constants.O_APPEND) !== 0
                : String(flags).includes('a');
            if (opensForAppend && typeof filePath === 'string' && path.resolve(filePath) === path.resolve(rootParentTimelinePath)) {
                throw new Error('Injected root parent event append failure');
            }
            return originalOpenSync(filePath, flags, mode);
        }) as typeof fs.openSync;

        try {
            const error = await captureExpectedAsyncError(async () => {
                await handleCompletionGate([
                    '--preflight-path', preflightPath,
                    '--task-id', taskId,
                    '--repo-root', repoRoot
                ]);
            });
            assert.match(error.message, /mandatory decomposed parent auto-close failed/i);
        } finally {
            mutableFs.openSync = originalOpenSync;
        }

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, nestedParentTaskId), 'DECOMPOSED');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, rootParentTaskId), 'DECOMPOSED');
        assert.equal(
            readOptionalTaskTimelineEvents(repoRoot, nestedParentTaskId)
                .some((event) => event.event_type === 'DECOMPOSED_PARENT_COMPLETED'),
            false,
            'nested parent completion evidence must be removed when the later root parent close fails'
        );
        assert.equal(
            readOptionalTaskTimelineEvents(repoRoot, rootParentTaskId)
                .some((event) => event.event_type === 'STATUS_CHANGED'),
            false,
            'root parent status evidence must not survive the failed close attempt'
        );

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, nestedParentTaskId), 'DONE');
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, rootParentTaskId), 'DONE');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate rerun repairs missing STATUS_CHANGED finalization without duplicating completion pass evidence', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-completion-status-event-repair';
        seedTaskQueue(repoRoot, taskId, '🟦 TODO');
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId);
        const commandsPath = path.join(repoRoot, 'commands-completion-status-event-repair.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Repair missing STATUS_CHANGED finalization on completion rerun'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Completion finalization repair regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);
        const taskEventsIoModule = loadTaskEventsIoModule();
        const originalAppendTaskEventAsync = taskEventsIoModule.appendTaskEventAsync;
        taskEventsIoModule.appendTaskEventAsync = async (...args: unknown[]) => {
            if (String(args[2] || '') === 'STATUS_CHANGED') {
                throw new Error('Injected STATUS_CHANGED append failure');
            }
            return originalAppendTaskEventAsync(...args);
        };

        try {
            const error = await captureExpectedAsyncError(async () => {
                await handleCompletionGate([
                    '--preflight-path', preflightPath,
                    '--task-id', taskId,
                    '--repo-root', repoRoot
                ]);
            });
            assert.match(error.message, /mandatory STATUS_CHANGED append failed/i);
            assert.match(error.message, /gate completion-gate/i);
        } finally {
            taskEventsIoModule.appendTaskEventAsync = originalAppendTaskEventAsync;
        }

        const failedAttemptEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            failedAttemptEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            0,
            'completion pass must not be recorded before finalization reconciliation succeeds'
        );
        assert.equal(
            failedAttemptEvents.filter((event) => (
                event.event_type === 'STATUS_CHANGED'
                && typeof (event.details as Record<string, unknown> | undefined)?.new_status === 'string'
                && String((event.details as Record<string, unknown>).new_status).toUpperCase() === 'DONE'
            )).length,
            0,
            'DONE status transition must not be recorded when STATUS_CHANGED append failed'
        );
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        const repairedEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            repairedEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            1
        );
        assert.equal(
            repairedEvents.filter((event) => (
                event.event_type === 'STATUS_CHANGED'
                && typeof (event.details as Record<string, unknown> | undefined)?.new_status === 'string'
                && String((event.details as Record<string, unknown>).new_status).toUpperCase() === 'DONE'
            )).length,
            1
        );
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate rerun repairs missing TASK.md DONE sync without duplicating STATUS_CHANGED telemetry', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-completion-task-queue-repair';
        seedTaskQueue(repoRoot, taskId, '🟦 TODO');
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId);
        const commandsPath = path.join(repoRoot, 'commands-completion-task-queue-repair.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Repair missing TASK.md DONE sync on completion rerun'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Completion task queue repair regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        // Simulate the row disappearing after criteria validation but before finalization sync.
        const originalSync = taskQueueSync.syncTaskQueueStatusDetailed;
        let removedRow = false;
        mock.method(taskQueueSync, 'syncTaskQueueStatusDetailed', (...args: Parameters<typeof originalSync>) => {
            if (!removedRow && path.resolve(args[0]) === path.resolve(repoRoot)) {
                removedRow = true;
                fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
                    '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
                    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
                ].join('\n'), 'utf8');
            }
            return originalSync(...args);
        });
        try {
            const error = await captureExpectedAsyncError(async () => {
                await handleCompletionGate([
                    '--preflight-path', preflightPath,
                    '--task-id', taskId,
                    '--repo-root', repoRoot
                ]);
            });
            assert.match(error.message, /TASK\.md queue state could not be reconciled to DONE/i);
            assert.match(error.message, /gate completion-gate/i);
        } finally {
            mock.restoreAll();
        }
        assert.equal(removedRow, true);

        const failedAttemptEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            failedAttemptEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            0,
            'completion pass must not be recorded before TASK.md queue reconciliation succeeds'
        );
        assert.equal(
            failedAttemptEvents.filter((event) => (
                event.event_type === 'STATUS_CHANGED'
                && typeof (event.details as Record<string, unknown> | undefined)?.new_status === 'string'
                && String((event.details as Record<string, unknown>).new_status).toUpperCase() === 'DONE'
            )).length,
            0,
            'STATUS_CHANGED to DONE must not be recorded before TASK.md queue reconciliation succeeds'
        );

        seedTaskQueue(repoRoot, taskId, '🟧 IN_REVIEW');
        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        const repairedEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            repairedEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            1
        );
        assert.equal(
            repairedEvents.filter((event) => (
                event.event_type === 'STATUS_CHANGED'
                && typeof (event.details as Record<string, unknown> | undefined)?.new_status === 'string'
                && String((event.details as Record<string, unknown>).new_status).toUpperCase() === 'DONE'
            )).length,
            1,
            'repair rerun must reuse the existing DONE status transition instead of appending a duplicate'
        );
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    test('completion-gate restores the TASK.md snapshot after a partial write failure during DONE sync', async () => {
        const repoRoot = createTempRepo();
        const taskId = 'T-903-completion-task-queue-write-rollback';
        seedTaskQueue(repoRoot, taskId, '🟦 TODO');
        seedInitAnswers(repoRoot);
        const preflightPath = writePreflight(repoRoot, taskId);
        const commandsPath = path.join(repoRoot, 'commands-completion-task-queue-write-rollback.md');
        const outputFiltersPath = writeBudgetOutputFilters(repoRoot);
        fs.writeFileSync(commandsPath, [
            '### Compile Gate (Mandatory)',
            '```bash',
            'node -e "console.log(\'build ok\')"',
            '```'
        ].join('\n'), 'utf8');

        runEnterTaskMode({
            repoRoot,
            taskId,
            taskSummary: 'Restore TASK.md snapshot after a partial queue write failure'
        });
        loadTaskEntryRulePack(repoRoot, taskId);
        runHandshakeForTask(repoRoot, taskId);
        runShellSmokeForTask(repoRoot, taskId);
        loadPostPreflightRulePack(repoRoot, taskId, preflightPath);

        await runCompileGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            commandsPath,
            outputFiltersPath,
            emitMetrics: false
        });
        writeCleanReviewArtifact(repoRoot, taskId, 'code', 'REVIEW PASSED');

        const reviewResult = runRequiredReviewsCheckCommand({
            repoRoot,
            taskId,
            preflightPath,
            codeReviewVerdict: 'REVIEW PASSED',
            outputFiltersPath,
            emitMetrics: false
        });
        assert.equal(reviewResult.exitCode, 0, JSON.stringify(reviewResult, null, 2));

        const docImpactResult = runDocImpactGateCommand({
            repoRoot,
            taskId,
            preflightPath,
            decision: 'NO_DOC_UPDATES',
            behaviorChanged: false,
            changelogUpdated: false,
            rationale: 'Completion TASK.md write rollback regression fixture only.',
            emitMetrics: false
        });
        assert.equal(docImpactResult.exitCode, 0);

        const taskPath = path.join(repoRoot, 'TASK.md');
        const baselineTaskContent = fs.readFileSync(taskPath, 'utf8');
        const fsModule = require('node:fs') as {
            renameSync: typeof fs.renameSync;
        };
        const originalRenameSync = fsModule.renameSync;
        let injectedWriteFailureConsumed = false;
        fsModule.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
            if (
                !injectedWriteFailureConsumed
                && path.resolve(String(newPath)) === path.resolve(taskPath)
            ) {
                injectedWriteFailureConsumed = true;
                originalRenameSync(oldPath, newPath);
                throw new Error('Injected TASK.md write failure');
            }
            return originalRenameSync(oldPath, newPath);
        }) as typeof fsModule.renameSync;

        try {
            const error = await captureExpectedAsyncError(async () => {
                await handleCompletionGate([
                    '--preflight-path', preflightPath,
                    '--task-id', taskId,
                    '--repo-root', repoRoot
                ]);
            });
            assert.match(error.message, /TASK\.md queue state could not be reconciled to DONE/i);
        } finally {
            fsModule.renameSync = originalRenameSync;
        }

        assert.equal(
            fs.readFileSync(taskPath, 'utf8'),
            baselineTaskContent,
            'TASK.md must be restored to its pre-finalization snapshot after a partial write failure'
        );

        const failedAttemptEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            failedAttemptEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            0
        );
        assert.equal(
            failedAttemptEvents.filter((event) => (
                event.event_type === 'STATUS_CHANGED'
                && typeof (event.details as Record<string, unknown> | undefined)?.new_status === 'string'
                && String((event.details as Record<string, unknown>).new_status).toUpperCase() === 'DONE'
            )).length,
            0
        );
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');

        await handleCompletionGate([
            '--preflight-path', preflightPath,
            '--task-id', taskId,
            '--repo-root', repoRoot
        ]);

        const repairedEvents = readTaskTimelineEvents(repoRoot, taskId);
        assert.equal(
            repairedEvents.filter((event) => event.event_type === 'COMPLETION_GATE_PASSED').length,
            1
        );
        assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');

        fs.rmSync(repoRoot, { recursive: true, force: true });
    });

    for (const failurePoint of ['final report', 'TASK.md publication'] as const) {
        test(`completion-gate rollback after a ${failurePoint} failure keeps a parallel change of another task`, async (t) => {
            const repoRoot = createTempRepo();
            t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
            const taskId = 'T-903-parallel-rollback';
            const otherTaskId = 'T-904-parallel-other';
            writeTaskQueueRows(repoRoot, [
                `| ${taskId} | 🟦 TODO | P1 | workflow | Closing task | gpt-5.5 | 2026-05-06 | default | Close this task. |`,
                `| ${otherTaskId} | 🟦 TODO | P1 | workflow | Other task | gpt-5.5 | 2026-05-06 | default | Work in parallel. |`
            ]);
            const preflightPath = await prepareCompletionReadyTask(repoRoot, taskId, 'Keep parallel queue changes after a failed closeout');
            const taskPath = path.join(repoRoot, 'TASK.md');
            const queueBefore = fs.readFileSync(taskPath, 'utf8');
            const changeOtherTask = (queue: string) => queue.replace(`| ${otherTaskId} | 🟦 TODO |`, `| ${otherTaskId} | 🟨 IN_PROGRESS |`);
            const failedPath = failurePoint === 'final report'
                ? path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews', `${taskId}-final-user-report.md`)
                : taskPath;
            const mutableFs = require('node:fs') as typeof fs;
            const originalRenameSync = mutableFs.renameSync;
            let injected = false;
            mutableFs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
                if (!injected && path.resolve(String(newPath)) === path.resolve(failedPath)) {
                    injected = true;
                    if (failurePoint === 'TASK.md publication') originalRenameSync(oldPath, newPath);
                    assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'DONE');
                    fs.writeFileSync(taskPath, changeOtherTask(fs.readFileSync(taskPath, 'utf8')), 'utf8');
                    throw new Error('Injected closeout write failure');
                }
                return originalRenameSync(oldPath, newPath);
            }) as typeof fs.renameSync;
            try {
                await captureExpectedAsyncError(() => handleCompletionGate([
                    '--preflight-path', preflightPath, '--task-id', taskId, '--repo-root', repoRoot
                ]));
            } finally {
                mutableFs.renameSync = originalRenameSync;
            }

            assert.equal(injected, true);
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, taskId), 'IN_REVIEW');
            assert.equal(readTaskQueueStatusFromTaskFile(repoRoot, otherTaskId), 'IN_PROGRESS');
            assert.equal(fs.readFileSync(taskPath, 'utf8'), changeOtherTask(queueBefore));
        });
    }
});
