import * as fs from 'node:fs';
import * as path from 'node:path';
import { containedDirectory } from '../../core/compact/store-paths';
import { assertBoundContainedRemovalTree, bindContainedDestination } from '../../core/contained-filesystem';
import {
    isCanonicalTaskId,
    parseStructuredTaskArtifactTaskId
} from '../../core/task-ids';
import {
    listRuntimeCleanupCollectorContracts,
    resolveRuntimeCleanupStandardPaths
} from './runtime-cleanup-ownership';
import {
    cleanupItemSizeBytes,
    directoryEntries,
    dirSizeBytes,
    fileSizeBytes,
    pathStat
} from './cleanup-filesystem-utils';
import type { CleanupItem } from './cleanup-types';
import type { RuntimeCleanupCollectorKey, RuntimeCleanupStandardPaths } from './runtime-cleanup-ownership';
import { collectTaskReviewArtifactsInventory } from './cleanup-review-inventory';

interface TaskScopedCollectorContext {
    standardPaths: RuntimeCleanupStandardPaths;
    activeTaskIds: ReadonlySet<string>;
    taskIdFilter?: ReadonlySet<string>;
    canPurgeWip?: (taskId: string) => boolean;
}

type TaskScopedArtifactCollector = (context: TaskScopedCollectorContext) => CleanupItem[];

function parseMarkdownWorkingPlanTaskId(fileName: string): string | null {
    if (!fileName.endsWith('.md')) {
        return null;
    }
    const taskId = fileName.slice(0, -'.md'.length).trim();
    return isCanonicalTaskId(taskId) ? taskId : null;
}

interface TaskArtifactInventoryCollectorOptions {
    dirPath: string;
    category: string;
    activeTaskIds: ReadonlySet<string>;
    parseTaskId: (entryName: string) => string | null;
    taskIdFilter?: ReadonlySet<string>;
    expectedKind: 'file' | 'directory';
    activeTaskMatch?: 'exact' | 'case-insensitive';
    rejectSymbolicLinks?: boolean;
}

function collectTaskArtifactInventoryEntries(options: TaskArtifactInventoryCollectorOptions): CleanupItem[] {
    const {
        dirPath,
        category,
        activeTaskIds,
        parseTaskId,
        taskIdFilter,
        expectedKind,
        activeTaskMatch = 'exact',
        rejectSymbolicLinks = false
    } = options;
    const items: CleanupItem[] = [];
    const activeTaskIdsLower = activeTaskMatch === 'case-insensitive'
        ? new Set(Array.from(activeTaskIds).map((taskId) => taskId.toLowerCase()))
        : null;

    for (const entry of directoryEntries(dirPath)) {
        const taskId = parseTaskId(entry);
        if (!taskId || !isCanonicalTaskId(taskId)) {
            continue;
        }
        const isActiveTask = activeTaskIdsLower
            ? activeTaskIdsLower.has(taskId.toLowerCase())
            : activeTaskIds.has(taskId);
        if (isActiveTask) {
            continue;
        }
        if (taskIdFilter && !taskIdFilter.has(taskId)) {
            continue;
        }
        const entryPath = path.join(dirPath, entry);
        let stat: fs.Stats | null;
        if (rejectSymbolicLinks) {
            try {
                stat = fs.lstatSync(entryPath);
                if (category === 'wip' && stat.isDirectory()) {
                    assertBoundContainedRemovalTree(bindContainedDestination(path.dirname(dirPath), entryPath), Number.MAX_SAFE_INTEGER);
                }
            } catch {
                continue;
            }
            if (stat.isSymbolicLink()) continue;
        } else {
            stat = pathStat(entryPath);
        }
        if (!stat) {
            continue;
        }
        if (expectedKind === 'file' && !stat.isFile()) {
            continue;
        }
        if (expectedKind === 'directory' && !stat.isDirectory()) {
            continue;
        }
        items.push({
            path: entryPath,
            category,
            reason: 'retention-inventory',
            sizeBytes: cleanupItemSizeBytes(entryPath, stat),
            taskId
        });
    }

    return items;
}

