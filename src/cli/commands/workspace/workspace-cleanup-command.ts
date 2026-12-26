import {
    runCleanupWithLock,
    runGcWithLock,
    runTaskRuntimeBatchPurgeWithLock,
    runTaskRuntimePurgeWithLock,
    RETENTION_POLICY_DEFAULTS,
    validateGcCategories,
    type CleanupItem,
    type CleanupResult,
    type GcResult,
    type TaskRuntimeBatchPurgeResult
} from '../../../lifecycle/cleanup';
import { formatRuntimeRetentionPreviewLines } from '../../../lifecycle/runtime-retention-policy';
import {
    cyan,
    green,
    PackageJsonLike,
    parseOptions,
    printBanner,
    printHighlightedPair,
    resolveWorkspaceDisplayVersion,
    yellow
} from '../cli-helpers';
import { handleCleanupPolicyCommand } from '../cleanup-policy';
import {
    countStoragePolicyActions,
    ensureBundleExists,
    formatKeyValueOutput,
    ParsedOptionsRecord
} from '../shared-command-utils';
import { handleStandardFlags, resolveTargetRoot, resolveWorkspacePaths } from './workspace-helpers';

const RUNTIME_RETENTION_SELECTION_DEFINITIONS = {
    '--runtime-retention-older-than-days': { key: 'runtimeRetentionOlderThanDays', type: 'string' },
    '--runtime-retention-keep-latest-tasks': { key: 'runtimeRetentionKeepLatestTasks', type: 'string' }
};

function parseNonNegativeIntegerOption(raw: unknown, flagName: string): number | undefined {
    if (typeof raw !== 'string') {
        return undefined;
    }
    if (!/^\d+$/.test(raw)) {
        throw new Error(`${flagName} must be a non-negative integer, got: ${raw}`);
    }
    return Number.parseInt(raw, 10);
}

function retentionPolicyOptionDefinitions(): Record<string, { key: string; type: 'string' }> {
    return Object.fromEntries(
        RETENTION_POLICY_DEFAULTS.map((item) => [item.flag, { key: item.optionKey, type: 'string' as const }])
    );
}

function parseRetentionPolicyOverrides(options: ParsedOptionsRecord): Record<string, number> {
    const retentionOverrides: Record<string, number> = {};
    for (const item of RETENTION_POLICY_DEFAULTS) {
        const parsed = parseNonNegativeIntegerOption(options[item.optionKey], item.flag);
        if (parsed !== undefined) {
            retentionOverrides[item.policyKey] = parsed;
        }
    }
    return retentionOverrides;
}

function parseRuntimeRetentionSelection(options: ParsedOptionsRecord): {
    eligibleOlderThanDays: number | undefined;
    keepLatestTasks: number | undefined;
} {
    return {
        eligibleOlderThanDays: parseNonNegativeIntegerOption(
            options.runtimeRetentionOlderThanDays,
            '--runtime-retention-older-than-days'
        ),
        keepLatestTasks: parseNonNegativeIntegerOption(
            options.runtimeRetentionKeepLatestTasks,
            '--runtime-retention-keep-latest-tasks'
        )
    };
}

function printCommandBanner(packageJson: PackageJsonLike, title: string, targetRoot: string): void {
    printBanner(packageJson, title, targetRoot, {
        versionOverride: resolveWorkspaceDisplayVersion(targetRoot, packageJson.version)
    });
}

function printResultPair(label: string, value: string, valueColor = green): void {
    printHighlightedPair(label, value, { labelColor: cyan, valueColor });
}

function printMetricsRetention(retention: CleanupResult['metricsRetention']): boolean {
    if (!retention) return false;
    const label = retention.pruned ? 'Pruned metrics log:' : 'Metrics log retained:';
    printResultPair(label, `${retention.lines_before} -> ${retention.lines_after} lines`);
    return retention.pruned;
}

function printRuntimeRetentionPreview(preview: CleanupResult['runtimeRetentionPreview']): void {
    if (!preview) return;
    for (const line of formatRuntimeRetentionPreviewLines(preview)) {
        console.log(line);
    }
}

function printCategoryCounts(dryRun: boolean, items: readonly CleanupItem[]): void {
    const byCategory = new Map<string, number>();
    for (const item of items) {
        byCategory.set(item.category, (byCategory.get(item.category) || 0) + 1);
    }
    const action = dryRun ? 'Would remove' : 'Removed';
    for (const [category, count] of byCategory) {
        printResultPair(`${action} (${category}):`, String(count));
    }
}

