import * as fs from 'node:fs';
import * as path from 'node:path';
import { bindContainedDestination } from '../../core/contained-filesystem';
import { resolveTaskHistoryLedgerPath } from '../../gate-runtime/task-history-ledger';
import { isCanonicalTaskId } from '../../core/task-ids';
import {
    buildRuntimeRetentionPreview,
    contributesToRetentionAge,
    newestArtifactMtime,
    type RuntimeRetentionTaskPreview
} from '../runtime-policy/runtime-retention-policy';
import { isRuntimeCleanupTaskPurgeDeletionCategory } from './runtime-cleanup-ownership';
import { directoryEntries, MS_PER_DAY } from './cleanup-filesystem-utils';
import type { CleanupItem } from './cleanup-types';
import { hasCompressionOutput, isHeavyForensicReviewArtifact, isRetainedReviewArtifact, loadStoragePolicy } from './cleanup-storage-policy';
import { collectTaskScopedArtifactInventory } from './cleanup-task-inventory';

export { collectTaskScopedArtifactInventory } from './cleanup-task-inventory';

export interface RuntimeRetentionCandidateSelection {
    previewCandidates: CleanupItem[];
    preview: ReturnType<typeof buildRuntimeRetentionPreview>;
    compactionCandidates: CleanupItem[];
    selectedTaskIds: Set<string>;
    boundedTaskIds: Set<string> | null;
}

export interface RuntimeRetentionSelectionOptions {
    maxEligibleTasks?: number;
    eligibleOlderThanDays?: number;
    keepLatestTasks?: number;
    now?: Date;
}

interface TaskArtifactSummary {
    taskId: string;
    newestMtimeMs: number;
    artifactCount?: number;
}

export interface TaskRuntimeBatchPurgeSelectionOptions {
    eligibleOlderThanDays?: number;
    keepLatestTasks?: number;
    now?: Date;
}

export interface TaskRuntimeBatchPurgeTaskSelection {
    candidateTaskIds: string[];
    selectedTaskIds: string[];
    selectedByAgeTaskIds: string[];
    selectedByCountTaskIds: string[];
    protectedNewestTaskIds: string[];
}

export function isTaskRuntimeDeletionCandidate(item: CleanupItem, gateReceiptSuffixes: string[]): boolean {
    return isRuntimeCleanupTaskPurgeDeletionCategory(item.category)
        && (item.category !== 'reviews' || !isRetainedReviewArtifact(path.basename(item.path), gateReceiptSuffixes));
}

export function collectTaskRuntimePurgeCandidates(runtimeDir: string, taskId: string, canPurgeWip?: (taskId: string) => boolean): CleanupItem[] {
    if (!isCanonicalTaskId(taskId)) return [];
    const taskIdFilter = new Set([taskId]);
    // An explicit single-task purge also deletes evidence that age-based cleanup retains.
    // Validation trees come only from the inventory, which takes a tree only when every record in it is this task's.
    const items = collectTaskScopedArtifactInventory(runtimeDir, new Set(), taskIdFilter, canPurgeWip);
    const reviewsDir = path.join(runtimeDir, 'reviews');
    const eventsDir = path.join(runtimeDir, 'task-events');
    const cadenceHead = path.join(eventsDir, `${taskId}.cadence-head.json`);
    const fullSuitePrefix = `${taskId}-full-suite-output-`;
    const files = directoryEntries(reviewsDir)
        .filter(name => name.startsWith(fullSuitePrefix) && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.log(?:\.gz)?$/u.test(name.slice(fullSuitePrefix.length)))
        .map(name => ({ path: path.join(reviewsDir, name), category: 'reviews' }));
    files.push({ path: cadenceHead, category: 'task-events' });
    for (const file of files) {
        const stat = fs.lstatSync(file.path, { throwIfNoEntry: false });
        if (stat?.isFile() && stat.nlink === 1 && !items.some(item => item.path === file.path)) {
            bindContainedDestination(runtimeDir, file.path);
            items.push({ ...file, reason: 'task-runtime-purge', sizeBytes: stat.size, taskId });
        }
    }
    return items.map(item => ({ ...item, reason: 'task-runtime-purge' }));
}

export function collectTaskRuntimePurgeInventory(
    runtimeDir: string,
    activeTaskIds: ReadonlySet<string> = new Set<string>(),
    taskIdFilter?: ReadonlySet<string>,
    canPurgeWip?: (taskId: string) => boolean
): CleanupItem[] {
    const { gateReceiptSuffixes } = loadStoragePolicy(path.dirname(runtimeDir));
    return collectTaskScopedArtifactInventory(runtimeDir, activeTaskIds, taskIdFilter, canPurgeWip)
        .filter((item) => item.taskId && isTaskRuntimeDeletionCandidate(item, gateReceiptSuffixes))
        .map((item) => ({ ...item, reason: 'task-runtime-purge' }));
}

