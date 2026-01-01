import { captureWorkspacePlannedFiles, assertWorkspacePlannedFilesCurrent } from '../../core/workspace-planned-files';
import { filterBuildOutputScopePaths } from '../../core/build-output-paths';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { countFileLines, stringSha256, normalizePath, joinOrchestratorPath } from '../shared/helpers';
import { canonicalPathList, pathListSha256 } from '../shared/canonical-path-list';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { parseNumstatZ, type GitNumstatEntry } from '../../core/git-path-output';
import {
    readStagedBlobFingerprints,
    type StagedBlobFingerprints
} from '../../core/staged-index-fingerprints';
import {
    buildGitChangeClassificationEvidence,
    classifyGitChanges,
    collectGitChangeClassificationSnapshot,
    deriveGitChangeClassification,
    normalizeGitRepoRelativePath,
    selectGitChangeClassificationLayers,
    type GitChangeClassificationResult,
    type GitChangeClassificationSnapshot,
    type GitChangeLayer
} from '../../core/git-change-classification';
import { isGeneratedOrchestratorLockPath } from '../locks/generated-lock-paths';
import { splitGeneratedRuntimeControlPlaneArtifacts } from '../shared/generated-runtime-artifacts';
import { isOrchestratorSourceCheckout } from '../protected-control-plane/protected-control-plane';
import { getSafeWorktreePathState, worktreeFileFrame } from '../workspace/worktree-path-state';
import {
    getSplitCheckpointWorkspaceSnapshot,
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope
} from '../split-required/split-checkpoint-scope';

export * from './compile-command-contract';
export * from './compile-root-coverage';
export * from './task-compile-declaration';

/**
 * Get output stats (warning and error line counts).
 */
export function getOutputStats(lines: string[]) {
    let warningLines = 0;
    let errorLines = 0;
    for (const line of lines) {
        if (/\bwarning\b/i.test(line)) warningLines++;
        if (/\berror\b/i.test(line)) errorLines++;
    }
    return { warningLines, errorLines };
}

/**
 * Extract the "new" file path from a numstat path-spec column.
 * Handles rename syntax: "old => new" and "{old => new}/suffix".
 */
export function extractNewPathFromNumstat(pathSpec: string): string {
    if (!pathSpec.includes(' => ')) return pathSpec;

    // Brace-style: "prefix/{old => new}/suffix" or "{old => new}"
    const braceMatch = pathSpec.match(/^(.*?)\{[^}]* => ([^}]*)\}(.*)$/);
    if (braceMatch) {
        return braceMatch[1] + braceMatch[2] + braceMatch[3];
    }

    // Simple style: "old => new"
    const arrowIndex = pathSpec.indexOf(' => ');
    return pathSpec.substring(arrowIndex + 4);
}

function getWorktreeContentFingerprint(repoRoot: string, relativePath: string): string {
    const normalized = normalizePath(relativePath);
    if (!normalized) {
        return 'missing';
    }
    const state = getSafeWorktreePathState(repoRoot, normalized);
    switch (state.status) {
        case 'file':
            return `${worktreeFileFrame(state.mode)}:${state.size ?? 0}:${state.sha256 || 'UNHASHABLE'}`;
        case 'directory':
            return state.nested_head ? `worktree:gitlink:${state.nested_head}` : 'worktree:dir';
        case 'symbolic_link':
            return [
                'worktree:symlink',
                state.size ?? 0,
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0,
                state.target_sha256 || 'UNHASHABLE'
            ].join(':');
        case 'unreviewable_symlink':
            return [
                'worktree:unreviewable_symlink',
                state.size ?? 0,
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0
            ].join(':');
        case 'outside_repo':
            return 'outside_repo';
        case 'special':
            return 'worktree:other';
        case 'missing':
        default:
            return 'missing';
    }
}

