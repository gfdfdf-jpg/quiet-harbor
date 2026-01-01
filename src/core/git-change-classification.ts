import { captureWorkspacePlannedFiles, type WorkspacePlannedFiles } from './workspace-planned-files';
import { readInvocationFileBytes } from './invocation-file-observation';
import { filterUntrackedBuildOutputPaths } from './build-output-paths';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { TextDecoder } from 'node:util';

import { runGitBinary } from './git-helpers';
import { parsePorcelainV1Z } from './git-path-output';
import { normalizeLineEndings } from './line-endings';
import { isPathInsideRoot, isPathRealpathInsideRoot } from './paths';
import { isInvocationReadObservationActive } from './invocation-read-observation';
import {
    compareOrdinal,
    GIT_EOL_CHANGE_POLICY,
    uniqueSorted,
    type GitChangeClassificationResult,
    type GitChangeKind,
    type GitChangeLayer,
    type GitLayerChangeClassification
} from './git-change-classification-model';
import {
    createGitCommandBudget,
    GIT_STATUS_MAX_BUFFER_BYTES,
    MAX_CLASSIFICATION_CONTENT_BYTES,
    readTrackedSnapshots,
    remainingGitCommandTimeoutMs,
    type ContentSnapshot,
    type GitCommandBudget,
    type TrackedSnapshotLookup
} from './git-tracked-content-snapshots';

export {
    GIT_EOL_CHANGE_POLICY,
    type GitChangeClassificationResult,
    type GitChangeKind,
    type GitChangeLayer,
    type GitContentClassification,
    type GitLayerChangeClassification
} from './git-change-classification-model';
export {
    buildGitChangeClassificationEvidence,
    normalizeGitChangeClassificationEvidence,
    type GitChangeClassificationEvidence
} from './git-change-classification-evidence';

export interface GitChangeClassificationOptions {
    timeoutMs?: number;
    plannedFiles?: WorkspacePlannedFiles;
    explicitUntrackedPaths?: readonly string[];
}

export interface GitChangeClassificationSnapshot {
    classification: GitChangeClassificationResult;
    trackedIndexPaths: ReadonlySet<string>;
    stagedBlobFingerprints: ReadonlyMap<string, string>;
}

export interface GitChangeLayerSelectionOptions {
    layers: readonly GitChangeLayer[];
    paths?: readonly string[];
    context?: string;
}

interface ParsedNameStatus {
    status: string;
    path: string;
    previousPath: string | null;
    changeKind: GitChangeKind;
}

interface ParsedPorcelainStatus {
    staged: ParsedNameStatus[];
    unstaged: ParsedNameStatus[];
    untracked: string[];
}

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const LAYER_ORDER: Record<GitChangeLayer, number> = {
    staged: 0,
    unstaged: 1,
    untracked: 2
};
const UNMERGED_STATUS_PAIRS = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

export function normalizeGitRepoRelativePath(filePath: string): string | null {
    const normalizedInput = String(filePath || '')
        .replace(/\\/gu, '/')
        .replace(/^\.\/+/u, '')
        .replace(/\/+/gu, '/')
        .trim();
    const normalized = path.posix.normalize(normalizedInput);
    if (
        !normalized
        || normalized === '.'
        || normalized.includes('\0')
        || normalized === '..'
        || normalized.startsWith('../')
        || path.posix.isAbsolute(normalized)
        || path.win32.isAbsolute(normalized)
    ) {
        return null;
    }
    return normalized;
}

function mapChangeKind(status: string): GitChangeKind {
    switch (status.charAt(0).toUpperCase()) {
        case 'A':
            return 'added';
        case 'C':
            return 'copied';
        case 'D':
            return 'deleted';
        case 'M':
            return 'modified';
        case 'R':
            return 'renamed';
        case 'T':
            return 'type_changed';
        case 'U':
            return 'unmerged';
        default:
            return 'unknown';
    }
}

