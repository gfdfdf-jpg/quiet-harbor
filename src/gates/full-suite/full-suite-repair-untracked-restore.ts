import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync, statFileIdentitySync } from '../../core/file-stat';
import { resolveRepoPath } from './full-suite-repair-contracts';
import type { CapturedUntrackedFileEvidence } from './full-suite-repair-contracts';
import {
    assertPhysicalRepoContainment,
    assertSingleLinkIdentity,
    resolveInputPathInsideRepo,
    sameFileIdentity
} from './full-suite-repair-file-boundary';

export function restoreContainedUntrackedFile(params: {
    repoRoot: string;
    entry: CapturedUntrackedFileEvidence;
}): void {
    const artifactPath = resolveInputPathInsideRepo(
        params.repoRoot,
        params.entry.artifact_path,
        `untracked artifact ${params.entry.path}`
    );
    assertPhysicalRepoContainment(params.repoRoot, artifactPath, `untracked artifact ${params.entry.path}`);
    const artifactIdentityBeforeRead = statFileIdentitySync(artifactPath);
    assertSingleLinkIdentity(artifactIdentityBeforeRead, `untracked artifact ${params.entry.path}`);
    const artifactMode = artifactIdentityBeforeRead.mode & 0o777;
    if (artifactMode !== params.entry.mode) {
        throw new Error(
            `untracked artifact ${params.entry.path} mode mismatch: expected=${params.entry.mode.toString(8)}; actual=${artifactMode.toString(8)}`
        );
    }
    const artifactBytes = fs.readFileSync(artifactPath);
    const artifactIdentityAfterRead = statFileIdentitySync(artifactPath);
    if (!sameFileIdentity(artifactIdentityBeforeRead, artifactIdentityAfterRead)) {
        throw new Error(`untracked artifact identity changed while reading: ${params.entry.path}`);
    }
    assertSingleLinkIdentity(artifactIdentityAfterRead, `untracked artifact ${params.entry.path}`);
    if ((artifactIdentityAfterRead.mode & 0o777) !== params.entry.mode) {
        throw new Error(`untracked artifact mode changed while reading: ${params.entry.path}`);
    }
    const actualSha256 = createHash('sha256').update(artifactBytes).digest('hex');
    if (actualSha256 !== params.entry.sha256) {
        throw new Error(
            `untracked artifact ${params.entry.path} sha256 mismatch: expected=${params.entry.sha256}; actual=${actualSha256}`
        );
    }
    if (artifactBytes.byteLength !== params.entry.bytes) {
        throw new Error(
            `untracked artifact ${params.entry.path} byte count mismatch: expected=${params.entry.bytes}; actual=${artifactBytes.byteLength}`
        );
    }
    restoreContainedUntrackedBytes({
        repoRoot: params.repoRoot,
        entry: params.entry,
        content: artifactBytes
    });
}

function readTargetParentIdentity(targetParentPath: string, entryPath: string): fs.Stats {
    let identity: fs.Stats;
    try {
        identity = lstatFileIdentitySync(targetParentPath);
    } catch (error: unknown) {
        const code = error != null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code || '')
            : '';
        if (code === 'ENOENT') {
            throw new Error(
                `untracked restore target parent directory must already exist: ${entryPath}`
            );
        }
        throw error;
    }
    if (identity.isSymbolicLink() || !identity.isDirectory()) {
        throw new Error(
            `untracked restore target parent must be a physical directory: ${entryPath}`
        );
    }
    return identity;
}

/** An ancestor swapped while the target was created would let the open file live outside the validated parent. */
function assertTargetParentUnchanged(targetParentPath: string, expectedIdentity: fs.Stats, entryPath: string): void {
    const identity = lstatFileIdentitySync(targetParentPath);
    if (!sameFileIdentity(expectedIdentity, identity)) {
        throw new Error(`untracked restore target parent identity changed during creation: ${entryPath}`);
    }
    if (identity.isSymbolicLink() || !identity.isDirectory()) {
        throw new Error(
            `untracked restore target parent changed to a non-directory or symbolic link: ${entryPath}`
        );
    }
}

