import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import {
    authenticatedLinkSourcePathMatches,
    linkAuthenticatedSourceNoClobber,
    removeAuthenticatedLinkSourceIfMatches
} from './split-required-wip-restore-authenticated-link';
import type { AuthenticatedLinkSource } from './split-required-wip-restore-authenticated-link';
import { unlinkTargetBoundToOpenedParent } from './split-required-wip-restore-bound-removal';
import { readDescriptorBuffer, writeDescriptorBuffer } from './split-required-wip-restore-descriptor-io';
import {
    assertRepoParentSnapshot,
    captureRepoParentSnapshot,
    fsyncRepoParentDescriptor,
    NO_FOLLOW_FLAG,
    openRepoParentDescriptorTarget,
    removeEmptyDirectoryIfPresent
} from './split-required-wip-restore-parent-binding';
import type { RepoParentDescriptorTarget } from './split-required-wip-restore-parent-binding';

export interface AuthenticatedRepoFileSnapshot {
    exists: boolean;
    content: Buffer | null;
    mode: number | null;
    identity: fs.Stats | null;
}

interface OriginalRepoFile {
    content: Buffer;
    mode: number;
    identity: fs.Stats;
}

/** A working file of one replacement. The fields follow its real state step by step, so cleanup can rely on them. */
interface ReplacementArtifact {
    path: string | null;
    descriptor: number | null;
    identity: fs.Stats | null;
    exists: boolean;
    preserve: boolean;
    directory: string | null;
}

interface RecoveryCopy {
    artifact: ReplacementArtifact;
    name: string;
    preservedWithoutPath: string;
}

function plannedArtifact(): ReplacementArtifact {
    return { path: null, descriptor: null, identity: null, exists: false, preserve: false, directory: null };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function cleanupReplacementResources(options: {
    artifacts: ReplacementArtifact[];
    parentDescriptor: number;
    primaryFailure: unknown;
}): void {
    const failures: unknown[] = [];
    const attempt = (action: () => void): void => {
        try {
            action();
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failures.push(error);
        }
    };
    for (const artifact of options.artifacts) {
        if (artifact.descriptor !== null) {
            const descriptor = artifact.descriptor;
            attempt(() => {
                if (!artifact.exists || artifact.preserve || artifact.path === null) return;
                if (artifact.identity === null || !removeAuthenticatedLinkSourceIfMatches(
                    artifact.path, descriptor, artifact.identity
                )) {
                    // lstat also detects dangling symlinks; only ENOENT means cleanup is complete.
                    lstatFileIdentitySync(artifact.path);
                    throw new Error(`restore cleanup identity is unverified; artifact preserved at ${artifact.path}`);
                }
            });
            // A removal failure must not prevent this close or the remaining resource releases.
            attempt(() => fs.closeSync(descriptor));
        }
        if (artifact.directory && !artifact.preserve) {
            const directory = artifact.directory;
            attempt(() => removeEmptyDirectoryIfPresent(directory));
        }
    }
    attempt(() => fs.closeSync(options.parentDescriptor));
    if (failures.length > 0) {
        const errors = options.primaryFailure === undefined ? failures : [options.primaryFailure, ...failures];
        const message = errors.map(errorMessage).join('; ');
        throw new AggregateError(errors, message, { cause: options.primaryFailure });
    }
}

/** Removes one finished working file and closes it. The failure text names the step that found it changed. */
function releaseArtifact(artifact: ReplacementArtifact, changedMessage: string): void {
    if (artifact.path === null
        || artifact.descriptor === null
        || artifact.identity === null
        || !removeAuthenticatedLinkSourceIfMatches(artifact.path, artifact.descriptor, artifact.identity)) {
        throw new Error(changedMessage);
    }
    artifact.exists = false;
    fs.closeSync(artifact.descriptor);
    artifact.descriptor = null;
    if (artifact.directory !== null) {
        removeEmptyDirectoryIfPresent(artifact.directory);
        artifact.directory = null;
    }
}

function artifactLinkSource(artifact: ReplacementArtifact, content: Buffer): AuthenticatedLinkSource | null {
    if (!artifact.exists
        || artifact.path === null
        || artifact.descriptor === null
        || artifact.identity === null) {
        return null;
    }
    return { path: artifact.path, descriptor: artifact.descriptor, identity: artifact.identity, content };
}

function acquireReplacementLock(lock: ReplacementArtifact, lockPath: string, relativePath: string): void {
    lock.path = lockPath;
    try {
        lock.descriptor = fs.openSync(
            lockPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW_FLAG,
            0o600
        );
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error(`restore target replacement is already in progress: ${relativePath}`);
        }
        throw error;
    }
    lock.exists = true;
    lock.identity = fs.fstatSync(lock.descriptor);
    if (!lock.identity.isFile()) {
        throw new Error(`restore replacement lock is not a regular file: ${relativePath}`);
    }
    writeDescriptorBuffer(
        lock.descriptor,
        Buffer.from(`${process.pid}:${randomBytes(16).toString('hex')}\n`, 'utf8')
    );
    fs.fsyncSync(lock.descriptor);
}