function formatMegabytes(bytes: number): string {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function printFreedSize(dryRun: boolean, totalFreedBytes: number): void {
    printResultPair(`${dryRun ? 'Would free' : 'Freed'}:`, formatMegabytes(totalFreedBytes));
}

function printErrors(errors: CleanupResult['errors']): void {
    if (errors.length === 0) return;
    console.log(yellow(`Errors: ${errors.length}`));
    for (const err of errors) {
        console.log(`  ${err.path}: ${err.message}`);
    }
}

function printBatchPurgeSelection(result: TaskRuntimeBatchPurgeResult): void {
    printResultPair('BatchPurgeCandidateTasks:', String(result.candidateTaskIds.length));
    printResultPair('BatchPurgeMatchedTasks:', String(result.matchedTaskIds.length));
    printResultPair('BatchPurgeSelectedTasks:', String(result.selectedTaskIds.length));
    if (result.selectedTaskIds.length > 0) {
        const sample = result.selectedTaskIds.slice(0, 10).join(', ');
        const suffix = result.selectedTaskIds.length > 10 ? `, ... +${result.selectedTaskIds.length - 10}` : '';
        printResultPair('BatchPurgeSelectedTaskSample:', `${sample}${suffix}`);
    }
    if (result.unqueuedTaskIds.length > 0) {
        printResultPair(
            result.dryRun ? 'BatchPurgeWouldRemoveTasksWithoutQueueRow:' : 'BatchPurgeRemovedTasksWithoutQueueRow:',
            result.unqueuedTaskIds.join(', '),
            yellow
        );
    }
    if (result.activeTaskSkips.length > 0) {
        printResultPair('BatchPurgeActiveTaskSkips:', result.activeTaskSkips.join(', '), yellow);
    }
    if (result.sharedIndexOperations.length > 0) {
        printResultPair('BatchPurgeSharedIndexOperations:', result.sharedIndexOperations.join(', '));
    }
}

function runBatchTaskPurgeCommand(commandArgv: string[], packageJson: PackageJsonLike): void {
    const { options: rawOptions } = parseOptions(commandArgv, {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--json': { key: 'json', type: 'boolean' },
        ...RUNTIME_RETENTION_SELECTION_DEFINITIONS,
        '--include-problematic-tasks': { key: 'includeProblematicTasks', type: 'boolean' }
    });
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const { targetRoot, bundlePath } = resolveWorkspacePaths(options.targetRoot, 'cleanup batch-task-purge');
    const confirm = options.confirm === true && options.dryRun !== true;
    const result = runTaskRuntimeBatchPurgeWithLock({
        targetRoot,
        bundleRoot: bundlePath,
        confirm,
        ...parseRuntimeRetentionSelection(options),
        includeProblematicTasks: options.includeProblematicTasks === true
    });

    if (options.json === true) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }

    printCommandBanner(packageJson, 'Batch task runtime purge', targetRoot);
    if (!confirm) {
        console.log(yellow('Dry run (default) — no files were removed. Pass --confirm to purge selected task runtime artifacts.'));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'targetRoot', 'dryRun', 'totalFreedBytes', 'result'
    ]);
    printBatchPurgeSelection(result);
    printCategoryCounts(result.dryRun, result.dryRun ? result.skipped : result.removed);
    printFreedSize(result.dryRun, result.totalFreedBytes);
    printErrors(result.errors);
    console.log(`Result: ${result.result}`);
}

function runTaskPurgeCommand(commandArgv: string[], packageJson: PackageJsonLike): void {
    const { options: rawOptions } = parseOptions(commandArgv, {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--json': { key: 'json', type: 'boolean' }
    });
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const taskId = typeof options.taskId === 'string' ? options.taskId : '';
    if (!taskId.trim()) {
        throw new Error('cleanup task-purge requires --task-id <task-id>.');
    }

    const { targetRoot, bundlePath } = resolveWorkspacePaths(options.targetRoot, 'cleanup task-purge');
    const confirm = options.confirm === true && options.dryRun !== true;
    const result = runTaskRuntimePurgeWithLock({
        targetRoot,
        bundleRoot: bundlePath,
        taskId,
        confirm
    });

    if (options.json === true) {
        console.log(JSON.stringify(result, null, 2));
        return;
    }

    printCommandBanner(packageJson, 'Task runtime purge', targetRoot);
    if (!confirm) {
        console.log(yellow('Dry run (default) — no files were removed. Pass --confirm to purge this task runtime.'));
    }
    formatKeyValueOutput(result as unknown as Record<string, unknown>, [
        'targetRoot', 'taskId', 'dryRun', 'totalFreedBytes', 'result'
    ]);
    printCategoryCounts(result.dryRun, result.dryRun ? result.skipped : result.removed);
    printErrors(result.errors);
    console.log(`Result: ${result.result}`);
}