function normalizePositiveIntegerLimit(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return null;
    }
    return Math.floor(value);
}

function normalizeNonNegativeIntegerLimit(value: unknown): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return null;
    }
    return Math.floor(value);
}

function contributesToTaskRuntimeBatchPurgeSelectionAge(category: string): boolean {
    return isRuntimeCleanupTaskPurgeDeletionCategory(category);
}

function updateTaskArtifactSummary(
    summaries: Map<string, TaskArtifactSummary>,
    item: CleanupItem,
    contributesToAge: (category: string) => boolean = contributesToRetentionAge
): void {
    if (!item.taskId || !contributesToAge(item.category)) {
        return;
    }
    let newestMtimeMs = 0;
    try {
        newestMtimeMs = newestArtifactMtime(item.path);
    } catch {
        newestMtimeMs = Number.MAX_SAFE_INTEGER;
    }
    const existing = summaries.get(item.taskId);
    if (!existing) {
        summaries.set(item.taskId, { taskId: item.taskId, newestMtimeMs, artifactCount: 1 });
        return;
    }
    existing.artifactCount = (existing.artifactCount || 0) + 1;
    if (newestMtimeMs > existing.newestMtimeMs) {
        existing.newestMtimeMs = newestMtimeMs;
    }
}

function compareTaskIds(left: string, right: string): number {
    return left.localeCompare(right);
}

export function selectTaskRuntimeBatchPurgeTaskIds(
    inventory: readonly CleanupItem[],
    options: TaskRuntimeBatchPurgeSelectionOptions = {}
): TaskRuntimeBatchPurgeTaskSelection {
    const summaries = new Map<string, TaskArtifactSummary>();
    for (const item of inventory) {
        updateTaskArtifactSummary(summaries, item, contributesToTaskRuntimeBatchPurgeSelectionAge);
    }
    const candidates = Array.from(summaries.values());
    const candidateTaskIds = candidates.map((summary) => summary.taskId).sort(compareTaskIds);
    const protectedNewestTaskIds = new Set<string>();
    const keepLatestTasks = normalizeNonNegativeIntegerLimit(options.keepLatestTasks);
    if (keepLatestTasks !== null && keepLatestTasks > 0) {
        for (const summary of [...candidates].sort(compareTaskArtifactsByNewestFirst).slice(0, keepLatestTasks)) {
            protectedNewestTaskIds.add(summary.taskId);
        }
    }

    const selectedByAgeTaskIds = new Set<string>();
    const eligibleOlderThanDays = normalizeNonNegativeIntegerLimit(options.eligibleOlderThanDays);
    if (eligibleOlderThanDays !== null) {
        const cutoffMs = (options.now ?? new Date()).getTime() - eligibleOlderThanDays * MS_PER_DAY;
        for (const summary of candidates) {
            if (summary.newestMtimeMs <= cutoffMs) {
                selectedByAgeTaskIds.add(summary.taskId);
            }
        }
    }

    const selectedByCountTaskIds = new Set<string>();
    if (eligibleOlderThanDays === null && keepLatestTasks !== null && keepLatestTasks > 0) {
        for (const summary of candidates) {
            if (!protectedNewestTaskIds.has(summary.taskId)) {
                selectedByCountTaskIds.add(summary.taskId);
            }
        }
    }

    const selectedTaskIds = eligibleOlderThanDays !== null
        ? new Set(Array.from(selectedByAgeTaskIds).filter((taskId) => !protectedNewestTaskIds.has(taskId)))
        : new Set(selectedByCountTaskIds);
    return {
        candidateTaskIds,
        selectedTaskIds: Array.from(selectedTaskIds).sort(compareTaskIds),
        selectedByAgeTaskIds: Array.from(selectedByAgeTaskIds).sort(compareTaskIds),
        selectedByCountTaskIds: Array.from(selectedByCountTaskIds).sort(compareTaskIds),
        protectedNewestTaskIds: Array.from(protectedNewestTaskIds).sort(compareTaskIds)
    };
}

function compareTaskArtifactsByNewestFirst(left: TaskArtifactSummary, right: TaskArtifactSummary): number {
    if (right.newestMtimeMs !== left.newestMtimeMs) {
        return right.newestMtimeMs - left.newestMtimeMs;
    }
    return left.taskId.localeCompare(right.taskId);
}

function compareTaskArtifactsByOldestFirst(left: TaskArtifactSummary, right: TaskArtifactSummary): number {
    if (left.newestMtimeMs !== right.newestMtimeMs) {
        return left.newestMtimeMs - right.newestMtimeMs;
    }
    return left.taskId.localeCompare(right.taskId);
}

function compareRuntimeRetentionTasksByOldestArtifactFirst(
    left: RuntimeRetentionTaskPreview,
    right: RuntimeRetentionTaskPreview
): number {
    const leftMtimeMs = left.latest_artifact_mtime_ms ?? 0;
    const rightMtimeMs = right.latest_artifact_mtime_ms ?? 0;
    if (leftMtimeMs !== rightMtimeMs) {
        return leftMtimeMs - rightMtimeMs;
    }
    return left.task_id.localeCompare(right.task_id);
}

