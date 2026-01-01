import { collectTaskScopedArtifactInventory, isTaskRuntimeDeletionCandidate } from './cleanup-runtime-retention';
import * as path from 'node:path';
import { assertCanonicalTaskId, taskIdsEqualCaseInsensitive } from '../../core/task-ids';
import { validateTargetRoot } from '../lifecycle-common';
import { withLifecycleOperationLock } from '../lock/lifecycle-lock';
import {
    assertDiscoveryCompleteBeforeJournal,
    findActiveTaskIdMatch,
    readWipPurgeEligibility,
    resolveCleanupActiveTaskIds
} from './cleanup-active-tasks';
import { applyForensicCompressionPolicy, applyStoragePolicy, loadStoragePolicy } from './cleanup-storage-policy';
import { loadRuntimeRetentionPolicy, readOpenFollowUpTaskIds } from '../runtime-policy/runtime-retention-policy';
import {
    buildCategorySummary,
    collectIsolationSandbox,
    collectRuntimeRetentionCandidates,
    type RuntimeRetentionCandidateSelection,
    type RuntimeRetentionSelectionOptions,
    type TaskRuntimeBatchPurgeSelectionOptions,
    type TaskRuntimeBatchPurgeTaskSelection,
    collectTaskRuntimePurgeCandidates,
    collectTaskRuntimePurgeInventory,
    selectTaskRuntimeBatchPurgeTaskIds,
    collectStaleLifecycleLock,
    collectStaleTaskEventLockCandidates,
    collectUpdateBackupCandidates,
    collectStandardCandidates,
    processCleanupCandidates
} from './cleanup-removal';
import {
    GC_ALLOWLIST,
    type CleanupResult,
    type GcResult,
    type CleanupItem,
    type RetentionPolicy,
    type ReviewArtifactStoragePolicy,
    type StoragePolicyResult,
    type TaskRuntimeBatchPurgeResult,
    type TaskRuntimePurgeResult
} from './cleanup-types';
import {
    applyTaskPurgeSharedSideEffects,
    buildTaskPurgeSharedIndexOperations,
    cleanupGcTaskEventLocks,
    pruneSingleTaskMetrics,
    trimAggregateLog,
    trimMetricsLog
} from './cleanup-shared-state';
import {
    buildRuntimeRetentionSelectionOptions,
    selectGcReviewTaskScopes,
    selectPurgeableBatchTasks,
    selectReleasedUnqueuedTasks
} from './cleanup-task-selection';
import { withLifecycleRuntimeMutationGeneration } from '../runtime-mutation-generation';

import { buildDefaultRetentionPolicy } from './cleanup-defaults';

export { buildDefaultRetentionPolicy, RETENTION_POLICY_DEFAULTS } from './cleanup-defaults';
export type { RetentionPolicyDefaultMetadata } from './cleanup-defaults';

function collectTaskIdsWithoutRemainingPurgeCandidates(
    runtimeDir: string, taskIds: readonly string[], canPurgeWip?: (taskId: string) => boolean
): string[] {
    const taskIdsWithoutRemainingArtifacts: string[] = [];
    for (const taskId of Array.from(new Set(taskIds)).sort()) {
        const remainingCandidates = collectTaskRuntimePurgeInventory(runtimeDir, new Set<string>(), new Set([taskId]), canPurgeWip);
        if (remainingCandidates.length === 0) {
            taskIdsWithoutRemainingArtifacts.push(taskId);
        }
    }
    return taskIdsWithoutRemainingArtifacts;
}

export interface CleanupOptions {
    targetRoot: string;
    bundleRoot: string;
    dryRun?: boolean;
    now?: Date;
    retentionPolicy?: Partial<RetentionPolicy>;
    activeTaskIds?: string[];
    runtimeRetentionTaskLimit?: number;
    runtimeRetentionSelection?: Omit<RuntimeRetentionSelectionOptions, 'maxEligibleTasks' | 'now'>;
}

