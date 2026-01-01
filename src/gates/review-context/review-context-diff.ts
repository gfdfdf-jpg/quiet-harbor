import { filterBuildOutputScopePaths, filterUntrackedBuildOutputPaths } from '../../core/build-output-paths';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { splitNulRecords } from '../../core/git-path-output';
import {
    batchGitPathspecs, createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES, hasUnbornGitHead, readEmptyGitTreeId,
    readGitRenamePairs, type GitRenamePair
} from '../../core/git-helpers';
import { stringSha256 } from '../../gate-runtime/hash';
import { fileSha256, normalizePath } from '../shared/helpers';
import {
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope,
    type SplitCheckpointRange
} from '../split-required/split-checkpoint-scope';
import {
    buildPreflightStagedBaselineTrustFingerprint,
    readCachedGitDiffSummary,
    resolveSharedScopedDiffSummaryPath,
    writeCachedGitDiffSummary
} from './review-context-diff-cache';
import {
    isReviewableExplicitWorktreeFile,
    readWorktreeFileFingerprintEntry,
    renderUntrackedFileDiff
} from './review-context-worktree-files';

export { readReviewContextChangedFiles } from './review-context-changed-files';

export const REVIEW_CONTEXT_DIFF_MAX_CHARS = 60000;
export const REVIEW_CONTEXT_NON_CODE_PROMPT_DIFF_MAX_CHARS = 20000;
const REVIEW_CONTEXT_DIFF_COLLECTION_MAX_CHARS = 160000;

// core.quotePath=false keeps non-ASCII paths readable in reviewer diff headers and stats.
const GIT_NO_COLOR_GLOBAL_ARGS = ['-c', 'color.ui=false', '-c', 'core.quotePath=false'];
const GIT_DIFF_HARDENING_ARGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

export interface GitDiffSummary {
    stat: string | null;
    diff: string | null;
    diff_truncated: boolean;
    diff_char_count: number;
    command_status: number | null;
    source: string;
    error: string | null;
    cache_path: string | null;
    cached: boolean;
}

function toLiteralGitPathspecs(changedFiles: string[]): string[] {
    return changedFiles.map((filePath) => `:(literal)${filePath}`);
}

function runGitTextCommand(
    repoRoot: string,
    args: string[],
    maxChars: number,
    allowTruncatedOutput = false,
    maxBufferBytes = Math.max(8192, (Math.max(maxChars, 0) * 4) + 4096)
): { text: string | null; status: number | null; error: string | null; charCount: number; truncated: boolean } {
    try {
        const result = spawnSyncWithTimeout('git', [...GIT_NO_COLOR_GLOBAL_ARGS, ...args], {
            cwd: repoRoot,
            stdio: ['ignore', 'pipe', 'pipe'],
            encoding: 'utf8',
            maxBuffer: maxBufferBytes,
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS
        });
        const status = typeof result.status === 'number' ? result.status : null;
        const stdout = normalizeSpawnText(result.stdout);
        const stderr = normalizeGitDiagnosticStderr(normalizeSpawnText(result.stderr)).slice(0, 8000).trim() || null;
        const maxBufferHit = isSpawnMaxBufferError(result.error);
        const output = boundText(stdout, maxChars, maxBufferHit);
        if (result.timedOut) {
            return { ...output, status, error: `git timed out after ${DEFAULT_GIT_TIMEOUT_MS} ms.` };
        }
        // boundText marks a buffer overflow as truncated, so callers never read it as "no changes".
        if (maxBufferHit && allowTruncatedOutput) {
            return { ...output, status, error: null };
        }
        if (result.error) {
            return { ...output, status, error: result.error.message };
        }
        if (status !== 0) {
            return { ...output, status, error: stderr || `git exited with status ${status}` };
        }
        return { ...output, status, error: null };
    } catch (error) {
        return { text: null, status: null, error: error instanceof Error ? error.message : String(error), charCount: 0, truncated: false };
    }
}

