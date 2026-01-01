import {
    createRollbackSnapshot,
    readRollbackRecords,
    restoreRollbackSnapshot,
    writeRollbackRecords
} from '../common';
import { assertSupportedSnapshotRollbackDestinations } from './rollback-destination-scope';
import { verifyRestoredRollbackSnapshot } from './rollback-snapshot-integrity';

/** The state captured before a rollback writes anything, used to undo that rollback when it fails. */
export interface SafetySnapshot {
    path: string;
    recordCount: number;
    capturedSelection: string;
}

export function createSafetySnapshot(
    targetRoot: string, snapshotPath: string, relativePaths: readonly string[]
): SafetySnapshot {
    const records = createRollbackSnapshot(targetRoot, snapshotPath, relativePaths);
    writeRollbackRecords(snapshotPath, records);
    return { path: snapshotPath, recordCount: records.length, capturedSelection: JSON.stringify(records) };
}

export function restoreSafetySnapshot(
    targetRoot: string, snapshot: SafetySnapshot, initAnswersPath: string | undefined
): void {
    const records = readRollbackRecords(snapshot.path);
    assertSupportedSnapshotRollbackDestinations(targetRoot, records, initAnswersPath);
    if (JSON.stringify(records) !== snapshot.capturedSelection) {
        throw new Error('Safety rollback record selection changed before restore.');
    }
    restoreRollbackSnapshot(targetRoot, snapshot.path, records);
    verifyRestoredRollbackSnapshot(targetRoot, snapshot.path, records);
}
