import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    bindContainedDestination,
    copyContainedFile,
    ensureContainedDirectory,
    removeContainedPath,
    writeContainedFile
} from '../../core/contained-filesystem';
import { pathExists, readTextFile } from '../../core/filesystem';
import {
    BUNDLE_SYNC_ITEMS,
    assertCopySourceTree,
    compareVersionStrings,
    copyDirectoryContentMerge,
    copyPathRecursive,
    getUpdateSentinelPath,
    removeUpdateSentinel,
    restoreSyncedItemsFromBackup,
    type UpdateSentinelMetadata,
    writeSyncBackupMetadata,
    writeUpdateSentinel,
    withLifecycleOperationLockAsync
} from '../common';
import { assertNoRuntimeLocksBeforeUpdateApply } from '../lock/runtime-lock-preflight';
import { withLifecycleRuntimeMutationGenerationAsync } from '../runtime-mutation-generation';
import { traceUpdateProgress } from '../update/update-progress';
import { assertManualSelectorMigrationReady } from '../update/manual-selector-preflight';
import { assertNoActiveTasksBeforeUpdateApply } from '../update/active-task-preflight';
import { NODE_COMPILE_CACHE_UPDATE_BUDGET_MS, pruneNodeCompileCache } from '../runtime-policy/node-compile-cache-maintenance';
import { createLifecycleDiagnosticError } from '../update/update-diagnostics';
import { getAgentInitializationReadinessSnapshot } from '../../validators/status';
import { buildAgentInitializationRecoveryGuidance } from '../../validators/status/status-recommendations';
import {
    type AcquiredUpdateSource,
    type CheckUpdateResult,
    type CheckUpdateRunnerOptions,
    type CheckUpdateTestHooks,
    type UpdateAvailabilitySnapshot
} from './check-update-types';
import { getErrorMessage, toObjectRecord } from './check-update-utils';
import { doesSyncItemMatchSource, verifySyncedItemsRestoredFromBackup } from './bundle-sync-comparison';
import {
    type BundleSyncPlan,
    collectRetiredSyncItems,
    DEFERRED_VERSION_ITEM,
    INIT_STATE_ITEM,
    planBundleSync,
    type PlannedBundleSyncItem,
    preflightBundleSyncPlan
} from './bundle-sync-plan';

export { verifySyncedItemsRestoredFromBackup } from './bundle-sync-comparison';

const SYNC_ROLLBACK_EVIDENCE_FILE_NAME = 'sync-rollback-result.json';

type UpdateSentinelPhase = 'syncing' | 'lifecycle' | 'version_deferred' | 'complete';

interface ApplyAvailableUpdateOptions {
    normalizedTarget: string;
    deployedBundleRoot: string;
    source: AcquiredUpdateSource;
    result: CheckUpdateResult;
    initAnswersPath: string;
    noPrompt: boolean;
    dryRun: boolean;
    skipVerify: boolean;
    skipManifestValidation: boolean;
    runningScriptPath: string | null;
    updateRunner: ((options: CheckUpdateRunnerOptions) => void) | null;
    testHooks: CheckUpdateTestHooks | null;
    effectiveDiagnosticSource: string;
    effectiveDiagnosticTool: string;
    syncBackupRoot: string;
}

function syncDeferredLiveVersionPayload(bundleRoot: string, version: string): void {
    const liveVersionPath = path.join(bundleRoot, 'live', 'version.json');
    if (bindContainedDestination(bundleRoot, liveVersionPath).missingAt) {
        return;
    }

    let parsed: Record<string, unknown>;
    try {
        parsed = toObjectRecord(JSON.parse(readTextFile(liveVersionPath))) || {};
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Keep update success path stable when historical live/version.json is malformed.
        // Verification will still surface the malformed payload if it remains unreadable.
        return;
    }
    parsed.Version = version;
    parsed.UpdatedAt = new Date().toISOString();
    writeContainedFile(bundleRoot, liveVersionPath, JSON.stringify(parsed, null, 2) + '\n');
}