export function buildScopeContentFingerprint(
    repoRoot: string,
    source: string,
    changedFiles: string[],
    stagedBlobFingerprints?: StagedBlobFingerprints
): string | null {
    if (parseSplitCheckpointDetectionSource(source)) {
        if (changedFiles.length === 0) {
            return stringSha256('');
        }
        return getSplitCheckpointWorkspaceSnapshot(repoRoot, source, changedFiles).scope_content_sha256;
    }
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(source);
    const normalizedChangedFiles = canonicalPathList(changedFiles.map((entry) => normalizePath(entry)).filter(Boolean));
    const resolvedStagedBlobFingerprints = useStaged
        ? stagedBlobFingerprints || readStagedBlobFingerprints(repoRoot, normalizedChangedFiles)
        : undefined;
    const fingerprintEntries = normalizedChangedFiles
        .map((relativePath) => {
            const stagedFingerprint = useStaged
                ? resolvedStagedBlobFingerprints?.get(relativePath) || null
                : null;
            return `${relativePath}:${stagedFingerprint || getWorktreeContentFingerprint(repoRoot, relativePath)}`;
        });
    return stringSha256(fingerprintEntries.join('\n'));
}

export interface WorkspaceSnapshotGitGeneration {
    readonly repo_root: string;
    readPlannedScope(): void;
    readClassification(explicitUntrackedPaths: readonly string[]): GitChangeClassificationResult;
    readNumstat(useStaged: boolean): readonly GitNumstatEntry[];
    readStagedBlobFingerprints(relativePaths: readonly string[]): StagedBlobFingerprints;
}

const workspaceSnapshotGitGenerations = new WeakSet<WorkspaceSnapshotGitGeneration>();

function runWorkspaceSnapshotGitNumstat(repoRoot: string, args: string[], failMsg: string): GitNumstatEntry[] {
    const result = spawnSyncWithTimeout('git', ['-C', String(repoRoot), ...args], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024
    });
    if (result.timedOut) {
        throw new Error(`${failMsg} git timed out after ${DEFAULT_GIT_TIMEOUT_MS} ms.`);
    }
    if (result.error) {
        throw new Error(`${failMsg} ${result.error.message || result.error}`);
    }
    if (result.status !== 0 || result.signal || typeof result.stdout !== 'string') {
        const errText = String(result.stderr || '').trim();
        throw new Error(`${failMsg} git exited with code ${result.status}. ${errText}`);
    }
    return parseNumstatZ(String(result.stdout || ''));
}

function normalizeGenerationPaths(relativePaths: readonly string[]): string[] {
    return [...new Set(
        relativePaths
            .map((filePath) => normalizeGitRepoRelativePath(filePath))
            .filter((filePath): filePath is string => filePath !== null)
    )].sort();
}

