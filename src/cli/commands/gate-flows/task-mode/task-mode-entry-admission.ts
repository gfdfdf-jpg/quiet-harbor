import { isTaskQueueActiveStatus } from '../../../../core/active-task-state';
import { readTaskQueueEntries, type TaskQueueEntry } from '../../../../core/task-queue-read';
import { readTaskQueueDraftStartRefusal, readTaskQueueStatusToken } from '../../../../core/task-queue/task-queue-status';
import {
    isDecomposedParentTask,
    isTodoParentWithChildTasks,
    resolveDecomposedChildBeforeStart
} from '../../../../gates/next-step/next-step-task-queue';
import { readGroupedFollowUpEntryRefusal } from '../../../../gates/review/review-follow-up-lineage';
import type { TaskModeEvidenceResult } from '../../../../gates/task-mode/task-mode-contracts';
import { readLaneValidationEntryRefusal, selectTaskModePlan } from '../../../../gates/task-mode/task-mode-plan';
import { getCurrentWorkflowConfigFileHashes } from '../../../../gates/workflow-config/workflow-config-work';
import { readImplementationTaskMode } from '../../../../gates/workspace/active-implementation-ownership';
import { readTaskEntryInitializationRefusal } from '../../../../validators/status';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { readRoutingDecision } from './routing-decision';
import { readFreshEntryPlanScopeFiles } from '../../../../gates/task-mode/task-mode-plan-protection';
import { resolveTaskModeEntryScope, type TaskModeEntryScope } from './task-mode-entry-scope';
import type { EnterTaskModeCommandOptions, EnterTaskModeResult } from './task-mode-flow';
import { assertTaskModeRuntimeIdentity } from './task-mode-runtime-identity';

/** The evidence an entry was admitted on. */
export interface TaskModeEntryAdmission {
    taskQueueEntries: Map<string, TaskQueueEntry>;
    taskQueueEntry: TaskQueueEntry | undefined;
    routingDecision: ReturnType<typeof readRoutingDecision>;
    workflowConfigFileHashes: Record<string, string | null>;
    scope: TaskModeEntryScope;
    previousTaskMode: TaskModeEvidenceResult;
    preserveOwnershipBaseline: boolean;
    planSelection: ReturnType<typeof selectTaskModePlan>;
}

function refuseEntry(reason: string): { refused: EnterTaskModeResult } {
    return { refused: { exitCode: EXIT_GATE_FAILURE, startupReused: false, outputLines: ['TASK_MODE_ENTRY_REFUSED', reason] } };
}

function readParentEntryRefusal(taskQueueEntries: Map<string, TaskQueueEntry>, taskId: string): string | null {
    // A parent never runs its own lifecycle: its remaining work belongs in its last child task.
    if (isTodoParentWithChildTasks(taskQueueEntries, taskId)) {
        return `Task ${taskId} has child tasks. Run next-step "${taskId}" to mark it `
            + 'DECOMPOSED and continue with its first open child.';
    }
    const child = isDecomposedParentTask(taskQueueEntries.get(taskId) ?? null)
        ? resolveDecomposedChildBeforeStart(taskQueueEntries, taskId)
        : null;
    return child ? `Task ${taskId} has unfinished children. Continue with ${child.taskId} first.` : null;
}

/** Decide whether the task may enter task mode at all. Reads evidence only. */
export function admitTaskModeEntry(input: {
    repoRoot: string;
    taskId: string;
    artifactPath: string;
    options: Pick<EnterTaskModeCommandOptions, 'claimTodo' | 'provider' | 'routedTo' | 'plannedChangedFiles' | 'planPath' | 'coherentScopeApproval'>;
}): TaskModeEntryAdmission | { refused: EnterTaskModeResult } {
    const { repoRoot, taskId, artifactPath, options } = input;
    const taskQueueEntries = readTaskQueueEntries(repoRoot);
    const taskQueueEntry = taskQueueEntries.get(taskId);
    // The navigator observed TODO before this writer acquired the ownership lock.
    if (options.claimTodo && readTaskQueueStatusToken(taskQueueEntry?.status ?? null) !== 'TODO') {
        return refuseEntry(`Task ${taskId} is no longer TODO. If you already started this task, resume with next-step "${taskId}". `
            + 'Otherwise leave the existing attempt untouched and choose another free task.');
    }
    const parentRefusal = readParentEntryRefusal(taskQueueEntries, taskId);
    if (parentRefusal) return refuseEntry(parentRefusal);
    // A new task-mode entry must never inherit runtime identity from an older task-mode artifact.
    const routingDecision = readRoutingDecision(repoRoot, options.provider, options.routedTo);
    assertTaskModeRuntimeIdentity(repoRoot, taskId, routingDecision, artifactPath);
    const workflowConfigFileHashes = getCurrentWorkflowConfigFileHashes(repoRoot);
    const scope = resolveTaskModeEntryScope(repoRoot, options.plannedChangedFiles, () => readFreshEntryPlanScopeFiles(repoRoot, taskId));
    const previousTaskMode = readImplementationTaskMode(repoRoot, taskId, options.coherentScopeApproval ? artifactPath : '');
    const continuing = previousTaskMode.evidence_status === 'PASS' && isTaskQueueActiveStatus(taskQueueEntry?.status ?? null);
    const startRefusal = readTaskQueueDraftStartRefusal(taskId, taskQueueEntry?.status ?? null)
        ?? (continuing ? null : readTaskEntryInitializationRefusal(repoRoot))
        ?? readGroupedFollowUpEntryRefusal(repoRoot, taskId, taskQueueEntry?.notes);
    if (startRefusal) return refuseEntry(startRefusal);
    const preserveOwnershipBaseline = previousTaskMode.evidence_status !== 'EVIDENCE_FILE_MISSING'
        || !!previousTaskMode.timeline_artifact_path;
    const planSelection = selectTaskModePlan(repoRoot, taskId, String(options.planPath || '').trim(),
        preserveOwnershipBaseline ? previousTaskMode.plan : undefined);
    const laneRefusal = continuing ? null : readLaneValidationEntryRefusal(taskQueueEntry?.notes, planSelection.plan);
    if (laneRefusal) return refuseEntry(laneRefusal);
    return {
        taskQueueEntries, taskQueueEntry, routingDecision, workflowConfigFileHashes, scope,
        previousTaskMode, preserveOwnershipBaseline, planSelection
    };
}
