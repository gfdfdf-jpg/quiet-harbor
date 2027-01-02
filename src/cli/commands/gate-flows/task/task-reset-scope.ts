import * as fs from 'node:fs';
import * as path from 'node:path';
import { hasUnrevokedTaskContinuation } from '../../../../core/auth/protected-task-continuation';
import { hasUnrevokedCoherentScope } from '../../../../core/auth/protected-coherent-scope';
import { readTaskQueueStatusToken } from '../../../../core/active-task-state';
import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';
import { parseCanonicalActiveTaskQueue, type CanonicalActiveTaskQueueRow } from '../../../../core/task-md-table';
import { loadIndex } from '../../../../gate-runtime/reviews-index';
import { resolveTaskReviewCopyDirectories } from '../../../../gates/review/review-copy-cleanup';
import { resolveTaskReviewerInputCopiesDirectory } from '../../../../gates/review/review-prompt-artifact';
import { resolveReviewScratchRoots } from '../../../../gates/review/review-scratch-paths';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { findTaskQueueStatusRows, readTaskQueueStatus } from './task-queue-sync';

export type TaskResetTargetStatus = 'TODO' | 'DONE';

export interface TaskResetArtifact {
    path: string;
    type: 'task-events' | 'review-artifact' | 'review-temp-dir';
    fileName?: string;
}

export interface TaskResetScope {
    taskId: string;
    eventsPath: string;
    taskLockPath: string;
    aggregatePath: string;
    aggregateLockPath: string;
    reviewTempDir: string;
    reviewTempDirs: string[];
    reviewArtifactNames: string[];
    artifacts: TaskResetArtifact[];
    aggregateLineCount: number;
    pendingFollowUpTaskIds: string[];
    preservedFollowUpTaskIds: string[];
    /** Generated review follow-ups that are not finished; they still read this task's review evidence. */
    openFollowUpTaskIds: string[];
    previousStatus: string | null;
    hasAnyArtifacts: boolean;
}

function escapeRegExp(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function fileExists(filePath: string): boolean {
    try {
        return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
    } catch {
        return false;
    }
}

function pathExists(p: string): boolean {
    try {
        return fs.existsSync(p);
    } catch {
        return false;
    }
}

export function parseAggregateTaskId(line: string): string | null {
    try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return String(parsed.task_id || '').trim() || null;
    } catch {
        return null;
    }
}

export function isGeneratedReviewFollowUpRow(parentTaskId: string, row: CanonicalActiveTaskQueueRow): boolean {
    const escapedParentTaskId = escapeRegExp(parentTaskId);
    return new RegExp(`^${escapedParentTaskId}-F[1-9][0-9]*$`, 'u').test(row.taskId)
        && row.notes.includes(`Child of \`${parentTaskId}\`.`)
        && /review_follow_up_(?:group_)?fingerprint=[0-9a-f]{64}/iu.test(row.notes);
}

export function hasFollowUpHistory(repoRoot: string, eventsRoot: string, taskId: string): boolean {
    const nativeRoot = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    return [...new Set([eventsRoot, nativeRoot])].some(root => fs.existsSync(path.join(root, taskId + '.jsonl'))
        || countAggregateTaskLines(path.join(root, 'all-tasks.jsonl'), taskId) > 0);
}

export function pendingResetRemovals(reviewsRoot: string, taskId: string): string[] | null {
    const file = path.join(reviewsRoot, taskId + '-reset-report.json');
    if (!fileExists(file)) return null;
    try {
        const report = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (report?.task_id !== taskId || report.event_source !== 'task-reset' || report.completed_at_utc) return null;
        const removed = report.removed_pending_follow_up_task_ids;
        return Array.isArray(removed) ? removed.filter(id => typeof id === 'string' && id.startsWith(taskId + '-F')) : [];
    } catch (error) {
        if (error instanceof SyntaxError) return []; // A truncated report cannot confirm completion.
        throw error;
    }
}

function resolveReviewFollowUpRows(repoRoot: string, parentTaskId: string, eventsRoot: string): {
    pendingTaskIds: string[];
    preservedTaskIds: string[];
    openTaskIds: string[];
} {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fileExists(taskPath)) {
        return { pendingTaskIds: [], preservedTaskIds: [], openTaskIds: [] };
    }
    const parsed = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8'));
    if (!parsed.found) {
        return { pendingTaskIds: [], preservedTaskIds: [], openTaskIds: [] };
    }
    const pendingTaskIds: string[] = [];
    const preservedTaskIds: string[] = [];
    const openTaskIds: string[] = [];
    for (const row of parsed.rows) {
        if (!isGeneratedReviewFollowUpRow(parentTaskId, row)) {
            continue;
        }
        const status = readTaskQueueStatusToken(row.status);
        if (status === 'TODO' && !hasFollowUpHistory(repoRoot, eventsRoot, row.taskId)) {
            pendingTaskIds.push(row.taskId);
        } else {
            preservedTaskIds.push(row.taskId);
        }
        if (status !== 'DONE' && status !== 'DECOMPOSED') {
            openTaskIds.push(row.taskId);
        }
    }
    return { pendingTaskIds, preservedTaskIds, openTaskIds };
}

