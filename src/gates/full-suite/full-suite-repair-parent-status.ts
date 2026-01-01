import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    withTaskQueueStatusSyncLock
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell
} from '../../core/task-md-table';
import {
    formatTaskQueueStatusCell,
    readTaskQueueStatusToken
} from '../../core/task-queue/active-task-state';
import { normalizePath } from '../shared/helpers';
import type { ParentResumeStatusResult } from './full-suite-repair-contracts';
import {
    resolveFullSuiteRepairDecompositionState,
    sameRepairChildTaskIds
} from './full-suite-repair-decomposition';

function isParentResumeStatus(status: string | null): boolean {
    return status === 'SPLIT_REQUIRED' || status === 'DECOMPOSED' || status === 'IN_PROGRESS';
}

export function validateCurrentRepairHandoffForRestore(
    repoRoot: string,
    taskId: string,
    expectedChildTaskIds: readonly string[]
): string[] {
    const decomposition = resolveFullSuiteRepairDecompositionState(
        repoRoot,
        taskId,
        { allowCompletedChildren: true }
    );
    const violations = decomposition.ready
        ? []
        : [`current task-test repair decomposition is not valid: ${decomposition.violations.join(' ')}`];
    if (
        decomposition.ready
        && !sameRepairChildTaskIds(decomposition.child_task_ids, expectedChildTaskIds)
    ) {
        violations.push('current task-test repair decomposition child_task_ids do not match the suspended WIP manifest.');
    }
    violations.push(...validateRepairChildrenDone(repoRoot, [...expectedChildTaskIds]));
    return violations;
}

export function resumeParentTaskAfterWipRestore(
    repoRoot: string,
    taskId: string,
    expectedChildTaskIds: readonly string[]
): ParentResumeStatusResult {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const outcome = (
        value: ParentResumeStatusResult['outcome'],
        previousStatus: string | null,
        errorMessage: string | null
    ): ParentResumeStatusResult => ({
        outcome: value,
        task_path: normalizePath(taskPath),
        task_id: taskId,
        previous_status: previousStatus,
        next_status: 'IN_PROGRESS',
        error_message: errorMessage
    });
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return outcome('task_file_missing', null, null);
    }

    return withTaskQueueStatusSyncLock<ParentResumeStatusResult>(
        taskPath,
        (message) => outcome('write_failed', null, message),
        () => {
            const original = fs.readFileSync(taskPath, 'utf8');
            const newline = original.includes('\r\n') ? '\r\n' : '\n';
            const lines = original.split(/\r?\n/);
            const row = parseCanonicalActiveTaskQueue(original).rows.find((candidate) => candidate.taskId === taskId);
            if (!row) {
                return outcome('task_not_found', null, null);
            }
            const previousStatus = readTaskQueueStatusToken(row.status);
            if (!isParentResumeStatus(previousStatus)) {
                return outcome(
                    'blocked_status',
                    previousStatus,
                    `Expected parent status SPLIT_REQUIRED, DECOMPOSED, or IN_PROGRESS; found ${previousStatus || 'unknown'}.`
                );
            }
            const handoffViolations = validateCurrentRepairHandoffForRestore(
                repoRoot,
                taskId,
                expectedChildTaskIds
            );
            if (handoffViolations.length > 0) {
                return outcome('blocked_status', previousStatus, handoffViolations.join(' '));
            }
            if (previousStatus === 'IN_PROGRESS') {
                return outcome('already_synced', previousStatus, null);
            }
            const updatedStatusCell = formatTaskQueueStatusCell(row.cells[1].raw, 'IN_PROGRESS');
            const updatedLine = replaceTaskMdTableCell(row.rawLine, 1, updatedStatusCell);
            if (!updatedLine) {
                return outcome('write_failed', previousStatus, 'Failed to replace TASK.md status cell.');
            }
            lines[row.lineIndex] = updatedLine;
            writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(lines.join(newline)));
            return outcome('updated', previousStatus, null);
        }
    );
}

export function rollbackParentTaskStatusAfterWipRestore(
    repoRoot: string,
    taskId: string,
    parentResume: ParentResumeStatusResult
): string[] {
    if (parentResume.outcome !== 'updated' || !parentResume.previous_status) {
        return [];
    }
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    try {
        return withTaskQueueStatusSyncLock<string[]>(
            taskPath,
            (message) => [`failed to roll back parent task status: ${message}`],
            () => {
                if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
                    return [`failed to roll back parent task status: TASK.md is missing at ${normalizePath(taskPath)}.`];
                }
                const original = fs.readFileSync(taskPath, 'utf8');
                const newline = original.includes('\r\n') ? '\r\n' : '\n';
                const lines = original.split(/\r?\n/);
                const row = parseCanonicalActiveTaskQueue(original).rows.find((candidate) => candidate.taskId === taskId);
                if (!row) {
                    return [`failed to roll back parent task status: task ${taskId} is missing.`];
                }
                const currentStatus = readTaskQueueStatusToken(row.status);
                if (currentStatus !== 'IN_PROGRESS') {
                    return [
                        `failed to roll back parent task status: expected IN_PROGRESS after restore sync; found ${currentStatus || 'unknown'}.`
                    ];
                }
                const previousStatus = String(parentResume.previous_status || '');
                if (!isParentResumeStatus(previousStatus) || previousStatus === 'IN_PROGRESS') {
                    return [`failed to roll back parent task status: invalid previous status ${previousStatus}.`];
                }
                const previousStatusCell = formatTaskQueueStatusCell(row.cells[1].raw, previousStatus);
                const restoredLine = replaceTaskMdTableCell(row.rawLine, 1, previousStatusCell);
                if (!restoredLine) {
                    return ['failed to roll back parent task status: TASK.md status cell replacement failed.'];
                }
                lines[row.lineIndex] = restoredLine;
                writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(lines.join(newline)));
                return [];
            }
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`failed to roll back parent task status: ${message}`];
    }
}

export function validateParentCanResumeAfterWipRestore(repoRoot: string, taskId: string): string[] {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return [`parent status sync precheck failed: task_file_missing (${normalizePath(taskPath)}).`];
    }
    const row = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows.find((candidate) => candidate.taskId === taskId);
    if (!row) {
        return [`parent status sync precheck failed: task_not_found (${taskId}).`];
    }
    const previousStatus = readTaskQueueStatusToken(row.status);
    if (!isParentResumeStatus(previousStatus)) {
        return [`parent status sync precheck failed: blocked_status (Expected parent status SPLIT_REQUIRED, DECOMPOSED, or IN_PROGRESS; found ${previousStatus || 'unknown'}.)`];
    }
    return [];
}

export function validateRepairChildrenDone(repoRoot: string, childTaskIds: string[]): string[] {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (childTaskIds.length < 1) {
        return ['At least one repair child task id is required in the WIP manifest.'];
    }
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return [`repair children completion check failed: TASK.md missing at ${normalizePath(taskPath)}.`];
    }
    const rows = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows;
    const violations: string[] = [];
    for (const childTaskId of childTaskIds) {
        const row = rows.find((candidate) => candidate.taskId === childTaskId);
        if (!row) {
            violations.push(`repair child ${childTaskId} is missing from TASK.md.`);
            continue;
        }
        const status = readTaskQueueStatusToken(row.status);
        if (status !== 'DONE') {
            violations.push(`repair child ${childTaskId} must be DONE before restoring parent WIP; found ${status || 'unknown'}.`);
        }
    }
    return violations;
}
