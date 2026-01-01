import * as fs from 'node:fs';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import {
    unlinkRepoTargetBoundToDescriptor,
    unlinkTargetBoundToOpenedParent
} from './split-required-wip-restore-bound-removal';
import {
    compensateDescriptorMutation,
    readDescriptorBuffer,
    replaceDescriptorBytes,
    writeDescriptorBuffer
} from './split-required-wip-restore-descriptor-io';
import {
    assertRepoParentSnapshot,
    assertRepoTargetBound,
    captureRepoParentSnapshot,
    NO_FOLLOW_FLAG,
    openRepoParentDescriptorTarget
} from './split-required-wip-restore-parent-binding';
import type { RepoParentDescriptorTarget, RepoParentSnapshot } from './split-required-wip-restore-parent-binding';

export interface AuthenticatedRepoFileRemovalHandle {
    identity: fs.Stats;
    remove(): void;
    close(): void;
}

function createRemovalHandle(
    parentTarget: RepoParentDescriptorTarget,
    descriptor: number,
    identity: fs.Stats,
    relativePath: string
): AuthenticatedRepoFileRemovalHandle {
    let closed = false;
    return {
        identity,
        remove(): void {
            if (closed) {
                throw new Error(`restore removal handle is already closed: ${relativePath}`);
            }
            const removed = unlinkTargetBoundToOpenedParent(
                parentTarget,
                identity,
                descriptor,
                false
            );
            if (!removed) {
                let targetStillExists = true;
                try {
                    lstatFileIdentitySync(parentTarget.targetPath);
                } catch (error: unknown) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                        targetStillExists = false;
                    } else {
                        throw error;
                    }
                }
                if (targetStillExists) {
                    throw new Error(
                        `restore target identity changed before retained removal: ${relativePath}`
                    );
                }
            }
        },
        close(): void {
            if (closed) {
                return;
            }
            let closeError: unknown = null;
            try {
                fs.closeSync(descriptor);
            } catch (error: unknown) {
                closeError = error;
            }
            try {
                fs.closeSync(parentTarget.descriptor);
            } catch (error: unknown) {
                closeError ??= error;
            }
            closed = true;
            if (closeError !== null) {
                throw closeError;
            }
        }
    };
}

/** Empties and unlinks a file whose exclusive creation failed. Returns the failure that left its bytes in place. */
function discardExclusiveWrite(
    parentTarget: RepoParentDescriptorTarget,
    descriptor: number,
    openedIdentity: fs.Stats,
    mutationAttempted: boolean,
    mode: number,
    relativePath: string
): unknown {
    if (mutationAttempted) {
        try {
            compensateDescriptorMutation(
                descriptor,
                openedIdentity,
                Buffer.alloc(0),
                mode,
                relativePath
            );
        } catch (compensationError: unknown) {
            return compensationError;
        }
    }
    try {
        unlinkTargetBoundToOpenedParent(
            parentTarget,
            openedIdentity,
            descriptor,
            false
        );
    } catch {
        // Preserve the original restore failure.
    }
    return null;
}

function compensationFailure(error: unknown, compensationError: unknown): Error {
    const originalMessage = error instanceof Error ? error.message : String(error);
    const compensationMessage = compensationError instanceof Error
        ? compensationError.message
        : String(compensationError);
    return new Error(
        `${originalMessage}; restore descriptor compensation also failed: ${compensationMessage}`
    );
}