/** A preview changes nothing and stays outside the journal; a real run is one recorded runtime mutation. */
function runPreviewOrJournaled<T>(
    { targetRoot, bundleRoot, activeTaskIds }: Pick<CleanupOptions, 'targetRoot' | 'bundleRoot' | 'activeTaskIds'>,
    preview: boolean,
    operation: string,
    mutationKind: string,
    run: () => T
): T {
    validateTargetRoot(targetRoot, bundleRoot);
    if (preview) {
        return run();
    }
    assertDiscoveryCompleteBeforeJournal(targetRoot, bundleRoot, activeTaskIds, operation);
    return withLifecycleRuntimeMutationGeneration(bundleRoot, mutationKind, run);
}

function runCleanupUnjournaled(options: CleanupOptions): CleanupResult {
    const { targetRoot, bundleRoot, dryRun = false } = options;
    validateTargetRoot(targetRoot, bundleRoot);

    const policy: RetentionPolicy = {
        ...buildDefaultRetentionPolicy(),
        ...options.retentionPolicy
    };

    const runtimeDir = path.join(bundleRoot, 'runtime');
    const now = options.now ?? new Date();
    const { activeTaskIds, discoveryErrors } = resolveCleanupActiveTaskIds(
        targetRoot, bundleRoot, options.activeTaskIds, !dryRun, 'runtime cleanup'
    );
    const runtimeRetentionCandidates = collectRuntimeRetentionCandidates(
        targetRoot,
        bundleRoot,
        activeTaskIds,
        buildRuntimeRetentionSelectionOptions(bundleRoot, now, options.runtimeRetentionTaskLimit, options.runtimeRetentionSelection)
    );
    const candidates = [
        ...collectStandardCandidates(runtimeDir, policy, now, activeTaskIds),
        ...runtimeRetentionCandidates.compactionCandidates
    ];
    const runtimeRetentionPreview = runtimeRetentionCandidates.preview;
    const { removed, skipped, errors, totalFreedBytes } = processCleanupCandidates(candidates, dryRun, runtimeDir);
    errors.unshift(...discoveryErrors);
    errors.push(...applyTaskPurgeSharedSideEffects(runtimeDir, removed, dryRun));

    const aggregateRetention = dryRun ? undefined : trimAggregateLog(runtimeDir, policy.maxAggregateLines, activeTaskIds);
    const metricsRetention = dryRun ? undefined : trimMetricsLog(runtimeDir, policy.maxMetricsLines);

    return {
        targetRoot,
        dryRun,
        retentionPolicy: policy,
        removed,
        skipped,
        errors,
        totalFreedBytes,
        result: errors.length > 0 ? 'PARTIAL' : 'SUCCESS',
        aggregateRetention,
        metricsRetention,
        runtimeRetentionPreview
    };
}

export function runCleanup(options: CleanupOptions): CleanupResult {
    return runPreviewOrJournaled(options, options.dryRun === true, 'runtime cleanup', 'lifecycle-runtime-cleanup',
        () => runCleanupUnjournaled(options));
}

export function runCleanupWithLock(options: CleanupOptions): CleanupResult {
    return withLifecycleOperationLock(options.targetRoot, 'cleanup', () => runCleanup(options), { readOnly: options.dryRun === true });
}

export interface TaskRuntimePurgeOptions {
    targetRoot: string;
    bundleRoot: string;
    taskId: string;
    confirm?: boolean;
    activeTaskIds?: string[];
}