/**
 * Runs a read-only per-path diff query once per pathspec batch, within one shared character budget. `diffArgs` are the
 * query's diff arguments without its output format; they pair renames so both sides share a batch.
 */
function runGitPathspecTextCommand(
    repoRoot: string,
    args: string[],
    pathspecs: string[],
    maxChars: number,
    allowTruncatedOutput: boolean,
    diffArgs: string[]
): ReturnType<typeof runGitTextCommand> {
    const readRenamePairs = (): GitRenamePair[] =>
        readGitRenamePairs(repoRoot, [...GIT_NO_COLOR_GLOBAL_ARGS, ...diffArgs], { timeoutMs: DEFAULT_GIT_TIMEOUT_MS });
    const [first, ...rest] = batchGitPathspecs(pathspecs, readRenamePairs);
    let combined = runGitTextCommand(repoRoot, [...args, '--', ...first], maxChars, allowTruncatedOutput);
    for (const batch of rest) {
        if (combined.error || combined.truncated) break;
        const usedChars = combined.text?.length ?? 0;
        if (allowTruncatedOutput && usedChars >= maxChars) {
            combined = { ...combined, truncated: true };
            break;
        }
        const result = runGitTextCommand(repoRoot, [...args, '--', ...batch], maxChars - usedChars, allowTruncatedOutput);
        combined = {
            text: `${combined.text ?? ''}${result.text ?? ''}` || null,
            status: result.status,
            error: result.error,
            charCount: combined.charCount + result.charCount,
            truncated: result.truncated
        };
    }
    return combined;
}

function normalizeSpawnText(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    if (Buffer.isBuffer(value)) {
        return value.toString('utf8');
    }
    return '';
}

function normalizeGitDiagnosticStderr(stderr: string): string {
    return stderr
        .split(/\r?\n/u)
        .filter((line) => !/^warning: in the working copy of '.+', LF will be replaced by CRLF the next time Git touches it$/u.test(line.trim()))
        .join('\n');
}

function isSpawnMaxBufferError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
        return false;
    }
    const code = 'code' in error ? String((error as { code?: unknown }).code || '') : '';
    const message = 'message' in error ? String((error as { message?: unknown }).message || '') : '';
    return code === 'ENOBUFS' || message.includes('maxBuffer');
}

function boundText(text: string, maxChars: number, forceTruncated = false): {
    text: string | null;
    charCount: number;
    truncated: boolean;
} {
    const effectiveMax = Math.max(maxChars, 0);
    const boundedText = text.slice(0, effectiveMax);
    return {
        text: boundedText.length > 0 ? boundedText : null,
        charCount: forceTruncated ? Math.max(text.length, effectiveMax + 1) : text.length,
        truncated: forceTruncated || text.length > effectiveMax
    };
}

function readTrackedGitFileSet(repoRoot: string, changedFiles: string[]): Set<string> {
    if (changedFiles.length === 0) {
        return new Set();
    }
    const output = readGitPathRecords(repoRoot, ['ls-files', '-z'], toLiteralGitPathspecs(changedFiles), 120000);
    return new Set(splitNulRecords(output)
        .map((entry) => normalizePath(entry))
        .filter(Boolean));
}

function readGitPathRecords(repoRoot: string, args: string[], pathspecs: string[], maxChars: number): string {
    // The whole listing is filtered here, so a long list never reaches the command line. Each queried file returns
    // about one record (path plus index metadata), so the limit on the selected records grows with the list.
    const limit = maxChars + pathspecs.reduce((total, pathspec) => total + pathspec.length + 64, 0);
    const result = runGitTextCommand(repoRoot, args, GIT_PATH_LISTING_MAX_BUFFER_BYTES, false,
        GIT_PATH_LISTING_MAX_BUFFER_BYTES);
    const inScope = pathspecs.length > 0
        ? createGitPathSelector(pathspecs.map((pathspec) => pathspec.replace(/^:\(literal\)/u, '')))
        : () => true;
    const text = splitNulRecords(result.text || '')
        .filter((record) => inScope(args.includes('-s') ? record.slice(record.indexOf('\t') + 1) : record))
        .map((record) => `${record}\0`).join('');
    if (result.error || result.truncated || text.length > limit) {
        throw new Error(`git ${args[0]} path query failed: ${result.error || 'output exceeded the path query limit'}`);
    }
    return text;
}

