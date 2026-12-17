import { filterBuildOutputScopePaths, filterUntrackedBuildOutputPaths } from '../../core/build-output-paths';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { splitNulRecords } from '../../core/git-path-output';
import {
    batchGitPathspecs, createGitPathSelector, readGitRenamePairs, runGit, runGitDiffWithHeadFallback, type GitRenamePair
} from '../../core/git-helpers';
import { escapeRegExpLiteral } from '../../core/task-ids';
import { convertToGitPathspecs, filterDiffByHunks, parseUnifiedDiff, reassembleDiff, type DiffFileBlock } from '../../gate-runtime/scoped-diff';
import { withReviewArtifactLock, writeArtifactFileAtomically } from '../../gate-runtime/review-artifacts';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { normalizePath, resolveGitRoot, resolvePathInsideRepo, stringSha256, toStringArray, toPosix } from '../shared/helpers';
import { DEFAULT_GIT_TIMEOUT_MS } from '../../core/subprocess';
import { readReviewContextChangedFiles } from '../review-context/review-context-diff';
import {
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope
} from '../split-required/split-checkpoint-scope';
import type { WorkspaceSnapshot } from '../workspace/workspace-snapshot-cache';

const GIT_DIFF_HARDENING_ARGS = ['--no-ext-diff', '--no-textconv', '--no-color'];
export const SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS = 1024 * 1024;
export const SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS = 1024 * 1024;

/**
 * Resolve output path for scoped diff.
 */
export function resolveOutputPath(explicitOutputPath: string, preflightPath: string, reviewType: string, repoRoot: string): string {
    if (explicitOutputPath && explicitOutputPath.trim()) {
        return resolvePathInsideRepo(explicitOutputPath, repoRoot, { allowMissing: true }) as string;
    }
    const preflightDir = path.dirname(preflightPath);
    const baseName = path.basename(preflightPath, path.extname(preflightPath)).replace(/-preflight$/, '');
    return path.resolve(preflightDir, `${baseName}-${reviewType}-scoped.diff`);
}

/**
 * Resolve metadata path for scoped diff.
 */
export function resolveMetadataPath(explicitMetadataPath: string, preflightPath: string, reviewType: string, repoRoot: string): string {
    if (explicitMetadataPath && explicitMetadataPath.trim()) {
        return resolvePathInsideRepo(explicitMetadataPath, repoRoot, { allowMissing: true }) as string;
    }
    const preflightDir = path.dirname(preflightPath);
    const baseName = path.basename(preflightPath, path.extname(preflightPath)).replace(/-preflight$/, '');
    return path.resolve(preflightDir, `${baseName}-${reviewType}-scoped.json`);
}

