import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { keepOriginalQueueFormatting, parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import { readTaskQueueStatusToken } from '../../core/task-queue/active-task-state';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import {
    withTaskQueueStatusSyncLock
} from '../../cli/commands/gate-flows/task/task-queue-sync';
import { ensureContainedDirectoryPath } from './full-suite-repair-capture';
import {
    assertSingleLinkIdentity,
    resolveInputPathInsideRepo,
    sameFileIdentity,
    sameFileSnapshot,
    validatePhysicalRepoContainment
} from './full-suite-repair-manifest';

interface OptionalControlPlaneFileSnapshot {
    path: string;
    existed: boolean;
    content: Buffer | null;
    mode: number | null;
}

function snapshotOptionalControlPlaneFile(
    repoRoot: string,
    filePath: string,
    label: string
): OptionalControlPlaneFileSnapshot {
    const resolvedPath = resolveInputPathInsideRepo(repoRoot, filePath, label);
    const containmentViolations = validatePhysicalRepoContainment(repoRoot, resolvedPath, label);
    if (containmentViolations.length > 0) {
        throw new Error(containmentViolations.join(' '));
    }
    if (!fs.existsSync(resolvedPath)) {
        return {
            path: resolvedPath,
            existed: false,
            content: null,
            mode: null
        };
    }
    const identityBeforeRead = lstatFileIdentitySync(resolvedPath);
    assertSingleLinkIdentity(identityBeforeRead, label);
    const content = fs.readFileSync(resolvedPath);
    const identityAfterRead = lstatFileIdentitySync(resolvedPath);
    assertSingleLinkIdentity(identityAfterRead, label);
    if (!sameFileSnapshot(identityBeforeRead, identityAfterRead)) {
        throw new Error(`${label} changed while taking the transaction snapshot.`);
    }
    return {
        path: resolvedPath,
        existed: true,
        content,
        mode: identityAfterRead.mode & 0o777
    };
}

function restoreOptionalControlPlaneFile(
    repoRoot: string,
    snapshot: OptionalControlPlaneFileSnapshot,
    label: string
): string[] {
    const containmentViolations = validatePhysicalRepoContainment(repoRoot, snapshot.path, label);
    if (containmentViolations.length > 0) {
        return containmentViolations;
    }
    try {
        if (!snapshot.existed) {
            if (!fs.existsSync(snapshot.path)) {
                return [];
            }
            const identity = lstatFileIdentitySync(snapshot.path);
            assertSingleLinkIdentity(identity, label);
            fs.unlinkSync(snapshot.path);
            return [];
        }
        if (!snapshot.content) {
            return [`${label} snapshot content is missing.`];
        }
        if (path.basename(snapshot.path) === TASK_QUEUE_FILENAME) {
            writeTaskQueueFile(snapshot.path, snapshot.content);
            return [];
        }
        ensureContainedDirectoryPath(repoRoot, path.dirname(snapshot.path), `${label} parent`);
        if (fs.existsSync(snapshot.path)) {
            const currentIdentity = lstatFileIdentitySync(snapshot.path);
            assertSingleLinkIdentity(currentIdentity, label);
        }
        const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        const descriptor = fs.openSync(
            snapshot.path,
            fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY | noFollowFlag,
            0o600
        );
        try {
            const openedIdentity = fs.fstatSync(descriptor);
            assertSingleLinkIdentity(openedIdentity, label);
            fs.writeFileSync(descriptor, snapshot.content);
            if (snapshot.mode !== null) {
                fs.fchmodSync(descriptor, snapshot.mode);
            }
            fs.fsyncSync(descriptor);
            const pathIdentity = lstatFileIdentitySync(snapshot.path);
            if (!sameFileIdentity(openedIdentity, pathIdentity)) {
                throw new Error(`${label} identity changed while restoring the transaction snapshot.`);
            }
        } finally {
            fs.closeSync(descriptor);
        }
        const restoredContent = fs.readFileSync(snapshot.path);
        return restoredContent.equals(snapshot.content)
            ? []
            : [`${label} content does not match its transaction snapshot after rollback.`];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`${label} rollback failed: ${message}`];
    }
}

