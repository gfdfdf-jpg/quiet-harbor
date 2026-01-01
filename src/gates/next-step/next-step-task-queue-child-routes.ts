import { countNextStepWork } from '../../core/next-step-measurement';
import {
    isTaskQueueBlockedStatus,
    isTaskQueueDecomposedStatus,
    isTaskQueueDoneStatus,
    readTaskQueueStatusToken
} from '../../core/active-task-state';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import { extractExplicitLinkedChildTaskIds, extractLinkedChildTaskIds } from './next-step-task-queue-child-links';
import { hasValidDecompositionChildSetForProvenance } from './next-step-task-queue-provenance';

export interface DecomposedChildRoute {
    taskId: string;
    status: string | null;
    chain: string[];
}

export interface DecomposedParentCompletionState {
    hasLinkedChildren: boolean;
    complete: boolean;
    unfinishedRoute: DecomposedChildRoute | null;
    completedDecomposedTaskIds: string[];
    missingChildTaskIds: string[];
}

type ChildTaskIdExtractor = (
    notes: string | null,
    knownTaskIds: Iterable<string>,
    parentTaskId?: string
) => string[];

const TASK_QUEUE_LEGACY_SPLIT_NOTE_PATTERN = /\b(?:paused\s+for\s+split|split\s+into|continue\s+via\s+child\s+tasks)\b/i;

function isLegacySplitParentTask(entry: TaskQueueEntry | null): boolean {
    if (!entry) {
        return false;
    }
    if (!isTaskQueueBlockedStatus(entry.status)) {
        return false;
    }
    return TASK_QUEUE_LEGACY_SPLIT_NOTE_PATTERN.test(String(entry.notes || ''));
}

export function isDecomposedParentTask(entry: TaskQueueEntry | null): boolean {
    return Boolean(entry && (isTaskQueueDecomposedStatus(entry.status) || isLegacySplitParentTask(entry)));
}

export function hasExplicitLinkedChildTasks(taskEntries: Map<string, TaskQueueEntry>, parentTaskId: string): boolean {
    return extractExplicitLinkedChildTaskIds(
        taskEntries.get(parentTaskId)?.notes || null, taskEntries.keys(), parentTaskId
    ).length > 0;
}

// A parent never keeps its own work: any remaining work belongs in its last child task. A TODO row that links
// decomposition children is therefore a parent whose DECOMPOSED status was not written yet. Review follow-up lists
// have their own lifecycle and do not make a row a parent.
export function isTodoParentWithChildTasks(taskEntries: Map<string, TaskQueueEntry>, taskId: string): boolean {
    const entry = taskEntries.get(taskId);
    if (readTaskQueueStatusToken(entry?.status ?? null) !== 'TODO' || !entry?.notes) return false;
    const childTaskIds = extractLinkedChildTaskIds(entry.notes, taskEntries.keys(), taskId, false)
        .filter((childTaskId) => childTaskId !== taskId);
    return childTaskIds.length > 0 && hasValidDecompositionChildSetForProvenance(entry.notes, childTaskIds);
}

// A DONE intermediate row may still link to reopened work. Prefer the same
// completion traversal as the navigator before falling back to legacy routing.
export function resolveDecomposedChildBeforeStart(
    taskEntries: Map<string, TaskQueueEntry>,
    taskId: string,
    completion = isTaskQueueDecomposedStatus(taskEntries.get(taskId)?.status ?? null)
        ? resolveDecomposedParentCompletionState(taskEntries, taskId)
        : null
): DecomposedChildRoute | null {
    return completion?.unfinishedRoute ?? resolveNextUnfinishedChildRoute(
        taskEntries, taskId, new Set(), extractExplicitLinkedChildTaskIds, true
    );
}

export function resolveNextUnfinishedChildRoute(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string,
    visited = new Set<string>(),
    childTaskIdExtractor: ChildTaskIdExtractor = extractExplicitLinkedChildTaskIds,
    inspectDoneBranches = false
): DecomposedChildRoute | null {
    if (visited.has(parentTaskId)) {
        return null;
    }
    visited.add(parentTaskId);
    const parentEntry = taskEntries.get(parentTaskId);
    const childTaskIds = childTaskIdExtractor(parentEntry?.notes || null, taskEntries.keys(), parentTaskId)
        .filter((childTaskId) => (countNextStepWork('visit:next-step-task-queue:event:476'), childTaskId !== parentTaskId));
    if (!hasValidDecompositionChildSetForProvenance(parentEntry?.notes || null, childTaskIds)) {
        return null;
    }

    // The first child that is neither DONE nor BLOCKED runs next; a BLOCKED child is chosen only when no other remains.
    let blockedRoute: DecomposedChildRoute | null = null;
    for (const childTaskId of childTaskIds) {
        const childEntry = taskEntries.get(childTaskId);
        if (!childEntry) {
            continue;
        }
        const done = isTaskQueueDoneStatus(childEntry.status);
        if ((done && !inspectDoneBranches) || visited.has(childTaskId)) continue;
        // Completion can stop at an incomplete branch without a runnable leaf.
        // Entry must keep searching subsequent siblings in declaration order.
        let route: DecomposedChildRoute | null = { taskId: childTaskId, status: childEntry.status, chain: [childTaskId] };
        if (done || isDecomposedParentTask(childEntry)) {
            const nestedRoute = resolveNextUnfinishedChildRoute(
                taskEntries, childTaskId, visited, childTaskIdExtractor, inspectDoneBranches
            );
            route = nestedRoute ? { ...nestedRoute, chain: [childTaskId, ...nestedRoute.chain] } : null;
        }
        if (!route) continue;
        if (!isTaskQueueBlockedStatus(route.status)) return route;
        blockedRoute ??= route;
    }
    return blockedRoute;
}

