import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveBundleName } from '../../core/constants';
import { pathExists } from '../../core/filesystem';
import { ensureWithinRoot } from '../common';

export function getRollbackSnapshotsRoot(targetRoot: string): string {
    return path.join(targetRoot, resolveBundleName(), 'runtime', 'update-rollbacks');
}

export function listRollbackSnapshotPaths(targetRoot: string): string[] {
    const snapshotsRoot = getRollbackSnapshotsRoot(targetRoot);
    if (!pathExists(snapshotsRoot)) {
        return [];
    }

    return fs.readdirSync(snapshotsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && /^update-\d{8}-\d{6}(?:-\d{3})?$/i.test(entry.name))
        .map((entry) => path.join(snapshotsRoot, entry.name))
        .sort((left, right) => right.localeCompare(left));
}

export function resolveRollbackSnapshotPath(targetRoot: string, snapshotPath?: string | null): string {
    const normalizedTarget = path.resolve(targetRoot);
    if (snapshotPath) {
        const resolved = path.isAbsolute(snapshotPath)
            ? snapshotPath
            : path.resolve(normalizedTarget, snapshotPath);
        return ensureWithinRoot(normalizedTarget, resolved, 'Rollback snapshot path');
    }

    const candidates = listRollbackSnapshotPaths(targetRoot);
    if (candidates.length === 0) {
        throw new Error(`Rollback snapshots were not found under '${getRollbackSnapshotsRoot(targetRoot)}'.`);
    }

    return candidates[0];
}
