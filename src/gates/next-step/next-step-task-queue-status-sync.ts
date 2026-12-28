import { removeTaskReviewerInputCopies } from '../review/review-prompt-artifact';
import { removeTaskReviewCopies } from '../review/review-copy-cleanup';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspectParentAutoClose, type NativeAutoCloseContext, type NativeParentProof } from '../parent-audit/parent-audit-state';
import { isCompletedReviewFollowUpBridge } from '../parent-audit/parent-audit-contract';

import {
    formatTaskQueueStatusCell,
    isTaskQueueDoneStatus,
    readTaskQueueStatusToken
} from '../../core/active-task-state';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell,
    type CanonicalActiveTaskQueueRow
} from '../../core/task-md-table';
import {
    TASK_ID_ALLOWED_PATTERN
} from '../../core/task-ids';
import {
    buildTaskQueueStatusContract,
    type TaskQueueStatusContract
} from '../../core/task-queue-status-contract';
import {
    withTaskQueueStatusSyncLock,
    type TaskQueueStatusSyncResult
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import {
    normalizePath
} from '../shared/helpers';
import {
    SPLIT_REQUIRED_STATUS,
    extractExplicitLinkedChildTaskIds,
    isTodoParentWithChildTasks,
    parseTaskQueueEntriesFromContent,
    resolveDecomposedParentCompletionState,
    resolveSplitRequiredDecompositionState,
    resolveStrictDecompositionSplitRoutingState,
    type TaskQueueEntry
} from './next-step-task-queue';

const TASK_QUEUE_TASK_ID_PATTERN = TASK_ID_ALLOWED_PATTERN;

export interface DecomposedParentBatchStatusSyncResult {
    outcome: TaskQueueStatusSyncResult['outcome'];
    task_path: string;
    root_task_id: string;
    task_ids: string[];
    updated_task_ids: string[];
    previous_statuses: Record<string, string | null>;
    next_status: 'DONE';
    error_message: string | null;
    status_contracts: Record<string, TaskQueueStatusContract>;
    native_parent_proofs?: Record<string, NativeParentProof>;
}

const decomposedParentStatusSyncErrors = new WeakMap<DecomposedParentBatchStatusSyncResult, unknown>();

export function getDecomposedParentStatusSyncError(result: DecomposedParentBatchStatusSyncResult): unknown {
    return decomposedParentStatusSyncErrors.get(result);
}

function fileExists(filePath: string): boolean {
    try {
        return fs.existsSync(filePath);
    } catch {
        return false;
    }
}

function cleanupDecomposedParent(repoRoot: string, taskId: string): void {
    try {
        removeTaskReviewerInputCopies({ repoRoot, taskId });
        removeTaskReviewCopies({ repoRoot, taskId, removeLegacy: false });
    } catch (error) {
        console.warn('Decomposed parent cache cleanup pending:', error);
    }
}

/** TASK.md with these lines replaced and its own line endings kept. */
function replaceTaskQueueLines(content: string, replacedLines: ReadonlyMap<number, string>): string {
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    return content.split(/\r?\n/).map((line, lineIndex) => replacedLines.get(lineIndex) ?? line).join(newline);
}

function syncTaskQueueStatusToDecomposed(repoRoot: string, taskId: string, options: {
    allowedPreviousStatuses: string[];
    validate: (taskEntries: ReturnType<typeof parseTaskQueueEntriesFromContent>) => string | null;
}): TaskQueueStatusSyncResult {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const statusContract = buildTaskQueueStatusContract(taskId);
    const buildResult = (
        outcome: TaskQueueStatusSyncResult['outcome'],
        previousStatus: string | null = null,
        errorMessage: string | null = null
    ): TaskQueueStatusSyncResult => ({
        outcome,
        task_path: normalizePath(taskPath),
        task_id: taskId,
        previous_status: previousStatus,
        next_status: 'DECOMPOSED',
        error_message: errorMessage,
        status_contract: statusContract
    });
    if (!fileExists(taskPath)) {
        return buildResult('task_file_missing');
    }

    return withTaskQueueStatusSyncLock(
        taskPath,
        (message) => buildResult('write_failed', null, message),
        () => {
            const originalContent = fs.readFileSync(taskPath, 'utf8');
            const taskEntries = parseTaskQueueEntriesFromContent(originalContent);
            const row = parseCanonicalActiveTaskQueue(originalContent).rows.find((candidate) => candidate.taskId === taskId);
            if (!row) {
                return buildResult('task_not_found');
            }
            const validationError = options.validate(taskEntries);
            if (validationError) {
                return buildResult('write_failed', taskEntries.get(taskId)?.status || null, validationError);
            }
            const previousStatus = readTaskQueueStatusToken(row.status);
            const alreadyDecomposed = previousStatus === 'DECOMPOSED';
            if (!alreadyDecomposed && (!previousStatus || !options.allowedPreviousStatuses.includes(previousStatus))) {
                return buildResult('write_failed', previousStatus,
                    `Expected previous status ${options.allowedPreviousStatuses.join(' or ')}; found ${previousStatus || 'unknown'}.`);
            }
            const updatedStatusCell = formatTaskQueueStatusCell(row.cells[1].raw, 'DECOMPOSED');
            if (alreadyDecomposed || updatedStatusCell === row.cells[1].raw) {
                cleanupDecomposedParent(repoRoot, taskId);
                return buildResult('already_synced', previousStatus);
            }
            const updatedLine = replaceTaskMdTableCell(row.rawLine, 1, updatedStatusCell);
            if (!updatedLine) {
                return buildResult('write_failed', previousStatus, 'Failed to replace TASK.md status cell.');
            }

            try {
                writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(
                    replaceTaskQueueLines(originalContent, new Map([[row.lineIndex, updatedLine]]))
                ));
                cleanupDecomposedParent(repoRoot, taskId);
                return buildResult('updated', previousStatus);
            } catch (error: unknown) {
                return buildResult('write_failed', previousStatus, error instanceof Error ? error.message : String(error));
            }
        }
    );
}