function collectTaskTimelineArtifactsInventory(
    eventsDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    if (!fs.existsSync(eventsDir)) return [];
    const items: CleanupItem[] = [];

    let entries: string[];
    try {
        entries = fs.readdirSync(eventsDir).sort();
    } catch {
        return [];
    }

    for (const entry of entries) {
        if (!entry.endsWith('.jsonl') || entry === 'all-tasks.jsonl') {
            continue;
        }
        const taskId = entry.replace(/\.jsonl$/, '');
        if (!isCanonicalTaskId(taskId) || activeTaskIds.has(taskId)) {
            continue;
        }
        if (taskIdFilter && !taskIdFilter.has(taskId)) {
            continue;
        }
        const entryPath = path.join(eventsDir, entry);
        try {
            if (!fs.statSync(entryPath).isFile()) {
                continue;
            }
        } catch {
            continue;
        }
        items.push({
            path: entryPath,
            category: 'task-events',
            reason: 'retention-inventory',
            sizeBytes: fileSizeBytes(entryPath),
            taskId
        });

        const cachePath = path.join(eventsDir, `${taskId}.completeness.json`);
        if (fs.existsSync(cachePath)) {
            items.push({
                path: cachePath,
                category: 'task-events',
                reason: 'retention-inventory',
                sizeBytes: fileSizeBytes(cachePath),
                taskId
            });
        }
    }

    if (taskIdFilter) {
        const existingCandidatePaths = new Set(items.map((item) => path.resolve(item.path)));
        for (const taskId of taskIdFilter) {
            if (!isCanonicalTaskId(taskId) || activeTaskIds.has(taskId)) {
                continue;
            }
            const cachePath = path.join(eventsDir, `${taskId}.completeness.json`);
            if (!fs.existsSync(cachePath) || existingCandidatePaths.has(path.resolve(cachePath))) {
                continue;
            }
            items.push({
                path: cachePath,
                category: 'task-events',
                reason: 'retention-inventory',
                sizeBytes: fileSizeBytes(cachePath),
                taskId
            });
        }
    }

    return items;
}

function collectTaskProjectMemoryArtifactsInventory(
    projectMemoryDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    return collectTaskArtifactInventoryEntries({
        dirPath: projectMemoryDir,
        category: 'project-memory',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: parseProjectMemoryArtifactTaskId,
        expectedKind: 'file'
    });
}

function parseProjectMemoryArtifactTaskId(fileName: string): string | null {
    for (const suffix of ['-impact.json', '-update.json']) {
        if (!fileName.endsWith(suffix)) {
            continue;
        }
        const taskId = fileName.slice(0, -suffix.length);
        return isCanonicalTaskId(taskId) ? taskId : null;
    }
    return null;
}

function collectTaskWorkingPlanArtifactsInventory(
    plansDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    return collectTaskArtifactInventoryEntries({
        dirPath: plansDir,
        category: 'plans',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: parseMarkdownWorkingPlanTaskId,
        expectedKind: 'file',
        activeTaskMatch: 'case-insensitive'
    });
}

function collectTaskManualValidationArtifactsInventory(
    manualValidationDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    return collectTaskArtifactInventoryEntries({
        dirPath: manualValidationDir,
        category: 'manual-validation',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: (entry) => entry,
        expectedKind: 'directory',
        activeTaskMatch: 'case-insensitive'
    });
}

function collectTaskCompactArtifactsInventory(
    compactDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    try {
        containedDirectory(path.dirname(compactDir), 'compact');
    } catch {
        return [];
    }
    return collectTaskArtifactInventoryEntries({
        dirPath: compactDir,
        category: 'compact',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: (entry) => entry,
        expectedKind: 'directory',
        activeTaskMatch: 'case-insensitive',
        rejectSymbolicLinks: true
    });
}

function collectTaskWipArtifactsInventory({ standardPaths, activeTaskIds, taskIdFilter, canPurgeWip }: TaskScopedCollectorContext): CleanupItem[] {
    if (!canPurgeWip) return [];
    const { wipDir } = standardPaths;
    const runtimeDir = path.dirname(wipDir);
    try {
        containedDirectory(path.dirname(runtimeDir), path.join('runtime', 'wip'));
    } catch {
        return [];
    }
    return collectTaskArtifactInventoryEntries({
        dirPath: wipDir,
        category: 'wip',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: entry => entry === entry.trim() && (!taskIdFilter || taskIdFilter.has(entry))
            && isCanonicalTaskId(entry) && canPurgeWip(entry) ? entry : null,
        expectedKind: 'directory',
        activeTaskMatch: 'case-insensitive',
        rejectSymbolicLinks: true
    });
}