function runTaskRuntimePurgeUnjournaled(options: TaskRuntimePurgeOptions): TaskRuntimePurgeResult {
    const { targetRoot, bundleRoot, confirm = false } = options;
    validateTargetRoot(targetRoot, bundleRoot);

    const taskId = assertCanonicalTaskId(options.taskId);
    const runtimeDir = path.join(bundleRoot, 'runtime');
    const dryRun = !confirm;
    const { activeTaskIds, queueRows, discoveryErrors } = resolveCleanupActiveTaskIds(targetRoot, bundleRoot, options.activeTaskIds, !dryRun, 'task runtime purge', {
        includeAmbiguousRuntimeTasks: false
    });
    const activeTaskIdMatch = findActiveTaskIdMatch(activeTaskIds, taskId);
    const followUps = readOpenFollowUpTaskIds(taskId, activeTaskIds, queueRows);
    if (activeTaskIdMatch || followUps.length) {
        return {
            targetRoot,
            taskId,
            dryRun,
            removed: [],
            skipped: [],
            errors: [...discoveryErrors, {
                path: runtimeDir,
                message: followUps.length
                    ? `Task runtime purge is blocked for '${taskId}' by open follow-up${followUps.length === 1 ? '' : 's'} ${followUps.join(', ')}.`
                    : `Task '${taskId}' is active as '${activeTaskIdMatch}'; task runtime purge is blocked.`
            }],
            totalFreedBytes: 0,
            // An incomplete preview stays PARTIAL even when the selected task is already known to be active.
            result: discoveryErrors.length > 0 ? 'PARTIAL' : 'BLOCKED',
            activeTaskProtected: true
        };
    }

    const canPurgeWip = discoveryErrors.length ? undefined : readWipPurgeEligibility(targetRoot, activeTaskIds);
    const candidates = collectTaskRuntimePurgeCandidates(runtimeDir, taskId, canPurgeWip);
    const { removed, skipped, errors, totalFreedBytes } = processCleanupCandidates(candidates, dryRun, runtimeDir);
    errors.unshift(...discoveryErrors);
    const taskIdsForSharedPrune = dryRun
        ? [taskId]
        : collectTaskRuntimePurgeCandidates(runtimeDir, taskId, canPurgeWip).length === 0 ? [taskId] : [];
    errors.push(...applyTaskPurgeSharedSideEffects(runtimeDir, removed, dryRun, taskIdsForSharedPrune));
    if (!dryRun && taskIdsForSharedPrune.length) {
        errors.push(...pruneSingleTaskMetrics(bundleRoot, taskId));
    }

    return {
        targetRoot,
        taskId,
        dryRun,
        removed,
        skipped,
        errors,
        totalFreedBytes,
        result: errors.length > 0 ? 'PARTIAL' : 'SUCCESS',
        activeTaskProtected: false
    };
}

export function runTaskRuntimePurge(options: TaskRuntimePurgeOptions): TaskRuntimePurgeResult {
    return runPreviewOrJournaled(options, options.confirm !== true, 'task runtime purge', 'lifecycle-task-runtime-purge',
        () => runTaskRuntimePurgeUnjournaled(options));
}

export function runTaskRuntimePurgeWithLock(options: TaskRuntimePurgeOptions): TaskRuntimePurgeResult {
    return withLifecycleOperationLock(options.targetRoot, 'task-runtime-purge', () => runTaskRuntimePurge(options), { readOnly: options.confirm !== true });
}

export interface TaskRuntimeBatchPurgeOptions {
    targetRoot: string;
    bundleRoot: string;
    confirm?: boolean;
    activeTaskIds?: string[];
    eligibleOlderThanDays?: number;
    keepLatestTasks?: number;
    includeProblematicTasks?: boolean;
    now?: Date;
}

/** Only tasks that still own a disposable file count towards the age and keep-latest limits. */
function selectBatchPurgeTasksByAgeAndCount(
    runtimeDir: string,
    bundleRoot: string,
    { eligibleOlderThanDays, keepLatestTasks, now }: TaskRuntimeBatchPurgeSelectionOptions,
    canPurgeWip?: (taskId: string) => boolean
): TaskRuntimeBatchPurgeTaskSelection & { wipOnlyTaskIds: Set<string> } {
    const inventory = collectTaskScopedArtifactInventory(runtimeDir, new Set<string>(), undefined, canPurgeWip);
    const { gateReceiptSuffixes } = loadStoragePolicy(bundleRoot);
    const purgeable = new Set(inventory.filter(item => isTaskRuntimeDeletionCandidate(item, gateReceiptSuffixes))
        .map(item => item.taskId));
    const allInventory = inventory.filter(item => purgeable.has(item.taskId));
    const selection = selectTaskRuntimeBatchPurgeTaskIds(allInventory, { eligibleOlderThanDays, keepLatestTasks, now });
    const wipOnlyTaskIds = new Set(selection.selectedTaskIds);
    for (const item of allInventory) {
        if (item.taskId && item.category !== 'wip') wipOnlyTaskIds.delete(item.taskId);
    }
    return { ...selection, wipOnlyTaskIds };
}