function writeSyncRollbackEvidence(
    syncBackupRoot: string,
    evidence: Record<string, unknown>
): void {
    try {
        writeContainedFile(
            path.parse(path.resolve(syncBackupRoot)).root,
            path.join(syncBackupRoot, SYNC_ROLLBACK_EVIDENCE_FILE_NAME),
            JSON.stringify({
                writtenAt: new Date().toISOString(),
                ...evidence
            }, null, 2) + '\n'
        );
    } catch (_error) {
        // The sync backup metadata is the primary recovery evidence.
    }
}

function removeUpdateSentinelAfterVerifiedRollback(deployedBundleRoot: string): void {
    removeUpdateSentinel(deployedBundleRoot);
    const sentinelPath = getUpdateSentinelPath(deployedBundleRoot);
    if (fs.existsSync(sentinelPath)) {
        throw new Error(`Update sentinel was not removed after verified rollback: ${sentinelPath}`);
    }
}

function syncDeferredVersionFile(
    versionSourcePath: string, versionDestPath: string, targetRoot: string
): void {
    bindContainedDestination(targetRoot, versionDestPath);
    const previousVersionContent = fs.existsSync(versionDestPath)
        ? fs.readFileSync(versionDestPath)
        : null;
    try {
        copyContainedFile(targetRoot, versionSourcePath, versionDestPath);
    } catch (versionSyncError) {
        if (previousVersionContent !== null) {
            try {
                writeContainedFile(targetRoot, versionDestPath, previousVersionContent);
            } catch (_restoreErr) {
                // Best-effort restore; the outer apply catch handles rollback.
            }
        }
        throw versionSyncError;
    }
}

function assertAgentInitReadyBeforeDestructiveApply(normalizedTarget: string, initAnswersPath: string): void {
    const readiness = getAgentInitializationReadinessSnapshot(normalizedTarget, initAnswersPath);
    if (!readiness.primaryInitializationComplete || readiness.agentInitializationPendingReason === null) {
        return;
    }

    const recoveryGuidance = buildAgentInitializationRecoveryGuidance({
        bundlePath: readiness.bundlePath,
        resolvedTargetRoot: normalizedTarget,
        agentInitializationPendingReason: readiness.agentInitializationPendingReason
    });
    const lines = [
        'GARDA_UPDATE_AGENT_INIT_REQUIRED: update apply cannot apply before agent initialization is complete.',
        `TargetRoot: ${normalizedTarget}`,
        `PendingReason: ${readiness.agentInitializationPendingReason}`,
        `Next: ${recoveryGuidance.primary}, then rerun update.`,
        'Safety: update apply stopped before bundle sync; no rollback was needed.'
    ];
    if (readiness.missingProjectCommands.length > 0) {
        lines.splice(3, 0, `MissingProjectCommands: ${readiness.missingProjectCommands.join(', ')}`);
        for (const alternative of recoveryGuidance.alternatives) {
            lines.splice(5, 0, `Alternative: ${alternative}`);
        }
    }

    throw new Error(lines.join('\n'));
}

/** Where the new bundle came from, as recorded in the sync backup and the update sentinel. */
function describeSourceProvenance(source: AcquiredUpdateSource) {
    return {
        sourceType: source.sourceType,
        sourceReference: source.sourceReference,
        packageSpec: source.packageSpec,
        requestedPackageSpec: source.requestedPackageSpec,
        exactPackageSpec: source.exactPackageSpec,
        resolvedPackageVersion: source.resolvedPackageVersion,
        resolvedPackageIntegrity: source.resolvedPackageIntegrity,
        releaseProvenanceStatus: source.releaseProvenanceStatus,
        releaseProvenanceSummary: source.releaseProvenanceSummary,
        releaseProvenanceRecommendation: source.releaseProvenanceRecommendation
    };
}

function writeUpdateSentinelPhase(
    deployedBundleRoot: string,
    metadata: UpdateSentinelMetadata,
    phase: UpdateSentinelPhase
): void {
    writeUpdateSentinel(
        deployedBundleRoot,
        {
            ...metadata,
            phase
        }
    );
}

