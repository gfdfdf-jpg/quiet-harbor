import { restoreTrackedLineEndings } from './split-required-wip-line-endings';
import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import { lstatFileIdentitySync } from '../../core/file-stat';
import * as path from 'node:path';

import type { GitTreeEntry } from '../../core/git-helpers';
import {
    runWipGit as runGit,
    WIP_GIT_TIMEOUT_MS,
    WIP_GIT_MAX_BUFFER_BYTES
} from '../shared/wip-git';
import { readStableRepoFile, sameFileIdentity } from './split-required-wip-capture-files';
import { collectImplementationChanges } from './split-required-wip-capture-inventory';
import {
    assertRepositoryHead,
    validateWorkspaceMatchesPreparedCapture
} from './split-required-wip-capture-preparation';
import type {
    CapturedUntrackedSnapshot,
    PreparedSplitRequiredWipCapture
} from './split-required-wip-capture-preparation';
import { normalizeGitPath, resolveRepoPath } from './split-required-wip-contracts';

function removeFileIfExists(filePath: string): void {
    if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        fs.unlinkSync(filePath);
    }
}

function suspendTrackedChanges(
    repoRoot: string,
    changedFiles: string[],
    expectedBaseCommit: string,
    baseEntries: ReadonlyMap<string, GitTreeEntry>
): void {
    assertRepositoryHead(repoRoot, expectedBaseCommit);
    if (changedFiles.length === 0) {
        return;
    }
    runGit(repoRoot, ['reset', '--quiet', expectedBaseCommit, '--', ...changedFiles]);
    assertRepositoryHead(repoRoot, expectedBaseCommit);
    const headTrackedFiles = changedFiles.filter((relativePath) => baseEntries.has(relativePath));
    if (headTrackedFiles.length > 0) {
        runGit(repoRoot, ['checkout', '--quiet', expectedBaseCommit, '--', ...headTrackedFiles]);
        assertRepositoryHead(repoRoot, expectedBaseCommit);
    }
    for (const relativePath of changedFiles) {
        if (!baseEntries.has(relativePath)) {
            removeFileIfExists(resolveRepoPath(repoRoot, relativePath));
        }
    }
}

function validatePreparedCaptureSuspended(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture
): string[] {
    const violations: string[] = [];
    const remainingTracked = collectImplementationChanges(repoRoot);
    if (remainingTracked.all.length > 0) {
        violations.push(`tracked WIP remains after suspension: ${remainingTracked.all.join(', ')}`);
    }
    for (const relativePath of prepared.capturedUntrackedFiles) {
        if (fs.existsSync(resolveRepoPath(repoRoot, relativePath))) {
            violations.push(`untracked WIP remains after suspension: ${relativePath}`);
        }
    }
    return violations;
}

function runGitWithInput(repoRoot: string, args: string[], input: Buffer): void {
    childProcess.execFileSync('git', ['-C', repoRoot, ...args], {
        input,
        timeout: WIP_GIT_TIMEOUT_MS,
        maxBuffer: WIP_GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
    });
}

function restoreUntrackedSnapshot(
    repoRoot: string,
    snapshot: CapturedUntrackedSnapshot
): string[] {
    const targetPath = resolveRepoPath(repoRoot, snapshot.evidence.path);
    try {
        if (fs.existsSync(targetPath)) {
            const identity = lstatFileIdentitySync(targetPath);
            if (!identity.isFile()
                || identity.isSymbolicLink()
                || !fs.readFileSync(targetPath).equals(snapshot.content)) {
                return [`failed to restore untracked WIP after suspension failure: target changed for ${snapshot.evidence.path}`];
            }
            return [];
        }
        fs.mkdirSync(path.dirname(targetPath), { recursive: true });
        fs.writeFileSync(targetPath, snapshot.content, { flag: 'wx', mode: snapshot.sourceIdentity.mode & 0o777 });
        return [];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`failed to restore untracked WIP after suspension failure for ${snapshot.evidence.path}: ${message}`];
    }
}