function runTaskRuntimeBatchPurgeUnjournaled(options: TaskRuntimeBatchPurgeOptions): TaskRuntimeBatchPurgeResult {
    const { targetRoot, bundleRoot, confirm = false } = options;
    validateTargetRoot(targetRoot, bundleRoot);

    const runtimeDir = path.join(bundleRoot, 'runtime');
    const dryRun = !confirm;
    const { activeTaskIds, discoveryErrors, unqueuedStaleRuntimeTaskIds } = resolveCleanupActiveTaskIds(
        targetRoot,
        bundleRoot,
        options.activeTaskIds,
        !dryRun,
        'task runtime batch purge',
        {
            includeAmbiguousRuntimeTasks: false,
            includeStaleRuntimeActiveTasks: options.includeProblematicTasks !== true
        }
    );
    const releasedUnqueuedTaskIds = selectReleasedUnqueuedTasks(unqueuedStaleRuntimeTaskIds, options.activeTaskIds ?? []);
    for (const taskId of releasedUnqueuedTaskIds) {
        activeTaskIds.delete(taskId);
    }
    const canPurgeWip = discoveryErrors.length ? undefined : readWipPurgeEligibility(targetRoot, activeTaskIds);
    const taskSelection = selectBatchPurgeTasksByAgeAndCount(runtimeDir, bundleRoot, options, canPurgeWip);
    const { selectedTaskIds, activeTaskSkips } = selectPurgeableBatchTasks(
        targetRoot,
        bundleRoot,
        taskSelection.selectedTaskIds,
        activeTaskIds,
        releasedUnqueuedTaskIds,
        taskSelection.wipOnlyTaskIds,
        options.includeProblematicTasks === true
    );

    const selectedTaskIdSet = new Set(selectedTaskIds);
    const unqueuedTaskIds = selectedTaskIds.filter(taskId =>
        releasedUnqueuedTaskIds.some(releasedTaskId => taskIdsEqualCaseInsensitive(releasedTaskId, taskId)));
    const candidates = selectedTaskIds.length > 0
        ? collectTaskRuntimePurgeInventory(runtimeDir, new Set<string>(), selectedTaskIdSet, canPurgeWip)
            .filter(item => item.category === 'wip' || !taskSelection.wipOnlyTaskIds.has(item.taskId!))
        : [];
    const { removed, skipped, errors, totalFreedBytes } = processCleanupCandidates(candidates, dryRun, runtimeDir);
    errors.unshift(...discoveryErrors);
    const taskIdsForSharedPrune = dryRun
        ? selectedTaskIds
        : collectTaskIdsWithoutRemainingPurgeCandidates(runtimeDir, selectedTaskIds, canPurgeWip);
    const sharedIndexOperations = buildTaskPurgeSharedIndexOperations(dryRun ? skipped : removed, taskIdsForSharedPrune);
    errors.push(...applyTaskPurgeSharedSideEffects(runtimeDir, removed, dryRun, taskIdsForSharedPrune));

    return {
        targetRoot,
        dryRun,
        filters: {
            eligibleOlderThanDays: options.eligibleOlderThanDays ?? null,
            keepLatestTasks: options.keepLatestTasks ?? null,
            includeProblematicTasks: options.includeProblematicTasks === true
        },
        candidateTaskIds: taskSelection.candidateTaskIds,
        matchedTaskIds: taskSelection.selectedTaskIds,
        selectedTaskIds,
        unqueuedTaskIds,
        activeTaskSkips: Array.from(new Set(activeTaskSkips)).sort(),
        protectedNewestTaskIds: taskSelection.protectedNewestTaskIds,
        selectedByAgeTaskIds: taskSelection.selectedByAgeTaskIds,
        selectedByCountTaskIds: taskSelection.selectedByCountTaskIds,
        sharedIndexOperations,
        removed,
        skipped,
        errors,
        totalFreedBytes,
        result: errors.length > 0 || activeTaskSkips.length > 0 ? 'PARTIAL' : 'SUCCESS'
    };
}