export function syncTaskQueueStatusFromSplitRequiredToDecomposed(repoRoot: string, taskId: string): TaskQueueStatusSyncResult {
    return syncTaskQueueStatusToDecomposed(repoRoot, taskId, {
        allowedPreviousStatuses: [SPLIT_REQUIRED_STATUS],
        validate: (taskEntries) => {
            const state = resolveSplitRequiredDecompositionState(taskEntries, taskId);
            return state.ready
                ? null
                : 'The complete child task set is not valid for an atomic split-required transition.';
        }
    });
}

export function syncTaskQueueStatusFromLinkedTodoToDecomposed(repoRoot: string, taskId: string): TaskQueueStatusSyncResult {
    return syncTaskQueueStatusToDecomposed(repoRoot, taskId, {
        allowedPreviousStatuses: ['TODO'],
        validate: (taskEntries) => isTodoParentWithChildTasks(taskEntries, taskId)
            ? null
            : 'The TODO parent no longer links child tasks.'
    });
}

export function syncTaskQueueStatusFromStrictDecompositionToDecomposed(
    repoRoot: string,
    taskId: string,
    proposedChildTaskIds: string[],
    expectedChildProfile = 'strict'
): TaskQueueStatusSyncResult {
    return syncTaskQueueStatusToDecomposed(repoRoot, taskId, {
        allowedPreviousStatuses: ['TODO', 'IN_PROGRESS', 'IN_REVIEW'],
        validate: (taskEntries) => {
            const state = resolveStrictDecompositionSplitRoutingState(taskEntries, taskId, proposedChildTaskIds, expectedChildProfile);
            return state.ready
                ? null
                : `The complete ${expectedChildProfile} child task set is not valid for an atomic decomposition transition.`;
        }
    });
}