function buildUntrackedFileDiff(
    repoRoot: string,
    changedFiles: string[],
    maxChars: number,
    options: { includeExplicitIgnored?: boolean } = {}
): { text: string | null; charCount: number; truncated: boolean } {
    const literalPathspecs = toLiteralGitPathspecs(changedFiles);
    const untrackedOutput = readGitPathRecords(repoRoot,
        ['ls-files', '-z', '--others', '--exclude-standard'], literalPathspecs, maxChars);
    const visibleUntrackedFiles = splitNulRecords(untrackedOutput)
        .map((entry) => normalizePath(entry))
        .filter((entry) => entry.length > 0);
    const visibleUntrackedFileSet = new Set(visibleUntrackedFiles);
    const trackedFiles = options.includeExplicitIgnored === true
        ? readTrackedGitFileSet(repoRoot, changedFiles)
        : new Set<string>();
    const explicitIgnoredFiles = options.includeExplicitIgnored === true
        ? changedFiles
            .map((entry) => normalizePath(entry))
            .filter((entry) => entry.length > 0)
            .filter((entry) => !visibleUntrackedFileSet.has(entry))
            .filter((entry) => isReviewableExplicitWorktreeFile(repoRoot, entry, trackedFiles))
        : [];
    const untrackedFiles = filterUntrackedBuildOutputPaths(repoRoot,
        [...new Set([...visibleUntrackedFiles, ...explicitIgnoredFiles])]).sort();
    return renderUntrackedFileDiff(repoRoot, untrackedFiles, maxChars);
}

function buildGitDiffSummaryCacheKey(options: {
    preflightSha256: string | null;
    detectionSource: string;
    changedFiles: string[];
    source: string;
    statText: string | null;
    statStatus: number | null;
    statTruncated: boolean;
    contentFingerprint: string;
    stagedBaselineTrustFingerprint: string | null;
}): string {
    return stringSha256(JSON.stringify({
        schema_version: 1,
        max_chars: REVIEW_CONTEXT_DIFF_MAX_CHARS,
        collection_max_chars: REVIEW_CONTEXT_DIFF_COLLECTION_MAX_CHARS,
        hardening_args: GIT_DIFF_HARDENING_ARGS,
        preflight_sha256: options.preflightSha256,
        detection_source: options.detectionSource,
        changed_files: options.changedFiles,
        source: options.source,
        stat_text: options.statText,
        stat_status: options.statStatus,
        stat_truncated: options.statTruncated,
        content_fingerprint: options.contentFingerprint,
        staged_baseline_trust_fingerprint: options.stagedBaselineTrustFingerprint
    })) || '';
}

function getStagedChangedFileFingerprintEntries(repoRoot: string, changedFiles: string[]): Map<string, Record<string, unknown>> {
    const stagedEntries = new Map<string, Record<string, unknown>>();
    if (changedFiles.length === 0) {
        return stagedEntries;
    }
    const output = readGitPathRecords(repoRoot, ['ls-files', '-s', '-z'], toLiteralGitPathspecs(changedFiles), 120000);
    for (const line of splitNulRecords(output)) {
        const match = /^(\d+)\s+([0-9a-f]{40,64})\s+\d+\t([\s\S]+)$/.exec(line);
        if (!match) {
            continue;
        }
        const filePath = normalizePath(match[3] || '');
        if (!filePath) {
            continue;
        }
        stagedEntries.set(filePath, {
            path: filePath,
            status: 'staged',
            mode: match[1],
            object_id: String(match[2] || '').toLowerCase()
        });
    }
    return stagedEntries;
}