function runGitDiffWithTargetArgs(
    gitRoot: string,
    targetArgs: string[],
    pathspecs: string[] | ((renamePairs: readonly GitRenamePair[]) => string[]),
    commandLabel: string
): string {
    // core.quotePath=false keeps non-ASCII paths readable in the reviewer patch headers.
    const gitArgs = ['-c', 'core.quotePath=false', 'diff', ...GIT_DIFF_HARDENING_ARGS, ...targetArgs];
    const options = { maxBuffer: 50 * 1024 * 1024, timeoutMs: DEFAULT_GIT_TIMEOUT_MS };
    try {
        let renamePairs: readonly GitRenamePair[] | undefined;
        const readRenamePairs = () => renamePairs ??= readGitRenamePairs(gitRoot, gitArgs, { timeoutMs: DEFAULT_GIT_TIMEOUT_MS });
        const selected = typeof pathspecs === 'function' ? pathspecs(readRenamePairs()) : pathspecs;
        return batchGitPathspecs(selected, readRenamePairs).map(batch => runGitDiffWithHeadFallback(gitRoot,
            batch.length > 0 ? [...gitArgs, '--', ...batch] : gitArgs, options)).join('');
    } catch (error) {
        throw new Error(`${commandLabel} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

/**
 * Run git diff and return stdout text.
 */
export function runGitDiff(gitRoot: string, useStaged: boolean, pathspecs: string[]): string {
    return runGitDiffWithTargetArgs(gitRoot, [useStaged ? '--staged' : 'HEAD'], pathspecs, 'git diff');
}

export function runGitSplitCheckpointDiff(
    gitRoot: string,
    baseCommit: string,
    checkpointCommit: string,
    pathspecs: string[]
): string {
    return runGitDiffWithTargetArgs(
        gitRoot,
        [baseCommit, checkpointCommit],
        pathspecs,
        'git split-checkpoint diff'
    );
}

function runGitText(gitRoot: string, args: string[]): string {
    return runGit(gitRoot, args, { maxBuffer: 50 * 1024 * 1024, timeoutMs: DEFAULT_GIT_TIMEOUT_MS });
}

function shouldIncludeUntracked(preflight: Record<string, unknown>): boolean {
    const detectionSource = String(preflight.detection_source || '').trim().toLowerCase();
    return detectionSource === 'explicit_changed_files'
        || detectionSource === 'git_auto'
        || detectionSource === 'git_staged_plus_untracked';
}

function getDetectionSource(preflight: Record<string, unknown>): string {
    return String(preflight.detection_source || '').trim().toLowerCase();
}

function usesStagedScope(preflight: Record<string, unknown>): boolean {
    const detectionSource = getDetectionSource(preflight);
    return detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked';
}

function normalizeOptionalHash(value: unknown): string | null {
    const trimmed = String(value || '').trim().toLowerCase();
    return trimmed ? trimmed : null;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function getStagedBaselineTrustMetadata(preflight: Record<string, unknown>): {
    status: string | null;
    violationsSha256: string | null;
    inputSha256: string | null;
} {
    const triggers = asPlainRecord(preflight.triggers);
    const status = String(triggers?.dirty_workspace_staged_baseline_trust_status || '').trim().toUpperCase() || null;
    const violations = Array.isArray(triggers?.dirty_workspace_staged_baseline_trust_violations)
        ? triggers.dirty_workspace_staged_baseline_trust_violations.map((entry) => String(entry || '')).filter(Boolean)
        : [];
    const inputSha256 = normalizeOptionalHash(triggers?.dirty_workspace_staged_baseline_trust_input_sha256);
    return {
        status,
        violationsSha256: stringSha256(violations.join('\n')),
        inputSha256
    };
}

function toLiteralGitPathspecs(pathspecs: string[]): string[] {
    return pathspecs.map((pathspec) => `:(literal)${pathspec}`);
}

function resolveGitRelativePath(gitRoot: string, relativeFile: string): string | null {
    const normalizedFile = normalizePath(relativeFile);
    if (
        !normalizedFile
        || normalizedFile === '.'
        || normalizedFile === '..'
        || normalizedFile.startsWith('../')
        || normalizedFile.endsWith('/..')
        || normalizedFile.includes('/../')
        || normalizedFile.startsWith(':')
        || path.isAbsolute(normalizedFile)
    ) {
        return null;
    }
    const resolvedGitRoot = path.resolve(gitRoot);
    const resolvedPath = path.resolve(resolvedGitRoot, normalizedFile);
    const relativeFromRoot = path.relative(resolvedGitRoot, resolvedPath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return null;
    }
    return resolvedPath;
}

function listUntrackedFiles(gitRoot: string, pathspecs: string[]): string[] {
    // The whole listing is filtered here, so a long list never reaches the command line.
    const selected = pathspecs.length > 0
        ? createGitPathSelector(pathspecs.map((pathspec) => pathspec.replace(/^:\(literal\)/u, '')))
        : () => true;
    const output = splitNulRecords(runGitText(gitRoot, ['ls-files', '-z', '--others', '--exclude-standard'])).filter(selected);
    return filterUntrackedBuildOutputPaths(gitRoot, output)
        .map((entry) => normalizePath(entry))
        .filter((entry) => entry.length > 0);
}

function readUntrackedFileBody(gitRoot: string, relativeFile: string, maxChars: number): { body: string; mode: string; truncated: boolean } | null {
    const absolutePath = resolveGitRelativePath(gitRoot, relativeFile);
    if (!absolutePath) {
        return null;
    }
    try {
        const stat = fs.lstatSync(absolutePath);
        if (stat.isSymbolicLink()) {
            return {
                mode: '120000',
                body: '+[untracked file content omitted: symbolic_link]',
                truncated: false
            };
        }
        if (!stat.isFile()) {
            return null;
        }
        const effectiveMaxChars = Math.max(0, maxChars);
        const file = fs.openSync(absolutePath, 'r');
        let content = '';
        let truncated = false;
        try {
            const buffer = Buffer.alloc(Math.min(stat.size, effectiveMaxChars + 4096));
            const bytesRead = fs.readSync(file, buffer, 0, buffer.length, 0);
            const bytes = buffer.subarray(0, bytesRead);
            let rawContent: string;
            try {
                if (bytes.includes(0)) throw new TypeError('Binary content');
                rawContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: bytesRead < stat.size });
            } catch {
                return { mode: '100644', body: '+[untracked file content omitted: binary]', truncated: false };
            }
            content = rawContent.slice(0, effectiveMaxChars);
            truncated = rawContent.length > effectiveMaxChars || stat.size > bytesRead;
        } finally {
            fs.closeSync(file);
        }
        const truncatedMarker = truncated
            ? `\n+[untracked file content truncated: ${stat.size} bytes exceeds scoped-diff untracked limit]`
            : '';
        return {
            mode: '100644',
            body: `${content.split(/\r?\n/).map((line) => `+${line}`).join('\n')}${truncatedMarker}`,
            truncated
        };
    } catch {
        return null;
    }
}

function buildUntrackedDiff(gitRoot: string, pathspecs: string[]): { text: string; files: string[]; truncated: boolean } {
    const untrackedFiles = listUntrackedFiles(gitRoot, pathspecs);
    const chunks: string[] = [];
    const includedFiles: string[] = [];
    let outputCharCount = 0;
    let truncated = false;
    for (const relativeFile of untrackedFiles) {
        const remainingChars = SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS - outputCharCount;
        if (remainingChars <= 0) {
            truncated = true;
            break;
        }
        const header = [
            `diff --git a/${relativeFile} b/${relativeFile}`,
            'new file mode 100644',
            '--- /dev/null',
            `+++ b/${relativeFile}`
        ].join('\n') + '\n';
        const markerReserveChars = 256;
        const fileBody = readUntrackedFileBody(
            gitRoot,
            relativeFile,
            Math.min(SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS, Math.max(0, remainingChars - header.length - markerReserveChars))
        );
        if (!fileBody) {
            continue;
        }
        const chunk = [
            `diff --git a/${relativeFile} b/${relativeFile}`,
            `new file mode ${fileBody.mode}`,
            '--- /dev/null',
            `+++ b/${relativeFile}`,
            fileBody.body
        ].join('\n');
        const boundedChunk = chunk.slice(0, remainingChars);
        chunks.push(boundedChunk);
        outputCharCount += boundedChunk.length;
        truncated = truncated || fileBody.truncated || chunk.length > boundedChunk.length;
        includedFiles.push(relativeFile);
    }
    return {
        text: chunks.join('\n'),
        files: includedFiles,
        truncated
    };
}

export function readClassificationChangedLines(
    repoRoot: string,
    snapshot: WorkspaceSnapshot
): ReadonlyMap<string, readonly string[]> {
    const changedLines = new Map<string, string[]>();
    for (const block of readTaskScopeDiff(repoRoot, snapshot)) {
        const lines = block.hunks.flatMap(hunk => hunk.lines.filter(line => /^[+-]/u.test(line)));
        changedLines.set(block.filePath, [...(changedLines.get(block.filePath) ?? []), ...lines]);
    }
    return changedLines;
}

export function readTaskScopeDiff(repoRoot: string, snapshot: WorkspaceSnapshot): DiffFileBlock[] {
    const files = new Set(snapshot.changed_files);
    if (files.size === 0) return [];

    // Only the scope and both sides of each whole-repository rename touching it are diffed, so Git pairs each renamed
    // destination with its source instead of reporting the entire destination as added; the blocks are filtered below.
    const checkpoint = parseSplitCheckpointDetectionSource(snapshot.detection_source);
    const target = checkpoint ? [checkpoint.base_commit, checkpoint.checkpoint_commit]
        : [snapshot.use_staged ? '--cached' : 'HEAD'];
    const diff = runGitDiffWithTargetArgs(repoRoot, [
        '--relative', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
        '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', ...target
    ], (renamePairs) => {
        const selected = new Set(files);
        for (const pair of renamePairs) if (pair.some(side => files.has(side))) pair.forEach(side => selected.add(side));
        return toLiteralGitPathspecs([...selected]);
    }, 'git classification diff');
    const blocks = parseUnifiedDiff(diff).filter(block => files.has(block.filePath) && !block.headerLines.some(line =>
        /^(?:Binary files |GIT binary patch$|(?:index |new file mode |deleted file mode )[^\n]*\b120000$)/u.test(line)));

    let remainingChars = SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS;
    for (const file of snapshot.git_change_classification?.untracked_files ?? []) {
        if (remainingChars <= 0) break;
        if (!files.has(file)) continue;
        const body = readUntrackedFileBody(repoRoot, file, Math.min(remainingChars, SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS));
        if (!body) continue;
        remainingChars -= body.body.length;
        if (body.truncated || body.body.startsWith('+[untracked file content omitted:')) continue;
        const lines = body.body.split('\n');
        blocks.push({ filePath: file, headerLines: [], hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, lines }] });
    }
    return blocks;
}

function filterDiffToChangedFiles(diffText: string, changedFiles: string[]): string {
    const allowedFiles = new Set(changedFiles.map((changedFile) => normalizePath(changedFile)));
    if (allowedFiles.size === 0) {
        return '';
    }
    const blocks = parseUnifiedDiff(diffText);
    if (blocks.length === 0) {
        return '';
    }
    return reassembleDiff(blocks.filter((block) => allowedFiles.has(normalizePath(block.filePath))));
}

export interface BuildScopedDiffOptions {
    reviewType: string;
    preflightPath: string;
    pathsConfigPath: string;
    outputPath: string;
    metadataPath: string;
    fullDiffPath?: string | null;
    repoRoot: string;
    useStaged?: boolean;
    hunkLevel?: boolean;
    /** When set, the preflight bytes this run reads must have this digest; a newer preflight is refused before any write. */
    expectedPreflightSha256?: string | null;
}

/**
 * Build a scoped diff for a specific review type.
 * Orchestrates git operations and writes artifacts.
 * Supports hunk-level filtering when `hunkLevel` is true.
 * Returns the metadata object.
 */
export function buildScopedDiff(options: BuildScopedDiffOptions) {
    const reviewType = options.reviewType;
    const preflightPath = options.preflightPath;
    const pathsConfigPath = options.pathsConfigPath;
    const outputPath = options.outputPath;
    const metadataPath = options.metadataPath;
    const fullDiffPath = options.fullDiffPath || null;
    const repoRoot = options.repoRoot;
    const hunkLevel = options.hunkLevel || false;

    const expectedPreflightSha256 = options.expectedPreflightSha256?.trim().toLowerCase();
    if (expectedPreflightSha256 === '') {
        throw new Error('--expected-preflight-sha256 must not be empty.');
    }
    const gitRepoRoot = resolveGitRoot(repoRoot);

    const preflightBytes = fs.readFileSync(preflightPath);
    const preflightSha256 = createHash('sha256').update(preflightBytes).digest('hex');
    if (expectedPreflightSha256 && preflightSha256 !== expectedPreflightSha256) {
        throw new Error(`Preflight changed after this scoped diff was selected (expected sha256 ${expectedPreflightSha256}, `
            + `found ${preflightSha256}). Nothing was written; rerun next-step.`);
    }
    const preflight = JSON.parse(preflightBytes.toString('utf8'));
    const detectionSource = getDetectionSource(preflight);
    const requestedSplitCheckpointRange = parseSplitCheckpointDetectionSource(detectionSource);
    const splitCheckpointScope = requestedSplitCheckpointRange
        ? resolveAuthenticatedSplitCheckpointPreflightScope(
            repoRoot,
            preflight.task_id,
            detectionSource,
            preflight.changed_files
        )
        : null;
    const splitCheckpointRange = splitCheckpointScope
        ? {
            base_commit: splitCheckpointScope.base_commit,
            checkpoint_commit: splitCheckpointScope.checkpoint_commit
        }
        : null;
    const changedFiles = splitCheckpointScope
        ? splitCheckpointScope.changed_files
        : filterBuildOutputScopePaths(repoRoot, readReviewContextChangedFiles(preflight.changed_files));
    const useStaged = splitCheckpointRange
        ? false
        : options.useStaged === undefined ? usesStagedScope(preflight) : options.useStaged === true;
    const useStagedSource = splitCheckpointRange
        ? 'split_checkpoint'
        : options.useStaged === undefined ? 'preflight_detection_source' : 'explicit_option';
    const preflightMetrics = asPlainRecord(preflight.metrics);
    const stagedBaselineTrustMetadata = getStagedBaselineTrustMetadata(preflight);
    const pathsConfig = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8'));
    const triggers = pathsConfig.triggers || {};
    const triggerRegexes = toStringArray(triggers[reviewType]);
    if (!triggerRegexes.length) {
        throw new Error(`No trigger regexes found for review type '${reviewType}' in ${pathsConfigPath}`);
    }
    const contentScopeFiles = reviewType === 'db' ? preflight.triggers?.db_strong_changed_files
        : reviewType === 'security' ? preflight.triggers?.security_changed_files : undefined;
    const contentScope = new Set(toStringArray(contentScopeFiles));
    triggerRegexes.push(...changedFiles.filter(file => contentScope.has(file))
        .map(file => `^${escapeRegExpLiteral(file)}$`));

    const matchedFiles = changedFiles.filter(
        p => matchAnyRegex(p, triggerRegexes, {
            skipInvalidRegex: true,
            invalidRegexContext: `review '${reviewType}'`,
            caseInsensitive: true
        })
    );

    let scopedDiffText = '';
    let fallbackToFullDiff = false;
    let fullDiffSource = 'none';
    const includeUntracked = !splitCheckpointRange && shouldIncludeUntracked(preflight);
    let untrackedFiles: string[] = [];
    let untrackedDiffTruncated = false;
    const changedFilePathspecs = toLiteralGitPathspecs(
        convertToGitPathspecs(changedFiles, toPosix(repoRoot), toPosix(gitRepoRoot))
    );

    if (matchedFiles.length > 0) {
        const gitPathspecs = toLiteralGitPathspecs(
            convertToGitPathspecs(matchedFiles, toPosix(repoRoot), toPosix(gitRepoRoot))
        );
        const trackedDiffText = splitCheckpointRange
            ? runGitSplitCheckpointDiff(
                gitRepoRoot,
                splitCheckpointRange.base_commit,
                splitCheckpointRange.checkpoint_commit,
                gitPathspecs
            )
            : runGitDiff(gitRepoRoot, useStaged, gitPathspecs);
        const untrackedDiff = includeUntracked
            ? buildUntrackedDiff(gitRepoRoot, gitPathspecs)
            : { text: '', files: [], truncated: false };
        untrackedFiles = [...new Set([...untrackedFiles, ...untrackedDiff.files])].sort();
        untrackedDiffTruncated = untrackedDiffTruncated || untrackedDiff.truncated;
        scopedDiffText = [trackedDiffText, untrackedDiff.text].filter((text) => text.trim()).join('\n');
        if (!scopedDiffText.trim()) fallbackToFullDiff = true;
    } else {
        fallbackToFullDiff = changedFiles.length > 0;
    }

    let outputDiffText = scopedDiffText;
    if (fallbackToFullDiff) {
        let artifactDiffText = '';
        if (fullDiffPath && fs.existsSync(fullDiffPath) && fs.statSync(fullDiffPath).isFile()) {
            artifactDiffText = filterDiffToChangedFiles(fs.readFileSync(fullDiffPath, 'utf8'), changedFiles);
        }
        if (artifactDiffText.trim()) {
            outputDiffText = artifactDiffText;
            fullDiffSource = 'artifact_scoped';
        } else {
            const trackedFullDiffText = splitCheckpointRange
                ? runGitSplitCheckpointDiff(
                    gitRepoRoot,
                    splitCheckpointRange.base_commit,
                    splitCheckpointRange.checkpoint_commit,
                    changedFilePathspecs
                )
                : runGitDiff(gitRepoRoot, useStaged, changedFilePathspecs);
            const untrackedFullDiff = includeUntracked
                ? buildUntrackedDiff(gitRepoRoot, changedFilePathspecs)
                : { text: '', files: [], truncated: false };
            untrackedFiles = [...new Set([...untrackedFiles, ...untrackedFullDiff.files])].sort();
            untrackedDiffTruncated = untrackedDiffTruncated || untrackedFullDiff.truncated;
            outputDiffText = [trackedFullDiffText, untrackedFullDiff.text].filter((text) => text.trim()).join('\n');
            fullDiffSource = includeUntracked && untrackedFullDiff.files.length > 0
                ? 'git_plus_untracked'
                : 'git';
        }
    }

    let hunkFilterResult = null;
    if (hunkLevel && outputDiffText && outputDiffText.trim()) {
        const filterResult = filterDiffByHunks(outputDiffText, triggerRegexes, {
            reviewType
        });
        // Always apply hunk filtering result, even if it produces empty output
        if (filterResult.hunkLevelFiltered) {
            outputDiffText = filterResult.filteredDiffText;
        }
        hunkFilterResult = {
            total_file_blocks: filterResult.totalFileBlocks,
            included_file_blocks: filterResult.includedFileBlocks,
            total_hunks: filterResult.totalHunks,
            included_hunks: filterResult.includedHunks,
            hunk_level_filtered: filterResult.hunkLevelFiltered
        };
    }

    let outputPayload = outputDiffText || '';
    if (outputPayload && !outputPayload.endsWith('\n')) outputPayload += '\n';

    function lineCount(text: string): number {
        if (!text) return 0;
        return text.split('\n').length;
    }

    const result: Record<string, unknown> = {
        review_type: reviewType,
        preflight_path: normalizePath(preflightPath),
        preflight_sha256: preflightSha256,
        detection_source: detectionSource,
        split_checkpoint: splitCheckpointRange,
        changed_files_sha256: normalizeOptionalHash(preflightMetrics?.changed_files_sha256),
        scope_content_sha256: normalizeOptionalHash(preflightMetrics?.scope_content_sha256),
        scope_sha256: normalizeOptionalHash(preflightMetrics?.scope_sha256),
        staged_baseline_trust_status: stagedBaselineTrustMetadata.status,
        staged_baseline_trust_violations_sha256: stagedBaselineTrustMetadata.violationsSha256,
        staged_baseline_trust_input_sha256: stagedBaselineTrustMetadata.inputSha256,
        paths_config_path: normalizePath(pathsConfigPath),
        output_path: normalizePath(outputPath),
        metadata_path: normalizePath(metadataPath),
        git_repo_root: normalizePath(gitRepoRoot),
        full_diff_path: fullDiffPath ? normalizePath(fullDiffPath) : null,
        full_diff_source: fullDiffSource,
        use_staged: !!useStaged,
        use_staged_source: useStagedSource,
        include_untracked: includeUntracked,
        untracked_files_count: untrackedFiles.length,
        untracked_files: untrackedFiles,
        untracked_diff_truncated: untrackedDiffTruncated,
        changed_files_count: changedFiles.length,
        changed_files: changedFiles,
        matched_files_count: matchedFiles.length,
        matched_files: matchedFiles,
        fallback_to_full_diff: !!fallbackToFullDiff,
        output_diff_sha256: stringSha256(outputPayload),
        scoped_diff_line_count: lineCount(scopedDiffText),
        output_diff_line_count: lineCount(outputPayload),
        hunk_level: !!hunkLevel
    };

    if (hunkFilterResult) {
        result.hunk_filter = hunkFilterResult;
    }

    withReviewArtifactLock(metadataPath, () => {
        // A run whose preflight was refreshed while its diff was built, by advance or by hand, never publishes over
        // the newer generation's lane artifacts.
        const currentPreflightSha256 = createHash('sha256').update(fs.readFileSync(preflightPath)).digest('hex');
        if (currentPreflightSha256 !== preflightSha256) {
            throw new Error(`Preflight changed while this scoped diff was built (read sha256 ${preflightSha256}, `
                + `found ${currentPreflightSha256}). Nothing was written; rerun next-step.`);
        }
        writeArtifactFileAtomically(outputPath, outputPayload);
        writeArtifactFileAtomically(metadataPath, JSON.stringify(result, null, 2) + '\n');
    });

    return result;
}