function unlinkedParentState(): DecomposedParentCompletionState {
    return {
        hasLinkedChildren: false,
        complete: false,
        unfinishedRoute: null,
        completedDecomposedTaskIds: [],
        missingChildTaskIds: []
    };
}

/** Keeps the given arrays: a blocked state set aside early still reports the children found missing after it. */
function incompleteParentState(
    unfinishedRoute: DecomposedChildRoute | null,
    completedDecomposedTaskIds: string[],
    missingChildTaskIds: string[]
): DecomposedParentCompletionState {
    return { hasLinkedChildren: true, complete: false, unfinishedRoute, completedDecomposedTaskIds, missingChildTaskIds };
}

function mergeNestedDecomposedCompletionState(params: {
    childTaskId: string;
    nestedState: DecomposedParentCompletionState;
    completedDecomposedTaskIds: string[];
    missingChildTaskIds: string[];
    allowComplete: boolean;
}): DecomposedParentCompletionState | null {
    const { childTaskId, nestedState, completedDecomposedTaskIds, missingChildTaskIds } = params;
    if (nestedState.unfinishedRoute) {
        return incompleteParentState({
            ...nestedState.unfinishedRoute,
            chain: [childTaskId, ...nestedState.unfinishedRoute.chain]
        }, completedDecomposedTaskIds, missingChildTaskIds);
    }
    if (nestedState.missingChildTaskIds.length > 0) {
        return incompleteParentState(null, completedDecomposedTaskIds,
            [...missingChildTaskIds, ...nestedState.missingChildTaskIds]);
    }
    if (params.allowComplete && nestedState.complete) {
        completedDecomposedTaskIds.push(...nestedState.completedDecomposedTaskIds, childTaskId);
        return null;
    }
    return incompleteParentState(null, completedDecomposedTaskIds, missingChildTaskIds);
}

export function resolveDecomposedParentCompletionState(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string,
    visited = new Set<string>(),
    childTaskIdExtractor: ChildTaskIdExtractor = extractExplicitLinkedChildTaskIds
): DecomposedParentCompletionState {
    if (visited.has(parentTaskId)) {
        return unlinkedParentState();
    }
    visited.add(parentTaskId);
    const parentEntry = taskEntries.get(parentTaskId);
    const childTaskIds = childTaskIdExtractor(parentEntry?.notes || null, taskEntries.keys(), parentTaskId)
        .filter((childTaskId) => (countNextStepWork('visit:next-step-task-queue:event:571'), childTaskId !== parentTaskId));

    if (childTaskIds.length === 0
        || !hasValidDecompositionChildSetForProvenance(parentEntry?.notes || null, childTaskIds)) {
        return unlinkedParentState();
    }

    const completedDecomposedTaskIds: string[] = [];
    const missingChildTaskIds: string[] = [];
    // The first child that is neither DONE nor BLOCKED runs next; a BLOCKED child is chosen only when no other remains.
    let blockedState: DecomposedParentCompletionState | null = null;
    const skipBlocked = (state: DecomposedParentCompletionState): DecomposedParentCompletionState | null => {
        if (!state.unfinishedRoute || !isTaskQueueBlockedStatus(state.unfinishedRoute.status)) return state;
        blockedState ??= state;
        return null;
    };
    for (const childTaskId of childTaskIds) {
        const childEntry = taskEntries.get(childTaskId);
        if (!childEntry) {
            missingChildTaskIds.push(childTaskId);
            continue;
        }
        const childLinkedTaskIds = childTaskIdExtractor(childEntry.notes || null, taskEntries.keys(), childTaskId)
            .filter((nestedChildTaskId) => (countNextStepWork('visit:next-step-task-queue:event:593'), nestedChildTaskId !== childTaskId));
        const done = isTaskQueueDoneStatus(childEntry.status);
        if (done && childLinkedTaskIds.length === 0) {
            continue;
        }
        const canComplete = done || isTaskQueueDecomposedStatus(childEntry.status);
        if (canComplete || isLegacySplitParentTask(childEntry)) {
            const mergedState = mergeNestedDecomposedCompletionState({
                childTaskId,
                nestedState: resolveDecomposedParentCompletionState(taskEntries, childTaskId, visited, childTaskIdExtractor),
                completedDecomposedTaskIds,
                missingChildTaskIds,
                allowComplete: canComplete
            });
            // A legacy split parent never completes and is never set aside: its own state is the answer.
            const settled = mergedState && canComplete ? skipBlocked(mergedState) : mergedState;
            if (settled) return settled;
            continue;
        }
        const leafState = skipBlocked(incompleteParentState(
            { taskId: childTaskId, status: childEntry.status, chain: [childTaskId] },
            completedDecomposedTaskIds,
            missingChildTaskIds
        ));
        if (leafState) return leafState;
    }

    if (blockedState) {
        return blockedState;
    }

    if (missingChildTaskIds.length > 0) {
        return incompleteParentState(null, completedDecomposedTaskIds, missingChildTaskIds);
    }

    return {
        hasLinkedChildren: true,
        complete: true,
        unfinishedRoute: null,
        completedDecomposedTaskIds,
        missingChildTaskIds: []
    };
}