export function writeExclusiveRepoFileWithRemovalHandle(
    repoRoot: string,
    relativePath: string,
    content: Buffer,
    mode = 0o600
): AuthenticatedRepoFileRemovalHandle {
    const parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, true);
    assertRepoParentSnapshot(parentSnapshot, relativePath);
    const parentTarget = openRepoParentDescriptorTarget(parentSnapshot, relativePath);
    let descriptor: number | null = null;
    let openedIdentity: fs.Stats | null = null;
    let mutationAttempted = false;
    let descriptorsRetained = false;
    try {
        descriptor = fs.openSync(
            parentTarget.targetPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW_FLAG,
            mode
        );
        openedIdentity = fs.fstatSync(descriptor);
        if (!openedIdentity.isFile()) {
            throw new Error(`restore target must be a regular file: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, openedIdentity);
        mutationAttempted = true;
        writeDescriptorBuffer(descriptor, content);
        fs.fsyncSync(descriptor);
        const writtenIdentity = fs.fstatSync(descriptor);
        if (!writtenIdentity.isFile()
            || !sameFileIdentity(openedIdentity, writtenIdentity)
            || writtenIdentity.size !== content.length) {
            throw new Error(`restore target changed while writing: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, writtenIdentity);
        descriptorsRetained = true;
        return createRemovalHandle(parentTarget, descriptor, writtenIdentity, relativePath);
    } catch (error: unknown) {
        let compensationError: unknown = null;
        if (descriptor !== null) {
            if (openedIdentity) {
                compensationError = discardExclusiveWrite(
                    parentTarget, descriptor, openedIdentity, mutationAttempted, mode, relativePath
                );
            }
            fs.closeSync(descriptor);
            descriptor = null;
        }
        if (compensationError) {
            throw compensationFailure(error, compensationError);
        }
        throw error;
    } finally {
        if (descriptor !== null && !descriptorsRetained) {
            fs.closeSync(descriptor);
        }
        if (!descriptorsRetained) {
            fs.closeSync(parentTarget.descriptor);
        }
    }
}

export function writeExclusiveRepoFile(
    repoRoot: string,
    relativePath: string,
    content: Buffer,
    mode = 0o600
): fs.Stats {
    const handle = writeExclusiveRepoFileWithRemovalHandle(repoRoot, relativePath, content, mode);
    try {
        return handle.identity;
    } finally {
        handle.close();
    }
}

export function removeRepoFileIfIdentityMatches(
    repoRoot: string,
    relativePath: string,
    identity: fs.Stats,
    requireSnapshot = true
): void {
    let parentSnapshot: RepoParentSnapshot;
    try {
        parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, false);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return;
        }
        throw error;
    }
    let descriptor: number;
    try {
        descriptor = fs.openSync(parentSnapshot.targetPath, fs.constants.O_RDONLY | NO_FOLLOW_FLAG);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            assertRepoParentSnapshot(parentSnapshot, relativePath);
            return;
        }
        throw error;
    }
    try {
        unlinkRepoTargetBoundToDescriptor(
            parentSnapshot,
            relativePath,
            identity,
            descriptor,
            requireSnapshot
        );
    } finally {
        fs.closeSync(descriptor);
    }
}

type RepoFileMutationListener = (
    identity: fs.Stats,
    removalHandle?: AuthenticatedRepoFileRemovalHandle
) => void;

/** The state a restore target must still have. A null identity means that no file may exist yet. */
interface ExpectedRepoFile {
    identity: fs.Stats | null;
    requireSnapshot: boolean;
    content?: Buffer | null;
    mode?: number | null;
}

function createMissingRepoFile(
    repoRoot: string,
    relativePath: string,
    content: Buffer,
    mode: number,
    onMutated: RepoFileMutationListener
): fs.Stats {
    const removalHandle = writeExclusiveRepoFileWithRemovalHandle(
        repoRoot,
        relativePath,
        content,
        mode
    );
    try {
        onMutated(removalHandle.identity, removalHandle);
        return removalHandle.identity;
    } catch (error: unknown) {
        try {
            removalHandle.remove();
        } finally {
            removalHandle.close();
        }
        throw error;
    }
}

