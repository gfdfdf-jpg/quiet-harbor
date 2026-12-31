import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import type { CoherentRestartAdmission, RestartedTask } from './recovery-flow-coherent-cycle-admission';
import { publishCoherentRestart, type CoherentRestartResult } from './recovery-flow-coherent-cycle-publication';
import {
    readInterruptedCoherentCycleReadiness,
    readInterruptedCompileRecovery,
    type InterruptedCoherentCycleReadiness,
    type InterruptedCompileRecovery
} from './recovery-flow-interrupted-coherent-cycle';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';

type InterruptedCoherentRestart =
    | { recoveredCompile: InterruptedCompileRecovery }
    | { recoveredCompile?: undefined; shellSmoke: InterruptedCoherentCycleReadiness };

function keepsClassifiedRequest(
    task: RestartedTask,
    options: RestartCoherentCycleCommandOptions,
    { previousPreflight, plan, keepsTaskIntent }: CoherentRestartAdmission
): boolean {
    const { repoRoot, previousTaskMode, resolvedPreflightPath } = task;
    const keepsScope = (options.changedFiles === undefined || (
        previousPreflight.detection_source === 'explicit_changed_files'
        && isDeepStrictEqual(plan.replayScope.changedFiles, previousPreflight.authorized_files)
    )) && (options.useStaged !== true || plan.replayScope.detectionSource === previousPreflight.detection_source)
        && (options.includeUntracked == null || parseBooleanOption(options.includeUntracked, previousPreflight.include_untracked)
            === previousPreflight.include_untracked);
    return keepsScope && keepsTaskIntent
        && previousTaskMode.orchestrator_work !== true && previousTaskMode.workflow_config_work !== true
        && (!options.preflightOutputPath || path.resolve(repoRoot, options.preflightOutputPath) === path.resolve(resolvedPreflightPath));
}

/** An unchanged request whose previous restart stopped after its compile passed only needs that restart finalized. */
export function readInterruptedCoherentRestart(
    task: RestartedTask,
    options: RestartCoherentCycleCommandOptions,
    admission: CoherentRestartAdmission
): InterruptedCoherentRestart | null {
    if (admission.plan.scopeApproval || admission.plan.intentUpdate) return null;
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath: taskModePath, resolvedPreflightPath: preflightPath } = task;
    const compileEvidencePath = resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`);
    const recoveredCompile = keepsClassifiedRequest(task, options, admission) ? readInterruptedCompileRecovery({
        repoRoot,
        taskId,
        timelinePath: task.timelinePath,
        taskMode: task.previousTaskMode,
        taskModePath,
        preflightPath,
        compileEvidencePath,
        outputFiltersPath: options.outputFiltersPath,
        allowPlanDriftReason: parseBooleanOption(options.allowPlanDrift, false)
            ? String(options.allowPlanDriftReason || '').trim() : undefined
    }) : null;
    if (recoveredCompile) return { recoveredCompile };
    const shellSmoke = readInterruptedCoherentCycleReadiness({ repoRoot, taskId, taskModePath, preflightPath, compileEvidencePath });
    return shellSmoke.ready ? { shellSmoke } : null;
}

export function finalizeInterruptedCoherentRestart(
    task: RestartedTask,
    { previousPreflight, plan }: CoherentRestartAdmission,
    interrupted: InterruptedCoherentRestart,
    startedAt: number
): CoherentRestartResult {
    const { recoveredCompile } = interrupted;
    const observed = recoveredCompile ?? interrupted.shellSmoke;
    return publishCoherentRestart({
        repoRoot: task.repoRoot,
        taskId: task.resolvedTaskId,
        taskModePath: task.resolvedTaskModePath,
        preflightPath: task.resolvedPreflightPath,
        preflight: previousPreflight,
        detectionSource: recoveredCompile ? previousPreflight.detection_source : plan.replayScope.detectionSource,
        plannedChangedFilesCount: plan.replayScope.plannedChangedFiles.length
    }, {
        startedAt,
        message: 'Interrupted coherent task cycle finalized from current verified compile evidence.',
        restartReason: recoveredCompile
            ? 'coherent_cycle_restart_resumed_after_interrupted_compile'
            : 'coherent_cycle_restart_resumed_after_interrupted_shell_smoke',
        recoveredCompile,
        nextStepSummary: 'continue from current compile evidence after finalizing the interrupted coherent-cycle restart.',
        extraDetails: {
            resumed_interrupted_restart: true,
            ...(recoveredCompile
                ? { failed_compile_sequence: recoveredCompile.failedCompileSequence, ...plan.restartDetails }
                : { failed_shell_smoke_sequence: interrupted.shellSmoke.failedShellSmokeSequence }),
            passed_shell_smoke_sequence: observed.passedShellSmokeSequence,
            compile_sequence: observed.compileSequence
        }
    });
}
