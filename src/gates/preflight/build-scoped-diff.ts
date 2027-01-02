import { filterBuildOutputScopePaths } from '../../core/build-output-paths';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { escapeRegExpLiteral } from '../../core/task-ids';
import { convertToGitPathspecs, filterDiffByHunks, parseUnifiedDiff, reassembleDiff } from '../../gate-runtime/scoped-diff';
import { withReviewArtifactLock, writeArtifactFileAtomically } from '../../gate-runtime/review-artifacts';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { normalizePath, resolveGitRoot, resolvePathInsideRepo, stringSha256, toStringArray, toPosix } from '../shared/helpers';
import { readReviewContextChangedFiles } from '../review-context/review-context-diff';
import {
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope,
    type SplitCheckpointRange
} from '../split-required/split-checkpoint-scope';
import { runGitDiff, runGitSplitCheckpointDiff, toLiteralGitPathspecs } from './scoped-diff-git';
import { buildUntrackedDiff } from './scoped-diff-untracked';

export { runGitDiff, runGitSplitCheckpointDiff } from './scoped-diff-git';
export { SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS, SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS } from './scoped-diff-untracked';
export { readClassificationChangedLines, readTaskScopeDiff } from './task-scope-diff';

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

interface ScopedDiffSource {
    splitCheckpointRange: SplitCheckpointRange | null;
    useStaged: boolean;
    useStagedSource: 'split_checkpoint' | 'preflight_detection_source' | 'explicit_option';
    includeUntracked: boolean;
    changedFiles: string[];
}

/** An authenticated split checkpoint is a fixed commit range: neither the index nor untracked files belong to it. */
function resolveScopedDiffSource(
    repoRoot: string,
    preflight: { task_id?: unknown; changed_files: string[] },
    detectionSource: string,
    requestedUseStaged: boolean | undefined
): ScopedDiffSource {
    if (parseSplitCheckpointDetectionSource(detectionSource)) {
        const scope = resolveAuthenticatedSplitCheckpointPreflightScope(
            repoRoot,
            preflight.task_id,
            detectionSource,
            preflight.changed_files
        );
        return {
            splitCheckpointRange: { base_commit: scope.base_commit, checkpoint_commit: scope.checkpoint_commit },
            useStaged: false,
            useStagedSource: 'split_checkpoint',
            includeUntracked: false,
            changedFiles: scope.changed_files
        };
    }
    return {
        splitCheckpointRange: null,
        useStaged: requestedUseStaged === undefined
            ? detectionSource === 'git_staged_only' || detectionSource === 'git_staged_plus_untracked'
            : requestedUseStaged === true,
        useStagedSource: requestedUseStaged === undefined ? 'preflight_detection_source' : 'explicit_option',
        includeUntracked: ['explicit_changed_files', 'git_auto', 'git_staged_plus_untracked'].includes(detectionSource),
        changedFiles: filterBuildOutputScopePaths(repoRoot, readReviewContextChangedFiles(preflight.changed_files))
    };
}

/** The configured triggers of the lane, plus the files whose changed content already selected it. */
function readReviewTriggerRegexes(
    reviewType: string,
    pathsConfigPath: string,
    preflightTriggers: Record<string, unknown> | undefined,
    changedFiles: string[]
): string[] {
    const pathsConfig = JSON.parse(fs.readFileSync(pathsConfigPath, 'utf8'));
    const triggers = pathsConfig.triggers || {};
    const triggerRegexes = toStringArray(triggers[reviewType]);
    if (!triggerRegexes.length) {
        throw new Error(`No trigger regexes found for review type '${reviewType}' in ${pathsConfigPath}`);
    }
    const contentScopeFiles = reviewType === 'db' ? preflightTriggers?.db_strong_changed_files
        : reviewType === 'api' ? preflightTriggers?.api_content_changed_files
        : reviewType === 'security' ? preflightTriggers?.security_changed_files : undefined;
    const contentScope = new Set(toStringArray(contentScopeFiles));
    triggerRegexes.push(...changedFiles.filter(file => contentScope.has(file))
        .map(file => `^${escapeRegExpLiteral(file)}$`));
    return triggerRegexes;
}

interface CollectedDiff {
    text: string;
    untrackedFiles: string[];
    untrackedTruncated: boolean;
}

function readSourceDiff(gitRoot: string, source: ScopedDiffSource, pathspecs: string[]): CollectedDiff {
    const trackedText = source.splitCheckpointRange
        ? runGitSplitCheckpointDiff(
            gitRoot,
            source.splitCheckpointRange.base_commit,
            source.splitCheckpointRange.checkpoint_commit,
            pathspecs
        )
        : runGitDiff(gitRoot, source.useStaged, pathspecs);
    const untracked = source.includeUntracked
        ? buildUntrackedDiff(gitRoot, pathspecs)
        : { text: '', files: [], truncated: false };
    return {
        text: [trackedText, untracked.text].filter((text) => text.trim()).join('\n'),
        untrackedFiles: untracked.files,
        untrackedTruncated: untracked.truncated
    };
}

/** Everything the task changed, from the prepared full-diff artifact when it covers the scope, otherwise from Git. */
function readFullScopeDiff(
    gitRoot: string,
    source: ScopedDiffSource,
    fullDiffPath: string | null,
    pathspecs: string[]
): CollectedDiff & { diffSource: string } {
    if (fullDiffPath && fs.existsSync(fullDiffPath) && fs.statSync(fullDiffPath).isFile()) {
        const text = filterDiffToChangedFiles(fs.readFileSync(fullDiffPath, 'utf8'), source.changedFiles);
        if (text.trim()) {
            return { text, untrackedFiles: [], untrackedTruncated: false, diffSource: 'artifact_scoped' };
        }
    }
    const diff = readSourceDiff(gitRoot, source, pathspecs);
    return { ...diff, diffSource: diff.untrackedFiles.length > 0 ? 'git_plus_untracked' : 'git' };
}

