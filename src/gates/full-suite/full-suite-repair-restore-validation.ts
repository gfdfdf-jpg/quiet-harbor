import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { lstatFileIdentitySync } from '../../core/file-stat';

import { runGit } from '../../core/git-helpers';
import { splitNulRecords } from '../../core/git-path-output';
import { isPlainRecord } from '../../core/records';
import {
    normalizePath
} from '../shared/helpers';
import {
    normalizeGitPath,
    resolveRepoPath
} from './full-suite-repair-contracts';
import type {
    CapturedUntrackedFileEvidence,
    RepairWipManifest,
    RestoreMutationInspection,
    RestorePatchSnapshots
} from './full-suite-repair-contracts';
import {
    hasPatchContent,
    readImmutableRegularFileSnapshot
} from './full-suite-repair-capture';
import type {
    CaptureFileSnapshot
} from './full-suite-repair-capture';
import {
    getHeadCommit,
    gitFailureMessage,
    resolveInputPathInsideRepo,
    runGitStatus,
    sameFileIdentity,
    sameFileSnapshot,
    validatePhysicalRepoContainment
} from './full-suite-repair-manifest';
import { parsePatchNumstatRecords } from './full-suite-repair-patch-paths';

export {
    decodeGitExtendedHeaderPath,
    parsePatchExtendedPathRecords,
    parsePatchNumstatRecords
} from './full-suite-repair-patch-paths';

export function ensureCleanTrackedWorkspace(repoRoot: string): string[] {
    const violations: string[] = [];
    const unstaged = splitNulRecords(runGit(repoRoot, ['diff', '--name-only', '-z']));
    const staged = splitNulRecords(runGit(repoRoot, ['diff', '--name-only', '--cached', '-z']));
    if (unstaged.length > 0) {
        violations.push(`unstaged tracked changes exist: ${unstaged.join(', ')}`);
    }
    if (staged.length > 0) {
        violations.push(`staged changes exist: ${staged.join(', ')}`);
    }
    return violations;
}

export function validateManifestPatchBindings(
    repoRoot: string,
    manifest: RepairWipManifest,
    patchSnapshots: RestorePatchSnapshots
): {
    historyPaths: string[];
    violations: string[];
} {
    const historyPaths = new Set<string>();
    const violations: string[] = [];
    for (const [label, patch, flag] of [
        ['staged patch', manifest.patches.staged, 'staged'],
        ['unstaged patch', manifest.patches.unstaged, 'unstaged']
    ] as const) {
        const parsed = parsePatchNumstatRecords(repoRoot, patch, patchSnapshots[flag], label);
        violations.push(...parsed.violations);
        const manifestPaths = new Set(
            manifest.tracked_files
                .filter((entry) => entry[flag])
                .map((entry) => normalizeGitPath(entry.path))
        );
        if (hasPatchContent(patch) && manifestPaths.size === 0) {
            violations.push(`WIP manifest ${label} has content but no bound tracked_files entries.`);
        }
        if (!hasPatchContent(patch) && manifestPaths.size > 0) {
            violations.push(`WIP manifest ${label} is empty but tracked_files claims ${flag} changes.`);
        }
        for (const record of parsed.records) {
            record.paths.forEach((entry) => historyPaths.add(entry));
            if (!record.paths.every((entry) => manifestPaths.has(entry))) {
                violations.push(`${label} changed paths are not bound by tracked_files: ${record.paths.join(' -> ')}`);
            }
        }
        for (const manifestPath of manifestPaths) {
            if (!parsed.records.some((record) => record.paths.includes(manifestPath))) {
                violations.push(`WIP manifest tracked_files path is absent from ${label}: ${manifestPath}`);
            }
            historyPaths.add(manifestPath);
        }
    }
    return {
        historyPaths: [...historyPaths].sort(),
        violations
    };
}

