import * as fs from 'node:fs';
import * as path from 'node:path';
import { bindContainedDestination } from '../../core/contained-filesystem';
import { pathExists } from '../../core/filesystem';
import { RETIRED_PUBLIC_BUNDLE_ASSETS } from '../../core/public-bundle-assets';
import {
    BUNDLE_SYNC_ITEMS,
    assertCopySourceTree,
    getSyncBackupMetadataPath,
    getUpdateSentinelPath
} from '../common';

export const INIT_STATE_ITEM = 'runtime/agent-init-state.json';
export const DEFERRED_VERSION_ITEM = 'VERSION';
const DEFERRED_LIVE_VERSION_PAYLOAD_ITEM = 'live/version.json';

export interface PlannedBundleSyncItem {
    item: string;
    sourcePath: string;
    destinationPath: string;
    sourceIsDirectory: boolean;
    isNodeRuntimeDir: boolean;
    /** The source no longer ships this item; sync removes it (backed up like any other item). */
    retire?: boolean;
}

export interface BundleSyncPlan {
    /** Items the source ships plus retired items still deployed. */
    detectedItems: string[];
    /** Items to replace or remove now; VERSION waits for the lifecycle. */
    plannedItems: PlannedBundleSyncItem[];
    /** Items a failed update restores, with whether each existed before. */
    rollbackItems: string[];
    preexistingMap: Record<string, boolean>;
}

function collectExistingSourceSyncItems(sourceRoot: string): string[] {
    return BUNDLE_SYNC_ITEMS.filter((item) => {
        try {
            fs.lstatSync(path.join(sourceRoot, item));
            return true;
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
            throw error;
        }
    });
}

// Retired assets may still ship in the npm package root, but they are never part of a deployed bundle.
export function collectRetiredSyncItems(deployedBundleRoot: string): string[] {
    return RETIRED_PUBLIC_BUNDLE_ASSETS.filter((item) => pathExists(path.join(deployedBundleRoot, item)));
}

function planRetiredBundleSyncItems(deployedBundleRoot: string, retiredItems: string[]): PlannedBundleSyncItem[] {
    return retiredItems.map((item) => ({
        item,
        sourcePath: '',
        destinationPath: path.join(deployedBundleRoot, item),
        sourceIsDirectory: false,
        isNodeRuntimeDir: false,
        retire: true
    }));
}

function planBundleSyncItems(
    sourceRoot: string,
    deployedBundleRoot: string,
    sourceSyncItems: string[]
): PlannedBundleSyncItem[] {
    return sourceSyncItems
        .filter((item) => item !== DEFERRED_VERSION_ITEM)
        .map((item) => {
            const sourcePath = path.join(sourceRoot, item);
            const destinationPath = path.join(deployedBundleRoot, item);
            const sourceIsDirectory = fs.lstatSync(sourcePath).isDirectory();

            return {
                item,
                sourcePath,
                destinationPath,
                sourceIsDirectory,
                isNodeRuntimeDir: item.toLowerCase() === 'src'
            };
        });
}

function collectRollbackSyncItems(sourceSyncItems: string[], deployedBundleRoot: string): string[] {
    const rollbackItems = [...sourceSyncItems];
    if (fs.existsSync(path.join(deployedBundleRoot, DEFERRED_LIVE_VERSION_PAYLOAD_ITEM)) &&
        !rollbackItems.includes(DEFERRED_LIVE_VERSION_PAYLOAD_ITEM)) {
        rollbackItems.push(DEFERRED_LIVE_VERSION_PAYLOAD_ITEM);
    }
    if (fs.existsSync(path.join(deployedBundleRoot, INIT_STATE_ITEM)) && !rollbackItems.includes(INIT_STATE_ITEM)) {
        rollbackItems.push(INIT_STATE_ITEM);
    }
    return rollbackItems;
}

export function planBundleSync(sourceRoot: string, deployedBundleRoot: string): BundleSyncPlan {
    const sourceItems = collectExistingSourceSyncItems(sourceRoot);
    const retiredItems = collectRetiredSyncItems(deployedBundleRoot);
    const detectedItems = [...sourceItems, ...retiredItems];
    const plannedItems = [
        ...planBundleSyncItems(sourceRoot, deployedBundleRoot, sourceItems),
        ...planRetiredBundleSyncItems(deployedBundleRoot, retiredItems)
    ];
    const rollbackItems = collectRollbackSyncItems(detectedItems, deployedBundleRoot);
    return {
        detectedItems,
        plannedItems,
        rollbackItems,
        preexistingMap: Object.fromEntries(
            rollbackItems.map((item) => [item, fs.existsSync(path.join(deployedBundleRoot, item))])
        )
    };
}

export function preflightBundleSyncPlan(
    targetRoot: string, deployedBundleRoot: string, sourceRoot: string,
    syncBackupRoot: string, plan: BundleSyncPlan
): void {
    bindContainedDestination(targetRoot, syncBackupRoot);
    bindContainedDestination(targetRoot, getSyncBackupMetadataPath(syncBackupRoot));
    bindContainedDestination(deployedBundleRoot, getUpdateSentinelPath(deployedBundleRoot));
    bindContainedDestination(deployedBundleRoot, path.join(deployedBundleRoot, 'live', 'version.json'));
    const versionSourcePath = path.join(sourceRoot, DEFERRED_VERSION_ITEM);
    bindContainedDestination(sourceRoot, versionSourcePath);
    if (fs.existsSync(versionSourcePath)) assertCopySourceTree(versionSourcePath);

    for (const planned of plan.plannedItems) {
        if (!planned.retire) assertCopySourceTree(planned.sourcePath);
        bindContainedDestination(targetRoot, planned.destinationPath);
        if (fs.existsSync(planned.destinationPath)) assertCopySourceTree(planned.destinationPath);
    }
    for (const item of plan.rollbackItems) {
        const destinationPath = path.join(deployedBundleRoot, item);
        const backupPath = path.join(syncBackupRoot, item);
        bindContainedDestination(targetRoot, destinationPath);
        bindContainedDestination(targetRoot, backupPath);
        if (fs.existsSync(destinationPath)) assertCopySourceTree(destinationPath);
        if (fs.existsSync(backupPath)) assertCopySourceTree(backupPath);
    }
}