export function buildChangedFileFingerprintEntries(
    repoRoot: string,
    changedFiles: string[],
    options: { stagedScope?: boolean } = {}
): Record<string, unknown>[] {
    const resolvedRoot = path.resolve(repoRoot);
    const stagedEntries = options.stagedScope
        ? getStagedChangedFileFingerprintEntries(repoRoot, changedFiles)
        : new Map<string, Record<string, unknown>>();
    let realRoot: string | null = null;
    try {
        realRoot = fs.realpathSync.native(resolvedRoot);
    } catch {
        realRoot = null;
    }
    return changedFiles.map((relativeFile) => stagedEntries.get(normalizePath(relativeFile))
        ?? readWorktreeFileFingerprintEntry(resolvedRoot, realRoot, relativeFile));
}

function buildDiffCacheContentFingerprint(
    repoRoot: string,
    changedFiles: string[],
    diffBaseArgs: string[],
    literalPathspecs: string[],
    options: { stagedScope?: boolean } = {}
): string {
    // A truncated fingerprint still lists changes and every file digest below; it cannot read as no change.
    const rawResult = runGitPathspecTextCommand(repoRoot, [...diffBaseArgs, '--full-index', '--raw'], literalPathspecs, 20000, true,
        diffBaseArgs);
    if (rawResult.error) throw new Error(`git diff --raw failed: ${rawResult.error}`);
    return stringSha256(JSON.stringify({
        schema_version: 1,
        git_raw: rawResult.text,
        git_raw_status: rawResult.status,
        git_raw_truncated: rawResult.truncated,
        changed_file_fingerprints: buildChangedFileFingerprintEntries(repoRoot, changedFiles, {
            stagedScope: options.stagedScope === true
        })
    })) || '';
}

/** Maps the detection source to the compared trees and to whether untracked files join the diff. */
function resolveGitDiffTarget(detectionSource: string, splitCheckpointRange: SplitCheckpointRange | null): {
    targetArgs: string[];
    usesStagedScope: boolean;
    includeUntracked: boolean;
    source: string;
} {
    if (splitCheckpointRange) {
        return {
            targetArgs: [splitCheckpointRange.base_commit, splitCheckpointRange.checkpoint_commit],
            usesStagedScope: false,
            includeUntracked: false,
            source: 'git_diff_split_checkpoint'
        };
    }
    const usesStagedScope = detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
    const includeUntracked = detectionSource === 'git_staged_plus_untracked'
        || detectionSource === 'git_auto'
        || detectionSource === 'explicit_changed_files';
    return {
        targetArgs: usesStagedScope ? ['--cached'] : ['HEAD'],
        usesStagedScope,
        includeUntracked,
        source: usesStagedScope
            ? (includeUntracked ? 'git_diff_cached_plus_untracked' : 'git_diff_cached')
            : (includeUntracked ? 'git_diff_head_plus_untracked' : 'git_diff_head')
    };
}

/** Returns the diff arguments that worked: without any commit, the empty tree stands in for HEAD. */
function readGitDiffStat(repoRoot: string, targetArgs: string[], literalPathspecs: string[]): {
    diffBaseArgs: string[];
    statResult: ReturnType<typeof runGitTextCommand>;
} {
    let diffBaseArgs = ['diff', ...GIT_DIFF_HARDENING_ARGS, ...targetArgs];
    let statResult = runGitPathspecTextCommand(repoRoot, [...diffBaseArgs, '--stat'], literalPathspecs, 20000, true, diffBaseArgs);
    const gitOptions = { timeoutMs: DEFAULT_GIT_TIMEOUT_MS };
    if (statResult.status === 128 && targetArgs[0] === 'HEAD'
        && hasUnbornGitHead(repoRoot, gitOptions)) {
        diffBaseArgs = ['diff', ...GIT_DIFF_HARDENING_ARGS, readEmptyGitTreeId(repoRoot, gitOptions)];
        statResult = runGitPathspecTextCommand(repoRoot, [...diffBaseArgs, '--stat'], literalPathspecs, 20000, true, diffBaseArgs);
    }
    if (statResult.error) throw new Error(`git diff --stat failed: ${statResult.error}`);
    return { diffBaseArgs, statResult };
}

