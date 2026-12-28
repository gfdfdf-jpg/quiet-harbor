import { isTaskQueueDecomposedStatus } from '../../core/active-task-state';
import { buildCommand, formatNextStepInlineValue } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload, TaskQueueTerminalRouteOptions } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import { buildContinueChildCommand } from './next-step-split-required-parent-routes';
import { waitForSplitOwners } from './next-step-split-workspace';
import { suspendStrictDecompositionWipIfRequired } from './next-step-strict-decomposition-wip';
import {
    describeDecomposedTaskProvenance,
    extractExplicitLinkedChildTaskIds,
    hasExplicitLinkedChildTasks,
    readTaskQueueEntries,
    resolveDecomposedChildBeforeStart,
    resolveDecomposedParentCompletionState
} from './next-step-task-queue';
import { transitionDecomposedParentsToDone, transitionLinkedTodoParentToDecomposed } from './next-step-task-queue-transitions';
import { resolveDecomposedParentTerminalRoute } from './next-step-terminal-status-routing';

type StrictDecompositionWip = ReturnType<typeof suspendStrictDecompositionWipIfRequired>;

/** Marks a TODO parent DECOMPOSED and names the child that runs first. */
export function resolveLinkedTodoParentRoute(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController
): NextStepDecisionRoutePayload {
    effects.run({
        kind: 'transition-linked-parent-to-decomposed',
        summary: `Transition ${options.taskId} to DECOMPOSED before its child tasks run`,
        input: { task_id: options.taskId, current_status: options.taskEntry?.status || null, notes: options.taskEntry?.notes ?? null },
        preview: () => true,
        // TASK.md and the parent timeline are published after the read snapshot; navigation then reruns on DECOMPOSED.
        executeAfterReadBarrier: true,
        execute: () => {
            const syncResult = transitionLinkedTodoParentToDecomposed({
                repoRoot: options.repoRoot,
                eventsRoot: options.eventsRoot,
                taskId: options.taskId
            });
            if (syncResult.outcome !== 'updated' && syncResult.outcome !== 'already_synced') {
                throw new Error(`Task ${options.taskId} links child tasks, but its DECOMPOSED status write failed `
                    + `(${syncResult.outcome}${syncResult.error_message ? `: ${syncResult.error_message}` : ''}). `
                    + 'Do not hand-edit TASK.md status cells; repair the task queue and rerun next-step.');
            }
            // Children that are all DONE already: the same publication closes the parent chain, as the last
            // child's completion would have. A refused close (write-time revalidation, parent acceptance) keeps
            // the parent DECOMPOSED, and the navigator then reports it as before.
            const completion = resolveDecomposedParentCompletionState(
                readTaskQueueEntries(options.repoRoot), options.taskId, new Set<string>(), extractExplicitLinkedChildTaskIds);
            if (completion.hasLinkedChildren && completion.complete) {
                transitionDecomposedParentsToDone({
                    repoRoot: options.repoRoot,
                    eventsRoot: options.eventsRoot,
                    rootTaskId: options.taskId,
                    taskIds: [...new Set([...completion.completedDecomposedTaskIds, options.taskId])]
                });
            }
            return true;
        }
    });
    const childRoute = resolveDecomposedChildBeforeStart(
        new Map(options.taskEntries).set(options.taskId, { ...options.taskEntry!, status: 'DECOMPOSED' }), options.taskId);
    return {
        status: 'DECOMPOSED',
        nextGate: childRoute ? 'child-task' : null,
        title: `Mark ${options.taskId} DECOMPOSED before its child tasks run.`,
        reason: `Task ${options.taskId} links child tasks, so it has no own remaining work: any such work belongs in its last child task.`,
        commands: childRoute ? [buildContinueChildCommand(options.cliPrefix, childRoute)!] : [],
        missingArtifacts: [],
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    };
}