function collectTaskLedgerArtifactsInventory(
    taskLedgerDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    return collectTaskArtifactInventoryEntries({
        dirPath: taskLedgerDir,
        category: 'task-ledger',
        activeTaskIds,
        taskIdFilter,
        parseTaskId: (entry) => entry.endsWith('.json') ? entry.slice(0, -'.json'.length) : null,
        expectedKind: 'file'
    });
}

function collectTaskTmpArtifactsInventory(
    tmpDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>
): CleanupItem[] {
    if (!fs.existsSync(tmpDir)) return [];
    const items: CleanupItem[] = [];
    const activeTaskIdsLower = new Set(Array.from(activeTaskIds).map((taskId) => taskId.toLowerCase()));
    const addCandidate = (entryPath: string, taskId: string, sizeBytes: number): void => {
        if (!isCanonicalTaskId(taskId) || activeTaskIdsLower.has(taskId.toLowerCase())) {
            return;
        }
        if (taskIdFilter && !taskIdFilter.has(taskId)) {
            return;
        }
        items.push({
            path: entryPath,
            category: 'tmp',
            reason: 'retention-inventory',
            sizeBytes,
            taskId
        });
    };

    const reviewScratchDir = path.join(tmpDir, 'reviews');
    for (const entry of directoryEntries(reviewScratchDir)) {
        const entryPath = path.join(reviewScratchDir, entry);
        try {
            const stat = fs.statSync(entryPath);
            if (!stat.isDirectory()) {
                continue;
            }
            addCandidate(entryPath, entry, dirSizeBytes(entryPath));
        } catch {
            // Skip unreadable scratch entries.
        }
    }

    for (const entry of directoryEntries(tmpDir)) {
        if (entry === 'reviews') {
            continue;
        }
        const taskId = isCanonicalTaskId(entry) ? entry : parseStructuredTaskArtifactTaskId(entry);
        if (!taskId) {
            continue;
        }
        const entryPath = path.join(tmpDir, entry);
        try {
            const stat = fs.statSync(entryPath);
            addCandidate(entryPath, taskId, stat.isDirectory() ? dirSizeBytes(entryPath) : stat.size);
        } catch {
            // Skip unreadable tmp entries.
        }
    }

    return items;
}

const TASK_SCOPED_ARTIFACT_COLLECTORS = Object.freeze({
    'wip-task-packages': collectTaskWipArtifactsInventory,
    'manual-validation-task-root': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskManualValidationArtifactsInventory(standardPaths.manualValidationDir, activeTaskIds, taskIdFilter),
    'compact-task-root': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskCompactArtifactsInventory(standardPaths.compactDir, activeTaskIds, taskIdFilter),
    'reviews-task-artifacts': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskReviewArtifactsInventory(standardPaths.reviewsDir, activeTaskIds, taskIdFilter),
    'task-events-task-artifacts': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskTimelineArtifactsInventory(standardPaths.taskEventsDir, activeTaskIds, taskIdFilter),
    'plans-task-markdown': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskWorkingPlanArtifactsInventory(standardPaths.plansDir, activeTaskIds, taskIdFilter),
    'project-memory-task-artifacts': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskProjectMemoryArtifactsInventory(standardPaths.projectMemoryDir, activeTaskIds, taskIdFilter),
    'task-ledger-files': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskLedgerArtifactsInventory(standardPaths.taskLedgerDir, activeTaskIds, taskIdFilter),
    'tmp-task-artifacts': ({ standardPaths, activeTaskIds, taskIdFilter }: TaskScopedCollectorContext) =>
        collectTaskTmpArtifactsInventory(standardPaths.tmpDir, activeTaskIds, taskIdFilter)
} satisfies Record<RuntimeCleanupCollectorKey, TaskScopedArtifactCollector>);

export function collectTaskScopedArtifactInventory(
    runtimeDir: string,
    activeTaskIds: ReadonlySet<string>,
    taskIdFilter?: ReadonlySet<string>,
    canPurgeWip?: (taskId: string) => boolean
): CleanupItem[] {
    const standardPaths = resolveRuntimeCleanupStandardPaths(runtimeDir);
    const context: TaskScopedCollectorContext = { standardPaths, activeTaskIds, taskIdFilter, canPurgeWip };
    const items: CleanupItem[] = [];
    for (const contract of listRuntimeCleanupCollectorContracts()) {
        items.push(...TASK_SCOPED_ARTIFACT_COLLECTORS[contract.key](context));
    }
    return items;
}