function describeUnreadableTaskRow(content: string, taskId: string): string {
    const queue = parseCanonicalActiveTaskQueue(content);
    if (!queue.found) {
        return 'the Active Queue table cannot be read. Check its header: the first two columns must be ID and Status '
            + '(ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes).';
    }
    const malformed = queue.diagnostics?.find((item) => item.kind === 'malformed_row' && item.taskId === taskId);
    return malformed ? malformed.message : 'the row is outside the Active Queue table. Move it into that table.';
}

/** Requires the one row that the reset's final status change will find, before anything is deleted. */
export function assertTaskExistsInTaskMd(repoRoot: string, taskId: string): void {
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        throw new Error(`TASK.md not found at: ${gateHelpers.normalizePath(taskPath)}`);
    }
    const content = fs.readFileSync(taskPath, 'utf8');
    let rowCount: number;
    try {
        rowCount = findTaskQueueStatusRows(content, taskId).length;
    } catch (error: unknown) {
        throw new Error(`${error instanceof Error ? error.message : String(error)} Nothing was changed.`);
    }
    if (rowCount === 1) return;
    const rowPattern = new RegExp(`^\\|\\s*${escapeRegExp(taskId)}\\s*\\|`, 'm');
    if (!rowPattern.test(content)) {
        throw new Error(`Task '${taskId}' not found in TASK.md. Cannot reset an unknown task.`);
    }
    throw new Error(`Task '${taskId}' has a row in TASK.md, but ${describeUnreadableTaskRow(content, taskId)} Nothing was changed.`);
}

function countAggregateTaskLines(aggregatePath: string, taskId: string): number {
    let count = 0;
    if (fileExists(aggregatePath)) {
        const content = fs.readFileSync(aggregatePath, 'utf8');
        for (const line of content.split('\n')) {
            if (!line.trim()) continue;
            if (parseAggregateTaskId(line) === taskId) {
                count += 1;
            }
        }
    }
    return count;
}

export function resolveTaskResetScope(options: {
    taskId: string;
    repoRoot: string;
    eventsRoot: string;
    reviewsRoot: string;
}): TaskResetScope {
    const { taskId, repoRoot, eventsRoot, reviewsRoot } = options;

    const eventsPath = path.join(eventsRoot, `${taskId}.jsonl`);
    const taskLockPath = path.join(eventsRoot, `.${taskId}.lock`);
    const aggregatePath = path.join(eventsRoot, 'all-tasks.jsonl');
    const aggregateLockPath = path.join(eventsRoot, '.all-tasks.lock');
    const reviewerInputCopies = resolveTaskReviewerInputCopiesDirectory(repoRoot, taskId);
    // task-reset keeps no passed review, so this task's disposable reviewer-input copies go with its review scratch.
    const reviewTempDirs = [...resolveReviewScratchRoots(repoRoot)
        .map((reviewScratchRoot) => path.resolve(reviewScratchRoot, taskId)),
    ...(reviewerInputCopies ? [path.resolve(reviewerInputCopies)] : [])];
    const reviewTempDir = reviewTempDirs[0];

    const artifacts: TaskResetArtifact[] = [];

    if (fileExists(eventsPath)) {
        artifacts.push({ path: eventsPath, type: 'task-events' });
    }

    const resetReportNames = new Set([
        `${taskId}-reset-report.json`,
        `${taskId}-reset-report.json.gz`
    ]);
    const reviewArtifactNames: string[] = [];
    const indexedReviewNames = fs.existsSync(reviewsRoot)
        ? loadIndex(reviewsRoot, { forceRebuild: true, readOnly: true }).index.entries
            .filter((entry) => entry.taskId === taskId && !resetReportNames.has(entry.fileName))
            .map((entry) => entry.fileName)
        : [];
    for (const name of indexedReviewNames) {
        const fullPath = path.join(reviewsRoot, name);
        if (fileExists(fullPath)) {
            artifacts.push({ path: fullPath, type: 'review-artifact', fileName: name });
            reviewArtifactNames.push(name);
        }
    }

    for (const candidateReviewTempDir of [...reviewTempDirs, ...resolveTaskReviewCopyDirectories(repoRoot, taskId)]) {
        if (pathExists(candidateReviewTempDir)) {
            artifacts.push({ path: candidateReviewTempDir, type: 'review-temp-dir' });
        }
    }

    const aggregateLineCount = countAggregateTaskLines(aggregatePath, taskId);
    const previousStatus = readTaskQueueStatus(repoRoot, taskId);
    const followUpRows = resolveReviewFollowUpRows(repoRoot, taskId, eventsRoot);
    const hasAnyArtifacts = artifacts.length > 0
        || aggregateLineCount > 0
        || followUpRows.pendingTaskIds.length > 0
        || pendingResetRemovals(reviewsRoot, taskId) !== null
        // Restoring a clean queue and runtime does not revoke a receipt retained in Git.
        || hasUnrevokedCoherentScope(repoRoot, taskId)
        || hasUnrevokedTaskContinuation(repoRoot, taskId);

    return {
        taskId,
        eventsPath,
        taskLockPath,
        aggregatePath,
        aggregateLockPath,
        reviewTempDir,
        reviewTempDirs,
        reviewArtifactNames,
        artifacts,
        aggregateLineCount,
        pendingFollowUpTaskIds: followUpRows.pendingTaskIds,
        preservedFollowUpTaskIds: followUpRows.preservedTaskIds,
        openFollowUpTaskIds: followUpRows.openTaskIds,
        previousStatus,
        hasAnyArtifacts
    };
}