function syncPlannedBundleItem(
    plan: PlannedBundleSyncItem, runningScriptPath: string | null, targetRoot: string
): void {
    if (plan.retire) {
        removeContainedPath(targetRoot, plan.destinationPath, true);
        return;
    }
    assertCopySourceTree(plan.sourcePath);
    if (plan.sourceIsDirectory) {
        if (plan.isNodeRuntimeDir) {
            if (!fs.existsSync(plan.destinationPath) || !fs.lstatSync(plan.destinationPath).isDirectory()) {
                removeContainedPath(targetRoot, plan.destinationPath, true);
                ensureContainedDirectory(targetRoot, plan.destinationPath);
            }
            const skipPaths = runningScriptPath ? [path.resolve(runningScriptPath)] : [];
            copyDirectoryContentMerge(plan.sourcePath, plan.destinationPath, skipPaths);
        } else {
            removeContainedPath(targetRoot, plan.destinationPath, true);
            copyPathRecursive(plan.sourcePath, plan.destinationPath, targetRoot);
        }
        return;
    }

    copyContainedFile(targetRoot, plan.sourcePath, plan.destinationPath);
}

function detectSyncSurfaceDrift(sourceRoot: string, deployedBundleRoot: string): string[] {
    const driftedItems: string[] = [];

    for (const item of BUNDLE_SYNC_ITEMS) {
        if (!doesSyncItemMatchSource(sourceRoot, deployedBundleRoot, item)) {
            driftedItems.push(item);
        }
    }
    driftedItems.push(...collectRetiredSyncItems(deployedBundleRoot));

    return driftedItems;
}

export function readCurrentBundleVersionOrThrow(deployedBundleRoot: string): string {
    const currentVersionPath = path.join(deployedBundleRoot, 'VERSION');
    if (!pathExists(currentVersionPath)) {
        throw new Error(`Current VERSION file not found: ${currentVersionPath}`);
    }

    const currentVersion = readTextFile(currentVersionPath).trim();
    if (!currentVersion) {
        throw new Error(`Current VERSION file is empty: ${currentVersionPath}`);
    }

    return currentVersion;
}

export function readLatestSourceVersionOrThrow(
    sourceRoot: string,
    effectiveDiagnosticSource: string,
    effectiveDiagnosticTool: string
): string {
    const latestVersionPath = path.join(sourceRoot, 'VERSION');
    if (!pathExists(latestVersionPath)) {
        throw createLifecycleDiagnosticError({
            message: `Latest VERSION file not found in update source '${effectiveDiagnosticSource}'.`,
            tool: effectiveDiagnosticTool,
            code: 'UPDATE_SOURCE_VERSION_MISSING',
            sourceReference: effectiveDiagnosticSource,
            detailText: latestVersionPath
        });
    }

    const latestVersion = readTextFile(latestVersionPath).trim();
    if (!latestVersion) {
        throw createLifecycleDiagnosticError({
            message: `Latest VERSION file is empty in update source '${effectiveDiagnosticSource}'.`,
            tool: effectiveDiagnosticTool,
            code: 'UPDATE_SOURCE_VERSION_EMPTY',
            sourceReference: effectiveDiagnosticSource,
            detailText: latestVersionPath
        });
    }

    return latestVersion;
}

export function evaluateUpdateAvailability(
    currentVersion: string,
    latestVersion: string,
    sourceType: AcquiredUpdateSource['sourceType'],
    sourceRoot: string,
    deployedBundleRoot: string
): UpdateAvailabilitySnapshot {
    const comparison = compareVersionStrings(currentVersion, latestVersion);
    const versionDiffDetected = comparison < 0;
    const driftedSyncItems = comparison === 0 && sourceType === 'path'
        ? detectSyncSurfaceDrift(sourceRoot, deployedBundleRoot)
        : [];
    const contentDriftDetected = driftedSyncItems.length > 0;
    const updateAvailable = versionDiffDetected || contentDriftDetected;

    return {
        currentVersion,
        versionDiffDetected,
        contentDriftDetected,
        driftedSyncItems,
        updateAvailable,
        checkUpdateResult: updateAvailable ? 'UPDATE_AVAILABLE' : 'UP_TO_DATE'
    };
}