function parsePorcelainStatus(output: Buffer): ParsedPorcelainStatus {
    const staged: ParsedNameStatus[] = [];
    const unstaged: ParsedNameStatus[] = [];
    const untracked: string[] = [];
    for (const { indexStatus: xStatus, worktreeStatus: yStatus, path: filePath, previousPath } of parsePorcelainV1Z(output)) {
        if (xStatus === '?' && yStatus === '?') {
            untracked.push(filePath);
            continue;
        }
        const statusPair = `${xStatus}${yStatus}`;
        if (UNMERGED_STATUS_PAIRS.has(statusPair)) {
            staged.push({
                status: statusPair,
                path: filePath,
                previousPath: null,
                changeKind: 'unmerged'
            });
            unstaged.push({
                status: statusPair,
                path: filePath,
                previousPath: null,
                changeKind: 'unmerged'
            });
            continue;
        }
        if (xStatus !== ' ' && xStatus !== '?') {
            staged.push({
                status: xStatus,
                path: filePath,
                previousPath: /[RC]/u.test(xStatus) ? previousPath : null,
                changeKind: mapChangeKind(xStatus)
            });
        }
        if (yStatus !== ' ' && yStatus !== '?') {
            unstaged.push({
                status: yStatus,
                path: filePath,
                previousPath: /[RC]/u.test(yStatus) ? previousPath : null,
                changeKind: mapChangeKind(yStatus)
            });
        }
    }
    return { staged, unstaged, untracked };
}

/** The HEAD and index paths whose contents decide how a tracked change is classified. */
function collectComparedTrackedPaths(porcelain: ParsedPorcelainStatus): { headPaths: Set<string>; indexPaths: Set<string> } {
    const headPaths = new Set<string>();
    const indexPaths = new Set<string>();
    for (const change of porcelain.staged) {
        if (change.changeKind === 'type_changed' || change.changeKind === 'unmerged') continue;
        headPaths.add(change.previousPath || change.path);
        indexPaths.add(change.path);
    }
    for (const change of porcelain.unstaged) {
        if (change.changeKind === 'type_changed' || change.changeKind === 'unmerged') continue;
        indexPaths.add(change.previousPath || change.path);
    }
    return { headPaths, indexPaths };
}

function readWorktreeSnapshot(repoRoot: string, filePath: string): ContentSnapshot {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(resolvedRoot, filePath);
    if (!isPathInsideRoot(resolvedRoot, resolvedPath)) {
        return { kind: 'unavailable', content: null };
    }
    try {
        const stat = fs.lstatSync(resolvedPath);
        if (stat.isSymbolicLink()) {
            return { kind: 'symlink', content: Buffer.from(fs.readlinkSync(resolvedPath), 'utf8') };
        }
        if (!isPathRealpathInsideRoot(resolvedRoot, resolvedPath)) {
            return { kind: 'unavailable', content: null };
        }
        if (!stat.isFile()) {
            return { kind: 'other', content: null };
        }
        if (stat.size > MAX_CLASSIFICATION_CONTENT_BYTES) {
            return { kind: 'unavailable', content: null };
        }
        const content = readInvocationFileBytes(resolvedPath);
        return content.length <= MAX_CLASSIFICATION_CONTENT_BYTES
            ? { kind: 'file', content }
            : { kind: 'unavailable', content: null };
    } catch (error: unknown) {
        const code = String((error as NodeJS.ErrnoException)?.code || '');
        return code === 'ENOENT' || code === 'ENOTDIR'
            ? { kind: 'missing', content: null }
            : { kind: 'unavailable', content: null };
    }
}

function decodeText(content: Buffer): string | null {
    if (content.includes(0)) {
        return null;
    }
    try {
        return UTF8_DECODER.decode(content);
    } catch {
        return null;
    }
}