function assertReplacementTargetUnchanged(targetPath: string, expected: fs.Stats, relativePath: string): void {
    const current = lstatFileIdentitySync(targetPath);
    if (current.isSymbolicLink()
        || !current.isFile()
        || !sameFileSnapshot(current, expected)) {
        throw new Error(`restore target identity changed before replacement: ${relativePath}`);
    }
}

function stageArtifact(
    artifact: ReplacementArtifact,
    artifactPath: string,
    content: Buffer,
    mode: number,
    relativePath: string,
    label: string
): AuthenticatedLinkSource {
    artifact.path = artifactPath;
    const descriptor = fs.openSync(
        artifactPath,
        fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | NO_FOLLOW_FLAG,
        mode
    );
    artifact.descriptor = descriptor;
    artifact.exists = true;
    const createdIdentity = fs.fstatSync(descriptor);
    artifact.identity = createdIdentity;
    if (!createdIdentity.isFile()) {
        throw new Error(`restore ${label} staging target is not a regular file: ${relativePath}`);
    }
    writeDescriptorBuffer(descriptor, content);
    fs.ftruncateSync(descriptor, content.length);
    fs.fchmodSync(descriptor, mode);
    fs.fsyncSync(descriptor);
    const stagedIdentity = fs.fstatSync(descriptor);
    if (!stagedIdentity.isFile()
        || !sameFileIdentity(createdIdentity, stagedIdentity)
        || stagedIdentity.size !== content.length) {
        throw new Error(`restore ${label} staging target changed while writing: ${relativePath}`);
    }
    artifact.identity = stagedIdentity;
    return { path: artifactPath, descriptor, identity: stagedIdentity, content };
}

/** Moves the original aside and proves that exactly the expected file was moved. An unexpected file is kept. */
function displaceOriginalFile(
    displaced: ReplacementArtifact,
    targetPath: string,
    original: OriginalRepoFile,
    relativePath: string
): string {
    displaced.directory = fs.mkdtempSync(
        path.join(path.dirname(targetPath), '.garda-replace-displaced-')
    );
    fs.chmodSync(displaced.directory, 0o700);
    const displacedPath = path.join(displaced.directory, path.basename(targetPath));
    displaced.path = displacedPath;
    fs.renameSync(targetPath, displacedPath);
    displaced.exists = true;
    displaced.preserve = true;
    displaced.descriptor = fs.openSync(
        displacedPath,
        fs.constants.O_RDONLY | NO_FOLLOW_FLAG
    );
    const identityBeforeRead = fs.fstatSync(displaced.descriptor);
    const content = readDescriptorBuffer(displaced.descriptor, identityBeforeRead, relativePath);
    const identityAfterRead = fs.fstatSync(displaced.descriptor);
    displaced.identity = identityAfterRead;
    if (!(identityBeforeRead.isFile()
        && sameFileIdentity(identityBeforeRead, original.identity)
        && sameFileSnapshot(identityBeforeRead, identityAfterRead)
        && (identityAfterRead.mode & 0o777) === original.mode
        && content.equals(original.content))) {
        const recoveryPath = fs.realpathSync.native(displacedPath);
        throw new Error(
            `restore target identity changed during replacement; replacement preserved at ${recoveryPath}`
        );
    }
    displaced.preserve = false;
    return displacedPath;
}

/** Keeps every copy that still holds the original bytes and names the first one for manual recovery. */
function preserveRecoveryCopies(copies: readonly RecoveryCopy[], content: Buffer, relativePath: string): string {
    for (const { artifact } of copies) {
        const source = artifactLinkSource(artifact, content);
        artifact.preserve = source !== null && authenticatedLinkSourcePathMatches(source, relativePath);
    }
    const preserved = copies.find(({ artifact }) => artifact.preserve);
    if (!preserved || preserved.artifact.path === null) {
        return '';
    }
    try {
        return `; ${preserved.name} preserved at ${fs.realpathSync.native(preserved.artifact.path)}`;
    } catch {
        return `; ${preserved.preservedWithoutPath} was preserved`;
    }
}

