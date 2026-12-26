import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    bindContainedDestination,
    ensureContainedDirectory,
    writeContainedFile
} from '../../core/contained-filesystem';
import { resolveBundleName } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import { toPosix } from '../../core/orchestrator-paths';
import {
    BUNDLE_SYNC_ITEMS,
    compareVersionStrings,
    getRollbackRecordsPath,
    getTimestamp,
    readRollbackRecords,
    removeUpdateSentinel,
    restoreRollbackSnapshot,
    validateTargetRoot,
    withLifecycleOperationLockAsync,
    writeUpdateSentinel
} from '../common';
import { getUpdateRollbackItems } from '../update/update';
import { assertNoActiveTasksBeforeUpdateApply } from '../update/active-task-preflight';
import { formatManifestResult, validateManifest } from '../../validators/validate-manifest';
import { formatVerifyResult, runVerify } from '../../validators/verify';
import {
    buildSnapshotRollbackReport,
    buildVersionRollbackReport,
    describeSafetySnapshot,
    getRollbackArtifactPaths
} from './rollback-artifacts';
import { assertNoLinkedPathComponents, verifyRestoredRollbackSnapshot } from './rollback-snapshot-integrity';
import { assertSupportedSnapshotRollbackDestinations } from './rollback-destination-scope';
import { createSafetySnapshot, restoreSafetySnapshot, type SafetySnapshot } from './rollback-safety-snapshot';
import { listRollbackSnapshotPaths, resolveRollbackSnapshotPath } from './rollback-snapshot-paths';
import {
    preflightVersionRollbackPlan,
    publishRollbackVersion,
    rematerializeWorkspace,
    syncRollbackBundleItems,
    type RollbackMaterializationRunners
} from './rollback-version-apply';
import {
    readVersionOrFallback,
    resolveVersionRollbackSource,
    type VersionRollbackSource
} from './rollback-version-source';
import { openVersionRollbackWorkspace, type VersionRollbackWorkspace } from './rollback-version-workspace';
import {
    withLifecycleRuntimeMutationGeneration,
    withLifecycleRuntimeMutationGenerationAsync
} from '../runtime-mutation-generation';

export { getRollbackSnapshotsRoot, listRollbackSnapshotPaths, resolveRollbackSnapshotPath } from './rollback-snapshot-paths';

interface RollbackLifecycleOptions {
    targetRoot: string;
    bundleRoot: string;
    dryRun?: boolean;
}

interface VersionRollbackSettings extends RollbackMaterializationRunners {
    sourcePath?: string | null;
    packageSpec?: string | null;
    trustOverride?: boolean;
    initAnswersPath?: string;
    skipVerify?: boolean;
    skipManifestValidation?: boolean;
}

interface RunRollbackToVersionOptions extends RollbackLifecycleOptions, VersionRollbackSettings {
    targetVersion: string;
}

interface RunSnapshotRollbackOptions extends RollbackLifecycleOptions {
    snapshotPath?: string | null;
    initAnswersPath?: string;
}

interface RunRollbackOptions extends RunSnapshotRollbackOptions, VersionRollbackSettings {
    targetVersion?: string | null;
    initAnswersPath?: string;
}

export type VersionRollbackResult = Awaited<ReturnType<typeof runRollbackToVersionUnjournaled>>;
export type SnapshotRollbackResult = ReturnType<typeof runSnapshotRollbackUnjournaled>;

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Scans existing rollback snapshots for one whose VERSION matches the
 * requested version.  Returns the absolute snapshot path or null.
 */
export function findSnapshotByVersion(targetRoot: string, targetVersion: string): string | null {
    const snapshots = listRollbackSnapshotPaths(targetRoot);
    for (const snapshotPath of snapshots) {
        assertNoLinkedPathComponents(targetRoot, snapshotPath);
        if (!pathExists(getRollbackRecordsPath(snapshotPath))) continue;
        readRollbackRecords(snapshotPath);
        const versionPath = path.join(snapshotPath, resolveBundleName(), 'VERSION');
        assertNoLinkedPathComponents(snapshotPath, versionPath);
        if (!pathExists(versionPath)) continue;
        const version = readTextFile(versionPath).trim();
        if (version && compareVersionStrings(version, targetVersion) === 0) {
            return snapshotPath;
        }
    }
    return null;
}

function previewVersionRollback(targetRoot: string, sourceRoot: string, initAnswersPath: string): string[] {
    const bundleName = resolveBundleName();
    return [
        ...getUpdateRollbackItems(targetRoot, initAnswersPath),
        ...BUNDLE_SYNC_ITEMS
            .filter((item) => item !== 'VERSION' && fs.existsSync(path.join(sourceRoot, item)))
            .map((item) => `${bundleName}/${item}`),
        `${bundleName}/VERSION`
    ];
}

