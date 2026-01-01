import * as fs from 'node:fs';
import * as path from 'node:path';
import { readTaskQueueStatusToken } from '../../../../core/active-task-state';
import { revokeProtectedCoherentScopeForReset } from '../../../../core/auth/protected-coherent-scope';
import { revokeProtectedTaskContinuationForEvent } from '../../../../core/auth/protected-task-continuation';
import { writeFileAtomically } from '../../../../core/filesystem';
import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';
import {
    assertCanonicalActiveTaskQueueIntegrity,
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell
} from '../../../../core/task-md-table';
import { removeOpenLowReviewFindingsForTask, writeTaskQueueFile } from '../../../../core/task-queue/task-queue-repository';
import { removeEntries } from '../../../../gate-runtime/reviews-index';
import { withFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import { reconcileTimelineSummaryForTask } from '../../../../gate-runtime/timeline-summary';
import { removeTaskReviewCopies } from '../../../../gates/review/review-copy-cleanup';
import { removeTaskReviewerInputCopies } from '../../../../gates/review/review-prompt-artifact';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { syncTaskQueueStatusDetailed, withTaskQueueStatusSyncLock } from './task-queue-sync';
import {
    fileExists,
    hasFollowUpHistory,
    isGeneratedReviewFollowUpRow,
    parseAggregateTaskId,
    pendingResetRemovals,
    type TaskResetScope,
    type TaskResetTargetStatus
} from './task-reset-scope';

const FOLLOW_UP_MARKER = /Review follow-up tasks materialized:\s*((?:`[^`\r\n]+`(?:,\s*)?)+);\s*artifact\s*`([^`\r\n]+)`\./giu;

function removeParentFollowUpMarkers(notes: string, removedTaskIds: ReadonlySet<string>): string {
    return notes.replace(FOLLOW_UP_MARKER, (_match, taskList: string, artifactPath: string) => {
        const retainedTaskIds = [...String(taskList).matchAll(/`([^`\r\n]+)`/gu)]
            .map((candidate) => candidate[1].trim())
            .filter((taskId) => taskId && !removedTaskIds.has(taskId));
        return retainedTaskIds.length > 0
            ? `Review follow-up tasks materialized: ${retainedTaskIds.map((taskId) => `\`${taskId}\``).join(', ')}; artifact \`${artifactPath}\`.`
            : '';
    }).replace(/\s{2,}/gu, ' ').trim();
}

function rollbackPendingReviewFollowUpRows(
    repoRoot: string,
    parentTaskId: string,
    eventsRoot: string,
    expectedTaskIds: readonly string[]
): string[] {
    if (expectedTaskIds.length === 0) {
        return [];
    }
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    return withTaskQueueStatusSyncLock(
        taskPath,
        (message) => { throw new Error(message); },
        () => {
            const originalContent = fs.readFileSync(taskPath, 'utf8');
            const parsed = parseCanonicalActiveTaskQueue(originalContent);
            if (!parsed.found) {
                throw new Error(parsed.unavailableReason || 'Canonical TASK.md queue is unavailable.');
            }
            assertCanonicalActiveTaskQueueIntegrity(parsed);
            const expected = new Set(expectedTaskIds);
            const removableRows = parsed.rows.filter((row) => (
                expected.has(row.taskId)
                && isGeneratedReviewFollowUpRow(parentTaskId, row)
                && readTaskQueueStatusToken(row.status) === 'TODO'
                && !hasFollowUpHistory(repoRoot, eventsRoot, row.taskId)
            ));
            if (removableRows.length !== expected.size) {
                throw new Error(
                    `Pending review follow-up rollback changed before reset: expected ${expected.size}, ` +
                    `found ${removableRows.length}. Rerun task-reset dry-run.`
                );
            }

            const newline = originalContent.includes('\r\n') ? '\r\n' : '\n';
            const lines = originalContent.split(/\r?\n/);
            const parentRow = parsed.rows.find((row) => row.taskId === parentTaskId);
            if (!parentRow) {
                throw new Error(`Parent task '${parentTaskId}' disappeared before review follow-up rollback.`);
            }
            const removedTaskIds = new Set(removableRows.map((row) => row.taskId));
            const nextParentNotes = removeParentFollowUpMarkers(parentRow.notes, removedTaskIds);
            const updatedParentLine = replaceTaskMdTableCell(parentRow.rawLine, 8, ` ${nextParentNotes || '-'} `);
            if (!updatedParentLine) {
                throw new Error(`Could not update parent task '${parentTaskId}' follow-up marker.`);
            }
            lines[parentRow.lineIndex] = updatedParentLine;
            for (const row of [...removableRows].sort((left, right) => right.lineIndex - left.lineIndex)) {
                lines.splice(row.lineIndex, 1);
            }
            writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(lines.join(newline)));
            return [...removedTaskIds].sort((left, right) => left.localeCompare(right));
        }
    );
}

/** The follow-up notes of the task row name review artifacts; a note goes once its artifact is deleted. */
function removeMarkersOfDeletedFollowUps(repoRoot: string, taskId: string): void {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    withTaskQueueStatusSyncLock(taskPath, (message) => { throw new Error(message); }, () => {
        const originalContent = fs.readFileSync(taskPath, 'utf8');
        const row = parseCanonicalActiveTaskQueue(originalContent).rows.find((candidate) => candidate.taskId === taskId);
        if (!row) return;
        const notes = row.notes.replace(FOLLOW_UP_MARKER, (marker, _taskList, artifactPath: string) => (
            fileExists(path.resolve(repoRoot, artifactPath)) ? marker : ''
        ));
        if (notes === row.notes) return;
        const updatedLine = replaceTaskMdTableCell(row.rawLine, 8, ` ${notes.replace(/\s{2,}/gu, ' ').trim() || '-'} `);
        if (!updatedLine) return;
        const newline = originalContent.includes('\r\n') ? '\r\n' : '\n';
        const lines = originalContent.split(/\r?\n/);
        lines[row.lineIndex] = updatedLine;
        writeTaskQueueFile(taskPath, formatActiveTaskQueueTable(lines.join(newline)));
    });
}

function removeTaskLinesFromAggregateLog(aggregatePath: string, taskId: string): number {
    if (!fileExists(aggregatePath)) return 0;
    const content = fs.readFileSync(aggregatePath, 'utf8');
    const lines = content.split('\n');
    const kept: string[] = [];
    let removed = 0;
    for (const line of lines) {
        if (!line.trim()) continue;
        if (parseAggregateTaskId(line) === taskId) {
            removed += 1;
        } else {
            kept.push(line);
        }
    }
    if (removed > 0) {
        writeFileAtomically(aggregatePath, kept.length > 0 ? `${kept.join('\n')}\n` : '', { encoding: 'utf8' });
    }
    return removed;
}

// Protected admission belongs to the native timeline even when the reset works on custom roots.
function resolveProtectedEventsRoot(repoRoot: string): string {
    return gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
}

function removeTaskEvidence(scope: TaskResetScope, heldLockPath: string): void {
    // Keep the timeline available if a review artifact cannot be removed.
    for (const artifact of scope.artifacts) {
        if (artifact.type === 'review-artifact') fs.rmSync(artifact.path, { force: true });
    }
    const sameTaskLock = process.platform === 'win32'
        ? scope.taskLockPath.toLowerCase() === heldLockPath.toLowerCase()
        : scope.taskLockPath === heldLockPath;
    if (sameTaskLock) {
        fs.rmSync(scope.eventsPath, { force: true });
    } else {
        withFilesystemLock(scope.taskLockPath, {}, () => fs.rmSync(scope.eventsPath, { force: true }));
    }
}

export interface TaskResetExecution {
    repoRoot: string;
    eventsRoot: string;
    reviewsRoot: string;
    scope: TaskResetScope;
    targetStatus: TaskResetTargetStatus;
    /** Open review follow-ups that still authenticate their scope from this task's timeline and review artifacts. */
    keptFollowUpTaskIds: readonly string[];
    oneActionAuthoritySha256?: string;
}

function buildResetReport({ reviewsRoot, scope, targetStatus, keptFollowUpTaskIds, oneActionAuthoritySha256 }: TaskResetExecution) {
    const keepFollowUpEvidence = keptFollowUpTaskIds.length > 0;
    const removedArtifacts = keepFollowUpEvidence
        ? scope.artifacts.filter((artifact) => artifact.type === 'review-temp-dir')
        : scope.artifacts;
    return {
        timestamp_utc: new Date().toISOString(),
        event_source: 'task-reset',
        ...(oneActionAuthoritySha256 ? { reset_authorization: 'one_action',
            one_action_authority_sha256: oneActionAuthoritySha256 } : {}),
        task_id: scope.taskId,
        previous_status: scope.previousStatus,
        target_status: targetStatus,
        removed_artifacts: removedArtifacts.map((a) => gateHelpers.normalizePath(a.path)),
        ...(keepFollowUpEvidence ? {
            open_follow_up_task_ids_reading_kept_evidence: keptFollowUpTaskIds,
            kept_artifacts: scope.artifacts.filter((artifact) => !removedArtifacts.includes(artifact))
                .map((a) => gateHelpers.normalizePath(a.path))
        } : {}),
        pending_follow_up_task_ids_planned_for_removal: targetStatus === 'TODO'
            ? scope.pendingFollowUpTaskIds
            : [],
        removed_pending_follow_up_task_ids: pendingResetRemovals(reviewsRoot, scope.taskId) ?? [],
        preserved_started_or_terminal_follow_up_task_ids: scope.preservedFollowUpTaskIds,
        aggregate_lines_removed: keepFollowUpEvidence ? 0 : scope.aggregateLineCount,
        reset_by: 'operator'
    };
}

function resetUnderTaskLock(execution: TaskResetExecution, resetReport: ReturnType<typeof buildResetReport>,
    resetReportPath: string, heldLockPath: string) {
    const { repoRoot, scope, targetStatus } = execution;
    const { taskId } = scope;
    const keepFollowUpEvidence = execution.keptFollowUpTaskIds.length > 0;
    // Runtime rollback after reset must not revive private protected-entry authority.
    // Refused, prepared and dry-run resets never reach this and do not revoke admission.
    revokeProtectedTaskContinuationForEvent(repoRoot, resolveProtectedEventsRoot(repoRoot), taskId,
        targetStatus === 'DONE' ? 'TASK_DISCARDED' : 'TASK_RESET', {});
    revokeProtectedCoherentScopeForReset(repoRoot, taskId);

    const removedPendingFollowUpTaskIds = targetStatus === 'TODO'
        ? rollbackPendingReviewFollowUpRows(repoRoot, taskId, execution.eventsRoot, scope.pendingFollowUpTaskIds)
        : [];
    resetReport.removed_pending_follow_up_task_ids = [...new Set([
        ...resetReport.removed_pending_follow_up_task_ids, ...removedPendingFollowUpTaskIds
    ])];
    writeFileAtomically(resetReportPath, JSON.stringify(resetReport, null, 2) + '\n', { encoding: 'utf8' });

    try {
        for (const dir of scope.reviewTempDirs) fs.rmSync(dir, { recursive: true, force: true });
        if (!keepFollowUpEvidence) removeTaskEvidence(scope, heldLockPath);
    } catch (error) {
        return { statusSyncOutcome: 'cleanup_failed', removedPendingFollowUpTaskIds,
            cleanupError: error instanceof Error ? error.message : String(error) };
    }
    const syncResult = syncTaskQueueStatusDetailed(repoRoot, taskId, targetStatus);
    // Its findings-disposition artifacts were deleted above, so the task's open LOW links go too.
    // Non-fatal like the status sync: a stale link must not stop a reset half-way.
    if (!keepFollowUpEvidence) {
        try { removeOpenLowReviewFindingsForTask(repoRoot, taskId); } catch { /* the link names a deleted artifact */ }
        try { removeMarkersOfDeletedFollowUps(repoRoot, taskId); } catch { /* the note names a deleted artifact */ }
    }
    removeTaskReviewerInputCopies({ repoRoot, taskId });
    removeTaskReviewCopies({ repoRoot, taskId, removeLegacy: ['updated', 'already_synced'].includes(syncResult.outcome) });
    return { statusSyncOutcome: syncResult.outcome, removedPendingFollowUpTaskIds };
}

/** Performs a confirmed reset. Every refusal and preview is decided before this call. */
export function executeTaskReset(execution: TaskResetExecution): {
    resetReportPath: string;
    statusSyncOutcome: string;
    cleanupError?: string;
    /** False when TASK.md could not take the target status: the same reset has to run again. */
    completed: boolean;
    aggregateLinesRemoved: number;
    removedPendingFollowUpTaskIds: string[];
} {
    const { repoRoot, eventsRoot, reviewsRoot, scope } = execution;
    const { taskId } = scope;
    const keepFollowUpEvidence = execution.keptFollowUpTaskIds.length > 0;
    const protectedLockPath = path.join(resolveProtectedEventsRoot(repoRoot), `.${taskId}.lock`);
    const resetReportPath = path.join(reviewsRoot, `${taskId}-reset-report.json`);
    // Write audit breadcrumb before any deletion
    const resetReport = buildResetReport(execution);
    fs.mkdirSync(reviewsRoot, { recursive: true });
    writeFileAtomically(resetReportPath, JSON.stringify(resetReport, null, 2) + '\n', { encoding: 'utf8' });

    // The shared log goes first: next-step restores a missing task history from it, which would undo an interrupted reset.
    const aggregateLinesRemoved = keepFollowUpEvidence ? 0 : withFilesystemLock(scope.aggregateLockPath, {},
        () => removeTaskLinesFromAggregateLog(scope.aggregatePath, taskId)).result;
    const { statusSyncOutcome, removedPendingFollowUpTaskIds, cleanupError } = withFilesystemLock(protectedLockPath, {},
        () => resetUnderTaskLock(execution, resetReport, resetReportPath, protectedLockPath)).result;

    // Even an interrupted reset can remove some artifacts. Keep the others indexed for the retry.
    if (!keepFollowUpEvidence && scope.reviewArtifactNames.length > 0) {
        const removed = cleanupError === undefined ? scope.reviewArtifactNames
            : scope.reviewArtifactNames.filter(name => !fs.existsSync(path.join(reviewsRoot, name)));
        removeEntries(reviewsRoot, removed);
    }
    if (cleanupError !== undefined) return { resetReportPath, statusSyncOutcome, completed: false, aggregateLinesRemoved,
        removedPendingFollowUpTaskIds, cleanupError };

    // Reconcile timeline summary (handles absent file case gracefully)
    try {
        reconcileTimelineSummaryForTask(eventsRoot, taskId);
    } catch {
        // Non-fatal: timeline reconciliation failure does not block reset
    }
    // next-step reads a report without this field as an interrupted reset.
    const completed = statusSyncOutcome === 'updated' || statusSyncOutcome === 'already_synced';
    if (completed) writeFileAtomically(resetReportPath, JSON.stringify({ ...resetReport, completed_at_utc: new Date().toISOString() }, null, 2) + '\n',
        { encoding: 'utf8' });
    return { resetReportPath, statusSyncOutcome, completed, aggregateLinesRemoved, removedPendingFollowUpTaskIds };
}
