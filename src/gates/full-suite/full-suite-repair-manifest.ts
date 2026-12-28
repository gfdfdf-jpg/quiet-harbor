import * as childProcess from 'node:child_process';
import * as path from 'node:path';

import { runWipGit as runGit, WIP_GIT_TIMEOUT_MS, WIP_GIT_MAX_BUFFER_BYTES } from '../shared/wip-git';
import { isPlainRecord } from '../../core/records';
import {
    joinOrchestratorPath,
    normalizePath
} from '../shared/helpers';
import {
    LEGACY_WIP_MANIFEST_SCHEMA_VERSION,
    WIP_MANIFEST_SCHEMA_VERSION,
    normalizeGitPath,
    resolveRepoPath,
    stableTimestampSlug
} from './full-suite-repair-contracts';
import {
    parseRepairChildScopeEvidence
} from './full-suite-repair-child-scope';
import type {
    RepairWipManifest
} from './full-suite-repair-contracts';
import {
    isContainedPath,
    resolveInputPathInsideRepo
} from './full-suite-repair-file-boundary';

export {
    assertSingleLinkIdentity,
    isContainedPath,
    resolveInputPathInsideRepo,
    sameFileIdentity,
    sameFileSnapshot,
    validatePhysicalRepoContainment
} from './full-suite-repair-file-boundary';
export {
    restoreContainedUntrackedBytes,
    restoreContainedUntrackedFile
} from './full-suite-repair-untracked-restore';

export function getHeadCommit(repoRoot: string): string {
    return runGit(repoRoot, ['rev-parse', 'HEAD']).trim();
}

export function runGitStatus(repoRoot: string, args: string[], input?: Buffer): {
    status: number;
    stdout: string;
    stderr: string;
} {
    const result = childProcess.spawnSync('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        input,
        timeout: WIP_GIT_TIMEOUT_MS,
        maxBuffer: WIP_GIT_MAX_BUFFER_BYTES,
        windowsHide: true,
        stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe']
    });
    return {
        status: result.error || result.signal ? -1 : result.status ?? -1,
        stdout: String(result.stdout || ''),
        stderr: [String(result.stderr || ''), result.error?.message, result.signal && `Git terminated by ${result.signal}`].filter(Boolean).join('\n')
    };
}

export function gitFailureMessage(args: string[], result: { stdout: string; stderr: string }): string {
    return `git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim() || 'unknown git error'}`;
}

export function runGitWithInput(repoRoot: string, args: string[], input: Buffer): string {
    const result = runGitStatus(repoRoot, args, input);
    if (result.status !== 0) {
        throw new Error(gitFailureMessage(args, result));
    }
    return result.stdout;
}

export function validateManifestRelativePath(repoRoot: string, value: unknown, label: string): string[] {
    const candidate = typeof value === 'string' ? value.trim() : '';
    if (!candidate) {
        return [`${label} must be a non-empty repository-relative path.`];
    }
    if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/u.test(candidate) || /[\u0000-\u001F\u007F]/u.test(candidate)) {
        return [`${label} must be a safe repository-relative path: ${candidate}`];
    }
    try {
        resolveRepoPath(repoRoot, candidate);
    } catch (error: unknown) {
        return [error instanceof Error ? error.message : String(error)];
    }
    return [];
}

function validateManifestArtifactPath(repoRoot: string, value: unknown, label: string): string[] {
    const rawCandidate = typeof value === 'string' ? value : '';
    const candidate = rawCandidate.trim();
    if (!candidate) {
        return [`${label} must be a non-empty repository-contained path.`];
    }
    if (candidate !== rawCandidate || /[\u0000-\u001F\u007F]/u.test(candidate)) {
        return [`${label} must not contain surrounding whitespace or control characters.`];
    }
    if (!path.isAbsolute(candidate) && candidate.startsWith('-')) {
        return [`${label} must not be an option-like relative path: ${candidate}`];
    }
    try {
        resolveInputPathInsideRepo(repoRoot, candidate, label);
    } catch (error: unknown) {
        return [error instanceof Error ? error.message : String(error)];
    }
    return [];
}

function isCanonicalText(value: unknown): value is string {
    return typeof value === 'string'
        && value.length > 0
        && value === value.trim()
        && !/[\u0000-\u001F\u007F]/u.test(value);
}

function isCanonicalIsoUtcTimestamp(value: unknown): value is string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) {
        return false;
    }
    const timestamp = Date.parse(value);
    return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value;
}

