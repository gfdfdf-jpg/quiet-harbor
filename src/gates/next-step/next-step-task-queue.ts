import { countNextStepWork } from '../../core/next-step-measurement';
import {
    isTaskQueueTerminalStatus,
    readTaskQueueStatusToken
} from '../../core/active-task-state';
import type {
    TaskQueueEntry
} from '../../core/task-queue-read';
import { extractExplicitLinkedChildTaskIds } from './next-step-task-queue-child-links';
import {
    resolveNextUnfinishedChildRoute,
    type DecomposedChildRoute
} from './next-step-task-queue-child-routes';

export {
    parseTaskQueueEntriesFromContent,
    readTaskQueueEntries,
    type TaskQueueEntry
} from '../../core/task-queue-read';
export {
    extractExplicitLinkedChildTaskIds,
    extractTaskDependencyIds
} from './next-step-task-queue-child-links';
export {
    DECOMPOSED_TASK_PROVENANCE_SOURCES,
    describeDecomposedTaskProvenance,
    formatDecomposedTaskProvenanceNote,
    readDecomposedTaskProvenance,
    type DecomposedTaskProvenance,
    type DecomposedTaskProvenanceSource
} from './next-step-task-queue-provenance';
export {
    hasExplicitLinkedChildTasks,
    isDecomposedParentTask,
    isTodoParentWithChildTasks,
    resolveDecomposedChildBeforeStart,
    resolveDecomposedParentCompletionState,
    resolveNextUnfinishedChildRoute,
    type DecomposedChildRoute,
    type DecomposedParentCompletionState
} from './next-step-task-queue-child-routes';

export interface StrictDecompositionSplitRoutingState {
    expectedChildProfile: string;
    ready: boolean;
    linkedChildTaskIds: string[];
    missingLinkedChildTaskIds: string[];
    missingChildTaskIds: string[];
    nonParentDerivedChildTaskIds: string[];
    unexpectedLinkedChildTaskIds: string[];
    nonStrictChildTaskIds: string[];
    terminalChildTaskIds: string[];
    placeholderChildTaskIds: string[];
    duplicateScopeChildTaskIds: string[];
    nonExecutableChildTaskIds: string[];
    childRoute: DecomposedChildRoute | null;
}

export interface SplitRequiredDecompositionState {
    ready: boolean;
    linkedChildTaskIds: string[];
    missingChildTaskIds: string[];
    terminalChildTaskIds: string[];
    placeholderChildTaskIds: string[];
    duplicateScopeChildTaskIds: string[];
    nonExecutableChildTaskIds: string[];
    childRoute: DecomposedChildRoute | null;
}

export const SPLIT_REQUIRED_STATUS = 'SPLIT_REQUIRED';

/** The agent's way on after a refused TASK.md status write: the next navigation plans the same write again. */
export const TASK_QUEUE_WRITE_RECOVERY = 'Make TASK.md writable, close the program that holds it or restore the missing '
    + 'task row, then rerun next-step: it repeats the update. Only if the error above names the operator, report it and wait.';
const PLACEHOLDER_CHILD_ORDINAL_PATTERN = '(?:#?\\d+(?:st|nd|rd|th)?|one|two|three|four|five|six|seven|eight|nine|ten|first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)';
const PLACEHOLDER_CHILD_TITLE_PATTERN = new RegExp(
    `^(?:(?:tbd|todo|placeholder)(?:\\b.*)?|child(?:\\s+(?:task\\s+)?${PLACEHOLDER_CHILD_ORDINAL_PATTERN})?|${PLACEHOLDER_CHILD_ORDINAL_PATTERN}\\s+child(?:\\s+task)?)$`,
    'iu'
);

function normalizeChildScopePart(value: string | null): string {
    return String(value || '').trim().toLowerCase().replace(/\s+/gu, ' ');
}

export function childSetQuality(taskEntries: Map<string, TaskQueueEntry>, childTaskIds: string[]): Omit<
    SplitRequiredDecompositionState,
    'ready' | 'linkedChildTaskIds' | 'missingChildTaskIds' | 'childRoute'