function runCleanupPolicyCommand(policyArgv: string[], packageJson: PackageJsonLike): Promise<void> | void {
    const policyFirstArg = String(policyArgv[0] || '').trim();
    const hasExplicitSubcommand = policyFirstArg.length > 0 && !policyFirstArg.startsWith('-');
    const policySubcommand = hasExplicitSubcommand ? policyFirstArg : 'show';
    const { options: rawOptions } = parseOptions(hasExplicitSubcommand ? policyArgv.slice(1) : policyArgv, {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--json': { key: 'json', type: 'boolean' },
        '--edit': { key: 'edit', type: 'boolean' },
        '--reset': { key: 'reset', type: 'boolean' },
        '--retention-mode': { key: 'retentionMode', type: 'string' },
        '--compress-after-days': { key: 'compressAfterDays', type: 'string' },
        '--compression-format': { key: 'compressionFormat', type: 'string' },
        '--preserve-gate-receipts': { key: 'preserveGateReceipts', type: 'string' },
        '--gate-receipt-suffix': { key: 'gateReceiptSuffixes', type: 'string[]' }
    });
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    if (!['show', 'edit', 'reset'].includes(policySubcommand)) {
        throw new Error(`Unknown cleanup policy action: ${policySubcommand}. Allowed values: show, edit, reset.`);
    }

    const { bundlePath } = resolveWorkspacePaths(options.targetRoot, 'cleanup policy');

    return handleCleanupPolicyCommand(bundlePath, {
        retentionMode: typeof options.retentionMode === 'string' ? options.retentionMode : undefined,
        compressAfterDays: typeof options.compressAfterDays === 'string' ? options.compressAfterDays : undefined,
        compressionFormat: typeof options.compressionFormat === 'string' ? options.compressionFormat : undefined,
        preserveGateReceipts: typeof options.preserveGateReceipts === 'string' ? options.preserveGateReceipts : undefined,
        gateReceiptSuffixes: Array.isArray(options.gateReceiptSuffixes) ? options.gateReceiptSuffixes : undefined,
        edit: policySubcommand === 'edit' || options.edit === true,
        reset: policySubcommand === 'reset' || options.reset === true,
        json: options.json === true
    });
}

function runRuntimeCleanupCommand(commandArgv: string[], packageJson: PackageJsonLike): void {
    const { options: rawOptions } = parseOptions(commandArgv, {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        ...retentionPolicyOptionDefinitions(),
        ...RUNTIME_RETENTION_SELECTION_DEFINITIONS
    });
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const targetRoot = resolveTargetRoot(options.targetRoot);
    printCommandBanner(packageJson, 'Runtime cleanup', targetRoot);
    const bundlePath = ensureBundleExists(targetRoot, 'cleanup');
    const dryRun = options.dryRun === true || options.confirm !== true;
    const cleanupResult = runCleanupWithLock({
        targetRoot,
        bundleRoot: bundlePath,
        dryRun,
        retentionPolicy: parseRetentionPolicyOverrides(options),
        runtimeRetentionSelection: parseRuntimeRetentionSelection(options)
    });

    if (dryRun) {
        console.log(yellow('Dry run (default) — no files were removed. Pass --confirm to delete.'));
    }

    formatKeyValueOutput(cleanupResult as unknown as Record<string, unknown>, [
        'targetRoot', 'dryRun', 'totalFreedBytes', 'result'
    ]);
    printRuntimeRetentionPreview(cleanupResult.runtimeRetentionPreview);
    const metricsPruned = printMetricsRetention(cleanupResult.metricsRetention);

    const removedOrSkipped = dryRun ? cleanupResult.skipped : cleanupResult.removed;
    if (removedOrSkipped.length === 0 && !metricsPruned) {
        console.log(green('Nothing to clean up.'));
        return;
    }

    printCategoryCounts(dryRun, removedOrSkipped);
    printFreedSize(dryRun, cleanupResult.totalFreedBytes);
    printErrors(cleanupResult.errors);

    console.log(`Result: ${cleanupResult.result}`);
    if (!dryRun) {
        console.log(green('Cleanup complete.'));
    }
}