export function applyUpdateAvailabilitySnapshot(
    result: CheckUpdateResult,
    snapshot: UpdateAvailabilitySnapshot
): void {
    result.currentVersion = snapshot.currentVersion;
    result.versionDiffDetected = snapshot.versionDiffDetected;
    result.contentDriftDetected = snapshot.contentDriftDetected;
    result.driftedSyncItems = snapshot.driftedSyncItems;
    result.updateAvailable = snapshot.updateAvailable;
    result.checkUpdateResult = snapshot.checkUpdateResult;
}

function backUpSyncItems(
    targetRoot: string, deployedBundleRoot: string, syncBackupRoot: string, plan: BundleSyncPlan, result: CheckUpdateResult
): void {
    for (const item of plan.rollbackItems) {
        if (!plan.preexistingMap[item]) {
            continue;
        }
        traceUpdateProgress(`apply:backup:${item}`);
        const destinationPath = path.join(deployedBundleRoot, item);
        const backupPath = path.join(syncBackupRoot, item);
        ensureContainedDirectory(targetRoot, path.dirname(backupPath));
        copyPathRecursive(destinationPath, backupPath, targetRoot);
        result.syncItemsBackedUp++;
        result.syncBackupRoot = syncBackupRoot;
    }
}

function runUpdatedLifecycle(
    options: Pick<ApplyAvailableUpdateOptions,
        'normalizedTarget' | 'initAnswersPath' | 'noPrompt' | 'skipVerify' | 'skipManifestValidation' | 'result'>,
    updateRunner: (options: CheckUpdateRunnerOptions) => void
): void {
    const { result } = options;
    traceUpdateProgress('apply:lifecycle');
    updateRunner({
        targetRoot: options.normalizedTarget,
        initAnswersPath: options.initAnswersPath,
        noPrompt: options.noPrompt,
        skipVerify: options.skipVerify,
        skipManifestValidation: options.skipManifestValidation,
        trustPolicy: result.trustPolicy,
        trustOverrideUsed: result.trustOverrideUsed,
        trustOverrideSource: result.trustOverrideSource,
        sourceType: result.sourceType,
        sourceReference: result.sourceReference,
        requestedPackageSpec: result.requestedPackageSpec,
        exactPackageSpec: result.exactPackageSpec,
        resolvedPackageVersion: result.resolvedPackageVersion,
        resolvedPackageIntegrity: result.resolvedPackageIntegrity,
        releaseProvenanceStatus: result.releaseProvenanceStatus,
        releaseProvenanceSummary: result.releaseProvenanceSummary,
        releaseProvenanceRecommendation: result.releaseProvenanceRecommendation,
        lifecycleLockAlreadyHeld: true
    });
}

function syncDeferredVersionRecords(deployedBundleRoot: string, version: string): void {
    syncDeferredLiveVersionPayload(deployedBundleRoot, version);
    // The lifecycle refresh ran while VERSION still named the previous bundle.
    const statePath = path.join(deployedBundleRoot, INIT_STATE_ITEM);
    if (bindContainedDestination(deployedBundleRoot, statePath).missingAt) return;
    const state = toObjectRecord(JSON.parse(readTextFile(statePath)));
    if (state && state.OrchestratorVersion !== version) {
        state.OrchestratorVersion = version;
        writeContainedFile(deployedBundleRoot, statePath, JSON.stringify(state, null, 2) + '\n');
    }
}

