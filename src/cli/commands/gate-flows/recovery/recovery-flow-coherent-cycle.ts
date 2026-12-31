import * as path from 'node:path';
import { readProtectedCoherentScope } from '../../../../core/auth/protected-coherent-scope';
import { isPlainRecord } from '../../../../core/records';
import { emitLifecycleEvent } from '../../../../gate-runtime/lifecycle-events';
import { acquireFilesystemLockAsync, assertValidTaskId, readTaskEventAppendState, releaseFilesystemLock } from '../../../../gate-runtime/task-events';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { withNewForeignChanges } from '../../../../gates/workspace/foreign-file-changes';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import { admitCoherentRestart, readSealedRestartPlan } from './recovery-flow-coherent-cycle-admission';
import type { CoherentRestartResult } from './recovery-flow-coherent-cycle-publication';
import { replayCoherentCycle } from './recovery-flow-coherent-cycle-replay';
import { resumePendingCoherentRed } from './recovery-flow-coherent-red-resume';
import { finalizeInterruptedCoherentRestart, readInterruptedCoherentRestart } from './recovery-flow-interrupted-coherent-finalization';
import { readPendingCoherentScope } from './recovery-flow-pending-coherent-scope';
import { runRecoveryFlowTaskModePipeline } from './recovery-flow-preflight-pipeline';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';
import { readRetainedSubagentDeclaration } from './review-cycle-restart-startup';

export async function runRestartCoherentCycleCommand(
    options: RestartCoherentCycleCommandOptions
): Promise<{ outputLines: string[]; exitCode: number }> {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(String(options.taskId ?? '').trim());
    const lockPath = path.join(resolveOrchestratorRoot(repoRoot), 'runtime', 'task-events', `.${taskId}.coherent-scope-restart.lock`);
    const { handle } = await acquireFilesystemLockAsync(lockPath, {});
    try {
        if (options.resumePendingScope === undefined) return await runCoherentCycleRestart(options);
        if (Object.keys(options).some(key => !['repoRoot', 'taskId', 'resumePendingScope', 'canLaunchSubagents'].includes(key)
            && options[key as keyof RestartCoherentCycleCommandOptions] !== undefined))
            throw new Error('Resume the protected pending scope without additional recovery arguments.');
        const state = readProtectedCoherentScope(repoRoot, taskId);
        if (!state || state.revoked_by_reset || state.ended_by || state.admission.request_sha256 !== options.resumePendingScope
            || !isPlainRecord(state.admission.request))
            throw new Error('The requested protected coherent scope is missing, changed or already ended. Run next-step.');
        // The current session declares its capability separately from the sealed file list.
        return await runCoherentCycleRestart({ ...state.admission.request, taskId, repoRoot, canLaunchSubagents: options.canLaunchSubagents });
    } finally {
        releaseFilesystemLock(handle);
    }
}

function stoppedRestart(
    status: 'COHERENT_CYCLE_RESTART_REFUSED' | 'COHERENT_CYCLE_RESTART_FAILED',
    taskId: string,
    reason: string
): CoherentRestartResult {
    return { outputLines: [status, `TaskId: ${taskId}`, reason], exitCode: EXIT_GATE_FAILURE };
}

async function runCoherentCycleRestart(options: RestartCoherentCycleCommandOptions): Promise<CoherentRestartResult> {
    const startedAt = Date.now();
    const task = runRecoveryFlowTaskModePipeline(options);
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath, resolvedPreflightPath } = task;
    const readPendingScope = () => readPendingCoherentScope({ repoRoot, taskId, taskModePath: resolvedTaskModePath,
        plannedFiles: task.previousTaskMode.planned_changed_files, options });
    const pendingScope = readPendingScope();
    const canLaunchSubagents = options.canLaunchSubagents
        ?? readRetainedSubagentDeclaration(repoRoot, taskId, task.timelinePath);
    // Until classification is bound, a retry uses only the authenticated replay scope and can recreate its output.
    const previousPreflight = pendingScope ? null : getPreflightContext(resolvedPreflightPath, taskId);
    if (pendingScope?.preflightPath) getPreflightContext(resolvedPreflightPath, taskId);
    const resumedRed = resumePendingCoherentRed({
        repoRoot, taskId, timelinePath: task.timelinePath, startedAt, options, pendingScope, readPendingScope
    });
    if (resumedRed) return withScopeDiagnostics(resumedRed, pendingScope?.pending.restart_details);

    const admission = previousPreflight && admitCoherentRestart(task, options, previousPreflight);
    if (admission && 'continueAt' in admission) return {
        exitCode: 0,
        outputLines: ['COHERENT_CYCLE_UNCHANGED', `TaskId: ${taskId}`,
            'Ordinary documentation needs no restart. Scope and file ownership are unchanged. Check ownership before editing.',
            'At doc-impact, write the documentation if still needed, declare the updated files and run next-step.', admission.continueAt]
    };
    if (admission && 'refusal' in admission) return stoppedRestart('COHERENT_CYCLE_RESTART_REFUSED', taskId, admission.refusal);
    const plan = pendingScope ? readSealedRestartPlan(pendingScope.pending, pendingScope.approval) : admission?.plan;
    if (!plan) throw new Error('Coherent restart requires its original preflight or an authenticated replay scope.');
    const interrupted = admission && readInterruptedCoherentRestart(task, options, admission);
    const recordedEvents = () => readTaskEventAppendState(task.timelinePath, taskId).matching_events;
    const eventsBefore = recordedEvents();
    try {
        const result = await withNewForeignChanges(repoRoot, taskId, previousPreflight?.preflight, async () => interrupted
            ? finalizeInterruptedCoherentRestart(task, admission, interrupted, startedAt)
            : replayCoherentCycle({ task, options, plan, admission, pendingScope, canLaunchSubagents, startedAt }));
        return withScopeDiagnostics(result, plan.restartDetails);
    } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        // A started step records its own failure and routes there. Without any trace next-step would offer this restart forever.
        if (recordedEvents() === eventsBefore) {
            emitLifecycleEvent(resolveOrchestratorRoot(repoRoot), taskId, 'COHERENT_CYCLE_RESTART_FAILED', 'FAIL',
                'Coherent cycle restart failed before its first step.', { reason });
        }
        return withScopeDiagnostics(stoppedRestart('COHERENT_CYCLE_RESTART_FAILED', taskId, reason), plan.restartDetails);
    }
}

function withScopeDiagnostics(result: CoherentRestartResult, details?: Record<string, unknown>): CoherentRestartResult {
    const deferred = details?.deferred_scope_diagnostics;
    return Array.isArray(deferred) && deferred.every(line => typeof line === 'string')
        ? { ...result, outputLines: [...result.outputLines, ...deferred] } : result;
}