/** Suspends what is left of the parent's own work, closes the parent once every child is DONE or names the next child. */
export function resolveDecomposedParentRoute(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController
): NextStepDecisionRoutePayload {
    const queueStatus = options.taskEntry?.status || null;
    const strictDecompositionWip = suspendParentWip(options, effects);
    if (strictDecompositionWip.status === 'BLOCKED') {
        const wait = waitForSplitOwners(options, strictDecompositionWip.outside_files);
        if (wait) return wait;
        return {
            status: 'BLOCKED',
            nextGate: 'strict-decomposition-wip-capture',
            title: 'Suspend legacy strict-decomposition parent WIP before child execution.',
            reason:
                'TASK.md already marks this strict split parent as decomposed, but its implemented parent scope is still present in the worktree and could not be captured safely. ' +
                `Capture violations: ${strictDecompositionWip.violations.map(formatNextStepInlineValue).join(', ') || 'unknown'}. ` +
                'Do not enter a child task until the parent WIP is suspended; repair the reported scope or repository condition and rerun next-step.',
            commands: [],
            missingArtifacts: strictDecompositionWip.manifest_path
                ? []
                : [{ key: 'strict-decomposition-wip', path: '<not-created>', exists: false }],
            presentArtifacts: options.corePresentArtifacts,
            finalReport: null
        };
    }
    const completionState = isTaskQueueDecomposedStatus(queueStatus)
        ? resolveDecomposedParentCompletionState(
            options.taskEntries,
            options.taskId,
            new Set<string>(),
            extractExplicitLinkedChildTaskIds
        )
        : null;
    const childRoute = resolveDecomposedChildBeforeStart(options.taskEntries, options.taskId, completionState);
    const decomposedReason = isTaskQueueDecomposedStatus(queueStatus)
        ? 'Task queue marks this parent as DECOMPOSED.'
        : 'Task queue marks this parent as a legacy BLOCKED split umbrella.';
    const decomposedProvenanceReason = describeDecomposedTaskProvenance(options.taskEntry?.notes || null);
    const tasksToComplete = completionState?.hasLinkedChildren && completionState.complete
        ? [...new Set([...completionState.completedDecomposedTaskIds, options.taskId])]
        : [];
    const syncResult = tasksToComplete.length > 0 ? completeDecomposedParents(options, effects, tasksToComplete) : null;
    const decomposedRoute = resolveDecomposedParentTerminalRoute({
        taskId: options.taskId,
        decomposedReason: `${decomposedReason} ${decomposedProvenanceReason}`,
        childRoute,
        continueChildCommand: buildContinueChildCommand(options.cliPrefix, childRoute),
        hasLinkedChildren: completionState?.hasLinkedChildren || false,
        missingChildTaskIds: completionState?.missingChildTaskIds || [],
        complete: completionState?.complete || false,
        auditCommand: buildCommand(
            'Inspect native aggregate acceptance',
            `${options.cliPrefix} gate task-audit-summary --task-id "${options.taskId}" --as-json --repo-root "."`
        ),
        statusSyncResult: syncResult
            ? {
                outcome: syncResult.outcome,
                errorMessage: syncResult.error_message,
                taskIds: syncResult.task_ids
            }
            : null
    });
    return {
        status: decomposedRoute.status,
        nextGate: decomposedRoute.nextGate,
        title: decomposedRoute.title,
        reason: decomposedRoute.reason,
        commands: decomposedRoute.commands,
        missingArtifacts: [],
        presentArtifacts: options.corePresentArtifacts,
        finalReport: null
    };
}

function suspendParentWip(options: TaskQueueTerminalRouteOptions, effects: NextStepEffectController): StrictDecompositionWip {
    return hasExplicitLinkedChildTasks(options.taskEntries, options.taskId) ? {
        status: 'NOT_REQUIRED', manifest_path: null, manifest_sha256: null,
        tracked_files: [], untracked_files: [], violations: []
    } as StrictDecompositionWip : effects.run({
        kind: 'suspend-strict-decomposition-wip',
        summary: `Capture and suspend ${options.taskId} strict-decomposition parent WIP`,
        input: {
            task_id: options.taskId,
            current_status: options.taskEntry?.status || null
        },
        preview: () => ({
            status: 'CAPTURED',
            manifest_path: '<planned>',
            manifest_sha256: null,
            tracked_files: [],
            untracked_files: [],
            violations: []
        } as StrictDecompositionWip),
        execute: () => suspendStrictDecompositionWipIfRequired({
            repoRoot: options.repoRoot,
            taskId: options.taskId
        })
    });
}

function completeDecomposedParents(
    options: TaskQueueTerminalRouteOptions,
    effects: NextStepEffectController,
    tasksToComplete: string[]
): ReturnType<typeof transitionDecomposedParentsToDone> {
    return effects.run({
        kind: 'complete-decomposed-parents',
        summary: `Mark completed decomposed task chain for ${options.taskId} as DONE`,
        input: {
            root_task_id: options.taskId,
            task_ids: tasksToComplete
        },
        preview: () => ({
            outcome: 'updated',
            error_message: null,
            task_ids: tasksToComplete
        } as ReturnType<typeof transitionDecomposedParentsToDone>),
        // TASK.md and the parent timelines are published after the read snapshot; navigation then reruns.
        executeAfterReadBarrier: true,
        execute: () => {
            const result = transitionDecomposedParentsToDone({
                repoRoot: options.repoRoot,
                eventsRoot: options.eventsRoot,
                rootTaskId: options.taskId,
                taskIds: tasksToComplete
            });
            if (result.outcome !== 'updated' && result.outcome !== 'already_synced') {
                throw new Error(`Every explicit child task under ${options.taskId} appeared DONE, but the decomposed `
                    + `parent task set could not be marked DONE after write-time revalidation (${result.outcome}`
                    + `${result.error_message ? `: ${result.error_message}` : ''}). Do not hand-edit TASK.md status `
                    + 'cells; repair the task queue or rerun next-step after resolving the sync failure.');
            }
            return result;
        }
    });
}