export function createWorkspaceSnapshotGitGeneration(repoRoot: string): WorkspaceSnapshotGitGeneration {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const plannedFiles = captureWorkspacePlannedFiles(resolvedRepoRoot);
    const assertCurrent = () => assertWorkspacePlannedFilesCurrent(resolvedRepoRoot, plannedFiles);
    let classificationSnapshot: GitChangeClassificationSnapshot | null = null;
    const classifications = new Map<string, GitChangeClassificationResult>();
    const numstatByTarget = new Map<boolean, readonly GitNumstatEntry[]>();

    function readClassificationSnapshot(): GitChangeClassificationSnapshot {
        assertCurrent();
        classificationSnapshot ??= collectGitChangeClassificationSnapshot(resolvedRepoRoot, {
            plannedFiles, timeoutMs: DEFAULT_GIT_TIMEOUT_MS
        });
        return classificationSnapshot;
    }

    const generation = Object.freeze({
        repo_root: normalizePath(resolvedRepoRoot),
        readPlannedScope: assertCurrent,
        readClassification(explicitUntrackedPaths: readonly string[]): GitChangeClassificationResult {
            assertCurrent();
            const normalizedPaths = normalizeGenerationPaths(explicitUntrackedPaths);
            const key = normalizedPaths.join('\0');
            const cached = classifications.get(key);
            if (cached) return cached;
            const classification = deriveGitChangeClassification(
                resolvedRepoRoot,
                readClassificationSnapshot(),
                normalizedPaths, plannedFiles
            );
            classifications.set(key, classification);
            return classification;
        },
        readNumstat(useStaged: boolean): readonly GitNumstatEntry[] {
            assertCurrent();
            const cached = numstatByTarget.get(useStaged);
            if (cached) return cached;
            if (readClassificationSnapshot().classification.changes.length === 0) {
                const empty = Object.freeze([] as GitNumstatEntry[]);
                numstatByTarget.set(useStaged, empty);
                return empty;
            }
            const args = ['diff', '--numstat', '-z', '--diff-filter=ACDMRTUXB', useStaged ? '--cached' : 'HEAD'];
            const rows = Object.freeze(runWorkspaceSnapshotGitNumstat(
                resolvedRepoRoot,
                args,
                'Failed to collect changed files snapshot.'
            ).map((entry) => Object.freeze(entry)));
            numstatByTarget.set(useStaged, rows);
            return rows;
        },
        readStagedBlobFingerprints(relativePaths: readonly string[]): StagedBlobFingerprints {
            const snapshot = readClassificationSnapshot();
            const fingerprints = new Map<string, string>();
            for (const relativePath of normalizeGenerationPaths(relativePaths)) {
                const fingerprint = snapshot.stagedBlobFingerprints.get(relativePath);
                if (fingerprint) fingerprints.set(relativePath, fingerprint);
            }
            return fingerprints;
        }
    });
    workspaceSnapshotGitGenerations.add(generation);
    return generation;
}

function authenticateWorkspaceSnapshotGitGeneration(
    repoRoot: string,
    generation?: WorkspaceSnapshotGitGeneration
): WorkspaceSnapshotGitGeneration | null {
    if (!generation) return null;
    if (
        !workspaceSnapshotGitGenerations.has(generation)
        || path.resolve(generation.repo_root) !== path.resolve(repoRoot)
    ) {
        throw new Error('Workspace Git generation is not factory-authenticated for the requested repository root.');
    }
    generation.readPlannedScope();
    return generation;
}

function ignoredWorkspaceSnapshotPathMatcher(repoRoot: string, isSourceCheckout: boolean): (relativePath: string) => boolean {
    const snapshotCacheRelativePath = normalizePath(
        path.relative(repoRoot, joinOrchestratorPath(repoRoot, path.join('runtime', 'cache', 'workspace-snapshot.json')))
    );
    return (relativePath) => {
        const normalized = normalizePath(relativePath);
        return (!!normalized && normalized === snapshotCacheRelativePath) || (isSourceCheckout && isGeneratedOrchestratorLockPath(relativePath));
    };
}

function resolveExplicitSnapshotFiles(
    repoRoot: string,
    explicitChangedFiles: string[],
    isIgnoredPath: (relativePath: string) => boolean,
    generatedRuntimeSplitOptions: { isSourceCheckout: boolean }
) {
    const rawSplit = splitGeneratedRuntimeControlPlaneArtifacts(
        (explicitChangedFiles || []).map((filePath) => {
            const normalizedPath = normalizePath(filePath);
            return normalizedPath ? path.posix.normalize(normalizedPath) : '';
        }),
        generatedRuntimeSplitOptions
    );
    const allNormalized = [...new Set(
        rawSplit.reviewableFiles
            .map((f: string) => normalizeGitRepoRelativePath(f))
            .filter((f): f is string => f !== null)
    )]
        .filter((item: string) => !isIgnoredPath(item))
        .sort();
    const normalizedSplit = splitGeneratedRuntimeControlPlaneArtifacts(allNormalized, generatedRuntimeSplitOptions);
    const files = filterBuildOutputScopePaths(repoRoot, normalizedSplit.reviewableFiles);
    const includedFiles = new Set(files);
    return {
        files,
        ignoredBuildOutputFiles: normalizedSplit.reviewableFiles.filter(file => !includedFiles.has(file)).sort(),
        ignoredGeneratedRuntimeFiles: [
            ...rawSplit.ignoredGeneratedRuntimeFiles,
            ...normalizedSplit.ignoredGeneratedRuntimeFiles
        ]
    };
}