export function writeRepoFileReplacingRegular(
    repoRoot: string,
    relativePath: string,
    content: Buffer,
    mode: number,
    expected: ExpectedRepoFile,
    onMutated: RepoFileMutationListener,
    onCompensated: () => void = () => undefined
): fs.Stats {
    const parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, true);
    let identityBeforeOpen: fs.Stats;
    try {
        identityBeforeOpen = lstatFileIdentitySync(parentSnapshot.targetPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
        if (expected.identity !== null) {
            throw new Error(`restore target disappeared before replacement: ${relativePath}`);
        }
        return createMissingRepoFile(repoRoot, relativePath, content, mode, onMutated);
    }
    if (identityBeforeOpen.isSymbolicLink() || !identityBeforeOpen.isFile()) {
        throw new Error(`restore target must remain a regular file: ${relativePath}`);
    }
    if (expected.identity === null
        || !(expected.requireSnapshot
            ? sameFileSnapshot(identityBeforeOpen, expected.identity)
            : sameFileIdentity(identityBeforeOpen, expected.identity))) {
        throw new Error(`restore target identity changed before replacement: ${relativePath}`);
    }
    assertRepoParentSnapshot(parentSnapshot, relativePath);
    let descriptor: number | null = null;
    let openedIdentity: fs.Stats | null = null;
    let rollbackContent: Buffer | null = null;
    let mutationAttempted = false;
    try {
        descriptor = fs.openSync(parentSnapshot.targetPath, fs.constants.O_RDWR | NO_FOLLOW_FLAG);
        openedIdentity = fs.fstatSync(descriptor);
        if (!openedIdentity.isFile()
            || !sameFileSnapshot(identityBeforeOpen, openedIdentity)
            || (expected.requireSnapshot
                && !sameFileSnapshot(expected.identity, openedIdentity))) {
            throw new Error(`restore target identity changed while opening: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, openedIdentity);
        if (expected.content !== undefined && expected.content !== null) {
            if (expected.content.length !== openedIdentity.size) {
                throw new Error(`restore rollback bytes do not match the expected target size: ${relativePath}`);
            }
            rollbackContent = expected.content;
        } else {
            rollbackContent = readDescriptorBuffer(descriptor, openedIdentity, relativePath);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, openedIdentity);
        onMutated(openedIdentity);
        mutationAttempted = true;
        replaceDescriptorBytes(descriptor, content, mode);
        const writtenIdentity = fs.fstatSync(descriptor);
        if (!writtenIdentity.isFile()
            || !sameFileIdentity(openedIdentity, writtenIdentity)
            || writtenIdentity.size !== content.length) {
            throw new Error(`restore target changed while replacing bytes: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, writtenIdentity);
        return writtenIdentity;
    } catch (error: unknown) {
        if (descriptor !== null && openedIdentity && rollbackContent && mutationAttempted) {
            try {
                compensateDescriptorMutation(
                    descriptor,
                    openedIdentity,
                    rollbackContent,
                    expected.mode ?? (openedIdentity.mode & 0o777),
                    relativePath
                );
                onCompensated();
            } catch (compensationError: unknown) {
                throw compensationFailure(error, compensationError);
            }
        }
        throw error;
    } finally {
        if (descriptor !== null) {
            fs.closeSync(descriptor);
        }
    }
}

export function removeRepoRegularFile(
    repoRoot: string,
    relativePath: string,
    expectedExistingIdentity: fs.Stats | null,
    onMutated: (identity: fs.Stats) => void
): boolean {
    let parentSnapshot: RepoParentSnapshot;
    try {
        parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, false);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return false;
        }
        throw error;
    }
    let identity: fs.Stats;
    try {
        identity = lstatFileIdentitySync(parentSnapshot.targetPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            assertRepoParentSnapshot(parentSnapshot, relativePath);
            if (expectedExistingIdentity !== null) {
                throw new Error(`restore target disappeared before removal: ${relativePath}`);
            }
            return false;
        }
        throw error;
    }
    if (identity.isSymbolicLink() || !identity.isFile()) {
        throw new Error(`restore target must remain a regular file before removal: ${relativePath}`);
    }
    if (expectedExistingIdentity === null
        || !sameFileSnapshot(identity, expectedExistingIdentity)) {
        throw new Error(`restore target identity changed before removal: ${relativePath}`);
    }
    const descriptor = fs.openSync(parentSnapshot.targetPath, fs.constants.O_RDONLY | NO_FOLLOW_FLAG);
    try {
        const openedIdentity = fs.fstatSync(descriptor);
        if (!openedIdentity.isFile()
            || !sameFileSnapshot(identity, openedIdentity)
            || !sameFileSnapshot(expectedExistingIdentity, openedIdentity)) {
            throw new Error(`restore target identity changed before removal: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, openedIdentity);
        onMutated(openedIdentity);
        if (!unlinkRepoTargetBoundToDescriptor(
            parentSnapshot,
            relativePath,
            expectedExistingIdentity,
            descriptor,
            true
        )) {
            throw new Error(`restore target identity changed before removal: ${relativePath}`);
        }
        return true;
    } finally {
        fs.closeSync(descriptor);
    }
}