export function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/iu.test(value);
}

function isGitObjectId(value: unknown): value is string {
    return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(value);
}

function sameResolvedPath(left: string, right: string): boolean {
    return path.relative(path.resolve(left), path.resolve(right)) === '';
}

function validateManifestCaptureOwnership(
    repoRoot: string,
    manifestPath: string,
    value: Record<string, unknown>
): string[] {
    if (!isCanonicalText(value.task_id) || !isCanonicalIsoUtcTimestamp(value.created_at_utc)) {
        return [];
    }
    const violations: string[] = [];
    const wipRoot = path.resolve(joinOrchestratorPath(repoRoot, path.join('runtime', 'wip')));
    const taskCaptureRoot = path.resolve(wipRoot, value.task_id, 'full-suite-repair');
    if (!isContainedPath(wipRoot, taskCaptureRoot) || taskCaptureRoot === wipRoot) {
        return ['WIP manifest task_id cannot resolve outside the canonical WIP capture root.'];
    }
    const captureLeaf = path.join(taskCaptureRoot, stableTimestampSlug(value.created_at_utc));
    const expectedManifestPath = path.join(captureLeaf, 'manifest.json');
    if (!sameResolvedPath(manifestPath, expectedManifestPath)) {
        violations.push(
            `WIP manifest path is not bound to its canonical capture leaf: expected=${normalizePath(expectedManifestPath)}.`
        );
    }
    if (isPlainRecord(value.patches)) {
        for (const [label, fileName] of [['staged', 'staged.patch'], ['unstaged', 'unstaged.patch']] as const) {
            const patch = value.patches[label];
            if (!isPlainRecord(patch) || typeof patch.path !== 'string') {
                continue;
            }
            try {
                const actualPatchPath = resolveInputPathInsideRepo(repoRoot, patch.path, `WIP manifest ${label} patch path`);
                const expectedPatchPath = path.join(captureLeaf, fileName);
                if (!sameResolvedPath(actualPatchPath, expectedPatchPath)) {
                    violations.push(
                        `WIP manifest ${label} patch path is not bound to its canonical capture artifact: expected=${normalizePath(expectedPatchPath)}.`
                    );
                }
            } catch {
                // The ordinary artifact-path validator reports malformed or escaping paths.
            }
        }
    }
    if (Array.isArray(value.untracked_files)) {
        value.untracked_files.forEach((entry, index) => {
            if (!isPlainRecord(entry)
                || typeof entry.path !== 'string'
                || typeof entry.artifact_path !== 'string'
                || validateManifestRelativePath(
                    repoRoot,
                    entry.path,
                    `WIP manifest untracked_files[${index}].path`
                ).length > 0) {
                return;
            }
            try {
                const actualArtifactPath = resolveInputPathInsideRepo(
                    repoRoot,
                    entry.artifact_path,
                    `WIP manifest untracked_files[${index}].artifact_path`
                );
                const expectedArtifactPath = path.join(
                    captureLeaf,
                    'untracked',
                    ...normalizeGitPath(entry.path).split('/')
                );
                if (!sameResolvedPath(actualArtifactPath, expectedArtifactPath)) {
                    violations.push(
                        `WIP manifest untracked_files[${index}].artifact_path is not bound to its canonical capture artifact: expected=${normalizePath(expectedArtifactPath)}.`
                    );
                }
            } catch {
                // The ordinary artifact-path validator reports malformed or escaping paths.
            }
        });
    }
    return violations;
}

function validateManifestIdentity(value: Record<string, unknown>): string[] {
    const violations: string[] = [];
    if (
        value.schema_version !== WIP_MANIFEST_SCHEMA_VERSION
        && value.schema_version !== LEGACY_WIP_MANIFEST_SCHEMA_VERSION
    ) {
        violations.push(
            `WIP manifest schema_version must be ${WIP_MANIFEST_SCHEMA_VERSION} `
            + `or legacy ${LEGACY_WIP_MANIFEST_SCHEMA_VERSION}.`
        );
    }
    if (value.status !== 'suspended') {
        violations.push('WIP manifest status must be suspended.');
    }
    if (!isCanonicalText(value.task_id)) {
        violations.push('WIP manifest task_id must be a non-empty string.');
    }
    return violations;
}