function collectChangedFileStats(
    repoRoot: string,
    numstatEntries: readonly GitNumstatEntry[],
    changedFiles: readonly string[],
    untrackedFiles: readonly string[],
    isIgnoredPath: (relativePath: string) => boolean
) {
    const changedFileSet = new Set(changedFiles);
    const changedFileStats: Record<string, { additions: number; deletions: number; changed_lines: number }> = {};
    let additionsTotal = 0, deletionsTotal = 0;
    for (const entry of numstatEntries) {
        const changedPath = normalizePath(entry.path);
        if (!changedPath || isIgnoredPath(changedPath)) continue;
        if (!changedFileSet.has(changedPath)) continue;
        const additions = entry.additions ?? 0;
        const deletions = entry.deletions ?? 0;
        additionsTotal += additions;
        deletionsTotal += deletions;
        changedFileStats[changedPath] = { additions, deletions, changed_lines: additions + deletions };
    }
    for (const item of untrackedFiles) {
        const additions = countWorktreeFileLines(repoRoot, item);
        additionsTotal += additions;
        changedFileStats[item] = { additions, deletions: 0, changed_lines: additions };
    }
    for (const item of changedFiles) {
        changedFileStats[item] ??= { additions: 0, deletions: 0, changed_lines: 0 };
    }
    return { changedFileStats, additionsTotal, deletionsTotal };
}

/**
 * Get workspace snapshot for scope validation.
 * Matches Python get_workspace_snapshot.
 */