function verifyVersionRollback(
    workspace: VersionRollbackWorkspace, sourceVersion: string,
    skipped: Pick<VersionRollbackSettings, 'skipVerify' | 'skipManifestValidation'>
): void {
    const { targetRoot, deployedBundleRoot, initAnswersPath } = workspace;
    const updatedVersion = readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION'));
    if (updatedVersion !== sourceVersion) {
        throw new Error(`Rollback post-restore VERSION '${updatedVersion}' differs from source '${sourceVersion}'.`);
    }
    if (!skipped.skipVerify) {
        const verifyResult = runVerify({ targetRoot, initAnswersPath, sourceOfTruth: workspace.initAnswers.SourceOfTruth });
        if (!verifyResult.passed) throw new Error(formatVerifyResult(verifyResult));
    }
    if (!skipped.skipManifestValidation) {
        const manifestResult = validateManifest(path.join(deployedBundleRoot, 'MANIFEST.md'), targetRoot);
        if (!manifestResult.passed) throw new Error(formatManifestResult(manifestResult));
    }
}

/** Rebuilds the workspace from the synced bundle. The update sentinel marks it as unfinished until it is verified. */
function completeVersionRollback(
    workspace: VersionRollbackWorkspace, source: VersionRollbackSource, matchingSnapshot: string | null,
    options: Omit<RunRollbackToVersionOptions, keyof RollbackLifecycleOptions>
): void {
    const { targetRoot, deployedBundleRoot } = workspace;
    writeUpdateSentinel(deployedBundleRoot, {
        startedAt: new Date().toISOString(),
        operation: 'rollback-to-version',
        fromVersion: workspace.currentVersion,
        toVersion: options.targetVersion
    });
    rematerializeWorkspace(targetRoot, deployedBundleRoot, workspace.initAnswersPath, workspace.initAnswers, options);

    // Deferred VERSION sync — only after lifecycle completes
    publishRollbackVersion(targetRoot, deployedBundleRoot, source);
    if (matchingSnapshot) {
        readRollbackRecords(matchingSnapshot);
    }
    verifyVersionRollback(workspace, source.version, options);

    removeUpdateSentinel(deployedBundleRoot);
}

function undoFailedVersionRollback(
    workspace: VersionRollbackWorkspace, targetVersion: string, safetySnapshot: SafetySnapshot | null,
    source: VersionRollbackSource, error: unknown
): never {
    let failureMessage = getErrorMessage(error);
    try {
        removeUpdateSentinel(workspace.deployedBundleRoot);
    } catch (cleanupError: unknown) {
        failureMessage = `${failureMessage}. Sentinel cleanup failed: ${getErrorMessage(cleanupError)}`;
    }

    if (!safetySnapshot) {
        source.cleanup();
        throw new Error(`Rollback to version '${targetVersion}' failed. Error: ${failureMessage}`);
    }

    try {
        restoreSafetySnapshot(workspace.targetRoot, safetySnapshot, workspace.initAnswersPath);
    } catch (safetyRollbackError: unknown) {
        source.cleanup();
        throw new Error(
            `Rollback to version '${targetVersion}' failed. Original error: ${failureMessage}. ` +
            `Safety rollback failed: ${getErrorMessage(safetyRollbackError)}`
        );
    }

    source.cleanup();
    throw new Error(
        `Rollback to version '${targetVersion}' failed and safety rollback completed successfully. ` +
        `Original error: ${failureMessage}`
    );
}