export function runTaskRuntimeBatchPurge(options: TaskRuntimeBatchPurgeOptions): TaskRuntimeBatchPurgeResult {
    return runPreviewOrJournaled(options, options.confirm !== true, 'task runtime batch purge', 'lifecycle-task-runtime-batch-purge',
        () => runTaskRuntimeBatchPurgeUnjournaled(options));
}

export function runTaskRuntimeBatchPurgeWithLock(options: TaskRuntimeBatchPurgeOptions): TaskRuntimeBatchPurgeResult {
    return withLifecycleOperationLock(options.targetRoot, 'task-runtime-batch-purge', () => runTaskRuntimeBatchPurge(options), { readOnly: options.confirm !== true });
}

export interface GcOptions {
    targetRoot: string;
    bundleRoot: string;
    confirm?: boolean;
    now?: Date;
    retentionPolicy?: Partial<RetentionPolicy>;
    categories?: string[];
    storagePolicy?: ReviewArtifactStoragePolicy;
    activeTaskIds?: string[];
    runtimeRetentionTaskLimit?: number;
    runtimeRetentionOnly?: boolean;
    runtimeRetentionSelection?: Omit<RuntimeRetentionSelectionOptions, 'maxEligibleTasks' | 'now'>;
}

export function validateGcCategories(categories: string[]): void {
    for (const cat of categories) {
        if (!GC_ALLOWLIST.includes(cat)) {
            throw new Error(`Unknown gc category '${cat}'. Allowed: ${GC_ALLOWLIST.join(', ')}`);
        }
    }
}

function resolveGcCategoryFilter(categories: string[] | undefined): (category: string) => boolean {
    if (!categories || categories.length === 0) {
        return () => true;
    }
    validateGcCategories(categories);
    const selected = new Set(categories);
    return (category) => selected.has(category);
}

/** A caller may replace the policy, but never drop the receipt names the workspace configured. */
function resolveGcStoragePolicy(bundleRoot: string, override: ReviewArtifactStoragePolicy | undefined): ReviewArtifactStoragePolicy {
    const configured = loadStoragePolicy(bundleRoot);
    return override ? {
        ...override,
        gateReceiptSuffixes: [...configured.gateReceiptSuffixes, ...override.gateReceiptSuffixes]
    } : configured;
}

function collectFullGcCandidates(
    runtimeDir: string,
    policy: RetentionPolicy,
    now: Date,
    activeTaskIds: ReadonlySet<string>,
    compactionCandidates: readonly CleanupItem[]
): CleanupItem[] {
    return [
        ...collectStandardCandidates(runtimeDir, policy, now, activeTaskIds),
        ...compactionCandidates,
        ...collectIsolationSandbox(runtimeDir, policy.maxAgeDays, now),
        ...collectStaleLifecycleLock(runtimeDir)
    ];
}

function applyGcStoragePolicy(
    bundleRoot: string,
    runtimeDir: string,
    storagePolicy: ReviewArtifactStoragePolicy,
    activeTaskIds: ReadonlySet<string>,
    retention: RuntimeRetentionCandidateSelection
): StoragePolicyResult {
    const { problemTasks } = loadRuntimeRetentionPolicy(bundleRoot);
    const { protectedTaskIds, forensicCompressionTaskIds } = selectGcReviewTaskScopes(
        retention, activeTaskIds, problemTasks.preserveDetailedEvidence
    );
    const reviewsDir = path.join(runtimeDir, 'reviews');
    const result = applyStoragePolicy(
        reviewsDir, storagePolicy, protectedTaskIds, runtimeDir, retention.boundedTaskIds ?? undefined
    );
    const forensicResult = applyForensicCompressionPolicy(
        reviewsDir, forensicCompressionTaskIds, runtimeDir, storagePolicy.gateReceiptSuffixes
    );
    const forensicCompressed = new Set(forensicResult.compressed);
    result.preserved = result.preserved.filter((entry) => !forensicCompressed.has(entry));
    result.compressed.push(...forensicResult.compressed);
    result.preserved.push(...forensicResult.preserved);
    return result;
}