export function getWorkspaceSnapshot(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[],
    gitGeneration?: WorkspaceSnapshotGitGeneration,
    foreignFiles?: ReadonlySet<string>
) {
    const authenticatedGitGeneration = authenticateWorkspaceSnapshotGitGeneration(repoRoot, gitGeneration);
    const source = (detectionSource || 'git_auto').trim().toLowerCase();
    if (parseSplitCheckpointDetectionSource(source)) {
        const snapshot = getSplitCheckpointWorkspaceSnapshot(repoRoot, source, explicitChangedFiles);
        return {
            ...snapshot,
            git_change_classification: null,
            authorized_files: snapshot.changed_files,
            authorized_files_count: snapshot.changed_files_count,
            ignored_build_output_files: [] as string[],
            ignored_build_output_files_count: 0,
            authorized_files_sha256: snapshot.changed_files_sha256
        };
    }
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(source);
    if (source === 'git_staged_only') includeUntracked = false;
    const generatedRuntimeSplitOptions = { isSourceCheckout: isOrchestratorSourceCheckout(repoRoot) };
    const isIgnoredPath = ignoredWorkspaceSnapshotPathMatcher(repoRoot, generatedRuntimeSplitOptions.isSourceCheckout);
    const explicitScope = resolveExplicitSnapshotFiles(repoRoot, explicitChangedFiles, isIgnoredPath, generatedRuntimeSplitOptions);
    const explicitFiles = source === 'explicit_changed_files' ? explicitScope.files : null;
    const ignoredBuildOutputFiles = explicitFiles ? explicitScope.ignoredBuildOutputFiles : [];

    const layerSelection = {
        layers: ['staged', ...(useStaged ? [] : ['unstaged' as const]),
            ...(includeUntracked ? ['untracked' as const] : [])] satisfies GitChangeLayer[],
        context: `workspace snapshot detection_source=${source}`
    };
    const explicitUntrackedPaths = explicitFiles && includeUntracked ? explicitFiles : [];
    const completeGitClassification = authenticatedGitGeneration
        ? authenticatedGitGeneration.readClassification(explicitUntrackedPaths)
        : classifyGitChanges(repoRoot, {
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
            explicitUntrackedPaths
        });
    const canonicalSplit = splitGeneratedRuntimeControlPlaneArtifacts(
        selectGitChangeClassificationLayers(completeGitClassification, { ...layerSelection, paths: explicitFiles ?? undefined })
            .effectiveChangedFiles
            .filter((item) => !isIgnoredPath(item) && !foreignFiles?.has(item)),
        generatedRuntimeSplitOptions
    );
    const ignoredGeneratedRuntimeFiles = canonicalPathList([
        ...explicitScope.ignoredGeneratedRuntimeFiles,
        ...canonicalSplit.ignoredGeneratedRuntimeFiles
    ]);
    const changedFiles = canonicalPathList(canonicalSplit.reviewableFiles);
    const gitChangeClassification = selectGitChangeClassificationLayers(completeGitClassification, {
        ...layerSelection, paths: changedFiles
    });

    // The stats step keeps only scope paths, so a long list never reaches the command line.
    const numstatEntries = explicitFiles?.length === 0 ? []
        : authenticatedGitGeneration
            ? authenticatedGitGeneration.readNumstat(useStaged)
            : runWorkspaceSnapshotGitNumstat(
                repoRoot,
                ['diff', '--numstat', '-z', '--diff-filter=ACDMRTUXB', useStaged ? '--cached' : 'HEAD'],
                explicitFiles ? 'Failed numstat' : 'Failed to collect changed files snapshot.'
            );
    const { changedFileStats, additionsTotal, deletionsTotal } = collectChangedFileStats(
        repoRoot, numstatEntries, changedFiles, includeUntracked ? gitChangeClassification.untrackedFiles : [], isIgnoredPath
    );

    const changedLinesTotal = additionsTotal + deletionsTotal;
    const filesFingerprint = pathListSha256(changedFiles);
    const authorizedFiles = explicitFiles ?? changedFiles;
    const authorizedFilesFingerprint = explicitFiles ? stringSha256(explicitFiles.join('\n')) : filesFingerprint;
    const contentFingerprint = buildScopeContentFingerprint(
        repoRoot,
        source,
        changedFiles,
        useStaged
            ? authenticatedGitGeneration?.readStagedBlobFingerprints(changedFiles)
            : undefined
    );
    const scopeFingerprint = stringSha256(
        `${source}|${useStaged}|${includeUntracked}|`
        + (explicitFiles ? `${explicitFiles.length}|${authorizedFilesFingerprint}|` : '')
        + `${changedFiles.length}|${changedLinesTotal}|${filesFingerprint}|${contentFingerprint}`
    );

    return {
        detection_source: source, use_staged: useStaged, include_untracked: !!includeUntracked,
        git_change_classification: buildGitChangeClassificationEvidence(gitChangeClassification),
        authorized_files: authorizedFiles,
        authorized_files_count: authorizedFiles.length,
        authorized_files_sha256: authorizedFilesFingerprint,
        changed_files: changedFiles, changed_files_count: changedFiles.length,
        ignored_build_output_files: ignoredBuildOutputFiles,
        ignored_build_output_files_count: ignoredBuildOutputFiles.length,
        ignored_generated_runtime_files: ignoredGeneratedRuntimeFiles,
        ignored_generated_runtime_files_count: ignoredGeneratedRuntimeFiles.length,
        additions_total: additionsTotal, deletions_total: deletionsTotal,
        changed_lines_total: changedLinesTotal,
        changed_file_stats: changedFileStats,
        changed_files_sha256: filesFingerprint,
        scope_content_sha256: contentFingerprint,
        scope_sha256: scopeFingerprint
    };
}

function countWorktreeFileLines(repoRoot: string, relativePath: string): number {
    const normalized = normalizePath(relativePath);
    if (!normalized || getSafeWorktreePathState(repoRoot, normalized).status !== 'file') {
        return 0;
    }
    return countFileLines(path.join(repoRoot, normalized));
}