export function validateDescendantRestoreHead(repoRoot: string, manifest: RepairWipManifest, trackedHistoryPaths: string[]): string[] {
    const currentHead = getHeadCommit(repoRoot);
    if (!manifest.base_commit) {
        return ['WIP manifest base_commit is missing.'];
    }
    if (currentHead === manifest.base_commit) {
        return [];
    }
    const violations: string[] = [];
    const ancestryArgs = ['merge-base', '--is-ancestor', manifest.base_commit, currentHead];
    const ancestry = runGitStatus(repoRoot, ancestryArgs);
    if (ancestry.status === 1) {
        return [`manifest base commit is not an ancestor of current HEAD: manifest=${manifest.base_commit}; current=${currentHead}`];
    }
    if (ancestry.status !== 0) {
        return [gitFailureMessage(ancestryArgs, ancestry)];
    }
    if (manifest.child_scopes) {
        const allowedRepairPaths = new Set(
            manifest.child_scopes.flatMap((scope) => scope.paths.map((entry) => normalizeGitPath(entry)))
        );
        const descendantPathsArgs = [
            '--literal-pathspecs',
            'diff',
            '--name-only',
            '--no-renames',
            '-z',
            `${manifest.base_commit}..${currentHead}`
        ];
        const descendantPaths = runGitStatus(repoRoot, descendantPathsArgs);
        if (descendantPaths.status !== 0) {
            violations.push(gitFailureMessage(descendantPathsArgs, descendantPaths));
        } else {
            const outOfScopePaths = splitNulRecords(descendantPaths.stdout)
                .map((entry) => normalizeGitPath(entry))
                .filter((entry) => !allowedRepairPaths.has(entry));
            if (outOfScopePaths.length > 0) {
                violations.push(
                    `repair child history escaped immutable scoped handoff: ${outOfScopePaths.join(', ')}`
                );
            }
        }
    }
    for (const trackedPath of trackedHistoryPaths) {
        const historyArgs = [
            '--literal-pathspecs',
            'log',
            '--full-history',
            '-m',
            '--no-renames',
            '--format=',
            '--name-only',
            '-z',
            `${manifest.base_commit}..${currentHead}`,
            '--',
            normalizeGitPath(trackedPath)
        ];
        const history = runGitStatus(repoRoot, historyArgs);
        if (history.status !== 0) {
            violations.push(gitFailureMessage(historyArgs, history));
        } else if (splitNulRecords(history.stdout).length > 0) {
            violations.push(`repair child commit overlaps suspended WIP path: ${trackedPath}`);
        }
    }
    return violations;
}

export function inspectRestoreMutationState(repoRoot: string, manifest: RepairWipManifest): RestoreMutationInspection {
    const referenceValidation = validateManifestFileReferences(repoRoot, manifest);
    const patchBindings = referenceValidation.violations.length === 0
        ? validateManifestPatchBindings(repoRoot, manifest, referenceValidation.patchSnapshots)
        : {
            historyPaths: manifest.tracked_files.map((entry) => normalizeGitPath(entry.path)),
            violations: []
        };
    const violations = [
        ...referenceValidation.violations,
        ...patchBindings.violations,
        ...validateDescendantRestoreHead(repoRoot, manifest, patchBindings.historyPaths),
        ...ensureCleanTrackedWorkspace(repoRoot)
    ];
    for (const entry of manifest.untracked_files) {
        const targetPath = resolveRepoPath(repoRoot, entry.path);
        violations.push(...validatePhysicalRepoContainment(repoRoot, targetPath, `untracked restore target ${entry.path}`));
        if (fs.existsSync(targetPath)) {
            violations.push(`untracked restore target already exists: ${entry.path}`);
        }
    }
    return {
        violations,
        patchSnapshots: referenceValidation.patchSnapshots
    };
}