export function handleCleanup(commandArgv: string[], packageJson: PackageJsonLike): Promise<void> | void {
    switch (String(commandArgv[0] || '').trim()) {
        case 'batch-task-purge':
            return runBatchTaskPurgeCommand(commandArgv.slice(1), packageJson);
        case 'task-purge':
            return runTaskPurgeCommand(commandArgv.slice(1), packageJson);
        case 'policy':
            return runCleanupPolicyCommand(commandArgv.slice(1), packageJson);
        default:
            return runRuntimeCleanupCommand(commandArgv, packageJson);
    }
}

function readGcCategories(options: ParsedOptionsRecord): string[] {
    const categories: string[] = [];
    if (Array.isArray(options.category)) {
        for (const cat of options.category) {
            if (typeof cat === 'string') categories.push(cat);
        }
    } else if (typeof options.category === 'string') {
        categories.push(options.category);
    }

    if (categories.length > 0) {
        validateGcCategories(categories);
    }
    return categories;
}

function printGcRemovals(gcResult: GcResult): void {
    const { dryRun, storagePolicyResult } = gcResult;
    for (const [category, summary] of Object.entries(gcResult.categories)) {
        printResultPair(
            `${dryRun ? 'Would remove' : 'Removed'} (${category}):`,
            `${summary.count} items (${formatMegabytes(summary.bytes)})`
        );
    }
    if (gcResult.staleLocksCleaned > 0) {
        printResultPair(`${dryRun ? 'Would clean' : 'Cleaned'} stale locks:`, String(gcResult.staleLocksCleaned));
    }
    if (storagePolicyResult && storagePolicyResult.removed.length > 0) {
        printResultPair(
            dryRun ? 'Would remove review artifacts:' : 'Removed review artifacts:',
            String(storagePolicyResult.removed.length)
        );
    }
    if (storagePolicyResult && storagePolicyResult.compressed.length > 0) {
        printResultPair(
            dryRun ? 'Would compress review artifacts:' : 'Compressed review artifacts:',
            String(storagePolicyResult.compressed.length)
        );
    }
}

export function handleGc(commandArgv: string[], packageJson: PackageJsonLike): void {
    const { options: rawOptions } = parseOptions(commandArgv, {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--category': { key: 'category', type: 'string[]' },
        ...retentionPolicyOptionDefinitions(),
        ...RUNTIME_RETENTION_SELECTION_DEFINITIONS
    });
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const targetRoot = resolveTargetRoot(options.targetRoot);
    printCommandBanner(packageJson, 'Runtime gc', targetRoot);
    const bundlePath = ensureBundleExists(targetRoot, 'gc');

    // Dry-run by default; --confirm to actually delete. --dry-run explicitly
    // forces dry-run even if --confirm is also passed.
    const explicitDryRun = options.dryRun === true;
    const confirm = options.confirm === true && !explicitDryRun;

    const retentionOverrides = parseRetentionPolicyOverrides(options);
    const categories = readGcCategories(options);
    const gcResult = runGcWithLock({
        targetRoot,
        bundleRoot: bundlePath,
        confirm,
        retentionPolicy: retentionOverrides,
        categories: categories.length > 0 ? categories : undefined,
        runtimeRetentionSelection: parseRuntimeRetentionSelection(options)
    });

    if (!confirm) {
        console.log(yellow('Dry run (default) — no files were removed. Pass --confirm to delete.'));
    }

    formatKeyValueOutput(gcResult as unknown as Record<string, unknown>, [
        'targetRoot', 'dryRun', 'totalFreedBytes', 'staleLocksCleaned', 'result'
    ]);
    printRuntimeRetentionPreview(gcResult.runtimeRetentionPreview);
    const metricsPruned = printMetricsRetention(gcResult.metricsRetention);

    const actionItems = gcResult.dryRun ? gcResult.skipped : gcResult.removed;
    const storagePolicyActions = countStoragePolicyActions(gcResult.storagePolicyResult);
    if (actionItems.length === 0 && gcResult.staleLocksCleaned === 0 && storagePolicyActions === 0 && !metricsPruned) {
        console.log(green('Nothing to clean up.'));
        return;
    }

    printGcRemovals(gcResult);
    printFreedSize(gcResult.dryRun, gcResult.totalFreedBytes);
    printErrors(gcResult.errors);

    console.log(`Result: ${gcResult.result}`);
    if (confirm) {
        console.log(green('GC complete.'));
    }
}
