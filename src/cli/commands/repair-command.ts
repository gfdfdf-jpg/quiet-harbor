import {
    PackageJsonLike,
    parseOptions,
    printBanner,
    resolveWorkspaceDisplayVersion
} from './cli-helpers';
import { ParsedOptionsRecord } from './shared-command-utils';
import {
    handleStandardFlags,
    resolveTargetRoot
} from './workspace-helpers';
import {
    runCatalogRepairAction,
    runRepairInspect,
    runRepairLocks,
    runRepairProtectedManifest,
    runRepairRebuildIndexes,
    runRepairTaskEventSuffixMigration,
    type CatalogRepairAction
} from './repair/repair-operations';
import {
    printCatalogResult,
    printInspectResult,
    printJson,
    printLocksResult,
    printProtectedManifestResult,
    printRebuildIndexesResult,
    printTaskEventSuffixMigrationResult
} from './repair/repair-output';
import type { TaskEventSuffixMigrationResult } from './repair/task-event-suffix-migration';

export {
    runRepairInspect,
    runRepairLocks,
    runRepairProtectedManifest,
    runRepairRebuildIndexes,
    runRepairTaskEventSuffixMigration
} from './repair/repair-operations';
export type {
    RepairInspectResult,
    RepairInvalidTaskEventFileAction,
    RepairLocksResult,
    RepairProtectedManifestResult,
    RepairRebuildIndexesResult,
    RepairTaskEventSuffixMigrationOptions
} from './repair/repair-operations';

type RepairAction = 'inspect' | 'rebuild-indexes' | 'protected-manifest' | 'locks' | 'catalog' | 'task-events';

type RepairInvocation =
    | { action: 'catalog'; catalogAction: CatalogRepairAction; optionArgv: string[] }
    | { action: Exclude<RepairAction, 'catalog'>; optionArgv: string[] };

function parseRepairInvocation(commandArgv: string[]): RepairInvocation {
    const firstArg = String(commandArgv[0] || '').trim();
    const hasExplicitAction = firstArg.length > 0 && !firstArg.startsWith('-') && firstArg !== 'help';
    const action = (hasExplicitAction ? firstArg : 'inspect') as RepairAction;
    const actionArgv = hasExplicitAction ? commandArgv.slice(1) : commandArgv;
    if (!['inspect', 'rebuild-indexes', 'protected-manifest', 'locks', 'catalog', 'task-events'].includes(action)) {
        throw new Error(`Unknown repair action: ${action}. Allowed values: inspect, rebuild-indexes, protected-manifest, locks, catalog, task-events.`);
    }
    if (action === 'catalog') {
        const catalogAction = String(actionArgv[0] || 'health').trim().toLowerCase();
        if (!['health', 'drift', 'repair', 'rebuild'].includes(catalogAction)) {
            throw new Error(
                `Unknown repair catalog action: ${catalogAction}. Allowed values: health, drift, repair, rebuild.`
            );
        }
        return { action, catalogAction: catalogAction as CatalogRepairAction, optionArgv: actionArgv.slice(1) };
    }
    if (action === 'task-events') {
        const taskEventsAction = String(actionArgv[0] || '').trim().toLowerCase();
        if (taskEventsAction !== 'migrate-legacy-suffix') {
            throw new Error(
                `Unknown repair task-events action: ${taskEventsAction || '<missing>'}. `
                + 'Allowed value: migrate-legacy-suffix.'
            );
        }
        return { action, optionArgv: actionArgv.slice(1) };
    }
    return { action, optionArgv: actionArgv };
}

function runRequestedTaskEventSuffixMigration(
    targetRoot: string,
    options: ParsedOptionsRecord
): TaskEventSuffixMigrationResult {
    const taskId = String(options.taskId || '').trim();
    if (!taskId) {
        throw new Error('repair task-events migrate-legacy-suffix requires --task-id.');
    }
    if (options.confirm === true) {
        throw new Error(
            'repair task-events migrate-legacy-suffix uses --apply with a preview plan hash; --confirm is unsupported.'
        );
    }
    if (options.apply !== true && options.expectedPlanSha256) {
        throw new Error('--expected-plan-sha256 is only valid together with --apply.');
    }
    return runRepairTaskEventSuffixMigration(targetRoot, taskId, {
        apply: options.apply === true,
        expectedPlanSha256: String(options.expectedPlanSha256 || '')
    });
}

export function handleRepair(commandArgv: string[], packageJson: PackageJsonLike): void {
    const invocation = parseRepairInvocation(commandArgv);
    const { action } = invocation;

    const definitions = {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--json': { key: 'json', type: 'boolean' },
        '--confirm': { key: 'confirm', type: 'boolean' },
        '--cleanup-stale': { key: 'cleanupStale', type: 'boolean' },
        '--task-id': { key: 'taskId', type: 'string' },
        '--apply': { key: 'apply', type: 'boolean' },
        '--expected-plan-sha256': { key: 'expectedPlanSha256', type: 'string' }
    };
    const { options: rawOptions } = parseOptions(invocation.optionArgv, definitions);
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const targetRoot = resolveTargetRoot(options.targetRoot);
    const json = options.json === true;

    if (!json) {
        printBanner(packageJson, 'Runtime repair', targetRoot, {
            versionOverride: resolveWorkspaceDisplayVersion(targetRoot, packageJson.version)
        });
    }

    if (action === 'inspect') {
        const result = runRepairInspect(targetRoot);
        json ? printJson(result) : printInspectResult(result);
        return;
    }

    if (action === 'rebuild-indexes') {
        const result = runRepairRebuildIndexes(targetRoot, options.confirm === true);
        json ? printJson(result) : printRebuildIndexesResult(result);
        return;
    }

    if (action === 'protected-manifest') {
        const result = runRepairProtectedManifest(targetRoot, options.confirm === true);
        json ? printJson(result) : printProtectedManifestResult(result);
        return;
    }

    if (invocation.action === 'catalog') {
        const result = runCatalogRepairAction(targetRoot, invocation.catalogAction, options.confirm === true);
        json ? printJson(result) : printCatalogResult(invocation.catalogAction, result);
        return;
    }

    if (action === 'task-events') {
        const result = runRequestedTaskEventSuffixMigration(targetRoot, options);
        json ? printJson(result) : printTaskEventSuffixMigrationResult(result);
        return;
    }

    const result = runRepairLocks(targetRoot, {
        cleanupStale: options.cleanupStale === true,
        confirm: options.confirm === true
    });
    json ? printJson(result) : printLocksResult(result);
}
