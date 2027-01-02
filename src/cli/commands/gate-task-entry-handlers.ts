import * as path from 'node:path';
import { cleanupCompactAtTaskBoundary } from '../../core/compact/lifecycle';
import { quoteCommandValue } from '../../core/command-quoting';
import { scheduleUpdateAvailabilityCheck } from '../../lifecycle/update-availability/update-availability-worker';
import { EXIT_GATE_FAILURE } from '../exit-codes';
import { runGateCliHandler } from './gate-cli-handler';
import { readTaskQueueStatus } from './gate-flows/task/task-queue-sync';
import { buildGateCommandPrefix } from './gate-flows/task-mode/task-mode-command-format';
import {
    recordTaskModeProtectedManifestFailure,
    runRecoverTaskModeProtectedManifestCommand
} from './gate-flows/task-mode/task-mode-entry-failure';
import { TaskModePolicyEvidenceError } from './gate-flows/task-mode/task-mode-flow';
import { runEnterTaskModeCommand } from './gates';

export async function handleEnterTaskMode(gateArgv: string[]): Promise<void> {
    const defs = {
        '--task-id': { key: 'taskId', type: 'string' },
        '--claim-todo': { key: 'claimTodo', type: 'boolean' },
        '--entry-mode': { key: 'entryMode', type: 'string' },
        '--requested-depth': { key: 'requestedDepth', type: 'string' },
        '--effective-depth': { key: 'effectiveDepth', type: 'string' },
        '--task-summary': { key: 'taskSummary', type: 'string' },
        '--start-banner': { key: 'startBanner', type: 'string' },
        '--planned-changed-file': { key: 'plannedChangedFiles', type: 'string[]' },
        '--planned-changed-files': { key: 'plannedChangedFiles', type: 'string[]' },
        '--allow-active-task': { key: 'allowedActiveTasks', type: 'string[]' },
        '--orchestrator-work': { key: 'orchestratorWork', type: 'boolean' },
        '--workflow-config-work': { key: 'workflowConfigWork', type: 'boolean' },
        '--upgrade-existing-task-mode': { key: 'upgradeExistingTaskMode', type: 'boolean' },
        '--adopt-changed-review-policy': { key: 'adoptChangedReviewPolicy', type: 'string' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--provider': { key: 'provider', type: 'string' },
        '--routed-to': { key: 'routedTo', type: 'string' },
        '--actor': { key: 'actor', type: 'string' },
        '--plan-path': { key: 'planPath', type: 'string' },
        '--artifact-path': { key: 'artifactPath', type: 'string' },
        '--metrics-path': { key: 'metricsPath', type: 'string' },
        '--emit-metrics': { key: 'emitMetrics', type: 'boolean' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    };
    return runGateCliHandler(gateArgv, defs, runEnterTaskModeGate);
}

type EnterTaskModeGateOptions = Parameters<typeof runEnterTaskModeCommand>[0];

async function enterTaskModeWithBoundaryHousekeeping(
    options: EnterTaskModeGateOptions
): Promise<ReturnType<typeof runEnterTaskModeCommand>> {
    let result: ReturnType<typeof runEnterTaskModeCommand>;
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const taskId = String(options.taskId || '').trim();
    // A closed task is reopened through task-reset (which sets its row to TODO), never entered again directly.
    const entryStatus = readTaskQueueStatus(repoRoot, taskId);
    if (entryStatus === 'DONE') {
        return { exitCode: EXIT_GATE_FAILURE, startupReused: false, outputLines: ['TASK_MODE_ENTRY_REFUSED',
            `Task ${taskId} is DONE and cannot be entered again. To work on it again, preview the reopen with `
            + `${buildGateCommandPrefix(repoRoot)} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run `
            + '--repo-root "." and follow its output.'] };
    }
    // Declared baseline checks run before entry changes anything, the task queue status included; a red check stops entry.
    const baselineChecks = await import('../../gates/full-suite/baseline-checks');
    let prepared: Awaited<ReturnType<typeof baselineChecks.prepareTaskEntryBaselineChecks>>;
    try {
        prepared = await baselineChecks.prepareTaskEntryBaselineChecks(repoRoot, taskId);
        const refusal = baselineChecks.refuseRedTaskEntryBaselineChecks(prepared);
        if (refusal) return { exitCode: EXIT_GATE_FAILURE, startupReused: false, outputLines: refusal };
    } catch (error: unknown) {
        return { exitCode: EXIT_GATE_FAILURE, startupReused: false, outputLines: ['TASK_MODE_ENTRY_REFUSED',
            `Declared baseline checks could not run before task-mode entry: ${error instanceof Error ? error.message : String(error)}`] };
    }
    try {
        result = runEnterTaskModeCommand(entryStatus === 'TODO' ? { ...options, claimTodo: true } : options);
    } catch (error: unknown) {
        if (!(error instanceof TaskModePolicyEvidenceError)) throw error;
        return { exitCode: EXIT_GATE_FAILURE, startupReused: false, outputLines: ['TASK_MODE_ENTRY_REFUSED', error.message] };
    }
    if (result.exitCode === 0) {
        try {
            result.outputLines.push(...baselineChecks.recordTaskEntryBaselineChecks(repoRoot, taskId, prepared));
        } catch (error: unknown) {
            // Entry already happened: an unrecorded green only means the next entry runs the check again.
            result.outputLines.push(`BaselineChecks: green entry result not recorded (${error instanceof Error ? error.message : String(error)}).`);
        }
        const notes = await cleanupCompactAtTaskBoundary(repoRoot);
        result.outputLines.push(...notes.filter(note => note.startsWith('Compact housekeeping pending:')));
        await scheduleUpdateAvailabilityCheck(repoRoot);
    }
    return result;
}

/** The enter-task-mode gate exactly as the CLI runs it: entry, boundary housekeeping and failure capture. */
export async function runEnterTaskModeGate(
    options: EnterTaskModeGateOptions
): Promise<ReturnType<typeof runEnterTaskModeCommand>> {
    try {
        return await enterTaskModeWithBoundaryHousekeeping(options);
    } catch (error: unknown) {
        recordTaskModeProtectedManifestFailure(options as Record<string, unknown>, error);
        throw error;
    }
}

export async function handleRecoverTaskModeProtectedManifest(gateArgv: string[]): Promise<void> {
    return runGateCliHandler(gateArgv, {
        '--task-id': { key: 'taskId', type: 'string' },
        '--operator-confirmed': { key: 'operatorConfirmed', type: 'string' },
        '--operator-confirmed-at-utc': { key: 'operatorConfirmedAtUtc', type: 'string' },
        '--inspected-protected-snapshot-sha256': { key: 'inspectedProtectedSnapshotSha256', type: 'string' },
        '--repo-root': { key: 'repoRoot', type: 'string' }
    }, runRecoverTaskModeProtectedManifestCommand);
}