export function buildGitDiffSummary(
    repoRoot: string,
    changedFiles: string[],
    preflight: Record<string, unknown>,
    preflightPath: string
): GitDiffSummary {
    const detectionSource = String(preflight.detection_source || '').trim().toLowerCase();
    const splitCheckpointScope = parseSplitCheckpointDetectionSource(detectionSource)
        ? resolveAuthenticatedSplitCheckpointPreflightScope(repoRoot, preflight.task_id, detectionSource, changedFiles)
        : null;
    changedFiles = splitCheckpointScope
        ? splitCheckpointScope.changed_files
        : filterBuildOutputScopePaths(repoRoot, changedFiles);
    const cachePath = resolveSharedScopedDiffSummaryPath(preflightPath);
    if (changedFiles.length === 0) {
        return {
            stat: null,
            diff: null,
            diff_truncated: false,
            diff_char_count: 0,
            command_status: null,
            source: 'none',
            error: null,
            cache_path: normalizePath(cachePath),
            cached: false
        };
    }

    const { targetArgs, usesStagedScope, includeUntracked, source } = resolveGitDiffTarget(detectionSource, splitCheckpointScope);
    const literalPathspecs = toLiteralGitPathspecs(changedFiles);
    const { diffBaseArgs, statResult } = readGitDiffStat(repoRoot, targetArgs, literalPathspecs);
    const preflightSha256 = fileSha256(preflightPath);
    const contentFingerprint = buildDiffCacheContentFingerprint(repoRoot, changedFiles, diffBaseArgs, literalPathspecs, {
        stagedScope: usesStagedScope
    });
    const cacheKey = buildGitDiffSummaryCacheKey({
        preflightSha256,
        detectionSource,
        changedFiles,
        source,
        statText: statResult.text,
        statStatus: statResult.status,
        statTruncated: statResult.truncated,
        contentFingerprint,
        stagedBaselineTrustFingerprint: buildPreflightStagedBaselineTrustFingerprint(preflight)
    });
    const cached = readCachedGitDiffSummary(cachePath, cacheKey);
    if (cached) {
        return cached;
    }
    const untrackedDiff = includeUntracked
        ? buildUntrackedFileDiff(repoRoot, changedFiles, REVIEW_CONTEXT_DIFF_COLLECTION_MAX_CHARS, {
            includeExplicitIgnored: detectionSource === 'explicit_changed_files'
        })
        : { text: null, charCount: 0, truncated: false };
    const remainingTrackedDiffChars = Math.max(0, REVIEW_CONTEXT_DIFF_COLLECTION_MAX_CHARS - (untrackedDiff.text || '').length);
    const diffResult = runGitPathspecTextCommand(repoRoot, diffBaseArgs, literalPathspecs, remainingTrackedDiffChars, true,
        diffBaseArgs);
    if (diffResult.error) throw new Error(`git diff failed: ${diffResult.error}`);
    const fullDiff = [untrackedDiff.text, diffResult.text].filter(Boolean).join('\n');
    const diffTruncated = diffResult.truncated || untrackedDiff.truncated || fullDiff.length > REVIEW_CONTEXT_DIFF_MAX_CHARS;
    const summary = {
        stat: statResult.text,
        diff: fullDiff ? fullDiff.slice(0, REVIEW_CONTEXT_DIFF_COLLECTION_MAX_CHARS) : null,
        diff_truncated: diffTruncated,
        diff_char_count: diffResult.charCount + untrackedDiff.charCount,
        command_status: diffResult.status,
        source,
        error: diffResult.error || statResult.error,
        cache_path: normalizePath(cachePath),
        cached: false
    };
    if (!summary.error) {
        writeCachedGitDiffSummary(cachePath, cacheKey, preflightSha256, summary);
    }
    return summary;
}