> {
    const terminalChildTaskIds: string[] = [];
    const placeholderChildTaskIds: string[] = [];
    const nonExecutableChildTaskIds: string[] = [];
    const scopeOwners = new Map<string, string[]>();
    for (const childTaskId of childTaskIds) {
        const child = taskEntries.get(childTaskId);
        if (!child) {
            continue;
        }
        if (isTaskQueueTerminalStatus(child.status)) {
            terminalChildTaskIds.push(childTaskId);
        }
        const status = readTaskQueueStatusToken(child.status);
        if (status !== 'TODO' && status !== 'IN_PROGRESS' && status !== 'IN_REVIEW') {
            nonExecutableChildTaskIds.push(childTaskId);
        }
        const area = normalizeChildScopePart(child.area);
        const title = normalizeChildScopePart(child.title);
        if (!area || !title || PLACEHOLDER_CHILD_TITLE_PATTERN.test(title)) {
            placeholderChildTaskIds.push(childTaskId);
        }
        const scopeKey = `${area}\0${title}`;
        const owners = scopeOwners.get(scopeKey) || [];
        owners.push(childTaskId);
        scopeOwners.set(scopeKey, owners);
    }
    const duplicateScopeChildTaskIds = [...scopeOwners.values()]
        .filter((owners) => owners.length > 1)
        .flat()
        .sort();
    return {
        terminalChildTaskIds,
        placeholderChildTaskIds,
        duplicateScopeChildTaskIds,
        nonExecutableChildTaskIds
    };
}

export function resolveSplitRequiredDecompositionState(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string
): SplitRequiredDecompositionState {
    const parentEntry = taskEntries.get(parentTaskId);
    const linkedChildTaskIds = extractExplicitLinkedChildTaskIds(
        parentEntry?.notes || null,
        taskEntries.keys(),
        parentTaskId
    )
        .filter((childTaskId) => (countNextStepWork('visit:next-step-task-queue:event:744'), childTaskId !== parentTaskId));
    const missingChildTaskIds = linkedChildTaskIds.filter((childTaskId) => !taskEntries.has(childTaskId));
    const quality = childSetQuality(taskEntries, linkedChildTaskIds);
    const ready = linkedChildTaskIds.length >= 2
        && missingChildTaskIds.length === 0
        && quality.terminalChildTaskIds.length === 0
        && quality.placeholderChildTaskIds.length === 0
        && quality.duplicateScopeChildTaskIds.length === 0
        && quality.nonExecutableChildTaskIds.length === 0;
    return {
        ready,
        linkedChildTaskIds,
        missingChildTaskIds,
        ...quality,
        childRoute: ready
            ? resolveNextUnfinishedChildRoute(taskEntries, parentTaskId, new Set<string>(), extractExplicitLinkedChildTaskIds)
            : null
    };
}

export function hasLinkedChildTasks(taskEntries: Map<string, TaskQueueEntry>, parentTaskId: string): boolean {
    return resolveSplitRequiredDecompositionState(taskEntries, parentTaskId).ready;
}

function isParentDerivedChildTaskId(parentTaskId: string, childTaskId: string): boolean {
    const normalizedParent = parentTaskId.toLowerCase();
    const normalizedChild = childTaskId.toLowerCase();
    return normalizedChild !== normalizedParent && normalizedChild.startsWith(`${normalizedParent}-`);
}

