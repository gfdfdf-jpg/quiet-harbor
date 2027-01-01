import { isPlainRecord } from '../../../../core/records';
import { isTestFixtureDataFile } from '../../../../gates/review-remediation/review-remediation-scope-boundary';
import { DEFAULT_REVIEW_TRIGGER_POLICY } from '../../../../policy/review-trigger-policy';
import { normalizeChangedFiles } from './recovery-flow-shared';

const STRUCTURAL_TEST_OPERATIONS = new Set(['deleted', 'renamed', 'copied', 'type_changed', 'unmerged', 'unknown']);

export interface TestRefactorInvalidation {
    invalidatesRefactor: boolean;
    reason: string | null;
    triggerFiles: string[];
    changedLinesThreshold: number;
    changedLinesTotal: number | null;
}

export function pathsReferToSameRelativeFile(left: string, right: string): boolean {
    return left === right || left.endsWith(`/${right}`) || right.endsWith(`/${left}`);
}

function normalizePositiveInteger(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1
        ? value
        : fallback;
}

function getPreflightChangedFileStats(
    preflightPayload?: unknown,
    changedFileStatsOverride?: unknown
): Record<string, { changed_lines: number }> {
    const stats: Record<string, { changed_lines: number }> = {};
    for (const statsSource of [
        isPlainRecord(preflightPayload) && isPlainRecord(preflightPayload.metrics)
            ? preflightPayload.metrics.changed_file_stats
            : undefined,
        changedFileStatsOverride
    ]) {
        if (!isPlainRecord(statsSource)) {
            continue;
        }
        for (const [rawPath, rawStats] of Object.entries(statsSource)) {
            if (!isPlainRecord(rawStats)) {
                continue;
            }
            const [normalizedPath] = normalizeChangedFiles([rawPath]);
            if (!normalizedPath) {
                continue;
            }
            const changedLines = Number(rawStats.changed_lines);
            if (Number.isFinite(changedLines) && changedLines >= 0) {
                stats[normalizedPath] = { changed_lines: changedLines };
            }
        }
    }
    return stats;
}

function getChangedLinesForFiles(
    preflightPayload: unknown,
    files: readonly string[],
    changedFileStatsOverride?: unknown
): number | null {
    const stats = getPreflightChangedFileStats(preflightPayload, changedFileStatsOverride);
    const normalizedFiles = normalizeChangedFiles(files);
    let matchedStats = 0;
    let changedLinesTotal = 0;
    for (const file of normalizedFiles) {
        const directStats = stats[file];
        const relatedStats = directStats
            ?? Object.entries(stats).find(([statsFile]) => pathsReferToSameRelativeFile(statsFile, file))?.[1];
        if (!relatedStats) {
            continue;
        }
        matchedStats += 1;
        changedLinesTotal += relatedStats.changed_lines;
    }
    return matchedStats > 0 ? changedLinesTotal : null;
}

function getStructuralTestDomainFiles(files: readonly string[], patterns: readonly string[]): string[] {
    const compiledPatterns = patterns.map((pattern) => new RegExp(pattern, 'iu'));
    return normalizeChangedFiles(files).filter((file) => compiledPatterns.some((pattern) => pattern.test(file)));
}

/** Operations other than an edit that Git recorded for the given test files. */
function getStructuralTestOperations(preflightPayload: unknown, testFiles: readonly string[]): Array<{ path: string; kind: string }> {
    const gitClassification = isPlainRecord(preflightPayload) ? preflightPayload.git_change_classification : null;
    const operations = isPlainRecord(gitClassification) && Array.isArray(gitClassification.file_classifications)
        ? gitClassification.file_classifications : [];
    return operations.flatMap(entry => {
        if (!isPlainRecord(entry) || typeof entry.path !== 'string' || typeof entry.change_kind !== 'string'
            || !STRUCTURAL_TEST_OPERATIONS.has(entry.change_kind)) return [];
        const filePath = entry.path;
        return testFiles.some(file => pathsReferToSameRelativeFile(file, filePath))
            ? [{ path: filePath, kind: entry.change_kind }] : [];
    });
}

/** Whether a fix of tests alone also changes what the refactor review judged. */
export function assessTestRefactorInvalidation(options: {
    semanticChangedFiles: readonly string[];
    addedTestFiles: readonly string[];
    preflightPayload?: unknown;
    changedLinesThreshold?: number;
    structuralPathRegexes?: readonly string[];
    refactorPathRegexes?: readonly string[];
    changedFileStats?: unknown;
}): TestRefactorInvalidation {
    const changedLinesThreshold = normalizePositiveInteger(
        options.changedLinesThreshold,
        DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_changed_lines_threshold
    );
    const semanticChangedFiles = normalizeChangedFiles(options.semanticChangedFiles);
    const changedLinesTotal = getChangedLinesForFiles(options.preflightPayload, semanticChangedFiles, options.changedFileStats);
    const assessed = (invalidatesRefactor: boolean, reason: string | null, triggerFiles: string[]): TestRefactorInvalidation => (
        { invalidatesRefactor, reason, triggerFiles, changedLinesThreshold, changedLinesTotal }
    );
    const structuralOperations = getStructuralTestOperations(options.preflightPayload, semanticChangedFiles);
    const structuralPathRegexes = options.structuralPathRegexes || DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_structural_path_regexes;
    // A project's own structural or refactor pattern still marks its data files for the refactor review.
    const projectPathRegexes = [
        ...structuralPathRegexes.filter(pattern => !DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_structural_path_regexes.includes(pattern)),
        ...(options.refactorPathRegexes ?? []).filter(pattern => !DEFAULT_REVIEW_TRIGGER_POLICY.refactor_path_regexes.includes(pattern))
    ];
    // A rename (or copy) is never data-only: the changed files show only its new side.
    if (semanticChangedFiles.length > 0 && semanticChangedFiles.every(isTestFixtureDataFile)
        && getStructuralTestDomainFiles(semanticChangedFiles, projectPathRegexes).length === 0
        && structuralOperations.every(entry => entry.kind === 'deleted')) {
        return assessed(false, null, []);
    }
    const expandedTestFiles = normalizeChangedFiles(options.addedTestFiles)
        .filter((file) => semanticChangedFiles.some((semanticFile) => pathsReferToSameRelativeFile(file, semanticFile)));
    if (expandedTestFiles.length > 0) return assessed(false, 'new_test_file', expandedTestFiles);
    // A project's own refactor pattern marks test data for the refactor review whatever the edit size;
    // test code keeps the structural patterns and the line threshold below.
    const structuralTestFiles = normalizeChangedFiles([
        ...getStructuralTestDomainFiles(semanticChangedFiles, structuralPathRegexes),
        ...getStructuralTestDomainFiles(semanticChangedFiles.filter(isTestFixtureDataFile), projectPathRegexes)
    ]);
    if (structuralTestFiles.length > 0) return assessed(true, 'structural_test_domain_file', structuralTestFiles);
    if (structuralOperations.length) {
        return assessed(true, 'structural_test_file_operation', normalizeChangedFiles(structuralOperations.map(entry => entry.path)));
    }
    // This fallback has counts and paths, not authenticated before/after source.
    // Only the delta classifier can prove the assertion/comment-only exception.
    if (semanticChangedFiles.length > 0 && changedLinesTotal !== null && changedLinesTotal > changedLinesThreshold) {
        return assessed(true, 'test_changed_lines_threshold_without_source_proof', semanticChangedFiles);
    }
    return assessed(false, null, []);
}