/** Puts the displaced original back when the replacement was never published. Returns the failure of this step. */
function compensateBeforeCommit(
    parentTarget: RepoParentDescriptorTarget,
    displaced: ReplacementArtifact,
    rollback: ReplacementArtifact,
    originalContent: Buffer,
    relativePath: string,
    failure: unknown
): Error | null {
    const displacedSource = artifactLinkSource(displaced, originalContent);
    if (!displacedSource) {
        return null;
    }
    try {
        linkAuthenticatedSourceNoClobber(parentTarget, displacedSource, relativePath, 'displaced preimage source');
        releaseArtifact(
            displaced,
            `restore displaced preimage source changed before compensation cleanup: ${relativePath}`
        );
        fsyncRepoParentDescriptor(parentTarget.descriptor);
        return null;
    } catch (compensationError: unknown) {
        const recoverySuffix = preserveRecoveryCopies([
            {
                artifact: displaced,
                name: 'authenticated preimage',
                preservedWithoutPath: 'authenticated preimage quarantine'
            },
            {
                artifact: rollback,
                name: 'rollback',
                preservedWithoutPath: 'authenticated rollback staging artifact'
            }
        ], originalContent, relativePath);
        return new Error(
            `${errorMessage(failure)}; pre-commit replacement compensation also failed: ${errorMessage(compensationError)}${recoverySuffix}`
        );
    }
}

function removeCommittedReplacement(
    parentTarget: RepoParentDescriptorTarget,
    replacementIdentity: fs.Stats,
    relativePath: string
): void {
    let committedDescriptor: number | null = null;
    try {
        committedDescriptor = fs.openSync(
            parentTarget.targetPath,
            fs.constants.O_RDONLY | NO_FOLLOW_FLAG
        );
        const committedIdentity = fs.fstatSync(committedDescriptor);
        if (!committedIdentity.isFile()
            || !sameFileIdentity(replacementIdentity, committedIdentity)
            || !unlinkTargetBoundToOpenedParent(
                parentTarget,
                replacementIdentity,
                committedDescriptor,
                false
            )) {
            throw new Error(
                `restore target changed before atomic replacement compensation: ${relativePath}`
            );
        }
    } catch (openError: unknown) {
        if ((openError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw openError;
        }
    } finally {
        if (committedDescriptor !== null) {
            fs.closeSync(committedDescriptor);
        }
    }
}

/** Replaces a published replacement by the staged rollback copy. Returns the failure of this step. */
function compensateAfterCommit(
    parentTarget: RepoParentDescriptorTarget,
    replacementIdentity: fs.Stats,
    rollback: ReplacementArtifact,
    displaced: ReplacementArtifact,
    originalContent: Buffer,
    relativePath: string,
    failure: unknown
): Error | null {
    const rollbackSource = artifactLinkSource(rollback, originalContent);
    if (!rollbackSource) {
        return null;
    }
    try {
        removeCommittedReplacement(parentTarget, replacementIdentity, relativePath);
        linkAuthenticatedSourceNoClobber(parentTarget, rollbackSource, relativePath, 'rollback staging source');
        fsyncRepoParentDescriptor(parentTarget.descriptor);
        const restoredIdentity = lstatFileIdentitySync(parentTarget.targetPath);
        if (!restoredIdentity.isFile()
            || !sameFileIdentity(rollbackSource.identity, restoredIdentity)
            || restoredIdentity.size !== originalContent.length) {
            throw new Error(
                `restore target changed during atomic replacement compensation: ${relativePath}`
            );
        }
        releaseArtifact(
            rollback,
            `restore rollback staging source changed before compensation cleanup: ${relativePath}`
        );
        if (displaced.exists) {
            releaseArtifact(
                displaced,
                `restore displaced target changed during atomic replacement compensation: ${relativePath}`
            );
        }
        return null;
    } catch (compensationError: unknown) {
        const recoverySuffix = preserveRecoveryCopies([
            {
                artifact: rollback,
                name: 'rollback',
                preservedWithoutPath: 'rollback staging artifact'
            },
            {
                artifact: displaced,
                name: 'authenticated preimage',
                preservedWithoutPath: 'authenticated preimage quarantine'
            }
        ], originalContent, relativePath);
        return new Error(
            `${errorMessage(failure)}; atomic replacement compensation also failed: ${errorMessage(compensationError)}${recoverySuffix}`
        );
    }
}

function publishReplacement(
    parentTarget: RepoParentDescriptorTarget,
    source: AuthenticatedLinkSource,
    displaced: ReplacementArtifact,
    displacedPath: string,
    relativePath: string
): fs.Stats {
    try {
        return linkAuthenticatedSourceNoClobber(parentTarget, source, relativePath, 'replacement staging source');
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            displaced.preserve = true;
            const recoveryPath = fs.realpathSync.native(displacedPath);
            throw new Error(
                `restore target appeared during replacement; authenticated preimage preserved at ${recoveryPath}`
            );
        }
        throw error;
    }
}