function classifySnapshots(
    before: ContentSnapshot,
    after: ContentSnapshot
): Pick<GitLayerChangeClassification, 'contentClassification' | 'reason'> {
    if (before.kind === 'unavailable' || after.kind === 'unavailable') {
        return {
            contentClassification: 'metadata',
            reason: 'Content comparison is unavailable or would cross the repository realpath boundary; the Git-visible change stays dirty.'
        };
    }
    if (before.kind === 'other' || after.kind === 'other' || before.kind === 'symlink' || after.kind === 'symlink') {
        return {
            contentClassification: 'metadata',
            reason: 'The change involves a non-regular file or symbolic link; EOL classification is not applicable.'
        };
    }

    const beforeContent = before.content;
    const afterContent = after.content;
    const existingContent = beforeContent || afterContent;
    if (!beforeContent || !afterContent) {
        const binary = existingContent ? decodeText(existingContent) === null : false;
        return binary
            ? {
                contentClassification: 'binary',
                reason: `A binary file was ${beforeContent ? 'deleted' : 'added'}; it remains in effective dirty scope.`
            }
            : {
                contentClassification: 'content',
                reason: `A text file was ${beforeContent ? 'deleted' : 'added'}; it remains in effective dirty scope.`
            };
    }
    if (beforeContent.equals(afterContent)) {
        return {
            contentClassification: 'metadata',
            reason: 'Git reports a path or metadata change while the compared bytes are identical.'
        };
    }

    const beforeText = decodeText(beforeContent);
    const afterText = decodeText(afterContent);
    if (beforeText === null || afterText === null) {
        return {
            contentClassification: 'binary',
            reason: 'At least one compared version is binary or invalid UTF-8; EOL-only classification is not applied.'
        };
    }
    if (normalizeLineEndings(beforeText) === normalizeLineEndings(afterText)) {
        return {
            contentClassification: 'eol_only',
            reason: 'Raw text differs only by line endings; policy eol_only_is_dirty_v1 keeps the change in effective dirty scope.'
        };
    }
    return {
        contentClassification: 'content',
        reason: 'Text content still differs after line-ending normalization.'
    };
}

function classifyLayerChange(
    repoRoot: string,
    layer: Exclude<GitChangeLayer, 'untracked'>,
    change: ParsedNameStatus,
    snapshots: TrackedSnapshotLookup
): GitLayerChangeClassification {
    const changeKind = change.changeKind;
    const classificationBase = {
        path: change.path,
        previousPath: change.previousPath,
        layer,
        status: change.status,
        changeKind,
        includedInEffectiveScope: true as const
    };
    if (changeKind === 'type_changed' || changeKind === 'unmerged') {
        return {
            ...classificationBase,
            contentClassification: 'metadata',
            reason: `Git reports a ${changeKind.replace('_', ' ')} change; byte-level EOL classification is not applicable.`
        };
    }

    const beforePath = change.previousPath || change.path;
    const before = layer === 'staged'
        ? snapshots.head.get(beforePath) || { kind: 'missing', content: null }
        : snapshots.index.get(beforePath) || { kind: 'missing', content: null };
    const after = layer === 'staged'
        ? snapshots.index.get(change.path) || { kind: 'missing', content: null }
        : readWorktreeSnapshot(repoRoot, change.path);
    return {
        ...classificationBase,
        ...classifySnapshots(before, after)
    };
}

function readPorcelainStatus(repoRoot: string, budget: GitCommandBudget): ParsedPorcelainStatus {
    return parsePorcelainStatus(runGitBinary(repoRoot, [
        '--no-pager',
        'status',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
        '--ignore-submodules=none',
        '--renames'
    ], {
        maxBuffer: GIT_STATUS_MAX_BUFFER_BYTES,
        timeoutMs: remainingGitCommandTimeoutMs(budget)
    }));
}

/** Navigation reuses the observed porcelain response, including its end-of-command freshness check. */
export function observedIndexHasNoChanges(repoRoot: string): boolean {
    return isInvocationReadObservationActive()
        && readPorcelainStatus(repoRoot, createGitCommandBudget({})).staged.length === 0;
}

