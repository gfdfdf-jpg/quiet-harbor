import { captureLineEndings } from './split-required-wip-line-endings';
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { GitTreeEntry } from '../../core/git-helpers';
import { normalizePath } from '../shared/helpers';
import {
    readWipGitTreeEntries as readGitTreeEntriesForPaths,
    runWipGitBinary as runGitBinary
} from '../shared/wip-git';
import {
    createExclusiveCaptureRoot,
    readStableRepoFile,
    removePreparedCapture,
    sameFileIdentity,
    sha256Buffer,
    verifyCaptureFile,
    writeExclusiveCaptureFile
} from './split-required-wip-capture-files';
import type { CaptureFileSnapshot } from './split-required-wip-capture-files';
import { collectImplementationChanges } from './split-required-wip-capture-inventory';
import type { TrackedChangeFiles } from './split-required-wip-capture-inventory';
import {
    buildSplitRequiredWipManifest,
    MAX_RESTORE_ARTIFACT_BYTES,
    MAX_RESTORE_ARTIFACT_AGGREGATE_BYTES,
    getHeadCommit,
    normalizeGitPath,
    resolveInputPathInsideRepo,
    resolveRepoPath
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipGuardKind,
    SplitRequiredWipManifest,
    SplitRequiredWipPatchEvidence,
    SplitRequiredWipTrackedFileEvidence,
    SplitRequiredWipUntrackedFileEvidence
} from './split-required-wip-contracts';

export interface CapturedUntrackedSnapshot {
    evidence: SplitRequiredWipUntrackedFileEvidence;
    content: Buffer;
    sourceIdentity: fs.Stats;
    artifact: CaptureFileSnapshot;
}

export interface PreparedSplitRequiredWipCapture {
    captureRoot: string;
    captureRootIdentity: fs.Stats;
    baseCommit: string;
    manifestPath: string;
    manifestSha256: string;
    manifest: SplitRequiredWipManifest;
    trackedChanges: TrackedChangeFiles;
    capturedUntrackedFiles: string[];
    stagedPatch: CaptureFileSnapshot;
    unstagedPatch: CaptureFileSnapshot;
    manifestSnapshot: CaptureFileSnapshot;
    untracked: CapturedUntrackedSnapshot[];
    baseEntries: ReadonlyMap<string, GitTreeEntry>;
}

function buildPatchEvidence(snapshot: CaptureFileSnapshot): SplitRequiredWipPatchEvidence {
    return {
        path: normalizePath(snapshot.path),
        sha256: sha256Buffer(snapshot.content),
        bytes: snapshot.content.byteLength,
        empty: snapshot.content.byteLength === 0
    };
}

export function buildCurrentPatch(
    repoRoot: string,
    diffArgs: string[],
    relativePaths: Set<string>
): Buffer {
    const sortedPaths = [...relativePaths].sort();
    return sortedPaths.length === 0
        ? Buffer.alloc(0)
        : runGitBinary(repoRoot, [...diffArgs, '--', ...sortedPaths]);
}

function captureScopedPatch(
    repoRoot: string,
    diffArgs: string[],
    relativePaths: Set<string>,
    outputPath: string
): CaptureFileSnapshot {
    return writeExclusiveCaptureFile(outputPath, buildCurrentPatch(repoRoot, diffArgs, relativePaths));
}

function copyUntrackedTaskFile(
    repoRoot: string,
    captureRoot: string,
    relativePath: string,
    remainingBytes: number
): CapturedUntrackedSnapshot {
    const source = readStableRepoFile(repoRoot, relativePath, 'untracked capture source',
        Math.min(MAX_RESTORE_ARTIFACT_BYTES, remainingBytes));
    const content = source.content;
    const artifactPath = path.join(captureRoot, 'untracked', normalizeGitPath(relativePath));
    const artifact = writeExclusiveCaptureFile(artifactPath, content);
    return {
        evidence: {
            path: normalizeGitPath(relativePath),
            artifact_path: normalizePath(artifactPath),
            ...(process.platform !== 'win32' ? { mode: source.identity.mode & 0o777 } : {}),
            sha256: sha256Buffer(content),
            bytes: content.byteLength
        },
        content,
        sourceIdentity: source.identity,
        artifact
    };
}

export function assertRepositoryHead(repoRoot: string, expectedBaseCommit: string): void {
    const currentHead = getHeadCommit(repoRoot);
    if (currentHead !== expectedBaseCommit) {
        throw new Error(
            `repository HEAD changed during split-required WIP capture: expected ${expectedBaseCommit}; found ${currentHead}`
        );
    }
}

