import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    getRollbackSnapshotsRoot,
    listRollbackSnapshotPaths
} from '../../lifecycle/rollback';

export interface RollbackHealthEvidence {
    passed: boolean;
    snapshots_root: string;
    snapshot_count: number;
    snapshots: RollbackSnapshotInfo[];
    violations: string[];
}

export interface RollbackSnapshotInfo {
    path: string;
    name: string;
    has_records: boolean;
    records_valid: boolean;
    records_error: string | null;
}

export function checkRollbackHealth(targetRoot: string): RollbackHealthEvidence {
    const snapshotsRoot = getRollbackSnapshotsRoot(targetRoot);
    const violations: string[] = [];
    const snapshots: RollbackSnapshotInfo[] = [];

    const snapshotPaths = listRollbackSnapshotPaths(targetRoot);

    for (const snapshotPath of snapshotPaths) {
        const name = path.basename(snapshotPath);
        const recordsPath = path.join(snapshotPath, 'rollback-records.json');
        const hasRecords = fs.existsSync(recordsPath);
        let recordsValid = false;
        let recordsError: string | null = null;

        if (hasRecords) {
            try {
                const parsed = JSON.parse(fs.readFileSync(recordsPath, 'utf8'));
                if (Array.isArray(parsed) && parsed.every(function (r: unknown) {
                    return typeof r === 'object' && r !== null &&
                        typeof (r as Record<string, unknown>).relativePath === 'string';
                })) {
                    recordsValid = true;
                } else {
                    recordsError = 'Invalid rollback-records.json structure';
                    violations.push('Snapshot ' + name + ': ' + recordsError);
                }
            } catch (err: unknown) {
                recordsError = getErrorMessage(err);
                violations.push('Snapshot ' + name + ': corrupt rollback-records.json — ' + recordsError);
            }
        } else {
            violations.push('Snapshot ' + name + ': missing rollback-records.json');
        }

        snapshots.push({
            path: snapshotPath.replace(/\\/g, '/'),
            name,
            has_records: hasRecords,
            records_valid: recordsValid,
            records_error: recordsError
        });
    }

    return {
        passed: violations.length === 0,
        snapshots_root: snapshotsRoot.replace(/\\/g, '/'),
        snapshot_count: snapshots.length,
        snapshots,
        violations
    };
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