export function replaceAuthenticatedRepoFile(
    repoRoot: string,
    relativePath: string,
    content: Buffer,
    expected: AuthenticatedRepoFileSnapshot,
    mode = 0o600
): fs.Stats {
    if (!expected.exists
        || expected.content === null
        || expected.mode === null
        || expected.identity === null) {
        throw new Error(`restore target must exist before authenticated replacement: ${relativePath}`);
    }
    const original = { content: expected.content, mode: expected.mode & 0o777, identity: expected.identity };
    const parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, false);
    const parentTarget = openRepoParentDescriptorTarget(parentSnapshot, relativePath);
    const { targetPath } = parentTarget;
    const temporaryPath = `${targetPath}.garda-replace-${randomBytes(16).toString('hex')}`;
    const rollbackPath = `${targetPath}.garda-rollback-${randomBytes(16).toString('hex')}`;
    const lock = plannedArtifact();
    const temporary = plannedArtifact();
    const rollback = plannedArtifact();
    const displaced = plannedArtifact();
    let phase: 'staging' | 'displaced' | 'committed' = 'staging';
    let replacementFailure: unknown;
    try {
        acquireReplacementLock(lock, `${targetPath}.garda-replace.lock`, relativePath);
        assertReplacementTargetUnchanged(targetPath, original.identity, relativePath);
        stageArtifact(rollback, rollbackPath, original.content, original.mode, relativePath, 'rollback');
        const staged = stageArtifact(temporary, temporaryPath, content, mode, relativePath, 'replacement');
        assertRepoParentSnapshot(parentSnapshot, relativePath);
        assertReplacementTargetUnchanged(targetPath, original.identity, relativePath);
        const displacedPath = displaceOriginalFile(displaced, targetPath, original, relativePath);
        phase = 'displaced';
        temporary.identity = publishReplacement(parentTarget, staged, displaced, displacedPath, relativePath);
        phase = 'committed';
        fsyncRepoParentDescriptor(parentTarget.descriptor);
        const replacedIdentity = lstatFileIdentitySync(targetPath);
        if (!replacedIdentity.isFile()
            || !sameFileIdentity(staged.identity, replacedIdentity)
            || replacedIdentity.size !== content.length) {
            throw new Error(`restore target changed during atomic replacement: ${relativePath}`);
        }
        releaseArtifact(temporary, `restore replacement staging source changed before cleanup: ${relativePath}`);
        releaseArtifact(displaced, `restore displaced preimage source changed before cleanup: ${relativePath}`);
        assertRepoParentSnapshot(parentSnapshot, relativePath);
        releaseArtifact(lock, `restore replacement lock changed before release: ${relativePath}`);
        releaseArtifact(rollback, `restore rollback staging target changed before cleanup: ${relativePath}`);
        return replacedIdentity;
    } catch (error: unknown) {
        replacementFailure = error;
        let compensationFailure: Error | null = null;
        if (phase === 'displaced') {
            compensationFailure = compensateBeforeCommit(
                parentTarget, displaced, rollback, original.content, relativePath, error
            );
        } else if (phase === 'committed' && temporary.identity !== null) {
            compensationFailure = compensateAfterCommit(
                parentTarget, temporary.identity, rollback, displaced, original.content, relativePath, error
            );
        }
        if (compensationFailure) {
            replacementFailure = compensationFailure;
        }
        throw replacementFailure;
    } finally {
        cleanupReplacementResources({
            parentDescriptor: parentTarget.descriptor,
            primaryFailure: replacementFailure,
            artifacts: [temporary, rollback, displaced, lock]
        });
    }
}