async function runRollbackToVersionUnjournaled(options: RunRollbackToVersionOptions) {
    const {
        targetVersion,
        sourcePath = null,
        packageSpec = null,
        trustOverride = false,
        dryRun = false
    } = options;

    const workspace = openVersionRollbackWorkspace(options);
    const { targetRoot, deployedBundleRoot, currentVersion } = workspace;

    const timestamp = getTimestamp();
    const artifacts = getRollbackArtifactPaths(timestamp, 'rollback-to-version');
    const rollbackReportPath = path.join(targetRoot, artifacts.report);
    const bundleSyncBackupRelativePath = `${resolveBundleName()}/runtime/bundle-backups/${timestamp}`;
    const bundleSyncBackupPath = path.join(targetRoot, bundleSyncBackupRelativePath);
    if (!dryRun) bindContainedDestination(targetRoot, rollbackReportPath);

    const matchingSnapshot = sourcePath ? null : findSnapshotByVersion(targetRoot, targetVersion);
    const source = await resolveVersionRollbackSource(targetRoot, deployedBundleRoot, currentVersion, {
        targetVersion, sourcePath, matchingSnapshot, packageSpec, trustOverride
    });

    let previewAffectedItems: string[] = [];
    let safetySnapshot: SafetySnapshot | null = null;

    try {
        if (dryRun) {
            previewAffectedItems = previewVersionRollback(targetRoot, source.root, workspace.initAnswersPath);
        } else {
            if (compareVersionStrings(currentVersion, targetVersion) < 0) {
                assertNoActiveTasksBeforeUpdateApply(targetRoot, deployedBundleRoot);
            }
            const selectedSyncItems = preflightVersionRollbackPlan(
                targetRoot, deployedBundleRoot, source.root, bundleSyncBackupPath
            );
            const safetySnapshotPath = path.join(targetRoot, artifacts.safetySnapshot);
            ensureContainedDirectory(targetRoot, path.dirname(safetySnapshotPath));
            safetySnapshot = createSafetySnapshot(
                targetRoot, safetySnapshotPath, getUpdateRollbackItems(targetRoot, workspace.initAnswersPath)
            );
            syncRollbackBundleItems(
                targetRoot, deployedBundleRoot, bundleSyncBackupPath, source, selectedSyncItems, targetVersion
            );
            completeVersionRollback(workspace, source, matchingSnapshot, options);
        }
    } catch (error: unknown) {
        undoFailedVersionRollback(workspace, targetVersion, safetySnapshot, source, error);
    }

    source.cleanup();
    const result = {
        targetRoot,
        rollbackMode: 'version',
        targetVersion,
        sourceType: source.type,
        sourceReference: source.reference,
        sourceVersion: source.version,
        currentVersion,
        snapshotVersion: source.version,
        rollbackVersion: source.version,
        updatedVersion: readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION')),
        dryRun,
        restoreStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'SUCCESS',
        syncStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'SUCCESS',
        installStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'PASS',
        materializationStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'PASS',
        ...describeSafetySnapshot(dryRun, artifacts, safetySnapshot),
        bundleSyncBackupPath: dryRun ? 'not-created-in-dry-run' : bundleSyncBackupRelativePath,
        rollbackReportPath: dryRun ? 'not-generated-in-dry-run' : artifacts.report,
        previewAffectedItems
    };
    if (!dryRun) {
        writeContainedFile(targetRoot, rollbackReportPath, buildVersionRollbackReport(result));
    }
    return result;
}

function restoreSelectedSnapshot(
    targetRoot: string, snapshotPath: string, selectedRecords: ReturnType<typeof readRollbackRecords>,
    safetySnapshot: SafetySnapshot, initAnswersPath: string | undefined
): void {
    try {
        const currentRecords = readRollbackRecords(snapshotPath);
        assertSupportedSnapshotRollbackDestinations(targetRoot, currentRecords, initAnswersPath);
        if (JSON.stringify(currentRecords) !== JSON.stringify(selectedRecords)) {
            throw new Error('Snapshot rollback record selection changed before restore.');
        }
        restoreRollbackSnapshot(targetRoot, snapshotPath, selectedRecords);
        verifyRestoredRollbackSnapshot(targetRoot, snapshotPath, selectedRecords);
    } catch (error: unknown) {
        const errorMessage = getErrorMessage(error);
        try {
            restoreSafetySnapshot(targetRoot, safetySnapshot, initAnswersPath);
        } catch (safetyRollbackError: unknown) {
            throw new Error(
                `Rollback failed. Original error: ${errorMessage}. ` +
                `Safety rollback failed: ${getErrorMessage(safetyRollbackError)}`
            );
        }

        throw new Error(`Rollback failed and safety rollback completed successfully. Original error: ${errorMessage}`);
    }
}