function resolvePreflightContainingGitRoot(preflightPath: string): string {
    let candidate = path.dirname(path.resolve(preflightPath));
    while (true) {
        if (fs.existsSync(path.join(candidate, '.git'))) {
            return candidate;
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) {
            throw new Error('Unable to resolve a git root containing preflight artifact ' + preflightPath + '.');
        }
        candidate = parent;
    }
}

/**
 * Get preflight context for scope validation.
 */
export function getPreflightContext(preflightPath: string, taskId: string) {
    if (!preflightPath || !fs.existsSync(preflightPath)) {
        throw new Error(`Preflight artifact not found: ${preflightPath}`);
    }
    let preflightObject;
    try {
        preflightObject = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    } catch {
        throw new Error(`Preflight artifact is not valid JSON: ${preflightPath}`);
    }

    const preflightTaskId = String(preflightObject.task_id || '').trim();
    if (preflightTaskId && preflightTaskId !== taskId) {
        throw new Error(`TaskId '${taskId}' does not match preflight.task_id '${preflightTaskId}'.`);
    }
    if (!('changed_files' in preflightObject)) throw new Error('Preflight field `changed_files` is required.');
    if (!preflightObject.metrics || typeof preflightObject.metrics !== 'object') {
        throw new Error('Preflight field `metrics` is required.');
    }
    const metrics = preflightObject.metrics as Record<string, unknown>;
    if (!preflightObject.required_reviews || typeof preflightObject.required_reviews !== 'object') {
        throw new Error('Preflight field `required_reviews` is required.');
    }

    const preflightChangedFiles: string[] = [...new Set<string>(
        (preflightObject.changed_files || []).map((f: string) => normalizePath(String(f).replace(/\\/g, '/'))).filter(Boolean)
    )].sort();
    const preflightAuthorizedFiles: string[] = [...new Set<string>(
        (Array.isArray(preflightObject.authorized_files)
            ? preflightObject.authorized_files
            : preflightObject.changed_files || [])
            .map((f: string) => normalizePath(String(f).replace(/\\/g, '/')))
            .filter(Boolean)
    )].sort();

    const changedLinesTotal = metrics.changed_lines_total;
    if (typeof changedLinesTotal !== 'number' || changedLinesTotal < 0) {
        throw new Error('Preflight field `metrics.changed_lines_total` is required and must be non-negative.');
    }

    const detectionSource = String(preflightObject.detection_source || 'git_auto').trim() || 'git_auto';
    if (parseSplitCheckpointDetectionSource(detectionSource)) {
        resolveAuthenticatedSplitCheckpointPreflightScope(
            resolvePreflightContainingGitRoot(preflightPath),
            taskId,
            detectionSource,
            preflightChangedFiles
        );
    }
    const includeUntracked = parseSplitCheckpointDetectionSource(detectionSource)
        ? false
        : detectionSource.toLowerCase() !== 'git_staged_only';
    const scopeSha256 = typeof metrics.scope_sha256 === 'string'
        ? metrics.scope_sha256.trim().toLowerCase()
        : null;
    const scopeContentSha256 = typeof metrics.scope_content_sha256 === 'string'
        ? metrics.scope_content_sha256.trim().toLowerCase()
        : null;
    const actualChangedFilesSha256 = typeof metrics.actual_changed_files_sha256 === 'string'
        ? metrics.actual_changed_files_sha256.trim().toLowerCase()
        : null;

    return {
        preflight: preflightObject,
        task_id: taskId,
        detection_source: detectionSource,
        include_untracked: includeUntracked,
        authorized_files: preflightAuthorizedFiles,
        authorized_files_count: preflightAuthorizedFiles.length,
        changed_files: preflightChangedFiles,
        changed_files_count: preflightChangedFiles.length,
        changed_lines_total: changedLinesTotal,
        changed_files_sha256: actualChangedFilesSha256 || pathListSha256(preflightChangedFiles),
        scope_sha256: scopeSha256 || null,
        scope_content_sha256: scopeContentSha256 || null,
        budget_forecast: preflightObject.budget_forecast ?? null
    };
}
