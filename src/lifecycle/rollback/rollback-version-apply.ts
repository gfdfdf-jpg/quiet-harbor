import * as path from 'node:path';
import {
    bindContainedDestination,
    ensureContainedDirectory,
    removeContainedPath,
    writeContainedFile
} from '../../core/contained-filesystem';
import { readTextFile } from '../../core/filesystem';
import { runInit } from '../../materialization/init';
import { runInstall } from '../../materialization/install';
import type { validateInitAnswers } from '../../schemas/init-answers';
import {
    BUNDLE_SYNC_ITEMS,
    assertCopySourceTree,
    copyPathRecursive,
    getSyncBackupMetadataPath,
    getUpdateSentinelPath,
    writeSyncBackupMetadata
} from '../common';
import type { VersionRollbackSource } from './rollback-version-source';

export interface RollbackMaterializationRunners {
    installRunner?: (options: Parameters<typeof runInstall>[0]) => unknown;
    materializationRunner?: (options: Parameters<typeof runInit>[0]) => unknown;
}

export function preflightVersionRollbackPlan(
    targetRoot: string, deployedBundleRoot: string, sourceRoot: string, bundleSyncBackupPath: string
): string[] {
    bindContainedDestination(targetRoot, bundleSyncBackupPath);
    bindContainedDestination(targetRoot, getSyncBackupMetadataPath(bundleSyncBackupPath));
    bindContainedDestination(deployedBundleRoot, getUpdateSentinelPath(deployedBundleRoot));
    bindContainedDestination(deployedBundleRoot, path.join(deployedBundleRoot, 'live', 'version.json'));

    const versionSourcePath = path.join(sourceRoot, 'VERSION');
    bindContainedDestination(sourceRoot, versionSourcePath);
    assertCopySourceTree(versionSourcePath);
    const versionDestinationPath = path.join(deployedBundleRoot, 'VERSION');
    const versionDestination = bindContainedDestination(targetRoot, versionDestinationPath);
    if (!versionDestination.missingAt) assertCopySourceTree(versionDestinationPath);

    const selected: string[] = [];
    for (const item of BUNDLE_SYNC_ITEMS) {
        if (item === 'VERSION') continue;
        const sourcePath = path.join(sourceRoot, item);
        if (bindContainedDestination(sourceRoot, sourcePath).missingAt) continue;
        assertCopySourceTree(sourcePath);
        const destinationPath = path.join(deployedBundleRoot, item);
        const destination = bindContainedDestination(targetRoot, destinationPath);
        if (!destination.missingAt) assertCopySourceTree(destinationPath);
        const backupPath = path.join(bundleSyncBackupPath, item);
        const backup = bindContainedDestination(targetRoot, backupPath);
        if (!backup.missingAt) assertCopySourceTree(backupPath);
        selected.push(item);
    }
    return selected;
}

/** Replaces every selected bundle item except VERSION, which is published after the lifecycle completes. */
export function syncRollbackBundleItems(
    targetRoot: string, deployedBundleRoot: string, bundleSyncBackupPath: string,
    source: VersionRollbackSource, selectedItems: readonly string[], targetVersion: string
): void {
    const syncPreexistingMap: Record<string, boolean> = {};
    for (const item of selectedItems) {
        const sourceItemPath = path.join(source.root, item);
        const destinationPath = path.join(deployedBundleRoot, item);
        const destinationExists = !bindContainedDestination(targetRoot, destinationPath).missingAt;
        syncPreexistingMap[item] = destinationExists;

        assertCopySourceTree(sourceItemPath);
        if (destinationExists) {
            const backupPath = path.join(bundleSyncBackupPath, item);
            ensureContainedDirectory(targetRoot, path.dirname(backupPath));
            copyPathRecursive(destinationPath, backupPath, targetRoot);
        }

        assertCopySourceTree(sourceItemPath);
        removeContainedPath(targetRoot, destinationPath, true);
        ensureContainedDirectory(targetRoot, path.dirname(destinationPath));
        copyPathRecursive(sourceItemPath, destinationPath, targetRoot);
    }

    if (Object.keys(syncPreexistingMap).length > 0) {
        writeSyncBackupMetadata(bundleSyncBackupPath, {
            createdAt: new Date().toISOString(),
            sourceType: source.type,
            sourceReference: source.reference,
            rollbackToVersion: targetVersion,
            preexistingMap: syncPreexistingMap
        });
    }
}

export function rematerializeWorkspace(
    targetRoot: string, bundleRoot: string, initAnswersPath: string,
    answers: ReturnType<typeof validateInitAnswers>, runners: RollbackMaterializationRunners
): void {
    const installOptions = {
        targetRoot,
        bundleRoot,
        dryRun: false,
        assistantLanguage: answers.AssistantLanguage,
        assistantBrevity: answers.AssistantBrevity,
        sourceOfTruth: answers.SourceOfTruth,
        initAnswersPath
    };
    if (runners.installRunner) {
        runners.installRunner(installOptions);
    } else {
        runInstall({ ...installOptions, runInit: false });
    }

    const initOptions = {
        targetRoot,
        bundleRoot,
        assistantLanguage: answers.AssistantLanguage,
        assistantBrevity: answers.AssistantBrevity,
        sourceOfTruth: answers.SourceOfTruth,
        enforceNoAutoCommit: answers.EnforceNoAutoCommit,
        claudeOrchestratorFullAccess: answers.ClaudeOrchestratorFullAccess,
        tokenEconomyEnabled: answers.TokenEconomyEnabled,
        providerMinimalism: answers.ProviderMinimalism,
        activeAgentFilesSeed: answers.ActiveAgentFiles ? answers.ActiveAgentFiles.join(', ') : null,
        preserveLegacyReviewExecutionPolicyOmission: true
    };
    if (runners.materializationRunner) {
        runners.materializationRunner(initOptions);
    } else {
        runInit({ ...initOptions, dryRun: false });
    }
}

function syncRestoredLiveVersion(bundleRoot: string, version: string): void {
    const liveVersionPath = path.join(bundleRoot, 'live', 'version.json');
    if (bindContainedDestination(bundleRoot, liveVersionPath).missingAt) return;
    const parsed = JSON.parse(readTextFile(liveVersionPath)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Restored live/version.json is invalid: ${liveVersionPath}`);
    }
    parsed.Version = version;
    parsed.UpdatedAt = new Date().toISOString();
    writeContainedFile(bundleRoot, liveVersionPath, JSON.stringify(parsed, null, 2) + '\n');
}

export function publishRollbackVersion(
    targetRoot: string, deployedBundleRoot: string, source: Pick<VersionRollbackSource, 'root' | 'version'>
): void {
    const versionSourcePath = path.join(source.root, 'VERSION');
    const versionDestPath = path.join(deployedBundleRoot, 'VERSION');
    assertCopySourceTree(versionSourcePath);
    removeContainedPath(targetRoot, versionDestPath);
    copyPathRecursive(versionSourcePath, versionDestPath, targetRoot);
    syncRestoredLiveVersion(deployedBundleRoot, source.version);
}