function runSnapshotRollbackUnjournaled(options: RunSnapshotRollbackOptions) {
    const {
        targetRoot,
        bundleRoot,
        snapshotPath = null,
        initAnswersPath,
        dryRun = false
    } = options;

    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);
    const deployedBundleRoot = path.join(normalizedTarget, resolveBundleName());
    const normalizedSnapshotPath = resolveRollbackSnapshotPath(normalizedTarget, snapshotPath);
    assertNoLinkedPathComponents(normalizedTarget, normalizedSnapshotPath);

    if (!pathExists(normalizedSnapshotPath)) {
        throw new Error(`Rollback snapshot not found: ${normalizedSnapshotPath}`);
    }

    const snapshotRecordsPath = getRollbackRecordsPath(normalizedSnapshotPath);
    if (!pathExists(snapshotRecordsPath)) {
        throw new Error(
            `Rollback snapshot metadata is missing: ${snapshotRecordsPath}. ` +
            'This snapshot was likely created before rollback records were persisted.'
        );
    }

    const rollbackRecords = readRollbackRecords(normalizedSnapshotPath);
    assertSupportedSnapshotRollbackDestinations(normalizedTarget, rollbackRecords, initAnswersPath);
    const versionRelativePath = `${resolveBundleName()}/VERSION`;
    if (!rollbackRecords.some((record) => record.relativePath.replace(/\\/g, '/') === versionRelativePath
        && record.existed && record.pathType === 'file')) {
        throw new Error(`Rollback snapshot does not contain an authenticated ${versionRelativePath}.`);
    }
    const currentVersion = readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION'));
    const snapshotVersion = readVersionOrFallback(path.join(normalizedSnapshotPath, resolveBundleName(), 'VERSION'));
    const artifacts = getRollbackArtifactPaths(getTimestamp(), 'rollback');
    const rollbackReportPath = path.join(normalizedTarget, artifacts.report);
    if (!dryRun) bindContainedDestination(normalizedTarget, rollbackReportPath);

    let safetySnapshot: SafetySnapshot | null = null;
    if (!dryRun) {
        const safetySnapshotPath = path.join(normalizedTarget, artifacts.safetySnapshot);
        ensureContainedDirectory(normalizedTarget, path.dirname(safetySnapshotPath));
        safetySnapshot = createSafetySnapshot(
            normalizedTarget, safetySnapshotPath, rollbackRecords.map((record) => record.relativePath)
        );
        restoreSelectedSnapshot(
            normalizedTarget, normalizedSnapshotPath, rollbackRecords, safetySnapshot, initAnswersPath
        );
    }

    const result = {
        targetRoot: normalizedTarget,
        rollbackMode: 'snapshot',
        snapshotPath: toPosix(path.relative(normalizedTarget, normalizedSnapshotPath)),
        rollbackRecordsPath: toPosix(path.relative(normalizedTarget, snapshotRecordsPath)),
        rollbackRecordCount: rollbackRecords.length,
        currentVersion,
        snapshotVersion,
        rollbackVersion: snapshotVersion,
        bundleBackupVersion: 'not-used',
        updatedVersion: readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION')),
        dryRun,
        restoreStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'SUCCESS',
        bundleBackupPath: 'not-used',
        bundleBackupMetadataPath: 'not-used',
        bundleRestoreStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'FROM_SELECTED_SNAPSHOT',
        ...describeSafetySnapshot(dryRun, artifacts, safetySnapshot),
        rollbackReportPath: dryRun ? 'not-generated-in-dry-run' : artifacts.report,
        previewAffectedItems: dryRun
            ? rollbackRecords.map((record) => record.relativePath)
            : []
    };
    if (!dryRun) {
        writeContainedFile(normalizedTarget, rollbackReportPath, buildSnapshotRollbackReport(result));
    }
    return result;
}

export async function runRollbackToVersion(options: RunRollbackToVersionOptions) {
    const targetRoot = validateTargetRoot(options.targetRoot, options.bundleRoot);
    if (options.dryRun) {
        return runRollbackToVersionUnjournaled(options);
    }
    const deployedBundleRoot = path.join(targetRoot, resolveBundleName());
    const currentVersion = readVersionOrFallback(path.join(deployedBundleRoot, 'VERSION'));
    // A request for a newer version applies an upgrade. Snapshot and downgrade recovery remain available.
    if (compareVersionStrings(currentVersion, options.targetVersion) < 0) {
        assertNoActiveTasksBeforeUpdateApply(targetRoot, deployedBundleRoot);
    }
    return withLifecycleRuntimeMutationGenerationAsync(
        options.bundleRoot,
        'lifecycle-rollback-to-version',
        () => runRollbackToVersionUnjournaled(options)
    );
}

export function runSnapshotRollback(options: RunSnapshotRollbackOptions) {
    validateTargetRoot(options.targetRoot, options.bundleRoot);
    if (options.dryRun) {
        return runSnapshotRollbackUnjournaled(options);
    }
    return withLifecycleRuntimeMutationGeneration(
        options.bundleRoot,
        'lifecycle-snapshot-rollback',
        () => runSnapshotRollbackUnjournaled(options)
    );
}

export async function runRollback(options: RunRollbackOptions) {
    const normalizedTarget = validateTargetRoot(options.targetRoot, options.bundleRoot);
    return await withLifecycleOperationLockAsync(normalizedTarget, 'rollback', async () => {
        const { targetVersion = null } = options;
        if (targetVersion) {
            return await runRollbackToVersion({
                ...options,
                targetVersion
            });
        }
        return runSnapshotRollback(options);
    }, { readOnly: options.dryRun === true });
}