function describeTrackedFile(
    repoRoot: string,
    relativePath: string,
    trackedChanges: TrackedChangeFiles,
    baseEntries: ReadonlyMap<string, GitTreeEntry>
): SplitRequiredWipTrackedFileEvidence {
    let worktreeSha256: string | null = null;
    let endings: string | undefined;
    try {
        const { content } = readStableRepoFile(repoRoot, relativePath, 'tracked capture source');
        worktreeSha256 = sha256Buffer(content);
        endings = captureLineEndings(content);
    } catch (error: unknown) {
        const code = error instanceof Error
            ? (error as NodeJS.ErrnoException).code
            : undefined;
        if (code !== 'ENOENT') {
            throw error;
        }
    }
    return {
        path: relativePath,
        head_sha256: baseEntries.get(relativePath)?.objectId || null,
        worktree_sha256: worktreeSha256,
        ...(endings && { worktree_eol: endings }),
        staged: trackedChanges.staged.has(relativePath),
        unstaged: trackedChanges.unstaged.has(relativePath)
    };
}

function verifyUntrackedArtifact(repoRoot: string, entry: CapturedUntrackedSnapshot): void {
    const resolvedArtifactPath = resolveInputPathInsideRepo(
        repoRoot,
        entry.evidence.artifact_path,
        `untracked artifact ${entry.evidence.path}`
    );
    if (path.resolve(resolvedArtifactPath) !== path.resolve(entry.artifact.path)) {
        throw new Error(`captured untracked WIP artifact path changed: ${entry.evidence.path}`);
    }
    verifyCaptureFile(entry.artifact, `captured untracked WIP artifact ${entry.evidence.path}`);
}

export function prepareCapture(params: {
    repoRoot: string;
    taskId: string;
    guardKind: SplitRequiredWipGuardKind;
    guardReason: string;
    preflightPath: string;
    baseCommit: string;
    captureRoot: string;
    manifestPath: string;
    timestampUtc: string;
    trackedChanges: TrackedChangeFiles;
    capturedUntrackedFiles: string[];
    unrelatedVisibleUntrackedFiles: string[];
    ignoredRuntimeArtifacts: string[];
}): PreparedSplitRequiredWipCapture {
    let captureRootCreated = false;
    let captureRootIdentity: fs.Stats | undefined;
    try {
        captureRootIdentity = createExclusiveCaptureRoot(
            params.repoRoot,
            params.taskId,
            params.captureRoot
        );
        captureRootCreated = true;
        const stagedPatch = captureScopedPatch(
            params.repoRoot,
            ['diff', '--binary', '--cached'],
            params.trackedChanges.staged,
            path.join(params.captureRoot, 'staged.patch')
        );
        const unstagedPatch = captureScopedPatch(
            params.repoRoot,
            ['diff', '--binary'],
            params.trackedChanges.unstaged,
            path.join(params.captureRoot, 'unstaged.patch')
        );
        let remainingBytes = MAX_RESTORE_ARTIFACT_AGGREGATE_BYTES
            - stagedPatch.content.byteLength - unstagedPatch.content.byteLength;
        const untracked = params.capturedUntrackedFiles.map((relativePath) => {
            const file = copyUntrackedTaskFile(params.repoRoot, params.captureRoot, relativePath, remainingBytes);
            remainingBytes -= file.content.byteLength;
            return file;
        });
        const baseEntries = readGitTreeEntriesForPaths(
            params.repoRoot,
            params.baseCommit,
            params.trackedChanges.all
        );
        const trackedFiles = params.trackedChanges.all.map((relativePath) => (
            describeTrackedFile(params.repoRoot, relativePath, params.trackedChanges, baseEntries)
        ));
        const manifest = buildSplitRequiredWipManifest({
            repoRoot: params.repoRoot,
            taskId: params.taskId,
            guardKind: params.guardKind,
            guardReason: params.guardReason,
            timestampUtc: params.timestampUtc,
            manifestPath: params.manifestPath,
            preflightPath: params.preflightPath,
            stagedPatch: buildPatchEvidence(stagedPatch),
            unstagedPatch: buildPatchEvidence(unstagedPatch),
            trackedFiles,
            untrackedFiles: untracked.map((entry) => entry.evidence),
            unrelatedVisibleUntrackedFiles: params.unrelatedVisibleUntrackedFiles,
            ignoredRuntimeArtifacts: params.ignoredRuntimeArtifacts
        });
        if (manifest.base_commit !== params.baseCommit) {
            throw new Error(
                `repository HEAD changed while preparing split-required WIP capture: expected ${params.baseCommit}; found ${manifest.base_commit}`
            );
        }
        const manifestContent = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
        const manifestSnapshot = writeExclusiveCaptureFile(params.manifestPath, manifestContent);
        verifyCaptureFile(stagedPatch, 'captured staged WIP patch');
        verifyCaptureFile(unstagedPatch, 'captured unstaged WIP patch');
        for (const entry of untracked) {
            verifyUntrackedArtifact(params.repoRoot, entry);
        }
        verifyCaptureFile(manifestSnapshot, 'captured WIP manifest');
        return {
            captureRoot: params.captureRoot,
            captureRootIdentity,
            baseCommit: params.baseCommit,
            manifestPath: params.manifestPath,
            manifestSha256: sha256Buffer(manifestContent),
            manifest,
            trackedChanges: params.trackedChanges,
            capturedUntrackedFiles: params.capturedUntrackedFiles,
            stagedPatch,
            unstagedPatch,
            manifestSnapshot,
            untracked,
            baseEntries
        };
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        const cleanupViolations = captureRootCreated
            ? removePreparedCapture(
                params.repoRoot,
                params.taskId,
                params.captureRoot,
                captureRootIdentity
            )
            : [];
        throw new Error([message, ...cleanupViolations].join(' '));
    }
}

