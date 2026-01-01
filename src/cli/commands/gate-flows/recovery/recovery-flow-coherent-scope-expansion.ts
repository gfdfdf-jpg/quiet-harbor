import { isDeepStrictEqual } from 'node:util';
import { taskIntentSha256 } from '../../../../gates/review-context/review-context-task-intent';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { readNavigatorRoute } from '../support/out-of-order-gate-guard';
import {
    coherentScopeAdditions,
    confirmCoherentScopeExpansion,
    readAgentScopeExpansion,
    readCoherentScopePredecessor,
    type CoherentScopeApproval
} from '../task-mode/task-mode-coherent-scope-approval';
import { readCoherentScopeTimeline } from '../task-mode/task-mode-coherent-scope-timeline';
import { resolveTaskModeEntryScope } from '../task-mode/task-mode-entry-scope';
import type { runRecoveryFlowTaskModePipeline } from './recovery-flow-preflight-pipeline';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';

type RestartedTask = ReturnType<typeof runRecoveryFlowTaskModePipeline>;
type AgentScopeExpansion = ReturnType<typeof readAgentScopeExpansion>;

export interface RequestedScopeExpansion {
    addedFiles: string[];
    predecessor: ReturnType<typeof readCoherentScopePredecessor>;
}

export function readRequestedScopeExpansion(
    task: RestartedTask,
    plannedChangedFiles: string[] | undefined
): RequestedScopeExpansion | null {
    if (!plannedChangedFiles?.length) return null;
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode } = task;
    const requested = resolveTaskModeEntryScope(repoRoot, plannedChangedFiles).plannedChangedFiles;
    return {
        addedFiles: requested.filter(file => !previousTaskMode.planned_changed_files.includes(file)).sort(),
        predecessor: readCoherentScopePredecessor({ repoRoot, taskId, taskMode: previousTaskMode,
            taskModePath: task.resolvedTaskModePath, preflightPath: task.resolvedPreflightPath })
    };
}

/** An unconfirmed expansion with a drift reason is the agent's own diagnosis; it may repair only the original request. */
export function readDiagnosedScopeExpansion(
    task: RestartedTask,
    addedFiles: string[],
    options: RestartCoherentCycleCommandOptions
): AgentScopeExpansion | null {
    if (options.operatorConfirmed !== undefined || options.operatorConfirmedAtUtc !== undefined
        || options.allowPlanDriftReason === undefined) return null;
    if (options.taskIntent !== undefined || parseBooleanOption(options.allowPlanDrift, false)
        || options.changedFiles !== undefined || options.useStaged !== undefined || options.includeUntracked !== undefined
        || options.preflightOutputPath !== undefined || options.commandsPath !== undefined || options.outputFiltersPath !== undefined
        || options.reviewRestartApproved !== undefined || options.reviewRestartApprovedAtUtc !== undefined)
        throw new Error('Selected-test scope repair must keep the original intent, classification scope, and mandatory commands.');
    return readAgentScopeExpansion({
        repoRoot: task.repoRoot, taskId: task.resolvedTaskId, preflightPath: task.resolvedPreflightPath,
        taskMode: task.previousTaskMode, addedFiles, reason: String(options.allowPlanDriftReason).trim()
    });
}

/**
 * Approved new paths are themselves the reason to restart while implementation is open. Files the preflight already
 * covers add nothing, and the exact confirmation is still checked by approveScopeExpansion before any state change.
 */
export function expandsOpenImplementation(
    repoRoot: string,
    taskId: string,
    addedFiles: readonly string[],
    authorizedFiles: readonly string[]
): boolean {
    if (!addedFiles.some(file => !authorizedFiles.includes(file))) return false;
    const gate = readNavigatorRoute(repoRoot, taskId)?.nextGate;
    // A restart seals classification before compiling. Do not seal a known broken build that still needs edits.
    return gate === 'implementation' || gate === 'full-suite-validation'
        || (gate === 'compile-gate' && readCoherentScopeTimeline(repoRoot, taskId)
            .filter(event => ['PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_FAILED', 'COMPILE_GATE_PASSED']
                .includes(String(event.event_type))).at(-1)?.event_type !== 'COMPILE_GATE_FAILED');
}

/** Returns the approval bound to its predecessor and the planned files widened by exactly the approved additions. */
export function approveScopeExpansion(input: {
    task: RestartedTask;
    requested: RequestedScopeExpansion;
    diagnosed: AgentScopeExpansion | null;
    options: Pick<RestartCoherentCycleCommandOptions, 'operatorConfirmed' | 'operatorConfirmedAtUtc'>;
    taskSummary: string;
    plannedChangedFiles: string[];
}): { approval: CoherentScopeApproval; plannedChangedFiles: string[] } {
    const { requested, diagnosed, options } = input;
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode } = input.task;
    const approval: CoherentScopeApproval = {
        ...(diagnosed ?? { approved_at_utc: String(options.operatorConfirmedAtUtc ?? '').trim() }),
        added_files: requested.addedFiles,
        task_intent_sha256: taskIntentSha256(taskId, input.taskSummary),
        ...requested.predecessor
    };
    if (!approval.added_files.length) throw new Error('Approved scope expansion must add a planned file.');
    if (!diagnosed) confirmCoherentScopeExpansion(options.operatorConfirmed, approval.approved_at_utc ?? '');
    const { plannedChangedFiles } = resolveTaskModeEntryScope(repoRoot, [...input.plannedChangedFiles, ...approval.added_files]);
    const admitted = coherentScopeAdditions(plannedChangedFiles, previousTaskMode, approval, taskId);
    if (!isDeepStrictEqual(admitted, approval.added_files))
        throw new Error(`Ask the operator to approve the exact added files and list them with --planned-changed-file: ${admitted.join(', ')}.`);
    return { approval, plannedChangedFiles };
}