export function buildDecomposedParentBatchStatusSyncResult(params: {
    taskPath: string;
    rootTaskId: string;
    taskIds: string[];
    updatedTaskIds?: string[];
    nativeParentProofs?: Record<string, NativeParentProof>;
    previousStatuses?: Record<string, string | null>;
    outcome: TaskQueueStatusSyncResult['outcome'];
    errorMessage?: string | null;
    primaryError?: unknown;
}): DecomposedParentBatchStatusSyncResult {
    const taskIds = [...new Set(params.taskIds)];
    const result: DecomposedParentBatchStatusSyncResult = {
        outcome: params.outcome,
        task_path: normalizePath(params.taskPath),
        root_task_id: params.rootTaskId,
        task_ids: taskIds,
        updated_task_ids: params.updatedTaskIds || [],
        ...(params.nativeParentProofs ? { native_parent_proofs: params.nativeParentProofs } : {}),
        previous_statuses: params.previousStatuses || {},
        next_status: 'DONE',
        error_message: params.errorMessage || null,
        status_contracts: Object.fromEntries(
            taskIds.map((taskId) => [taskId, buildTaskQueueStatusContract(taskId)])
        )
    };
    if (params.primaryError !== undefined) {
        decomposedParentStatusSyncErrors.set(result, params.primaryError);
    }
    return result;
}

export function rollbackDecomposedParentStatusSync(
    repoRoot: string,
    taskIds: string[],
    previousStatuses: Record<string, string | null>
): string | null {
    if (taskIds.length === 0) {
        return null;
    }
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fileExists(taskPath)) {
        return 'TASK.md is missing.';
    }
    return withTaskQueueStatusSyncLock(
        taskPath,
        (message) => message,
        () => {
            const originalContent = fs.readFileSync(taskPath, 'utf8');
            const replacedLines = new Map<number, string>();
            const pendingTaskIds = new Set(taskIds);
            for (const row of parseCanonicalActiveTaskQueue(originalContent).rows) {
                if (pendingTaskIds.size === 0) {
                    break;
                }
                const taskId = row.taskId;
                if (!pendingTaskIds.has(taskId)) {
                    continue;
                }
                const previousStatus = previousStatuses[taskId];
                if (!previousStatus) {
                    return `Missing previous status for ${taskId}.`;
                }
                const updatedStatusCell = formatTaskQueueStatusCell(row.cells[1].raw, previousStatus);
                const updatedLine = replaceTaskMdTableCell(row.rawLine, 1, updatedStatusCell);
                if (!updatedLine) {
                    return `Failed to replace TASK.md status cell for ${taskId}.`;
                }
                replacedLines.set(row.lineIndex, updatedLine);
                pendingTaskIds.delete(taskId);
            }
            if (pendingTaskIds.size > 0) {
                return `Could not find TASK.md row(s): ${[...pendingTaskIds].join(', ')}.`;
            }
            try {
                writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(replaceTaskQueueLines(originalContent, replacedLines)));
                return null;
            } catch (error: unknown) {
                return error instanceof Error ? error.message : String(error);
            }
        }
    );
}

interface FinishedParentGraph {
    taskIds: string[];
    /** The status each requested parent has now, up to the one that caused a defect. */
    previousStatuses: Record<string, string | null>;
    defect: string | null;
}

