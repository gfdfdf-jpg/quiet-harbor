import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import {
    assertRepoTargetBound,
    openRepoParentDescriptorTarget,
    removeEmptyDirectoryIfPresent
} from './split-required-wip-restore-parent-binding';
import type { RepoParentDescriptorTarget, RepoParentSnapshot } from './split-required-wip-restore-parent-binding';

const REMOVAL_HASH_IO_CHUNK_BYTES = 64 * 1024;

function sameFileAcrossQuarantineRename(left: fs.Stats, right: fs.Stats): boolean {
    return sameFileIdentity(left, right)
        && left.size === right.size
        && left.mtimeMs === right.mtimeMs
        && left.mode === right.mode
        && left.nlink === right.nlink
        && left.uid === right.uid
        && left.gid === right.gid
        && left.birthtimeMs === right.birthtimeMs;
}

function readRemovalContentHash(descriptor: number, identity: fs.Stats): string {
    if (!Number.isSafeInteger(identity.size) || identity.size < 0
        || !sameFileSnapshot(identity, fs.fstatSync(descriptor))) {
        throw new Error('restore target changed before capturing removal bytes');
    }
    const hash = createHash('sha256');
    const chunk = Buffer.alloc(Math.min(identity.size, REMOVAL_HASH_IO_CHUNK_BYTES));
    let offset = 0;
    while (offset < identity.size) {
        const bytesRead = fs.readSync(
            descriptor, chunk, 0, Math.min(chunk.length, identity.size - offset), offset
        );
        if (bytesRead <= 0) {
            throw new Error('restore target ended while capturing removal bytes');
        }
        hash.update(chunk.subarray(0, bytesRead));
        offset += bytesRead;
    }
    if (!sameFileSnapshot(identity, fs.fstatSync(descriptor))) {
        throw new Error('restore target changed while capturing removal bytes');
    }
    return hash.digest('hex');
}

function unlinkThroughQuarantine(
    targetPath: string,
    expectedIdentity: fs.Stats,
    targetDescriptor: number,
    requireSnapshot: boolean
): boolean {
    const expectedContentHash = requireSnapshot
        ? readRemovalContentHash(targetDescriptor, expectedIdentity)
        : null;
    const quarantineDirectory = fs.mkdtempSync(
        path.join(path.dirname(targetPath), '.garda-restore-remove-')
    );
    fs.chmodSync(quarantineDirectory, 0o700);
    const quarantineTargetPath = path.join(
        quarantineDirectory,
        path.basename(targetPath)
    );
    let preserveQuarantine = false;
    try {
        if (requireSnapshot && !sameFileSnapshot(expectedIdentity, fs.fstatSync(targetDescriptor))) {
            return false;
        }
        fs.renameSync(targetPath, quarantineTargetPath);
        preserveQuarantine = true;
        const renamedIdentity = fs.fstatSync(targetDescriptor);
        const quarantinedTarget = lstatFileIdentitySync(quarantineTargetPath);
        // POSIX rename changes ctime. Authenticate that transition through the
        // retained descriptor, unchanged metadata and identical file bytes.
        if (quarantinedTarget.isSymbolicLink()
            || !quarantinedTarget.isFile()
            || !(requireSnapshot
                ? sameFileAcrossQuarantineRename(renamedIdentity, expectedIdentity)
                    && sameFileSnapshot(quarantinedTarget, renamedIdentity)
                    && readRemovalContentHash(targetDescriptor, renamedIdentity) === expectedContentHash
                    && sameFileSnapshot(lstatFileIdentitySync(quarantineTargetPath), renamedIdentity)
                : sameFileIdentity(quarantinedTarget, expectedIdentity))) {
            preserveQuarantine = true;
            const recoveryPath = fs.realpathSync.native(quarantineTargetPath);
            throw new Error(
                `restore target identity changed during removal; replacement preserved at ${recoveryPath}`
            );
        }
        fs.unlinkSync(quarantineTargetPath);
        preserveQuarantine = false;
    } catch (error: unknown) {
        if (preserveQuarantine) {
            const message = error instanceof Error ? error.message : String(error);
            let recoverySuffix = '; removal quarantine was preserved';
            try {
                const recoveryDirectory = fs.realpathSync.native(quarantineDirectory);
                recoverySuffix = `; removal quarantine preserved at ${path.join(
                    recoveryDirectory, path.basename(quarantineTargetPath)
                )}`;
            } catch {
                // Resolving a diagnostic path must not mask the removal failure.
            }
            throw new Error(`${message}${recoverySuffix}`, { cause: error });
        }
        throw error;
    } finally {
        if (!preserveQuarantine) {
            removeEmptyDirectoryIfPresent(quarantineDirectory);
        }
    }
    return true;
}

export function unlinkTargetBoundToOpenedParent(
    parentTarget: RepoParentDescriptorTarget,
    expectedIdentity: fs.Stats,
    targetDescriptor: number,
    requireSnapshot: boolean
): boolean {
    const openedTarget = fs.fstatSync(targetDescriptor);
    if (!openedTarget.isFile()
        || !(requireSnapshot
            ? sameFileSnapshot(openedTarget, expectedIdentity)
            : sameFileIdentity(openedTarget, expectedIdentity))) {
        return false;
    }
    let boundTarget: fs.Stats;
    try {
        boundTarget = lstatFileIdentitySync(parentTarget.targetPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return false;
        }
        throw error;
    }
    if (boundTarget.isSymbolicLink()
        || !boundTarget.isFile()
        || !(requireSnapshot
            ? sameFileSnapshot(boundTarget, expectedIdentity)
            : sameFileIdentity(boundTarget, expectedIdentity))) {
        return false;
    }
    if (process.platform === 'win32') {
        // The open target and parent handles prevent final-component replacement on Windows.
        fs.unlinkSync(parentTarget.targetPath);
        return true;
    }
    return unlinkThroughQuarantine(parentTarget.targetPath, expectedIdentity, targetDescriptor, requireSnapshot);
}

export function unlinkRepoTargetBoundToDescriptor(
    snapshot: RepoParentSnapshot,
    relativePath: string,
    expectedIdentity: fs.Stats,
    targetDescriptor: number,
    requireSnapshot: boolean
): boolean {
    const openedTarget = fs.fstatSync(targetDescriptor);
    if (!openedTarget.isFile()
        || !(requireSnapshot
            ? sameFileSnapshot(openedTarget, expectedIdentity)
            : sameFileIdentity(openedTarget, expectedIdentity))) {
        return false;
    }
    assertRepoTargetBound(snapshot, relativePath, openedTarget);
    const parentTarget = openRepoParentDescriptorTarget(snapshot, relativePath);
    try {
        return unlinkTargetBoundToOpenedParent(
            parentTarget,
            expectedIdentity,
            targetDescriptor,
            requireSnapshot
        );
    } finally {
        fs.closeSync(parentTarget.descriptor);
    }
}