export function scrubAndRemoveRestoredUntrackedFile(
    repoRoot: string,
    entry: CapturedUntrackedFileEvidence
): void {
    const targetPath = resolveRepoPath(repoRoot, entry.path);
    const containmentViolations = validatePhysicalRepoContainment(
        repoRoot,
        targetPath,
        `rollback target ${entry.path}`
    );
    if (containmentViolations.length > 0) {
        throw new Error(`rollback refused unsafe untracked restore target ${entry.path}: ${containmentViolations.join(' ')}`);
    }
    let identityBeforeOpen: fs.Stats;
    try {
        identityBeforeOpen = lstatFileIdentitySync(targetPath);
    } catch (error: unknown) {
        const code = error != null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code || '')
            : '';
        if (code === 'ENOENT') {
            return;
        }
        throw error;
    }
    if (!identityBeforeOpen.isFile()) {
        throw new Error(`rollback refused to remove changed untracked restore target: ${entry.path}`);
    }

    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let descriptor: number | null = null;
    try {
        descriptor = fs.openSync(targetPath, fs.constants.O_RDWR | noFollowFlag);
        const openedIdentity = fs.fstatSync(descriptor);
        if (!openedIdentity.isFile() || !sameFileIdentity(identityBeforeOpen, openedIdentity)) {
            throw new Error(`rollback target identity changed while opening: ${entry.path}`);
        }
        const content = fs.readFileSync(descriptor);
        const identityAfterRead = fs.fstatSync(descriptor);
        if (!sameFileSnapshot(openedIdentity, identityAfterRead)
            || (identityAfterRead.mode & 0o777) !== entry.mode
            || content.byteLength !== entry.bytes
            || createHash('sha256').update(content).digest('hex') !== entry.sha256) {
            throw new Error(`rollback refused to remove changed untracked restore target: ${entry.path}`);
        }

        // Scrub through the authenticated descriptor before unlinking the worktree name.
        // If another hard link appeared after restore validation, no link may retain WIP bytes.
        fs.ftruncateSync(descriptor, 0);
        fs.fsyncSync(descriptor);

        const finalContainmentViolations = validatePhysicalRepoContainment(
            repoRoot,
            targetPath,
            `rollback target ${entry.path}`
        );
        if (finalContainmentViolations.length > 0) {
            throw new Error(
                `rollback refused unsafe untracked restore target ${entry.path}: ${finalContainmentViolations.join(' ')}`
            );
        }
        const finalPathIdentity = lstatFileIdentitySync(targetPath);
        if (!sameFileIdentity(identityAfterRead, finalPathIdentity)) {
            throw new Error(`rollback target identity changed before removal: ${entry.path}`);
        }
        fs.unlinkSync(targetPath);
    } finally {
        if (descriptor !== null) {
            fs.closeSync(descriptor);
        }
    }
}

export function rollbackFullSuiteRepairRestore(params: {
    repoRoot: string;
    manifest: RepairWipManifest;
    patchSnapshots: RestorePatchSnapshots;
    stagedApplied: boolean;
    unstagedApplied: boolean;
    createdUntrackedFiles: CapturedUntrackedFileEvidence[];
}): string[] {
    const violations: string[] = [];
    for (const entry of [...params.createdUntrackedFiles].reverse()) {
        try {
            scrubAndRemoveRestoredUntrackedFile(params.repoRoot, entry);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(`failed to roll back untracked restore target ${entry.path}: ${message}`);
        }
    }
    for (const [applied, patch, kind, label, indexArgs] of [
        [params.unstagedApplied, params.manifest.patches.unstaged, 'unstaged', 'unstaged', []],
        [params.stagedApplied, params.manifest.patches.staged, 'staged', 'staged', ['--index']]
    ] as const) {
        if (!applied || !hasPatchContent(patch)) {
            continue;
        }
        try {
            const patchContent = params.patchSnapshots[kind];
            if (!patchContent) {
                violations.push(`failed to roll back ${label} WIP patch: validated content snapshot is unavailable.`);
                continue;
            }
            const args = ['apply', '--reverse', ...indexArgs, '-'];
            const result = runGitStatus(params.repoRoot, args, patchContent);
            if (result.status !== 0) {
                violations.push(`failed to roll back ${label} WIP patch: ${gitFailureMessage(args, result)}`);
            }
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(`failed to apply ${label} WIP rollback snapshot: ${message}`);
        }
    }
    return violations;
}

interface ManifestArtifactReference {
    label: string;
    artifactPath: string;
    expectedSha256: string;
    expectedBytes?: number;
    expectedEmpty?: boolean;
    expectedMode?: number;
}