function runGcUnjournaled(options: GcOptions): GcResult {
    const { targetRoot, bundleRoot, confirm = false, runtimeRetentionOnly = false } = options;
    validateTargetRoot(targetRoot, bundleRoot);

    const includesCategory = resolveGcCategoryFilter(options.categories);

    const policy: RetentionPolicy = {
        ...buildDefaultRetentionPolicy(),
        ...options.retentionPolicy
    };

    const dryRun = !confirm;
    const runtimeDir = path.join(bundleRoot, 'runtime');
    const storagePolicy = resolveGcStoragePolicy(bundleRoot, options.storagePolicy);
    const now = options.now ?? new Date();
    const { activeTaskIds, discoveryErrors } = resolveCleanupActiveTaskIds(
        targetRoot, bundleRoot, options.activeTaskIds, !dryRun, 'runtime gc'
    );
    const runtimeRetentionCandidates = collectRuntimeRetentionCandidates(
        targetRoot,
        bundleRoot,
        activeTaskIds,
        buildRuntimeRetentionSelectionOptions(bundleRoot, now, options.runtimeRetentionTaskLimit, options.runtimeRetentionSelection),
        storagePolicy.gateReceiptSuffixes
    );
    const { compactionCandidates } = runtimeRetentionCandidates;
    const candidates = runtimeRetentionOnly
        ? [...collectUpdateBackupCandidates(runtimeDir, policy, now), ...compactionCandidates]
        : collectFullGcCandidates(runtimeDir, policy, now, activeTaskIds, compactionCandidates);
    const taskEventLockCandidates = !runtimeRetentionOnly && includesCategory('task-events')
        ? collectStaleTaskEventLockCandidates(bundleRoot)
        : null;

    const {
        removed,
        skipped,
        errors,
        totalFreedBytes: standardFreedBytes
    } = processCleanupCandidates(candidates.filter((item) => includesCategory(item.category)), dryRun, runtimeDir);
    errors.unshift(...discoveryErrors);
    errors.push(...applyTaskPurgeSharedSideEffects(runtimeDir, removed, dryRun));

    const actionItems = dryRun ? skipped : removed;
    const taskEventLocks = taskEventLockCandidates
        ? cleanupGcTaskEventLocks(bundleRoot, taskEventLockCandidates, dryRun)
        : { items: [], cleanedCount: 0 };
    actionItems.push(...taskEventLocks.items);

    const storagePolicyResult = confirm && includesCategory('reviews')
        ? applyGcStoragePolicy(bundleRoot, runtimeDir, storagePolicy, activeTaskIds, runtimeRetentionCandidates)
        : undefined;
    const trimLogs = confirm && !runtimeRetentionOnly;
    const aggregateRetention = trimLogs && includesCategory('task-events')
        ? trimAggregateLog(runtimeDir, policy.maxAggregateLines, activeTaskIds)
        : undefined;
    const metricsRetention = trimLogs && includesCategory('metrics')
        ? trimMetricsLog(runtimeDir, policy.maxMetricsLines)
        : undefined;

    return {
        targetRoot,
        dryRun,
        retentionPolicy: policy,
        removed,
        skipped,
        errors,
        totalFreedBytes: taskEventLocks.items.reduce((sum, item) => sum + item.sizeBytes, standardFreedBytes),
        result: errors.length > 0 ? 'PARTIAL' : 'SUCCESS',
        staleLocksCleaned: taskEventLocks.cleanedCount,
        isolationSandboxCleaned: actionItems.some((item) => item.category === 'isolation-sandbox'),
        categories: buildCategorySummary(actionItems),
        storagePolicyResult,
        aggregateRetention,
        metricsRetention,
        runtimeRetentionPreview: runtimeRetentionCandidates.preview
    };
}

export function runGc(options: GcOptions): GcResult {
    return runPreviewOrJournaled(options, options.confirm !== true, 'runtime gc', 'lifecycle-runtime-gc',
        () => runGcUnjournaled(options));
}

export function runGcWithLock(options: GcOptions): GcResult {
    return withLifecycleOperationLock(options.targetRoot, 'gc', () => runGc(options), { readOnly: options.confirm !== true });
}