/** Undo a rejected restore: scrub the content, close the descriptor, unlink only the file this restore created. */
function discardRejectedTarget(
    targetPath: string,
    entryPath: string,
    created: { fd: number | null; identity: fs.Stats | null; contentWritten: boolean }
): string {
    let cleanupViolation = '';
    if (created.fd !== null && created.contentWritten) {
        try {
            fs.ftruncateSync(created.fd, 0);
            fs.fsyncSync(created.fd);
        } catch (scrubError: unknown) {
            const scrubMessage = scrubError instanceof Error ? scrubError.message : String(scrubError);
            cleanupViolation = `; failed to scrub rejected restore target ${entryPath}: ${scrubMessage}`;
        }
    }
    if (created.fd !== null) {
        try {
            fs.closeSync(created.fd);
        } catch (closeError: unknown) {
            const closeMessage = closeError instanceof Error ? closeError.message : String(closeError);
            cleanupViolation += `; failed to close rejected restore target ${entryPath}: ${closeMessage}`;
        }
    }
    if (created.identity) {
        try {
            const currentIdentity = statFileIdentitySync(targetPath);
            if (!sameFileIdentity(created.identity, currentIdentity)) {
                cleanupViolation += `; cleanup refused because target identity changed: ${entryPath}`;
            } else {
                fs.unlinkSync(targetPath);
            }
        } catch (cleanupError: unknown) {
            const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
            cleanupViolation += `; failed to clean up exclusively created target ${entryPath}: ${cleanupMessage}`;
        }
    }
    return cleanupViolation;
}

export function restoreContainedUntrackedBytes(params: {
    repoRoot: string;
    entry: CapturedUntrackedFileEvidence;
    content: Buffer;
}): void {
    const { repoRoot, entry } = params;
    const label = `untracked restore target ${entry.path}`;
    const targetPath = resolveRepoPath(repoRoot, entry.path);
    const targetParentPath = path.dirname(targetPath);
    const targetParentIdentity = readTargetParentIdentity(targetParentPath, entry.path);
    assertPhysicalRepoContainment(repoRoot, targetPath, label);

    let targetFd: number | null = null;
    let openedIdentity: fs.Stats | null = null;
    let contentWritten = false;
    try {
        const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        targetFd = fs.openSync(
            targetPath,
            fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR | noFollowFlag,
            0o600
        );
        openedIdentity = fs.fstatSync(targetFd);
        assertPhysicalRepoContainment(repoRoot, targetPath, label);
        assertTargetParentUnchanged(targetParentPath, targetParentIdentity, entry.path);
        const pathIdentity = statFileIdentitySync(targetPath);
        if (!sameFileIdentity(openedIdentity, pathIdentity)) {
            throw new Error(`untracked restore target identity changed during creation: ${entry.path}`);
        }
        assertSingleLinkIdentity(openedIdentity, label);
        assertSingleLinkIdentity(pathIdentity, label);
        fs.writeFileSync(targetFd, params.content);
        contentWritten = true;
        fs.fchmodSync(targetFd, entry.mode);
        fs.fsyncSync(targetFd);
        const finalOpenedIdentity = fs.fstatSync(targetFd);
        const finalPathIdentity = statFileIdentitySync(targetPath);
        assertPhysicalRepoContainment(repoRoot, targetPath, label);
        if (!sameFileIdentity(finalOpenedIdentity, finalPathIdentity)) {
            throw new Error(`untracked restore target identity changed after write: ${entry.path}`);
        }
        assertSingleLinkIdentity(finalOpenedIdentity, label);
        assertSingleLinkIdentity(finalPathIdentity, label);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const cleanupViolation = discardRejectedTarget(targetPath, entry.path, { fd: targetFd, identity: openedIdentity, contentWritten });
        targetFd = null;
        throw new Error(`${message}${cleanupViolation}`);
    } finally {
        if (targetFd !== null) {
            fs.closeSync(targetFd);
        }
    }
}