function applyHunkFilter(diffText: string, triggerRegexes: string[], reviewType: string) {
    const filterResult = filterDiffByHunks(diffText, triggerRegexes, {
        reviewType
    });
    return {
        // Always apply hunk filtering result, even if it produces empty output
        diffText: filterResult.hunkLevelFiltered ? filterResult.filteredDiffText : diffText,
        summary: {
            total_file_blocks: filterResult.totalFileBlocks,
            included_file_blocks: filterResult.includedFileBlocks,
            total_hunks: filterResult.totalHunks,
            included_hunks: filterResult.includedHunks,
            hunk_level_filtered: filterResult.hunkLevelFiltered
        }
    };
}

function lineCount(text: string): number {
    if (!text) return 0;
    return text.split('\n').length;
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

function selectReviewFiles(reviewType: string, pathsConfigPath: string,
    preflight: { task_required_review_declaration?: { applied_reviews?: string[] }; triggers?: Record<string, unknown> },
    changedFiles: string[]) {
    const triggerRegexes = readReviewTriggerRegexes(reviewType, pathsConfigPath, preflight.triggers, changedFiles);
    const declared = preflight.task_required_review_declaration?.applied_reviews;
    const wholeScope = (Array.isArray(declared) && declared.includes(reviewType))
        || preflight.triggers?.[reviewType + '_intent'] === true;
    const matches = changedFiles.filter(
        p => matchAnyRegex(p, triggerRegexes, {
            skipInvalidRegex: true,
            invalidRegexContext: `review '${reviewType}'`,
            caseInsensitive: true
        })
    );
    // An explicit lane covers all files. Preserve the full-diff fallback when no path matched.
    const matchedFiles = wholeScope && matches.length ? changedFiles : matches;
    return { matchedFiles, triggerRegexes, wholeScope };
}

/**
 * Build a scoped diff for a specific review type.
 * Orchestrates git operations and writes artifacts.
 * Supports hunk-level filtering when `hunkLevel` is true.
 * Returns the metadata object.
 */
export function buildScopedDiff(options: BuildScopedDiffOptions) {
    const { reviewType, preflightPath, pathsConfigPath, outputPath, metadataPath, repoRoot } = options;
    const fullDiffPath = options.fullDiffPath || null;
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
    const detectionSource = String(preflight.detection_source || '').trim().toLowerCase();
    const source = resolveScopedDiffSource(repoRoot, preflight, detectionSource, options.useStaged);
    const { changedFiles } = source;
    const preflightMetrics = asPlainRecord(preflight.metrics);
    const stagedBaselineTrustMetadata = getStagedBaselineTrustMetadata(preflight);
    const { matchedFiles, triggerRegexes, wholeScope } = selectReviewFiles(reviewType, pathsConfigPath, preflight, changedFiles);
    const toPathspecs = (files: string[]) => toLiteralGitPathspecs(
        convertToGitPathspecs(files, toPosix(repoRoot), toPosix(gitRepoRoot))
    );
    const matchedDiff = matchedFiles.length > 0
        ? readSourceDiff(gitRepoRoot, source, toPathspecs(matchedFiles))
        : null;
    const scopedDiffText = matchedDiff?.text ?? '';
    const fallbackToFullDiff = matchedDiff ? !scopedDiffText.trim() : changedFiles.length > 0;
    const fullDiff = fallbackToFullDiff
        ? readFullScopeDiff(gitRepoRoot, source, fullDiffPath, toPathspecs(changedFiles))
        : null;
    const untrackedFiles = [...new Set([...(matchedDiff?.untrackedFiles ?? []), ...(fullDiff?.untrackedFiles ?? [])])].sort();

    const selectedDiffText = fullDiff ? fullDiff.text : scopedDiffText;
    const hunkFilter = !wholeScope && hunkLevel && selectedDiffText.trim()
        ? applyHunkFilter(selectedDiffText, triggerRegexes, reviewType)
        : null;
    let outputPayload = hunkFilter ? hunkFilter.diffText : selectedDiffText;
    if (outputPayload && !outputPayload.endsWith('\n')) outputPayload += '\n';

    const result: Record<string, unknown> = {
        review_type: reviewType,
        preflight_path: normalizePath(preflightPath),
        preflight_sha256: preflightSha256,
        detection_source: detectionSource,
        split_checkpoint: source.splitCheckpointRange,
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
        full_diff_source: fullDiff ? fullDiff.diffSource : 'none',
        use_staged: source.useStaged,
        use_staged_source: source.useStagedSource,
        include_untracked: source.includeUntracked,
        untracked_files_count: untrackedFiles.length,
        untracked_files: untrackedFiles,
        untracked_diff_truncated: !!(matchedDiff?.untrackedTruncated || fullDiff?.untrackedTruncated),
        changed_files_count: changedFiles.length,
        changed_files: changedFiles,
        matched_files_count: matchedFiles.length,
        matched_files: matchedFiles,
        fallback_to_full_diff: fallbackToFullDiff,
        output_diff_sha256: stringSha256(outputPayload),
        scoped_diff_line_count: lineCount(scopedDiffText),
        output_diff_line_count: lineCount(outputPayload),
        hunk_level: !!hunkLevel
    };

    if (hunkFilter) {
        result.hunk_filter = hunkFilter.summary;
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