function selectRuntimeRetentionPreviewTaskIds(
    inventory: CleanupItem[],
    options: RuntimeRetentionSelectionOptions
): Set<string> | null {
    const eligibleOlderThanDays = normalizeNonNegativeIntegerLimit(options.eligibleOlderThanDays);
    const keepLatestTasks = normalizeNonNegativeIntegerLimit(options.keepLatestTasks) ?? 0;
    const needsBoundedSelection = eligibleOlderThanDays !== null || keepLatestTasks > 0;
    if (!needsBoundedSelection) {
        return null;
    }

    const summaries = new Map<string, TaskArtifactSummary>();
    for (const item of inventory) {
        updateTaskArtifactSummary(summaries, item);
    }

    let candidates = Array.from(summaries.values());
    if (keepLatestTasks > 0) {
        const protectedTaskIds = new Set(
            [...candidates]
                .sort(compareTaskArtifactsByNewestFirst)
                .slice(0, keepLatestTasks)
                .map((summary) => summary.taskId)
        );
        candidates = candidates.filter((summary) => !protectedTaskIds.has(summary.taskId));
    }

    if (eligibleOlderThanDays !== null) {
        const cutoffMs = (options.now ?? new Date()).getTime() - eligibleOlderThanDays * MS_PER_DAY;
        candidates = candidates.filter((summary) => summary.newestMtimeMs <= cutoffMs);
    }

    candidates.sort(compareTaskArtifactsByOldestFirst);
    return new Set(candidates.map((summary) => summary.taskId));
}

export function collectRuntimeRetentionCandidates(
    targetRoot: string,
    bundleRoot: string,
    activeTaskIds: ReadonlySet<string>,
    options: RuntimeRetentionSelectionOptions = {},
    gateReceiptSuffixes = loadStoragePolicy(bundleRoot).gateReceiptSuffixes
): RuntimeRetentionCandidateSelection {
    const runtimeDir = path.join(bundleRoot, 'runtime');
    const maxEligibleTasks = normalizePositiveIntegerLimit(options.maxEligibleTasks);
    const allPreviewCandidates = collectTaskScopedArtifactInventory(runtimeDir, activeTaskIds);
    const boundedTaskIds = selectRuntimeRetentionPreviewTaskIds(allPreviewCandidates, options);
    const previewCandidates = boundedTaskIds === null
        ? allPreviewCandidates
        : allPreviewCandidates.filter((item) => item.taskId && boundedTaskIds.has(item.taskId));
    const preview = buildRuntimeRetentionPreview(
        targetRoot,
        bundleRoot,
        previewCandidates,
        { now: options.now }
    );
    // Do not spend a daily slot on a task whose only remaining files are receipts and final reports.
    const disposable = previewCandidates.filter(item => isTaskRuntimeDeletionCandidate(item, gateReceiptSuffixes));
    const disposableTaskIds = new Set(disposable.map(item => item.taskId));
    const compactableLedgerTaskIds = new Set(preview.tasks
        .filter(task => task.eligible_now && task.health_state === 'healthy_done'
            && task.retention_tier === 'compact_ledger_candidate' && task.ledger_status === 'VERIFIED'
            && disposableTaskIds.has(task.task_id))
        .map(task => task.task_id));
    const forensicTaskIds = new Set(preview.tasks
        .filter(task => task.eligible_now && task.retention_tier === 'compressed_forensic_candidate')
        .map(task => task.task_id));
    const compressible = new Set(disposable.filter(item => item.taskId && forensicTaskIds.has(item.taskId)
        && item.category === 'reviews' && isHeavyForensicReviewArtifact(path.basename(item.path))
        && !hasCompressionOutput(item.path)).map(item => item.taskId));
    const eligibleTaskIds = preview.tasks
        .filter(task => compactableLedgerTaskIds.has(task.task_id) || compressible.has(task.task_id))
        .sort(compareRuntimeRetentionTasksByOldestArtifactFirst)
        .map(task => task.task_id);
    const selectedTaskIds = new Set(eligibleTaskIds.slice(0, maxEligibleTasks ?? undefined));
    return {
        preview,
        previewCandidates,
        selectedTaskIds,
        boundedTaskIds,
        compactionCandidates: disposable
            .filter((item) => item.taskId && selectedTaskIds.has(item.taskId) && compactableLedgerTaskIds.has(item.taskId))
            .map((item) => ({
                ...item,
                reason: 'ledger-compaction',
                retainedLedgerPath: item.taskId ? resolveTaskHistoryLedgerPath(bundleRoot, item.taskId) : null,
                retentionDisposition: 'ledger-only'
            }))
    };
}
