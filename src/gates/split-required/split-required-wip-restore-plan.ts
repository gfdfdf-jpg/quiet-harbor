import { originalLineEndings } from './split-required-wip-line-endings';
import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import { lstatFileIdentitySync } from '../../core/file-stat';
import * as path from 'node:path';

import { readGitTreeEntriesForPaths } from '../../core/git-helpers';
import type { GitTreeEntry } from '../../core/git-helpers';
import { isPlainRecord } from '../../core/records';
import { normalizePath } from '../shared/helpers';
import {
    getHeadCommit,
    normalizeGitPath,
    resolveInputPathInsideRepo,
    resolveRepoPath,
    restoredUntrackedMode,
    sha256FileRequired
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipManifest,
    SplitRequiredWipTrackedFileEvidence,
    SplitRequiredWipUntrackedFileEvidence
} from './split-required-wip-contracts';
import { sameFileIdentity, sameFileSnapshot } from './split-required-wip-file-snapshot-identity';
import type { AuthenticatedRepoFileSnapshot } from './split-required-wip-restore-authenticated-replace';
import { readRestorePreimage, spoolRestorePreimage } from './split-required-wip-restore-backup-spool';
import type { RestoreBackupStore, RestorePreimage } from './split-required-wip-restore-backup-spool';
import type {
    AdvancedRestorePlan,
    SplitRequiredWipRestoreArtifactSnapshots
} from './split-required-wip-restore-candidate';
import { readDescriptorBuffer } from './split-required-wip-restore-descriptor-io';
import {
    removeRepoFileIfIdentityMatches,
    removeRepoRegularFile,
    writeExclusiveRepoFileWithRemovalHandle,
    writeRepoFileReplacingRegular
} from './split-required-wip-restore-file-mutation';
import type { AuthenticatedRepoFileRemovalHandle } from './split-required-wip-restore-file-mutation';
import {
    currentIndexPath,
    GIT_RESTORE_MAX_BUFFER_BYTES,
    gitFailureMessage,
    runGitStatus
} from './split-required-wip-restore-index';
import {
    assertRepoParentSnapshot,
    assertRepoTargetBound,
    captureRepoParentSnapshot,
    NO_FOLLOW_FLAG
} from './split-required-wip-restore-parent-binding';
import type { RepoParentSnapshot } from './split-required-wip-restore-parent-binding';
import { selectedTargetState } from './split-required-wip-restore-workspace';

export { replaceAuthenticatedRepoFile } from './split-required-wip-restore-authenticated-replace';
export type { AuthenticatedRepoFileSnapshot } from './split-required-wip-restore-authenticated-replace';
export { planAdvancedRestore } from './split-required-wip-restore-candidate';
export type {
    AdvancedRestorePlan,
    SplitRequiredWipRestoreArtifactSnapshots
} from './split-required-wip-restore-candidate';
export {
    removeRepoFileIfIdentityMatches,
    writeExclusiveRepoFile,
    writeExclusiveRepoFileWithRemovalHandle
} from './split-required-wip-restore-file-mutation';
export type { AuthenticatedRepoFileRemovalHandle } from './split-required-wip-restore-file-mutation';
export { gitFailureMessage, runGitStatus } from './split-required-wip-restore-index';
export {
    buildGitApplyIncludeArgs,
    hasPatchContent,
    normalizeSelectedPaths,
    selectedFiles,
    validateSelectedTargetsClean,
    validateSequentialRestoreWorkspace,
    validateTrackedTargetObstructions
} from './split-required-wip-restore-workspace';

