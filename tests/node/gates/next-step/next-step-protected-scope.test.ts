import assert from 'node:assert/strict';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import { makeTempRepo, TASK_ID } from './next-step-completion-fixtures';
import { isGardaSelfGuardDenyAgentEntryForBundle } from '../../../../src/core/workflow-config';
import type { TaskQueueEntry } from '../../../../src/core/task-queue-read';
import { formatInstalledBundleMaintenanceGuidance } from '../../../../src/gates/protected-control-plane/installed-bundle-guard';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import { buildOrchestratorWorkRestartCommand } from '../../../../src/gates/next-step/next-step-lifecycle-command-builders';
import { resolveCurrentProtectedScopeRestartRoute } from '../../../../src/gates/next-step/next-step-preflight-recovery';

const CLI = 'node garda-agent-orchestrator/bin/garda.js';
const BUNDLE_FILE = 'garda-agent-orchestrator/bin/garda.js';
const WORKFLOW_CONFIG = 'garda-agent-orchestrator/live/config/workflow-config.json';
const ENABLE_TASK_RESET = 'garda workflow set --task-reset-enabled true';
const WORKFLOW_CONFIG_OWNER: TaskQueueEntry = {
    taskId: TASK_ID, status: 'TODO', area: 'workflow', title: 'Update workflow config', profile: 'balanced',
    notes: 'Explicitly owns workflow-config policy changes.'
};

function setup(changedFiles: string[], options: {
    taskMode?: Record<string, unknown> | null;
    taskEntry?: TaskQueueEntry | null;
    selfGuardDeny?: boolean;
    sharedSnapshotAvailable?: boolean;
} = {}) {
    const repoRoot = makeTempRepo();
    const taskMode = options.taskMode ?? null;
    const reads: string[] = [];
    const resolve = () => resolveCurrentProtectedScopeRestartRoute({
        repoRoot,
        cliPrefix: CLI,
        taskId: TASK_ID,
        taskMode,
        taskEntry: options.taskEntry ?? null,
        defaultExecutionProvider: null,
        readSnapshot: () => {
            reads.push('shared');
            return options.sharedSnapshotAvailable === false ? null : { changed_files: changedFiles };
        },
        readFreshSnapshot: () => {
            reads.push('fresh');
            return { changed_files: changedFiles };
        },
        isSelfGuardDeny: () => {
            reads.push('self-guard');
            return options.selfGuardDeny === true;
        }
    });
    return { repoRoot, reads, resolve };
}

function mockTaskReset(t: TestContext, enabled: boolean): () => number {
    const availability = require('../../../../src/core/task-reset-availability') as typeof import('../../../../src/core/task-reset-availability');
    const mocked = t.mock.method(availability, 'resolveTaskResetAvailability', () => ({
        enabled, configuredEnabled: enabled, auditedEnablement: enabled, configPath: WORKFLOW_CONFIG,
        disabledReason: enabled ? null : 'disabled', remediationCommand: ENABLE_TASK_RESET
    }));
    return () => mocked.mock.callCount();
}

test('every call reads the protected scope again and an ordinary scope leaves later inputs unread', t => {
    const taskResetReads = mockTaskReset(t, true);
    const changedFiles = ['src/app.ts'];
    const route = setup(changedFiles);

    assert.equal(route.resolve(), null);
    assert.deepEqual(route.reads, ['shared']);

    changedFiles.push(BUNDLE_FILE);
    assert.equal(route.resolve()?.nextGate, 'enter-task-mode');
    assert.deepEqual(route.reads, ['shared', 'shared', 'self-guard']);

    changedFiles.pop();
    assert.equal(route.resolve(), null);
    assert.deepEqual(route.reads, ['shared', 'shared', 'self-guard', 'shared']);
    assert.equal(taskResetReads(), 0);
});

test('an unavailable shared snapshot falls back to a fresh read on every call', () => {
    const route = setup([BUNDLE_FILE], { sharedSnapshotAvailable: false });

    assert.equal(route.resolve()?.nextGate, 'enter-task-mode');
    assert.equal(route.resolve()?.nextGate, 'enter-task-mode');
    assert.deepEqual(route.reads, ['shared', 'fresh', 'self-guard', 'shared', 'fresh', 'self-guard']);
});

test('declared task-mode authority needs no restart and leaves self-guard unread', () => {
    for (const { changedFile, taskMode } of [
        { changedFile: BUNDLE_FILE, taskMode: { orchestrator_work: true } },
        { changedFile: WORKFLOW_CONFIG, taskMode: { orchestrator_work: true, workflow_config_work: true } }
    ]) {
        const route = setup([changedFile], { taskMode, selfGuardDeny: true });
        assert.equal(route.resolve(), null, changedFile);
        assert.deepEqual(route.reads, ['shared'], changedFile);
    }
});