function readRelevantGitConfig(
    repoRoot: string,
    budget: GitCommandBudget
): GitChangeClassificationResult['gitConfig'] {
    const values = new Map<string, string>();
    const output = runGitBinary(repoRoot, [
        'config',
        '--null',
        '--get-regexp',
        '^core\.(autocrlf|eol|safecrlf)$'
    ], {
        allowFailure: true,
        allowedFailureExitCodes: [1],
        timeoutMs: remainingGitCommandTimeoutMs(budget)
    });
    for (const record of output.toString('utf8').split('\0')) {
        if (!record) continue;
        const separatorIndex = record.indexOf('\n');
        if (separatorIndex < 0) continue;
        values.set(record.slice(0, separatorIndex).toLowerCase(), record.slice(separatorIndex + 1));
    }
    return {
        autocrlf: values.get('core.autocrlf') || 'unset',
        eol: values.get('core.eol') || 'unset',
        safecrlf: values.get('core.safecrlf') || 'unset'
    };
}

function classifyUntrackedPath(filePath: string, worktree: ContentSnapshot): GitLayerChangeClassification {
    return {
        path: filePath,
        previousPath: null,
        layer: 'untracked',
        status: '?',
        changeKind: 'untracked',
        includedInEffectiveScope: true,
        ...classifySnapshots({ kind: 'missing', content: null }, worktree)
    };
}

function compareLayerChanges(left: GitLayerChangeClassification, right: GitLayerChangeClassification): number {
    return compareOrdinal(left.path, right.path) || LAYER_ORDER[left.layer] - LAYER_ORDER[right.layer];
}

function listChangedPaths(
    changes: readonly GitLayerChangeClassification[]
): Pick<GitChangeClassificationResult, 'effectiveChangedFiles' | 'stagedFiles' | 'unstagedFiles' | 'untrackedFiles' | 'eolOnlyFiles'> {
    const pathsOf = (selects: (change: GitLayerChangeClassification) => boolean) =>
        uniqueSorted(changes.filter(selects).map((change) => change.path));
    return {
        effectiveChangedFiles: pathsOf(() => true),
        stagedFiles: pathsOf((change) => change.layer === 'staged'),
        unstagedFiles: pathsOf((change) => change.layer === 'unstaged'),
        untrackedFiles: pathsOf((change) => change.layer === 'untracked'),
        eolOnlyFiles: pathsOf((change) => change.contentClassification === 'eol_only')
    };
}

function buildGitChangeClassificationResult(
    gitConfig: GitChangeClassificationResult['gitConfig'],
    changes: GitLayerChangeClassification[]
): GitChangeClassificationResult {
    return {
        policy: GIT_EOL_CHANGE_POLICY,
        gitConfig,
        audit: {
            effectiveDirty: changes.length > 0,
            reason: changes.length > 0
                ? `Git porcelain reported ${changes.length} staged, unstaged, or untracked layer change(s); all remain in effective dirty scope.`
                : `Git porcelain reported no effective changes under core.autocrlf=${gitConfig.autocrlf}, core.eol=${gitConfig.eol}, core.safecrlf=${gitConfig.safecrlf}.`
        },
        changes,
        ...listChangedPaths(changes)
    };
}