export function readAuthenticatedRepoFileSnapshot(
    repoRoot: string,
    relativePath: string,
    maxBytes?: number
): AuthenticatedRepoFileSnapshot {
    let parentSnapshot: RepoParentSnapshot;
    try {
        parentSnapshot = captureRepoParentSnapshot(repoRoot, relativePath, false);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { exists: false, content: null, mode: null, identity: null };
        }
        throw error;
    }
    let identityBeforeOpen: fs.Stats;
    try {
        identityBeforeOpen = lstatFileIdentitySync(parentSnapshot.targetPath);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
        assertRepoParentSnapshot(parentSnapshot, relativePath);
        try {
            lstatFileIdentitySync(parentSnapshot.targetPath);
            throw new Error(`restore target appeared while authenticating absence: ${relativePath}`);
        } catch (finalError: unknown) {
            if ((finalError as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw finalError;
            }
        }
        return { exists: false, content: null, mode: null, identity: null };
    }
    if (identityBeforeOpen.isSymbolicLink() || !identityBeforeOpen.isFile()) {
        throw new Error(`restored path must be a regular file without symlink indirection: ${relativePath}`);
    }
    let descriptor: number | null = null;
    try {
        descriptor = fs.openSync(parentSnapshot.targetPath, fs.constants.O_RDONLY | NO_FOLLOW_FLAG);
        const openedIdentity = fs.fstatSync(descriptor);
        if (!openedIdentity.isFile() || !sameFileIdentity(identityBeforeOpen, openedIdentity)) {
            throw new Error(`restore target identity changed while opening: ${relativePath}`);
        }
        if (maxBytes !== undefined
            && (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || openedIdentity.size > maxBytes)) {
            throw new Error(`restore target exceeds the ${maxBytes}-byte limit: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, openedIdentity);
        const content = readDescriptorBuffer(descriptor, openedIdentity, relativePath);
        const identityAfterRead = fs.fstatSync(descriptor);
        if (!sameFileSnapshot(openedIdentity, identityAfterRead)) {
            throw new Error(`restore target changed while reading: ${relativePath}`);
        }
        assertRepoTargetBound(parentSnapshot, relativePath, identityAfterRead);
        return {
            exists: true,
            content,
            mode: identityAfterRead.mode,
            identity: identityAfterRead
        };
    } finally {
        if (descriptor !== null) {
            fs.closeSync(descriptor);
        }
    }
}

function removeFileIfExists(filePath: string): void {
    try {
        const stat = lstatFileIdentitySync(filePath);
        if (!stat.isSymbolicLink() && stat.isFile()) {
            fs.unlinkSync(filePath);
        }
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
    }
}

export function validateNoSymlinkPaths(repoRoot: string, relativePaths: Iterable<string>): string[] {
    const violations: string[] = [];
    const root = path.resolve(repoRoot);
    const normalizedPaths = [...new Set([...relativePaths].map(normalizeGitPath))].sort();
    for (const relativePath of normalizedPaths) {
        const target = resolveRepoPath(root, relativePath);
        let cursor = target;
        while (cursor !== root) {
            try {
                if (lstatFileIdentitySync(cursor).isSymbolicLink()) {
                    violations.push(`selected restore path contains a symbolic link: ${relativePath}`);
                    break;
                }
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                    throw error;
                }
            }
            cursor = path.dirname(cursor);
        }
    }
    if (normalizedPaths.length === 0) {
        return violations;
    }
    let headEntries: ReadonlyMap<string, GitTreeEntry>;
    try {
        headEntries = readGitTreeEntriesForPaths(repoRoot, 'HEAD', normalizedPaths);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to inspect selected restore targets in HEAD: ${message}`);
        return violations;
    }
    for (const relativePath of normalizedPaths) {
        if (headEntries.get(relativePath)?.mode === '120000') {
            violations.push(`selected restore target is a symbolic link in HEAD: ${relativePath}`);
        }
    }
    return violations;
}

export function validateNoSymlinkPath(repoRoot: string, relativePath: string): string[] {
    return validateNoSymlinkPaths(repoRoot, [relativePath]);
}

export function validateAdvancedManifestBlobs(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[]
): string[] {
    const violations: string[] = [];
    if (selectedTrackedFiles.length === 0) {
        const commitCheck = runGitStatus(repoRoot, ['cat-file', '-e', `${manifest.base_commit}^{commit}`]);
        return commitCheck.status === 0
            ? []
            : [`manifest base commit is missing or invalid: ${manifest.base_commit}`];
    }

    let baseEntries: ReadonlyMap<string, GitTreeEntry>;
    try {
        baseEntries = readGitTreeEntriesForPaths(
            repoRoot,
            manifest.base_commit,
            selectedTrackedFiles.map((entry) => entry.path)
        );
    } catch {
        return [`manifest base commit is missing or invalid: ${manifest.base_commit}`];
    }

    const expectedObjectIds = [...new Set(
        selectedTrackedFiles
            .map((entry) => entry.head_sha256)
            .filter((objectId): objectId is string => Boolean(objectId))
    )].sort();
    const objectTypes = new Map<string, string>();
    if (expectedObjectIds.length > 0) {
        const args = ['cat-file', '--batch-check=%(objectname) %(objecttype)'];
        const checked = runGitStatus(
            repoRoot,
            args,
            process.env,
            `${expectedObjectIds.join('\n')}\n`
        );
        if (checked.status !== 0) {
            return [gitFailureMessage(args, checked)];
        }
        for (const line of checked.stdout.split(/\r?\n/gu)) {
            const [objectId, objectType] = line.trim().split(/\s+/u);
            if (objectId && objectType) {
                objectTypes.set(objectId, objectType);
            }
        }
    }

    for (const entry of selectedTrackedFiles) {
        const normalizedPath = normalizeGitPath(entry.path);
        const baseEntry = baseEntries.get(normalizedPath);
        if (!entry.head_sha256) {
            if (baseEntry) {
                violations.push(`manifest base blob evidence is missing for tracked path: ${entry.path}`);
            }
            continue;
        }
        if (objectTypes.get(entry.head_sha256) !== 'blob') {
            violations.push(`manifest base blob is missing: path=${entry.path}; blob=${entry.head_sha256}`);
            continue;
        }
        if (baseEntry?.type !== 'blob' || baseEntry.objectId !== entry.head_sha256) {
            violations.push(`manifest base blob does not match base commit: path=${entry.path}; blob=${entry.head_sha256}`);
        }
    }
    return violations;
}

interface OriginalFileState {
    exists: boolean;
    preimage: RestorePreimage | null;
    mode: number | null;
    identity: fs.Stats | null;
}

interface RestoreBackup {
    store: RestoreBackupStore;
    originalFiles: Map<string, OriginalFileState>;
    mutatedPaths: Map<string, RestoreMutationState>;
    transientPaths: Set<string>;
}

interface RestoreMutationState {
    identity: fs.Stats | null;
    stableSnapshot: boolean;
    removalHandle: AuthenticatedRepoFileRemovalHandle | null;
}

function selectedRestorePaths(
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[],
    selectedUntrackedFiles: SplitRequiredWipUntrackedFileEvidence[]
): Set<string> {
    return new Set([
        ...selectedTrackedFiles.map((entry) => normalizeGitPath(entry.path)),
        ...selectedUntrackedFiles.map((entry) => normalizeGitPath(entry.path))
    ]);
}

function validateRestorePlanFreshness(
    repoRoot: string,
    indexPath: string,
    plan: AdvancedRestorePlan,
    selectedPaths: Set<string>
): string | null {
    if (getHeadCommit(repoRoot) !== plan.currentHead
        || sha256FileRequired(indexPath) !== plan.currentIndexSha256) {
        return 'three-way restore failed: repository HEAD or index changed after validation.';
    }
    const currentTargets = selectedTargetState(repoRoot, selectedPaths);
    for (const [relativePath, expected] of plan.targetSha256) {
        if (currentTargets.get(relativePath) !== expected) {
            return `three-way restore failed: selected target changed after validation: ${relativePath}`;
        }
    }
    return null;
}

function createRestoreBackupStore(repoRoot: string): RestoreBackupStore {
    const relativePath = `.garda-restore-backup-${randomBytes(16).toString('hex')}`;
    const handle = writeExclusiveRepoFileWithRemovalHandle(repoRoot, relativePath, Buffer.alloc(0));
    let descriptor: number | null = null;
    try {
        descriptor = fs.openSync(path.join(repoRoot, relativePath), fs.constants.O_RDWR | NO_FOLLOW_FLAG);
        const identity = fs.fstatSync(descriptor);
        if (!identity.isFile() || !sameFileSnapshot(identity, handle.identity) || identity.nlink !== 1) {
            throw new Error('restore backup identity changed before detachment');
        }
        // Detach the empty inode before storing secrets: readback and cleanup never reopen a pathname.
        handle.remove();
        handle.close();
        const detached = fs.fstatSync(descriptor);
        if (!sameFileIdentity(identity, detached) || detached.nlink !== 0 || detached.size !== 0) {
            throw new Error('restore backup could not be detached safely');
        }
        return { descriptor, identity: detached, bytes: 0 };
    } catch (error: unknown) {
        if (descriptor !== null) fs.closeSync(descriptor);
        throw error;
    } finally {
        handle.close();
    }
}

function captureRestoreBackup(
    repoRoot: string,
    selectedPaths: Set<string>
): RestoreBackup {
    const store = createRestoreBackupStore(repoRoot);
    const originalFiles = new Map<string, OriginalFileState>();
    try {
        for (const relativePath of selectedPaths) {
            const snapshot = readAuthenticatedRepoFileSnapshot(repoRoot, relativePath, GIT_RESTORE_MAX_BUFFER_BYTES);
            originalFiles.set(relativePath, {
                exists: snapshot.exists,
                preimage: snapshot.content === null ? null : spoolRestorePreimage(store, snapshot.content),
                mode: snapshot.mode,
                identity: snapshot.identity
            });
        }
        fs.fsyncSync(store.descriptor);
        const sealed = fs.fstatSync(store.descriptor);
        if (!sameFileIdentity(sealed, store.identity) || sealed.nlink !== 0 || sealed.size !== store.bytes) {
            throw new Error('restore backup identity changed while sealing');
        }
        store.identity = sealed;
    } catch (error: unknown) {
        fs.closeSync(store.descriptor);
        throw error;
    }
    return {
        store,
        originalFiles,
        mutatedPaths: new Map<string, RestoreMutationState>(),
        transientPaths: new Set<string>()
    };
}

function restoreFromBackup(
    repoRoot: string,
    backup: RestoreBackup
): void {
    for (const [relativePath, original] of backup.originalFiles) {
        const mutation = backup.mutatedPaths.get(relativePath);
        if (mutation === undefined) {
            continue;
        }
        if (!original.exists) {
            if (mutation.identity !== null) {
                if (mutation.removalHandle !== null) {
                    mutation.removalHandle.remove();
                } else {
                    removeRepoFileIfIdentityMatches(
                        repoRoot,
                        relativePath,
                        mutation.identity,
                        mutation.stableSnapshot
                    );
                }
            }
            continue;
        }
        const content = readRestorePreimage(backup.store, original, relativePath);
        if (content === null) {
            throw new Error(`restore rollback snapshot is missing bytes: ${relativePath}`);
        }
        writeRepoFileReplacingRegular(
            repoRoot,
            relativePath,
            content,
            original.mode ?? 0o600,
            { identity: mutation.identity, requireSnapshot: mutation.stableSnapshot },
            () => undefined
        );
    }
    closeRestoreBackupHandles(backup);
    backup.mutatedPaths.clear();
    for (const transientPath of backup.transientPaths) {
        removeFileIfExists(transientPath);
    }
    backup.transientPaths.clear();
}

function closeRestoreBackupHandles(backup: RestoreBackup): void {
    let closeError: unknown = null;
    for (const mutation of backup.mutatedPaths.values()) {
        try {
            mutation.removalHandle?.close();
        } catch (error: unknown) {
            closeError ??= error;
        }
    }
    if (closeError !== null) {
        throw closeError;
    }
}

function applyTrackedCandidate(
    repoRoot: string,
    candidateWorktreeRoot: string,
    backup: RestoreBackup,
    entry: SplitRequiredWipTrackedFileEvidence,
    headBlob: string | null
): void {
    const normalizedPath = normalizeGitPath(entry.path);
    const original = backup.originalFiles.get(normalizedPath);
    if (!original) {
        throw new Error(`restore backup is missing selected tracked path: ${normalizedPath}`);
    }
    const candidate = readAuthenticatedRepoFileSnapshot(candidateWorktreeRoot, normalizedPath, GIT_RESTORE_MAX_BUFFER_BYTES);
    if (!candidate.exists) {
        const removed = removeRepoRegularFile(
            repoRoot,
            normalizedPath,
            original.identity,
            (identity) => {
                backup.mutatedPaths.set(normalizedPath, {
                    identity,
                    stableSnapshot: false,
                    removalHandle: null
                });
            }
        );
        if (!removed && original.exists) {
            throw new Error(`tracked restore target disappeared before removal: ${normalizedPath}`);
        }
        if (removed) {
            backup.mutatedPaths.set(normalizedPath, {
                identity: null,
                stableSnapshot: true,
                removalHandle: null
            });
        }
        return;
    }
    const originalContent = readRestorePreimage(backup.store, original, normalizedPath);
    if (candidate.content === null || candidate.mode === null) {
        throw new Error(`candidate restore target disappeared before replacement: ${normalizedPath}`);
    }
    let removalHandle: AuthenticatedRepoFileRemovalHandle | null = null;
    const writtenIdentity = writeRepoFileReplacingRegular(
        repoRoot,
        normalizedPath,
        headBlob === entry.head_sha256 ? originalLineEndings(candidate.content, entry) : candidate.content,
        candidate.mode & 0o777,
        { identity: original.identity, requireSnapshot: true, content: originalContent, mode: original.mode },
        (identity, createdRemovalHandle) => {
            removalHandle = createdRemovalHandle ?? null;
            backup.mutatedPaths.set(normalizedPath, {
                identity,
                stableSnapshot: false,
                removalHandle
            });
        },
        () => backup.mutatedPaths.delete(normalizedPath)
    );
    backup.mutatedPaths.set(normalizedPath, {
        identity: writtenIdentity,
        stableSnapshot: true,
        removalHandle
    });
}

function applyCandidateFiles(
    repoRoot: string,
    plan: AdvancedRestorePlan,
    backup: RestoreBackup,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[],
    selectedUntrackedFiles: SplitRequiredWipUntrackedFileEvidence[],
    artifactSnapshots?: SplitRequiredWipRestoreArtifactSnapshots
): void {
    const head = readGitTreeEntriesForPaths(repoRoot, plan.currentHead, selectedTrackedFiles.map(file => file.path));
    for (const entry of selectedTrackedFiles) {
        applyTrackedCandidate(repoRoot, plan.candidateWorktreeRoot, backup, entry, head.get(entry.path)?.objectId ?? null);
    }
    for (const entry of selectedUntrackedFiles) {
        const snapshot = artifactSnapshots?.untrackedFiles.get(normalizeGitPath(entry.path));
        if (snapshot === undefined) {
            throw new Error(`authenticated untracked artifact snapshot is missing: ${entry.path}`);
        }
        const normalizedPath = normalizeGitPath(entry.path);
        const removalHandle = writeExclusiveRepoFileWithRemovalHandle(
            repoRoot,
            normalizedPath,
            snapshot,
            restoredUntrackedMode(entry)
        );
        backup.mutatedPaths.set(normalizedPath, {
            identity: removalHandle.identity,
            stableSnapshot: true,
            removalHandle
        });
    }
}

function promoteCandidateIndex(
    indexPath: string,
    candidateIndexPath: string,
    transientPaths: Set<string>,
    expectedCurrentIndexSha256: string
): void {
    const indexLockPath = `${indexPath}.lock`;
    fs.copyFileSync(candidateIndexPath, indexLockPath, fs.constants.COPYFILE_EXCL);
    transientPaths.add(indexLockPath);
    if (sha256FileRequired(indexPath) !== expectedCurrentIndexSha256) {
        throw new Error('repository index changed before candidate index promotion');
    }
    fs.renameSync(indexLockPath, indexPath);
    transientPaths.delete(indexLockPath);
}

export function applyAdvancedRestorePlan(
    repoRoot: string,
    plan: AdvancedRestorePlan,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[],
    selectedUntrackedFiles: SplitRequiredWipUntrackedFileEvidence[],
    artifactSnapshots?: SplitRequiredWipRestoreArtifactSnapshots,
    recordRestore?: () => void
): string[] {
    const indexPath = currentIndexPath(repoRoot);
    const selectedPaths = selectedRestorePaths(selectedTrackedFiles, selectedUntrackedFiles);
    const freshnessViolation = validateRestorePlanFreshness(repoRoot, indexPath, plan, selectedPaths);
    if (freshnessViolation) {
        return [freshnessViolation];
    }
    let backup: RestoreBackup;
    try {
        backup = captureRestoreBackup(repoRoot, selectedPaths);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`three-way restore failed before mutation: ${message}`];
    }
    const rollbackFailures: string[] = [];
    try {
        const postBackupFreshnessViolation = validateRestorePlanFreshness(repoRoot, indexPath, plan, selectedPaths);
        if (postBackupFreshnessViolation) return [postBackupFreshnessViolation];
        applyCandidateFiles(
            repoRoot,
            plan,
            backup,
            selectedTrackedFiles,
            selectedUntrackedFiles,
            artifactSnapshots
        );
        const previousIndexPath = path.join(plan.tempRoot, 'previous.index');
        if (recordRestore) {
            fs.copyFileSync(indexPath, previousIndexPath, fs.constants.COPYFILE_EXCL);
            if (sha256FileRequired(previousIndexPath) !== plan.currentIndexSha256) {
                throw new Error('repository index changed before candidate index promotion');
            }
        }
        promoteCandidateIndex(
            indexPath,
            plan.candidateIndexPath,
            backup.transientPaths,
            plan.currentIndexSha256
        );
        try {
            recordRestore?.();
        } catch (error: unknown) {
            try {
                promoteCandidateIndex(indexPath, previousIndexPath, backup.transientPaths, sha256FileRequired(plan.candidateIndexPath));
            } catch (indexError: unknown) {
                plan.retainedIndexPath = previousIndexPath;
                const reason = indexError instanceof Error ? indexError.message : String(indexError);
                rollbackFailures.push(`index rollback failed: ${reason}. Previous index retained at ${previousIndexPath}`);
            }
            throw error;
        }
        return [];
    } catch (error: unknown) {
        try {
            restoreFromBackup(repoRoot, backup);
        } catch (rollbackError: unknown) {
            const message = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
            return [`three-way restore failed and rollback failed: ${message}`, ...rollbackFailures];
        }
        const message = error instanceof Error ? error.message : String(error);
        if (rollbackFailures.length) return [`three-way restore failed: ${message}`, ...rollbackFailures];
        return [`three-way restore failed without retained mutations: ${message}`];
    } finally {
        try {
            closeRestoreBackupHandles(backup);
        } finally {
            fs.closeSync(backup.store.descriptor);
        }
    }
}