function restoreBundleAfterFailedApply(
    deployedBundleRoot: string, syncBackupRoot: string, preexistingMap: Record<string, boolean>,
    runningScriptPath: string | null, result: CheckUpdateResult, originalError: string
): never {
    result.syncRollbackStatus = 'ATTEMPTED';
    try {
        restoreSyncedItemsFromBackup(deployedBundleRoot, syncBackupRoot, preexistingMap, runningScriptPath);
        verifySyncedItemsRestoredFromBackup(deployedBundleRoot, syncBackupRoot, preexistingMap, runningScriptPath);
        writeSyncRollbackEvidence(syncBackupRoot, {
            status: 'SUCCESS',
            originalError,
            restoredItems: Object.keys(preexistingMap),
            syncBackupMetadataPath: result.syncBackupMetadataPath
        });
        removeUpdateSentinelAfterVerifiedRollback(deployedBundleRoot);
        result.syncRollbackStatus = 'SUCCESS';
    } catch (rollbackError: unknown) {
        const rollbackMsg = getErrorMessage(rollbackError);
        result.syncRollbackStatus = `FAILED: ${rollbackMsg}`;
        writeSyncRollbackEvidence(syncBackupRoot, {
            status: 'FAILED',
            originalError,
            rollbackError: rollbackMsg,
            restoredItems: Object.keys(preexistingMap),
            syncBackupMetadataPath: result.syncBackupMetadataPath
        });
        throw new Error(`Update apply failed. Original error: ${originalError}. Sync rollback failed: ${rollbackMsg}`);
    }
    throw new Error(`Update apply failed and sync rollback completed. Original error: ${originalError}`);
}

function applyBundleSyncPlan(
    options: ApplyAvailableUpdateOptions, plan: BundleSyncPlan, currentVersion: string, latestVersion: string
): void {
    const { normalizedTarget, deployedBundleRoot, source, result, runningScriptPath, testHooks, syncBackupRoot } = options;
    const hasRollbackItems = Object.keys(plan.preexistingMap).length > 0;
    let destructiveSyncStarted = false;
    try {
        backUpSyncItems(normalizedTarget, deployedBundleRoot, syncBackupRoot, plan, result);

        const provenance = describeSourceProvenance(source);
        const plannedSyncItems = plan.plannedItems.map((planned) => planned.item);
        const syncBackupMetadataPath = writeSyncBackupMetadata(syncBackupRoot, {
            createdAt: new Date().toISOString(),
            ...provenance,
            plannedSyncItems,
            preexistingMap: plan.preexistingMap
        });
        result.syncBackupRoot = syncBackupRoot;
        result.syncBackupMetadataPath = syncBackupMetadataPath;
        const updateSentinelMetadata: UpdateSentinelMetadata = {
            startedAt: new Date().toISOString(),
            fromVersion: currentVersion,
            toVersion: latestVersion,
            ...provenance,
            syncBackupRoot,
            syncBackupMetadataPath,
            plannedSyncItems
        };
        writeUpdateSentinelPhase(deployedBundleRoot, updateSentinelMetadata, 'syncing');

        destructiveSyncStarted = plan.plannedItems.length > 0;
        for (const [index, planned] of plan.plannedItems.entries()) {
            traceUpdateProgress(`apply:sync:${planned.item}`);
            testHooks?.beforeSyncItemFaultInjector?.(planned.item, index);
            syncPlannedBundleItem(planned, runningScriptPath, normalizedTarget);
            result.syncItemsUpdated++;
            result.syncedItems.push(planned.item);
            testHooks?.syncItemFaultInjector?.(planned.item, index);
        }

        writeUpdateSentinelPhase(deployedBundleRoot, updateSentinelMetadata, 'lifecycle');
        if (options.updateRunner) {
            runUpdatedLifecycle(options, options.updateRunner);
        }

        writeUpdateSentinelPhase(deployedBundleRoot, updateSentinelMetadata, 'version_deferred');
        traceUpdateProgress('apply:deferred-version');

        // Sync deferred VERSION only after lifecycle has completed successfully.
        // This ensures the workspace version does not advance until the full
        // lifecycle (materialization, verify, etc.) is finished.
        const versionSourcePath = path.join(source.sourceRoot, DEFERRED_VERSION_ITEM);
        if (fs.existsSync(versionSourcePath)) {
            const versionDestPath = path.join(deployedBundleRoot, DEFERRED_VERSION_ITEM);
            destructiveSyncStarted = true;
            syncDeferredVersionFile(versionSourcePath, versionDestPath, normalizedTarget);
            result.syncItemsUpdated++;
            result.syncedItems.push(DEFERRED_VERSION_ITEM);
            syncDeferredVersionRecords(deployedBundleRoot, readTextFile(versionDestPath).trim());
            testHooks?.afterDeferredVersionSync?.();
        }

        writeUpdateSentinelPhase(deployedBundleRoot, updateSentinelMetadata, 'complete');
        removeUpdateSentinel(deployedBundleRoot);

        result.updateApplied = true;
        traceUpdateProgress('apply:complete');
        result.checkUpdateResult = 'UPDATED';
        if (hasRollbackItems && result.syncRollbackStatus === 'NOT_NEEDED') {
            result.syncRollbackStatus = 'NOT_TRIGGERED';
        }
    } catch (applyError) {
        const originalError = getErrorMessage(applyError);
        if (destructiveSyncStarted && hasRollbackItems) {
            restoreBundleAfterFailedApply(
                deployedBundleRoot, syncBackupRoot, plan.preexistingMap, runningScriptPath, result, originalError);
        }
        throw new Error(`Update apply failed. Error: ${originalError}`);
    }
}