export function collectGitChangeClassificationSnapshot(
    repoRoot: string,
    options: Pick<GitChangeClassificationOptions, 'timeoutMs' | 'plannedFiles'> = {}
): GitChangeClassificationSnapshot {
    const budget = createGitCommandBudget(options);
    const porcelain = readPorcelainStatus(repoRoot, budget);
    const { headPaths, indexPaths } = collectComparedTrackedPaths(porcelain);
    const snapshots = readTrackedSnapshots(repoRoot, headPaths, indexPaths, budget);
    const staged = porcelain.staged
        .map((change) => classifyLayerChange(repoRoot, 'staged', change, snapshots));
    const unstaged = porcelain.unstaged
        .map((change) => classifyLayerChange(repoRoot, 'unstaged', change, snapshots));
    const untracked = filterUntrackedBuildOutputPaths(repoRoot, porcelain.untracked, options.plannedFiles)
        .map((filePath) => classifyUntrackedPath(filePath, readWorktreeSnapshot(repoRoot, filePath)));
    const changes = [...staged, ...unstaged, ...untracked].sort(compareLayerChanges);
    const gitConfig = readRelevantGitConfig(repoRoot, budget);

    return {
        classification: buildGitChangeClassificationResult(gitConfig, changes),
        trackedIndexPaths: snapshots.trackedIndexPaths,
        stagedBlobFingerprints: snapshots.stagedBlobFingerprints
    };
}

export function deriveGitChangeClassification(
    repoRoot: string,
    snapshot: GitChangeClassificationSnapshot,
    explicitPaths: readonly string[] = [],
    plannedFiles: WorkspacePlannedFiles = captureWorkspacePlannedFiles(repoRoot)
): GitChangeClassificationResult {
    const explicitUntrackedPaths = uniqueSorted(
        filterUntrackedBuildOutputPaths(repoRoot, explicitPaths
            .map(normalizeGitRepoRelativePath)
            .filter((filePath): filePath is string => filePath !== null), plannedFiles)
    );
    if (explicitUntrackedPaths.length === 0) {
        return snapshot.classification;
    }
    const changes = [...snapshot.classification.changes];
    const classifiedUntrackedPaths = new Set(snapshot.classification.untrackedFiles);
    for (const filePath of explicitUntrackedPaths) {
        if (snapshot.trackedIndexPaths.has(filePath) || classifiedUntrackedPaths.has(filePath)) {
            continue;
        }
        const worktree = readWorktreeSnapshot(repoRoot, filePath);
        if (worktree.kind !== 'file') {
            continue;
        }
        changes.push(classifyUntrackedPath(filePath, worktree));
    }
    changes.sort(compareLayerChanges);
    return buildGitChangeClassificationResult(snapshot.classification.gitConfig, changes);
}

export function classifyGitChanges(
    repoRoot: string,
    options: GitChangeClassificationOptions = {}
): GitChangeClassificationResult {
    const snapshot = collectGitChangeClassificationSnapshot(repoRoot, {
        timeoutMs: options.timeoutMs, plannedFiles: options.plannedFiles
    });
    return deriveGitChangeClassification(repoRoot, snapshot, options.explicitUntrackedPaths, options.plannedFiles);
}

export function selectGitChangeClassificationLayers(
    classification: GitChangeClassificationResult,
    options: GitChangeLayerSelectionOptions
): GitChangeClassificationResult {
    const selectedLayers = new Set(options.layers);
    const selectedPaths = options.paths ? new Set(options.paths) : null;
    const changes = classification.changes.filter((change) =>
        selectedLayers.has(change.layer)
        && (
            !selectedPaths
            || selectedPaths.has(change.path)
            || (change.previousPath !== null && selectedPaths.has(change.previousPath))
        )
    );
    const layerSummary = [...selectedLayers].sort(
        (left, right) => LAYER_ORDER[left] - LAYER_ORDER[right]
    ).join(', ') || 'none';
    const context = String(options.context || 'selected Git scope').trim() || 'selected Git scope';

    return {
        policy: classification.policy,
        gitConfig: { ...classification.gitConfig },
        audit: {
            effectiveDirty: changes.length > 0,
            reason: changes.length > 0
                ? `${context} selected ${changes.length} canonical Git layer change(s) from layers ${layerSummary}; all remain in effective dirty scope.`
                : `${context} selected no canonical Git changes from layers ${layerSummary} under core.autocrlf=${classification.gitConfig.autocrlf}, core.eol=${classification.gitConfig.eol}, core.safecrlf=${classification.gitConfig.safecrlf}.`
        },
        changes,
        ...listChangedPaths(changes)
    };
}