function validateArtifactHash(
    repoRoot: string,
    label: string,
    artifactPath: string,
    expectedSha256: string
): string | null {
    if (!expectedSha256) {
        return `${label} sha256 is missing.`;
    }
    const relativePath = normalizeGitPath(path.relative(repoRoot, artifactPath));
    const snapshot = readAuthenticatedRepoFileSnapshot(
        repoRoot,
        relativePath,
        GIT_RESTORE_MAX_BUFFER_BYTES
    );
    if (!snapshot.exists || snapshot.content === null) {
        return `${label} artifact is missing: ${normalizePath(artifactPath)}`;
    }
    const actualSha256 = createHash('sha256').update(snapshot.content).digest('hex');
    return actualSha256 === expectedSha256
        ? null
        : `${label} sha256 mismatch: expected=${expectedSha256}; actual=${actualSha256}`;
}

function validateReferencedArtifact(
    repoRoot: string,
    label: string,
    inputPath: string,
    expectedSha256: string
): string | null {
    try {
        const artifactPath = resolveInputPathInsideRepo(repoRoot, inputPath, label);
        return validateArtifactHash(repoRoot, label, artifactPath, expectedSha256);
    } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
    }
}

export function validateManifestFileReferences(
    repoRoot: string,
    manifest: SplitRequiredWipManifest
): string[] {
    if (!isPlainRecord(manifest.patches)
        || !isPlainRecord(manifest.patches.staged)
        || !isPlainRecord(manifest.patches.unstaged)) {
        return ['WIP manifest patch references are missing or invalid.'];
    }
    const violations: string[] = [];
    for (const [label, patch] of [
        ['staged patch', manifest.patches.staged],
        ['unstaged patch', manifest.patches.unstaged]
    ] as const) {
        const violation = validateReferencedArtifact(repoRoot, label, patch.path, patch.sha256);
        if (violation) {
            violations.push(violation);
        }
    }
    for (const entry of manifest.untracked_files || []) {
        const label = `untracked artifact ${entry.path}`;
        const violation = validateReferencedArtifact(repoRoot, label, entry.artifact_path, entry.sha256);
        if (violation) {
            violations.push(violation);
        }
    }
    return violations;
}