test('self-guard denial precedes workflow-config ownership and task reset', t => {
    const taskResetReads = mockTaskReset(t, true);
    const route = setup([WORKFLOW_CONFIG], { selfGuardDeny: true });

    assert.deepEqual(route.resolve(), {
        status: 'BLOCKED',
        nextGate: 'operator-maintenance',
        title: 'Garda self-guard blocks agent-owned protected control-plane work.',
        reason: `The current workspace already contains protected Garda control-plane files before classify-change: ${WORKFLOW_CONFIG}. `
            + formatInstalledBundleMaintenanceGuidance(CLI, TASK_ID),
        commands: [{ label: 'Inspect Garda installation', command: `${CLI} doctor --target-root "."` }]
    });
    assert.equal(taskResetReads(), 0);
});

test('an unowned workflow-config update previews an available task reset as an operator decision', t => {
    const taskResetReads = mockTaskReset(t, true);
    const result = setup([WORKFLOW_CONFIG]).resolve();

    assert.deepEqual(result, {
        status: 'BLOCKED',
        nextGate: 'task-reset',
        decision: 'operator',
        title: 'Reset stale task mode after an operator workflow-config update.',
        reason: `The current workspace contains operator-approved workflow-config updates outside this task's ownership: ${WORKFLOW_CONFIG}. `
            + 'Ask the operator to reset the stale lifecycle evidence for rerun, then rerun next-step to enter task mode against the approved config baseline.',
        commands: [{
            label: 'Preview task reset for fresh workflow-config baseline',
            command: `${CLI} gate task-reset --task-id "${TASK_ID}" --reopen --dry-run --repo-root "."`
        }]
    });
    const execution = readNextStepCommandExecution(result!.commands[0]);
    assert.equal(execution?.boundary, 'operator');
    assert.equal(execution?.operation, null);
    assert.equal(taskResetReads(), 1);
});

test('an unowned workflow-config update asks to enable an unavailable task reset', t => {
    const taskResetReads = mockTaskReset(t, false);
    const result = setup([WORKFLOW_CONFIG]).resolve();

    assert.deepEqual(result, {
        status: 'BLOCKED',
        nextGate: 'operator-maintenance',
        title: 'Enable audited task reset for workflow-config baseline recovery.',
        reason: `The current workspace contains operator-approved workflow-config updates outside this task's ownership: ${WORKFLOW_CONFIG}. `
            + 'Audited task reset must be enabled before the stale task-mode baseline can be replaced.',
        commands: [{ label: 'Enable task reset', command: ENABLE_TASK_RESET }]
    });
    assert.equal(readNextStepCommandExecution(result!.commands[0]), null);
    assert.equal(taskResetReads(), 1);
});

test('a protected scope restart names the missing authority and carries the complete current scope', t => {
    const taskResetReads = mockTaskReset(t, true);
    for (const { changedFiles, protectedFile, taskMode, taskEntry, workflowConfigWork } of [
        { changedFiles: [BUNDLE_FILE, 'src/app.ts'], protectedFile: BUNDLE_FILE, taskMode: null, taskEntry: null, workflowConfigWork: false },
        { changedFiles: [WORKFLOW_CONFIG, 'src/app.ts'], protectedFile: WORKFLOW_CONFIG, taskMode: null,
            taskEntry: WORKFLOW_CONFIG_OWNER, workflowConfigWork: true },
        { changedFiles: [WORKFLOW_CONFIG], protectedFile: WORKFLOW_CONFIG, taskMode: { orchestrator_work: true },
            taskEntry: WORKFLOW_CONFIG_OWNER, workflowConfigWork: true }
    ]) {
        const route = setup(changedFiles, { taskMode, taskEntry });
        const missingFlags = workflowConfigWork ? '--orchestrator-work --workflow-config-work' : '--orchestrator-work';

        assert.deepEqual(route.resolve(), {
            status: 'BLOCKED',
            nextGate: 'enter-task-mode',
            title: 'Restart task mode for protected scope before classify.',
            reason: `The current workspace already contains protected orchestrator control-plane files before classify-change: ${protectedFile}. `
                + `Task-mode evidence must declare ${missingFlags} before protected scope is classified; fresh operator approval is required.`,
            commands: [{
                label: workflowConfigWork
                    ? 'Restart task mode with workflow-config work'
                    : 'Restart task mode with orchestrator work',
                command: buildOrchestratorWorkRestartCommand(
                    route.repoRoot, CLI, TASK_ID, taskMode, changedFiles, workflowConfigWork, null
                )
            }]
        });
    }
    assert.equal(taskResetReads(), 0);
});

test('the supplied self-guard check decides even where the installed bundle policy denies agent entry', () => {
    const route = setup([BUNDLE_FILE], { selfGuardDeny: false });

    assert.equal(isGardaSelfGuardDenyAgentEntryForBundle(false, path.join(route.repoRoot, 'garda-agent-orchestrator')), true);
    assert.equal(route.resolve()?.nextGate, 'enter-task-mode');
    assert.deepEqual(route.reads, ['shared', 'self-guard']);
});