export function rollbackSuspension(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture
): string[] {
    const violations: string[] = [];
    try {
        suspendTrackedChanges(
            repoRoot,
            prepared.trackedChanges.all,
            prepared.baseCommit,
            prepared.baseEntries
        );
        if (prepared.stagedPatch.content.byteLength > 0) {
            runGitWithInput(repoRoot, ['apply', '--check', '--index', '-'], prepared.stagedPatch.content);
            runGitWithInput(repoRoot, ['apply', '--cached', '-'], prepared.stagedPatch.content);
            runGitWithInput(repoRoot, ['apply', '-'], prepared.stagedPatch.content);
        }
        if (prepared.unstagedPatch.content.byteLength > 0) {
            runGitWithInput(repoRoot, ['apply', '--check', '-'], prepared.unstagedPatch.content);
            runGitWithInput(repoRoot, ['apply', '-'], prepared.unstagedPatch.content);
        }
        restoreTrackedLineEndings(repoRoot, prepared.manifest.tracked_files);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`failed to restore tracked WIP after suspension failure: ${message}`);
    }
    for (const snapshot of prepared.untracked) {
        violations.push(...restoreUntrackedSnapshot(repoRoot, snapshot));
    }
    if (violations.length === 0) {
        try {
            violations.push(...validateWorkspaceMatchesPreparedCapture(repoRoot, prepared, false));
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(`failed to verify restored WIP after suspension failure: ${message}`);
        }
    }
    return violations;
}

function suspendUntrackedSnapshot(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture,
    snapshot: CapturedUntrackedSnapshot
): void {
    const sourcePath = resolveRepoPath(repoRoot, snapshot.evidence.path);
    const currentSource = readStableRepoFile(
        repoRoot,
        snapshot.evidence.path,
        'captured untracked WIP source'
    );
    if (!sameFileIdentity(snapshot.sourceIdentity, currentSource.identity)
        || !currentSource.content.equals(snapshot.content)) {
        throw new Error(`captured untracked WIP source changed before suspension: ${snapshot.evidence.path}`);
    }
    const quarantinePath = path.join(
        prepared.captureRoot,
        'suspended-untracked',
        normalizeGitPath(snapshot.evidence.path)
    );
    fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
    if (fs.existsSync(quarantinePath)) {
        throw new Error(`untracked WIP quarantine target already exists: ${snapshot.evidence.path}`);
    }
    fs.renameSync(sourcePath, quarantinePath);
    const quarantinedIdentity = lstatFileIdentitySync(quarantinePath);
    if (!quarantinedIdentity.isFile()
        || quarantinedIdentity.isSymbolicLink()
        || !sameFileIdentity(snapshot.sourceIdentity, quarantinedIdentity)
        || !fs.readFileSync(quarantinePath).equals(snapshot.content)) {
        if (!fs.existsSync(sourcePath)) {
            fs.renameSync(quarantinePath, sourcePath);
        }
        throw new Error(`captured untracked WIP source changed before suspension: ${snapshot.evidence.path}`);
    }
    fs.unlinkSync(quarantinePath);
}

/** Removes the captured WIP from the checkout and proves that nothing of it is left. */
export function suspendPreparedWip(repoRoot: string, prepared: PreparedSplitRequiredWipCapture): void {
    suspendTrackedChanges(
        repoRoot,
        prepared.trackedChanges.all,
        prepared.baseCommit,
        prepared.baseEntries
    );
    for (const snapshot of prepared.untracked) {
        suspendUntrackedSnapshot(repoRoot, prepared, snapshot);
    }
    const suspensionViolations = validatePreparedCaptureSuspended(repoRoot, prepared);
    if (suspensionViolations.length > 0) {
        throw new Error(suspensionViolations.join(' '));
    }
}
