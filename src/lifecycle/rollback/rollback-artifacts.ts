import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { getRollbackRecordsPath } from '../common';
import type { SnapshotRollbackResult, VersionRollbackResult } from './rollback';
import type { SafetySnapshot } from './rollback-safety-snapshot';

/** Target-relative paths of the report and safety snapshot of one rollback. */
export interface RollbackArtifactPaths {
    report: string;
    safetySnapshot: string;
    safetySnapshotRecords: string;
}

export function getRollbackArtifactPaths(timestamp: string, reportName: string): RollbackArtifactPaths {
    const runtimePath = `${resolveBundleName()}/runtime`;
    const safetySnapshot = `${runtimePath}/update-rollbacks/rollback-${timestamp}`;
    return {
        report: `${runtimePath}/update-reports/${reportName}-${timestamp}.md`,
        safetySnapshot,
        safetySnapshotRecords: `${safetySnapshot}/${path.basename(getRollbackRecordsPath(safetySnapshot))}`
    };
}

/** The result fields that tell the operator which safety snapshot a successful rollback or its preview left. */
export function describeSafetySnapshot(
    dryRun: boolean, artifacts: RollbackArtifactPaths, safetySnapshot: SafetySnapshot | null
) {
    return {
        safetySnapshotPath: dryRun ? 'not-created-in-dry-run' : artifacts.safetySnapshot,
        safetySnapshotRecordsPath: dryRun ? 'not-created-in-dry-run' : artifacts.safetySnapshotRecords,
        safetySnapshotCreated: safetySnapshot !== null,
        safetySnapshotRecordCount: safetySnapshot?.recordCount ?? 0,
        safetyRollbackStatus: dryRun ? 'SKIPPED_DRY_RUN' : 'NOT_TRIGGERED'
    };
}

export function buildVersionRollbackReport(result: VersionRollbackResult): string {
    return [
        '# Rollback-to-Version Report',
        '',
        `GeneratedAt: ${new Date().toISOString()}`,
        `TargetRoot: ${result.targetRoot}`,
        `RollbackMode: ${result.rollbackMode}`,
        `RequestedVersion: ${result.targetVersion}`,
        `SourceType: ${result.sourceType}`,
        `SourceReference: ${result.sourceReference}`,
        `SourceVersion: ${result.sourceVersion}`,
        `SafetySnapshotPath: ${result.safetySnapshotPath}`,
        `SafetySnapshotRecordsPath: ${result.safetySnapshotRecordsPath}`,
        `SafetySnapshotRecordCount: ${result.safetySnapshotRecordCount}`,
        `BundleSyncBackupPath: ${result.bundleSyncBackupPath}`,
        `RestoreStatus: ${result.restoreStatus}`,
        `SyncStatus: ${result.syncStatus}`,
        `InstallStatus: ${result.installStatus}`,
        `MaterializationStatus: ${result.materializationStatus}`,
        `SafetyRollbackStatus: ${result.safetyRollbackStatus}`,
        '',
        '## Version',
        `CurrentVersionBeforeRollback: ${result.currentVersion}`,
        `RollbackVersion: ${result.rollbackVersion}`,
        `UpdatedVersion: ${result.updatedVersion}`
    ].join('\r\n');
}

export function buildSnapshotRollbackReport(result: SnapshotRollbackResult): string {
    return [
        '# Rollback Report',
        '',
        `GeneratedAt: ${new Date().toISOString()}`,
        `TargetRoot: ${result.targetRoot}`,
        `RollbackMode: ${result.rollbackMode}`,
        `RollbackSnapshotPath: ${result.snapshotPath}`,
        `RollbackSnapshotRecordCount: ${result.rollbackRecordCount}`,
        `BundleBackupPath: ${result.bundleBackupPath}`,
        `BundleBackupMetadataPath: ${result.bundleBackupMetadataPath}`,
        `SafetySnapshotPath: ${result.safetySnapshotPath}`,
        `SafetySnapshotRecordsPath: ${result.safetySnapshotRecordsPath}`,
        `SafetySnapshotRecordCount: ${result.safetySnapshotRecordCount}`,
        `RestoreStatus: ${result.restoreStatus}`,
        `BundleRestoreStatus: ${result.bundleRestoreStatus}`,
        `SafetyRollbackStatus: ${result.safetyRollbackStatus}`,
        '',
        '## Version',
        `CurrentVersionBeforeRollback: ${result.currentVersion}`,
        `SnapshotVersion: ${result.snapshotVersion}`,
        `RollbackVersion: ${result.rollbackVersion}`,
        `UpdatedVersion: ${result.updatedVersion}`
    ].join('\r\n');
}