export function readTaskStatusFromControlPlaneSnapshot(
    snapshot: OptionalControlPlaneFileSnapshot,
    taskId: string
): string | null {
    if (!snapshot.existed || !snapshot.content) {
        return null;
    }
    const row = parseCanonicalActiveTaskQueue(snapshot.content.toString('utf8'))
        .rows
        .find((candidate) => candidate.taskId === taskId);
    return row ? readTaskQueueStatusToken(row.status) : null;
}

/** The handoff changes only the parent row, so a rollback keeps what other tasks changed in the meantime. */
function restoreParentQueueRow(snapshot: OptionalControlPlaneFileSnapshot, taskId: string): string[] {
    const original = String(snapshot.content);
    const current = fs.readFileSync(snapshot.path, 'utf8');
    const findParent = (content: string) => parseCanonicalActiveTaskQueue(content).rows.find((row) => row.taskId === taskId);
    const originalRow = findParent(original);
    const currentRow = findParent(current);
    if (!originalRow || !currentRow) {
        return [`TASK.md transaction rollback failed: row ${taskId} is missing; the current queue is preserved.`];
    }
    const lines = current.split(/\r?\n/);
    lines[currentRow.lineIndex] = originalRow.rawLine;
    const restored = lines.join(current.includes('\r\n') ? '\r\n' : '\n');
    writeTaskQueueFile(snapshot.path, keepOriginalQueueFormatting(restored, original));
    return [];
}

function restoreTaskQueueTransactionSnapshot(
    repoRoot: string,
    snapshot: OptionalControlPlaneFileSnapshot,
    taskId: string
): string[] {
    try {
        return withTaskQueueStatusSyncLock<string[]>(
            snapshot.path,
            (message) => [`TASK.md transaction rollback failed: ${message}`],
            () => snapshot.content && fs.existsSync(snapshot.path)
                ? restoreParentQueueRow(snapshot, taskId)
                : restoreOptionalControlPlaneFile(repoRoot, snapshot, 'TASK.md transaction snapshot')
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`TASK.md transaction rollback failed: ${message}`];
    }
}

/** The queue, latch, materialization artifact and kept WIP manifest as they were before the repair transaction. */
export interface RepairControlPlaneSnapshots {
    taskQueue: OptionalControlPlaneFileSnapshot;
    splitRequired: OptionalControlPlaneFileSnapshot;
    materializationArtifact: OptionalControlPlaneFileSnapshot;
    /** Only a repeated handoff has one: it relinks the manifest of the copy that already holds the parent WIP. */
    keptWipManifest: OptionalControlPlaneFileSnapshot | null;
}

export function snapshotRepairControlPlane(paths: {
    repoRoot: string;
    taskPath: string;
    splitRequiredArtifactPath: string;
    materializationArtifactPath: string;
    keptWipManifestPath: string | null;
}): RepairControlPlaneSnapshots {
    return {
        taskQueue: snapshotOptionalControlPlaneFile(paths.repoRoot, paths.taskPath, 'TASK.md transaction snapshot'),
        splitRequired: snapshotOptionalControlPlaneFile(
            paths.repoRoot,
            paths.splitRequiredArtifactPath,
            'split-required transaction snapshot'
        ),
        materializationArtifact: snapshotOptionalControlPlaneFile(
            paths.repoRoot,
            paths.materializationArtifactPath,
            'repair materialization artifact transaction snapshot'
        ),
        keptWipManifest: paths.keptWipManifestPath
            ? snapshotOptionalControlPlaneFile(paths.repoRoot, paths.keptWipManifestPath, 'kept WIP manifest transaction snapshot')
            : null
    };
}

export function restoreRepairControlPlane(
    repoRoot: string, snapshots: RepairControlPlaneSnapshots, taskId: string, restoreQueue: boolean
): string[] {
    return [
        ...(snapshots.keptWipManifest
            ? restoreOptionalControlPlaneFile(repoRoot, snapshots.keptWipManifest, 'kept WIP manifest transaction snapshot')
            : []),
        ...(restoreQueue ? restoreTaskQueueTransactionSnapshot(repoRoot, snapshots.taskQueue, taskId) : []),
        ...restoreOptionalControlPlaneFile(repoRoot, snapshots.splitRequired, 'split-required transaction snapshot'),
        ...restoreOptionalControlPlaneFile(
            repoRoot,
            snapshots.materializationArtifact,
            'repair materialization artifact transaction snapshot'
        )
    ];
}