function validateManifestChildren(repoRoot: string, value: Record<string, unknown>): string[] {
    const violations: string[] = [];
    const childTaskIds = Array.isArray(value.child_task_ids)
        ? value.child_task_ids
        : [];
    if (childTaskIds.length < 1) {
        violations.push('WIP manifest child_task_ids must contain at least one repair child task id.');
    }
    if (!childTaskIds.every(isCanonicalText)) {
        violations.push('WIP manifest child_task_ids entries must be non-empty canonical strings.');
    }
    const normalizedChildTaskIds = childTaskIds.map((entry) => (
        typeof entry === 'string' ? entry.trim() : ''
    ));
    if (new Set(normalizedChildTaskIds).size !== normalizedChildTaskIds.length) {
        violations.push('WIP manifest child_task_ids entries must be unique.');
    }
    if (Object.prototype.hasOwnProperty.call(value, 'child_task_id')) {
        violations.push('WIP manifest child_task_id is not allowed; a repair handoff requires child_task_ids.');
    }
    if (value.schema_version === WIP_MANIFEST_SCHEMA_VERSION) {
        const childScopes = parseRepairChildScopeEvidence(
            repoRoot,
            value.child_scopes,
            normalizedChildTaskIds,
            'WIP manifest child_scopes'
        );
        violations.push(...childScopes.violations);
    } else if (Object.prototype.hasOwnProperty.call(value, 'child_scopes')) {
        violations.push(
            `legacy WIP manifest schema_version ${LEGACY_WIP_MANIFEST_SCHEMA_VERSION} must not claim child_scopes.`
        );
    }
    return violations;
}

function validateManifestEvidenceBindings(repoRoot: string, value: Record<string, unknown>): string[] {
    const violations: string[] = [];
    if (!isCanonicalIsoUtcTimestamp(value.created_at_utc)) {
        violations.push('WIP manifest created_at_utc must be a canonical ISO-8601 UTC timestamp.');
    }
    violations.push(...validateManifestArtifactPath(repoRoot, value.preflight_path, 'WIP manifest preflight_path'));
    violations.push(...validateManifestArtifactPath(
        repoRoot,
        value.full_suite_artifact_path,
        'WIP manifest full_suite_artifact_path'
    ));
    if (!isSha256(value.preflight_sha256)) {
        violations.push('WIP manifest preflight_sha256 must be a 64-character SHA-256 value.');
    }
    if (!isSha256(value.full_suite_artifact_sha256)) {
        violations.push('WIP manifest full_suite_artifact_sha256 must be a 64-character SHA-256 value.');
    }
    if (!isGitObjectId(value.base_commit)) {
        violations.push('WIP manifest base_commit must be a full Git object id.');
    }
    return violations;
}

function validateManifestPatches(repoRoot: string, patches: unknown): string[] {
    if (!isPlainRecord(patches) || !isPlainRecord(patches.staged) || !isPlainRecord(patches.unstaged)) {
        return ['WIP manifest patch references are missing or invalid.'];
    }
    const violations: string[] = [];
    for (const [label, patch] of [['staged', patches.staged], ['unstaged', patches.unstaged]] as const) {
        violations.push(...validateManifestArtifactPath(repoRoot, patch.path, `WIP manifest ${label} patch path`));
        if (!isSha256(patch.sha256)) {
            violations.push(`WIP manifest ${label} patch sha256 is invalid.`);
        }
        if (typeof patch.bytes !== 'number' || !Number.isSafeInteger(patch.bytes) || patch.bytes < 0) {
            violations.push(`WIP manifest ${label} patch bytes must be a non-negative safe integer.`);
        }
        if (typeof patch.empty !== 'boolean') {
            violations.push(`WIP manifest ${label} patch empty flag must be boolean.`);
        }
    }
    return violations;
}

function recordUniqueManifestPath(seenPaths: Set<string>, value: unknown, listName: string): string[] {
    if (typeof value !== 'string') {
        return [];
    }
    const normalizedPath = normalizeGitPath(value);
    if (seenPaths.has(normalizedPath)) {
        return [`WIP manifest ${listName} contains duplicate path: ${value}`];
    }
    seenPaths.add(normalizedPath);
    return [];
}