async function applyAvailableUpdateWhileLocked(options: ApplyAvailableUpdateOptions): Promise<void> {
    const {
        normalizedTarget,
        deployedBundleRoot,
        source,
        result,
        initAnswersPath,
        dryRun,
        effectiveDiagnosticSource,
        effectiveDiagnosticTool,
        syncBackupRoot
    } = options;

    const apply = async () => {
        traceUpdateProgress('apply:plan');
        const currentVersion = readCurrentBundleVersionOrThrow(deployedBundleRoot);
        const latestVersion = readLatestSourceVersionOrThrow(source.sourceRoot, effectiveDiagnosticSource, effectiveDiagnosticTool);
        result.latestVersion = latestVersion;
        applyUpdateAvailabilitySnapshot(
            result,
            evaluateUpdateAvailability(currentVersion, latestVersion, source.sourceType, source.sourceRoot, deployedBundleRoot)
        );

        if (!result.updateAvailable) {
            return;
        }

        if (!dryRun) {
            assertNoRuntimeLocksBeforeUpdateApply(deployedBundleRoot);
            if (String(effectiveDiagnosticTool || '').toLowerCase() === 'git') {
                assertAgentInitReadyBeforeDestructiveApply(
                    normalizedTarget,
                    initAnswersPath
                );
            }
            assertManualSelectorMigrationReady(normalizedTarget, deployedBundleRoot, source.sourceRoot);
        }

        const plan = planBundleSync(source.sourceRoot, deployedBundleRoot);
        if (!dryRun) {
            preflightBundleSyncPlan(normalizedTarget, deployedBundleRoot, source.sourceRoot, syncBackupRoot, plan);
        }
        result.syncItemsDetected += plan.detectedItems.length;

        if (dryRun) {
            result.syncedItems.push(...plan.detectedItems);
            result.checkUpdateResult = 'DRY_RUN_UPDATE_AVAILABLE';
            return;
        }
        applyBundleSyncPlan(options, plan, currentVersion, latestVersion);
    };
    if (dryRun) {
        await apply();
    } else {
        // Task state may have changed during source acquisition or while waiting for the lifecycle lock.
        assertNoActiveTasksBeforeUpdateApply(normalizedTarget, deployedBundleRoot);
        await withLifecycleRuntimeMutationGenerationAsync(
            deployedBundleRoot,
            'lifecycle-bundle-update-apply',
            apply
        );
    }
}

export async function applyAvailableUpdate(options: ApplyAvailableUpdateOptions): Promise<void> {
    traceUpdateProgress('apply:wait-for-lock');
    await withLifecycleOperationLockAsync(
        options.normalizedTarget,
        'update',
        () => applyAvailableUpdateWhileLocked(options),
        { readOnly: options.dryRun }
    );
    if (!options.dryRun && options.result.updateApplied) {
        const cacheResult = pruneNodeCompileCache({ ignoreThrottle: true, budgetMs: NODE_COMPILE_CACHE_UPDATE_BUDGET_MS });
        if (cacheResult.warning_errors.length > 0) {
            try {
                console.warn(`Compile cache maintenance: ${cacheResult.warning_errors.join('; ')}`);
            } catch { /* Advisory reporting must not change the update outcome. */ }
        }
    }
}