export function resolveStrictDecompositionSplitRoutingState(
    taskEntries: Map<string, TaskQueueEntry>,
    parentTaskId: string,
    proposedChildTaskIds: string[],
    expectedChildProfile = 'strict'
): StrictDecompositionSplitRoutingState {
    const parentEntry = taskEntries.get(parentTaskId);
    const linkedChildTaskIds = extractExplicitLinkedChildTaskIds(
        parentEntry?.notes || null,
        taskEntries.keys(),
        parentTaskId
    )
        .filter((childTaskId) => (countNextStepWork('visit:next-step-task-queue:event:786'), childTaskId !== parentTaskId));
    const linkedChildTaskIdSet = new Set(linkedChildTaskIds);
    const proposedChildTaskIdSet = new Set(proposedChildTaskIds);
    const nonParentDerivedChildTaskIds = [...new Set([...proposedChildTaskIds, ...linkedChildTaskIds])]
        .filter((childTaskId) => !isParentDerivedChildTaskId(parentTaskId, childTaskId));
    const unexpectedLinkedChildTaskIds = linkedChildTaskIds
        .filter((childTaskId) => isParentDerivedChildTaskId(parentTaskId, childTaskId) && !proposedChildTaskIdSet.has(childTaskId));
    const missingLinkedChildTaskIds = proposedChildTaskIds
        .filter((childTaskId) => !linkedChildTaskIdSet.has(childTaskId));
    const missingChildTaskIds = proposedChildTaskIds
        .filter((childTaskId) => !taskEntries.has(childTaskId));
    const nonStrictChildTaskIds = proposedChildTaskIds
        .filter((childTaskId) => {
            const childEntry = taskEntries.get(childTaskId);
            return childEntry && String(childEntry.profile || '').trim().toLowerCase() !== expectedChildProfile;
        });
    // Strict routing shares the complete child-quality contract with generic split-required routing.
    const quality = childSetQuality(taskEntries, proposedChildTaskIds);

    const ready = proposedChildTaskIds.length >= 2
        && missingLinkedChildTaskIds.length === 0
        && missingChildTaskIds.length === 0
        && nonParentDerivedChildTaskIds.length === 0
        && unexpectedLinkedChildTaskIds.length === 0
        && nonStrictChildTaskIds.length === 0
        && quality.terminalChildTaskIds.length === 0
        && quality.placeholderChildTaskIds.length === 0
        && quality.duplicateScopeChildTaskIds.length === 0
        && quality.nonExecutableChildTaskIds.length === 0;

    return {
        ready,
        linkedChildTaskIds,
        missingLinkedChildTaskIds,
        expectedChildProfile,
        missingChildTaskIds,
        nonParentDerivedChildTaskIds,
        unexpectedLinkedChildTaskIds,
        nonStrictChildTaskIds,
        ...quality,
        childRoute: ready
            ? resolveNextUnfinishedChildRoute(taskEntries, parentTaskId, new Set<string>(), extractExplicitLinkedChildTaskIds)
            : null
    };
}

export function formatStrictDecompositionSplitRoutingViolations(state: StrictDecompositionSplitRoutingState): string {
    const violations: string[] = [];
    if (state.linkedChildTaskIds.length < 2) {
        violations.push('at least two meaningful child tasks are required');
    }
    if (state.missingLinkedChildTaskIds.length > 0) {
        violations.push(`missing linked proposed child tasks: ${state.missingLinkedChildTaskIds.join(', ')}`);
    }
    if (state.missingChildTaskIds.length > 0) {
        violations.push(`missing TASK.md child rows: ${state.missingChildTaskIds.join(', ')}`);
    }
    if (state.nonParentDerivedChildTaskIds.length > 0) {
        violations.push(`non-parent-derived child task ids: ${state.nonParentDerivedChildTaskIds.join(', ')}`);
    }
    if (state.unexpectedLinkedChildTaskIds.length > 0) {
        violations.push(`linked child tasks not declared in the decision artifact: ${state.unexpectedLinkedChildTaskIds.join(', ')}`);
    }
    if (state.nonStrictChildTaskIds.length > 0) {
        violations.push(`child tasks without ${state.expectedChildProfile} profile: ${state.nonStrictChildTaskIds.join(', ')}`);
    }
    if (state.terminalChildTaskIds.length > 0) {
        violations.push(`terminal child tasks cannot establish a new split: ${state.terminalChildTaskIds.join(', ')}`);
    }
    if (state.placeholderChildTaskIds.length > 0) {
        violations.push(`placeholder child tasks are not meaningful work packages: ${state.placeholderChildTaskIds.join(', ')}`);
    }
    if (state.duplicateScopeChildTaskIds.length > 0) {
        violations.push(`duplicate child work-package scopes: ${state.duplicateScopeChildTaskIds.join(', ')}`);
    }
    if (violations.length === 0) {
        return 'child routing is not ready';
    }
    return violations.join('; ');
}