/** The finished parents under this root, or why the current graph does not allow DONE. */
function resolveFinishedParentGraph(
    taskEntries: Map<string, TaskQueueEntry>, rootTaskId: string, requestedTaskIds: string[]
): FinishedParentGraph {
    const previousStatuses: Record<string, string | null> = {};
    const refuse = (defect: string): FinishedParentGraph => ({ taskIds: [], previousStatuses, defect });
    const completionState = resolveDecomposedParentCompletionState(
        taskEntries,
        rootTaskId,
        new Set<string>(),
        extractExplicitLinkedChildTaskIds
    );
    if (!completionState.hasLinkedChildren) {
        return refuse(`Root task ${rootTaskId} no longer has explicit child task links.`);
    }
    if (completionState.missingChildTaskIds.length > 0) {
        return refuse(
            `Explicit child task link(s) missing at write time: ${completionState.missingChildTaskIds.join(', ')}.`
        );
    }
    if (!completionState.complete) {
        const unfinished = completionState.unfinishedRoute
            ? `${completionState.unfinishedRoute.taskId} (${completionState.unfinishedRoute.status || 'unknown'})`
            : 'unknown child';
        return refuse(`Explicit child completion invariant is no longer satisfied at write time: ${unfinished}.`);
    }

    const taskIds = [...new Set([...completionState.completedDecomposedTaskIds, rootTaskId])];
    for (const requestedTaskId of requestedTaskIds) {
        const requestedEntry = taskEntries.get(requestedTaskId);
        previousStatuses[requestedTaskId] = requestedEntry
            ? readTaskQueueStatusToken(requestedEntry.status || '')
            : null;
        if (!taskIds.includes(requestedTaskId)) {
            return refuse(
                `Completion graph changed at write time; requested parent ${requestedTaskId} is no longer in the completed explicit child graph.`
            );
        }
    }
    return { taskIds, previousStatuses, defect: null };
}

function readNativeParentProof(nativeParent: ReturnType<typeof inspectParentAutoClose>): NativeParentProof | null {
    return nativeParent.childCompletions && nativeParent.childCompletionScope ? {
        childCompletions: nativeParent.childCompletions,
        childCompletionScope: nativeParent.childCompletionScope,
        nativeParentPublication: nativeParent.nativeParentPublication ?? null,
        nativeStatusPublished: nativeParent.nativeStatusPublished === true
    } : null;
}

/** The row's line index and its line with DONE, null when the cell already shows it, or the refusal that stops the whole batch. */
function planDoneRow(
    taskId: string, previousStatus: string | null, row: CanonicalActiveTaskQueueRow | undefined
): { change: [lineIndex: number, line: string] | null } | { outcome: 'write_failed' | 'task_not_found'; errorMessage: string | null } {
    if (previousStatus !== 'DECOMPOSED') {
        return {
            outcome: 'write_failed',
            errorMessage: `Expected previous status DECOMPOSED for ${taskId}; found ${previousStatus || 'unknown'}.`
        };
    }
    if (!row) {
        return { outcome: 'task_not_found', errorMessage: null };
    }
    const updatedStatusCell = formatTaskQueueStatusCell(row.cells[1].raw, 'DONE');
    if (updatedStatusCell === row.cells[1].raw) {
        return { change: null };
    }
    const line = replaceTaskMdTableCell(row.rawLine, 1, updatedStatusCell);
    return line
        ? { change: [row.lineIndex, line] }
        : { outcome: 'write_failed', errorMessage: `Failed to replace TASK.md status cell for ${taskId}.` };
}