/** The content is returned only when it matches everything the manifest declares about the artifact. */
function validateManifestArtifact(repoRoot: string, reference: ManifestArtifactReference): {
    content: Buffer | null;
    violations: string[];
} {
    const { label, artifactPath, expectedSha256, expectedBytes, expectedEmpty, expectedMode } = reference;
    const violations = validatePhysicalRepoContainment(repoRoot, artifactPath, label);
    if (violations.length > 0) {
        return { content: null, violations };
    }
    if (!expectedSha256) {
        return { content: null, violations: [`${label} sha256 is missing.`] };
    }
    if (!fs.existsSync(artifactPath)) {
        return { content: null, violations: [`${label} artifact is missing: ${normalizePath(artifactPath)}`] };
    }
    let artifactSnapshot: CaptureFileSnapshot;
    try {
        artifactSnapshot = readImmutableRegularFileSnapshot({
            repoRoot,
            filePath: artifactPath,
            label: `${label} artifact`
        });
        if (expectedMode !== undefined
            && (artifactSnapshot.identity.mode & 0o777) !== expectedMode) {
            violations.push(
                `${label} mode mismatch: expected=${expectedMode.toString(8)}; actual=${(artifactSnapshot.identity.mode & 0o777).toString(8)}`
            );
        }
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        violations.push(`${label} artifact cannot be read: ${message}`);
        return { content: null, violations };
    }
    const content = artifactSnapshot.content;
    if (expectedBytes !== undefined && content.byteLength !== expectedBytes) {
        violations.push(`${label} byte count mismatch: expected=${expectedBytes}; actual=${content.byteLength}`);
    }
    if (expectedEmpty !== undefined && expectedEmpty !== (content.byteLength === 0)) {
        violations.push(`${label} empty flag does not match artifact size.`);
    }
    const actualSha256 = createHash('sha256').update(content).digest('hex');
    if (actualSha256 !== expectedSha256) {
        violations.push(`${label} sha256 mismatch: expected=${expectedSha256}; actual=${actualSha256}`);
    }
    return { content: violations.length === 0 ? content : null, violations };
}

export function validateManifestFileReferences(repoRoot: string, manifest: RepairWipManifest): {
    violations: string[];
    patchSnapshots: RestorePatchSnapshots;
} {
    const violations: string[] = [];
    const patchSnapshots: RestorePatchSnapshots = {
        staged: null,
        unstaged: null
    };
    if (!isPlainRecord(manifest.patches)
        || !isPlainRecord(manifest.patches.staged)
        || !isPlainRecord(manifest.patches.unstaged)) {
        return {
            violations: ['WIP manifest patch references are missing or invalid.'],
            patchSnapshots
        };
    }
    for (const [label, artifactPathValue, expectedSha256] of [
        ['preflight', manifest.preflight_path, manifest.preflight_sha256],
        ['task-test validation', manifest.full_suite_artifact_path, manifest.full_suite_artifact_sha256]
    ] as const) {
        try {
            const artifactPath = resolveInputPathInsideRepo(repoRoot, artifactPathValue, `${label} artifact`);
            violations.push(...validateManifestArtifact(repoRoot, {
                label: `${label} artifact`,
                artifactPath,
                expectedSha256
            }).violations);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(message);
        }
    }
    for (const [kind, label, patch] of [
        ['staged', 'staged patch', manifest.patches.staged],
        ['unstaged', 'unstaged patch', manifest.patches.unstaged]
    ] as const) {
        try {
            const patchPath = resolveInputPathInsideRepo(repoRoot, patch.path, label);
            const validated = validateManifestArtifact(repoRoot, {
                label,
                artifactPath: patchPath,
                expectedSha256: patch.sha256,
                expectedBytes: patch.bytes,
                expectedEmpty: patch.empty
            });
            violations.push(...validated.violations);
            patchSnapshots[kind] = validated.content;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(message);
        }
    }
    for (const entry of manifest.untracked_files || []) {
        try {
            const artifactPath = resolveInputPathInsideRepo(repoRoot, entry.artifact_path, `untracked artifact ${entry.path}`);
            violations.push(...validateManifestArtifact(repoRoot, {
                label: `untracked artifact ${entry.path}`,
                artifactPath,
                expectedSha256: entry.sha256,
                expectedBytes: entry.bytes,
                expectedMode: entry.mode
            }).violations);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            violations.push(message);
        }
    }
    return { violations, patchSnapshots };
}