function describeUntrackedSourceDrift(
    repoRoot: string,
    entry: CapturedUntrackedSnapshot,
    requireOriginalIdentity: boolean
): string[] {
    const relativePath = entry.evidence.path;
    if (!fs.existsSync(resolveRepoPath(repoRoot, relativePath))) {
        return [`captured untracked WIP source is missing: ${relativePath}`];
    }
    try {
        const currentSource = readStableRepoFile(repoRoot, relativePath, 'captured untracked WIP source');
        if (requireOriginalIdentity && !sameFileIdentity(entry.sourceIdentity, currentSource.identity)) {
            return [`captured untracked WIP source identity changed after capture: ${relativePath}`];
        }
        return currentSource.content.equals(entry.content)
            && (currentSource.identity.mode & 0o777) === (entry.sourceIdentity.mode & 0o777)
            ? []
            : [`captured untracked WIP source changed after capture: ${relativePath}`];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`captured untracked WIP source validation failed for ${relativePath}: ${message}`];
    }
}

export function validateWorkspaceMatchesPreparedCapture(
    repoRoot: string,
    prepared: PreparedSplitRequiredWipCapture,
    requireOriginalUntrackedIdentity = true
): string[] {
    const violations: string[] = [];
    try {
        assertRepositoryHead(repoRoot, prepared.baseCommit);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(message);
    }
    try {
        verifyCaptureFile(prepared.stagedPatch, 'captured staged WIP patch');
        verifyCaptureFile(prepared.unstagedPatch, 'captured unstaged WIP patch');
        verifyCaptureFile(prepared.manifestSnapshot, 'captured WIP manifest');
        for (const entry of prepared.untracked) {
            verifyCaptureFile(entry.artifact, `captured untracked WIP artifact ${entry.evidence.path}`);
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`captured WIP evidence verification failed: ${message}`);
    }
    const currentTracked = collectImplementationChanges(repoRoot);
    const expectedStaged = [...prepared.trackedChanges.staged].sort();
    const expectedUnstaged = [...prepared.trackedChanges.unstaged].sort();
    if (JSON.stringify([...currentTracked.staged].sort()) !== JSON.stringify(expectedStaged)) {
        violations.push('staged WIP path set changed after capture.');
    }
    if (JSON.stringify([...currentTracked.unstaged].sort()) !== JSON.stringify(expectedUnstaged)) {
        violations.push('unstaged WIP path set changed after capture.');
    }
    const stagedPatch = buildCurrentPatch(
        repoRoot,
        ['diff', '--binary', '--cached'],
        prepared.trackedChanges.staged
    );
    if (!stagedPatch.equals(prepared.stagedPatch.content)) {
        violations.push('staged WIP content changed after capture.');
    }
    const unstagedPatch = buildCurrentPatch(
        repoRoot,
        ['diff', '--binary'],
        prepared.trackedChanges.unstaged
    );
    if (!unstagedPatch.equals(prepared.unstagedPatch.content)) {
        violations.push('unstaged WIP content changed after capture.');
    }
    for (const entry of prepared.untracked) {
        violations.push(...describeUntrackedSourceDrift(repoRoot, entry, requireOriginalUntrackedIdentity));
    }
    return violations;
}