export function syncDecomposedParentsToDone(
    repoRoot: string,
    rootTaskId: string,
    requestedTaskIds: string[],
    nativeAutoClose?: NativeAutoCloseContext
): DecomposedParentBatchStatusSyncResult {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const uniqueRequestedTaskIds = [...new Set(requestedTaskIds)];
    const buildResult = (
        taskIds: string[],
        outcome: TaskQueueStatusSyncResult['outcome'],
        details: Omit<Parameters<typeof buildDecomposedParentBatchStatusSyncResult>[0], 'taskPath' | 'rootTaskId' | 'taskIds' | 'outcome'> = {}
    ) => buildDecomposedParentBatchStatusSyncResult({ taskPath, rootTaskId, taskIds, outcome, ...details });
    if (!fileExists(taskPath)) {
        return buildResult(uniqueRequestedTaskIds, 'task_file_missing');
    }

    return withTaskQueueStatusSyncLock(
        taskPath,
        (errorMessage, primaryError) => buildResult(uniqueRequestedTaskIds, 'write_failed', { errorMessage, primaryError }),
        () => {
            const originalContent = fs.readFileSync(taskPath, 'utf8');
            const taskEntries = parseTaskQueueEntriesFromContent(originalContent);
            const rootEntry = taskEntries.get(rootTaskId);
            if (!rootEntry) {
                return buildResult(uniqueRequestedTaskIds, 'task_not_found');
            }

            const { taskIds, previousStatuses, defect } = resolveFinishedParentGraph(taskEntries, rootTaskId, uniqueRequestedTaskIds);
            const failClosed = (errorMessage: string): DecomposedParentBatchStatusSyncResult => (
                buildResult(uniqueRequestedTaskIds, 'write_failed', { previousStatuses, errorMessage })
            );
            if (defect) {
                return failClosed(defect);
            }

            const rowByTaskId = new Map(parseCanonicalActiveTaskQueue(originalContent).rows
                .filter((row) => TASK_QUEUE_TASK_ID_PATTERN.test(row.taskId))
                .map((row) => [row.taskId, row]));
            const root = inspectParentAutoClose(repoRoot, rootTaskId, nativeAutoClose);
            if (!root.ready && !isCompletedReviewFollowUpBridge(repoRoot, rootEntry, taskEntries)) {
                return failClosed(root.violations.join(' ') || 'Register and satisfy the explicit parent completion contract before DONE.');
            }
            const updatedTaskIds: string[] = [];
            const replacedLines = new Map<number, string>();
            const nativeParentProofs: Record<string, NativeParentProof> = {};
            for (const completedTaskId of taskIds) {
                const completedEntry = taskEntries.get(completedTaskId);
                if (isCompletedReviewFollowUpBridge(repoRoot, completedEntry, taskEntries)) continue;
                const alreadyDone = isTaskQueueDoneStatus(completedEntry?.status ?? null);
                // The native root proof already verified DONE descendants and their exact receipts over the combined scope.
                if (root.childCompletions && completedTaskId !== rootTaskId && alreadyDone) continue;
                const nativeParent = completedTaskId === rootTaskId ? root : inspectParentAutoClose(repoRoot, completedTaskId, nativeAutoClose);
                if (!nativeParent.ready) {
                    return failClosed(nativeParent.violations.join(' ') || 'Register and satisfy the explicit parent completion contract before DONE.');
                }
                if (!completedEntry) {
                    return buildResult(taskIds, 'task_not_found', { previousStatuses });
                }
                const proof = readNativeParentProof(nativeParent);
                const previousStatus = readTaskQueueStatusToken(completedEntry.status || '');
                previousStatuses[completedTaskId] = previousStatus;
                if (alreadyDone) {
                    if (!proof || proof.nativeParentPublication) continue;
                } else {
                    const plan = planDoneRow(completedTaskId, previousStatus, rowByTaskId.get(completedTaskId));
                    if ('outcome' in plan) {
                        return buildResult(taskIds, plan.outcome, { previousStatuses, errorMessage: plan.errorMessage });
                    }
                    if (!plan.change) continue;
                    replacedLines.set(...plan.change);
                }
                if (proof) nativeParentProofs[completedTaskId] = proof;
                updatedTaskIds.push(completedTaskId);
            }

            if (updatedTaskIds.length === 0) {
                return buildResult(taskIds, 'already_synced', { previousStatuses });
            }

            try {
                const currentContent = fs.readFileSync(taskPath, 'utf8');
                if (currentContent !== originalContent) {
                    return buildResult(taskIds, 'write_failed', {
                        previousStatuses,
                        errorMessage:
                            'TASK.md changed during decomposed parent status sync; rerun next-step so write-time revalidation can use the latest task queue snapshot.'
                    });
                }
                const content = replaceTaskQueueLines(originalContent, replacedLines);
                if (content !== originalContent) writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(content));
                return buildResult(taskIds, 'updated', { updatedTaskIds, nativeParentProofs, previousStatuses });
            } catch (error: unknown) {
                return buildResult(taskIds, 'write_failed', {
                    previousStatuses,
                    errorMessage: error instanceof Error ? error.message : String(error),
                    primaryError: error
                });
            }
        }
    );
}