function validateManifestTrackedFiles(repoRoot: string, trackedFiles: unknown): string[] {
    if (!Array.isArray(trackedFiles)) {
        return ['WIP manifest tracked_files must be an array.'];
    }
    const violations: string[] = [];
    const seenPaths = new Set<string>();
    trackedFiles.forEach((entry, index) => {
        if (!isPlainRecord(entry)) {
            violations.push(`WIP manifest tracked_files[${index}] must be an object.`);
            return;
        }
        violations.push(...validateManifestRelativePath(repoRoot, entry.path, `WIP manifest tracked_files[${index}].path`));
        if (typeof entry.staged !== 'boolean' || typeof entry.unstaged !== 'boolean') {
            violations.push(`WIP manifest tracked_files[${index}] staged and unstaged flags must be boolean.`);
        } else if (!entry.staged && !entry.unstaged) {
            violations.push(`WIP manifest tracked_files[${index}] must belong to at least one captured patch.`);
        }
        if (entry.head_sha256 !== null && !isGitObjectId(entry.head_sha256)) {
            violations.push(
                `WIP manifest tracked_files[${index}].head_sha256 must be null or a full Git object id.`
            );
        }
        if (entry.worktree_sha256 !== null && !isSha256(entry.worktree_sha256)) {
            violations.push(
                `WIP manifest tracked_files[${index}].worktree_sha256 must be null or a 64-character SHA-256 value.`
            );
        }
        if (entry.head_sha256 === null && entry.worktree_sha256 === null) {
            violations.push(
                `WIP manifest tracked_files[${index}] cannot have both head_sha256 and worktree_sha256 set to null.`
            );
        }
        violations.push(...recordUniqueManifestPath(seenPaths, entry.path, 'tracked_files'));
    });
    return violations;
}

function validateManifestUntrackedFiles(repoRoot: string, untrackedFiles: unknown): string[] {
    if (!Array.isArray(untrackedFiles)) {
        return ['WIP manifest untracked_files must be an array.'];
    }
    const violations: string[] = [];
    const seenPaths = new Set<string>();
    untrackedFiles.forEach((entry, index) => {
        if (!isPlainRecord(entry)) {
            violations.push(`WIP manifest untracked_files[${index}] must be an object.`);
            return;
        }
        violations.push(...validateManifestRelativePath(repoRoot, entry.path, `WIP manifest untracked_files[${index}].path`));
        violations.push(...validateManifestArtifactPath(
            repoRoot,
            entry.artifact_path,
            `WIP manifest untracked_files[${index}].artifact_path`
        ));
        if (!isSha256(entry.sha256)) {
            violations.push(`WIP manifest untracked_files[${index}].sha256 is invalid.`);
        }
        if (typeof entry.bytes !== 'number' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
            violations.push(`WIP manifest untracked_files[${index}].bytes must be a non-negative safe integer.`);
        }
        if (typeof entry.mode !== 'number'
            || !Number.isSafeInteger(entry.mode)
            || entry.mode < 0
            || entry.mode > 0o777) {
            violations.push(`WIP manifest untracked_files[${index}].mode must be an integer between 0 and 0777.`);
        }
        violations.push(...recordUniqueManifestPath(seenPaths, entry.path, 'untracked_files'));
    });
    return violations;
}

function validateManifestUnrelatedUntrackedFiles(repoRoot: string, unrelatedFiles: unknown): string[] {
    if (!Array.isArray(unrelatedFiles)) {
        return ['WIP manifest unrelated_untracked_files must be an array of strings.'];
    }
    const seenPaths = new Set<string>();
    return unrelatedFiles.flatMap((entry, index) => [
        ...validateManifestRelativePath(
            repoRoot,
            entry,
            `WIP manifest unrelated_untracked_files[${index}]`
        ),
        ...recordUniqueManifestPath(seenPaths, entry, 'unrelated_untracked_files')
    ]);
}

export function parseRepairWipManifest(repoRoot: string, manifestPath: string, value: unknown): {
    manifest: RepairWipManifest | null;
    violations: string[];
} {
    if (!isPlainRecord(value) || value.kind !== 'full_suite_repair_wip') {
        return { manifest: null, violations: ['WIP manifest is missing or invalid.'] };
    }
    const violations = [
        ...validateManifestIdentity(value),
        ...validateManifestChildren(repoRoot, value),
        ...validateManifestEvidenceBindings(repoRoot, value),
        ...validateManifestPatches(repoRoot, value.patches),
        ...validateManifestTrackedFiles(repoRoot, value.tracked_files),
        ...validateManifestUntrackedFiles(repoRoot, value.untracked_files),
        ...validateManifestUnrelatedUntrackedFiles(repoRoot, value.unrelated_untracked_files),
        ...validateManifestCaptureOwnership(repoRoot, manifestPath, value)
    ];
    return violations.length > 0
        ? { manifest: null, violations }
        : { manifest: value as unknown as RepairWipManifest, violations: [] };
}
