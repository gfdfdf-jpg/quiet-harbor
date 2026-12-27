import { parseUnifiedDiff } from '../../gate-runtime/scoped-diff';
import { isPlainRecord } from '../../core/records';
import { fileSha256, normalizePath } from '../shared/helpers';
import {
    formatChangedFilesForDiagnostic,
    formatPathForDiagnostic,
    normalizeOptionalBoolean,
    normalizeOptionalHash,
    normalizeOptionalReviewType,
    normalizeOptionalString,
    normalizePathList
} from './review-context-contract-values';
import { collectDiffHeaderReferencedFiles } from './review-context-diff-header-references';
import { readReviewValidationBytes } from './review-validation-invocation';

interface ScopedDiffContractOptions {
    contextPath: string;
    reviewContext: Record<string, unknown>;
    expectedReviewType: string;
    expectedPreflightPath?: string | null;
    expectedPreflightSha256?: string | null;
    expectedChangedFiles?: readonly unknown[] | null;
    expectedChangedFilesSha256?: string | null;
    expectedScopeContentSha256?: string | null;
    expectedScopeSha256?: string | null;
    expectedScopedDiff?: boolean | null;
    expectedScopedDiffUseStaged?: boolean | null;
    validateScopedDiffOutputFile?: boolean;
}

function getScopedDiffOutputFileSetViolations(options: {
    contextPath: string;
    expectedReviewType: string;
    metadataOutputPath: string | null;
    expectedChangedFiles: readonly unknown[] | null | undefined;
}): string[] {
    const expectedChangedFiles = normalizePathList(options.expectedChangedFiles);
    if (!options.metadataOutputPath || expectedChangedFiles.length === 0) {
        return [];
    }

    const normalizedContextPath = normalizePath(options.contextPath);
    const changedFilesText = formatChangedFilesForDiagnostic(expectedChangedFiles);
    let diffText = '';
    try {
        diffText = readReviewValidationBytes(options.metadataOutputPath).toString('utf8');
    } catch {
        return [];
    }
    if (!diffText.trim()) {
        return [];
    }

    const blocks = parseUnifiedDiff(diffText);
    const expectedFileSet = new Set(expectedChangedFiles);
    const headerReferences = collectDiffHeaderReferencedFiles(diffText, expectedFileSet);
    if (blocks.length === 0) {
        return [
            `Review context '${normalizedContextPath}' scoped diff output for ` +
            `'${options.expectedReviewType}' review cannot be parsed into diff file blocks. ` +
            `Output path: ${formatPathForDiagnostic(options.metadataOutputPath)}. Changed files: ${changedFilesText}.`
        ];
    }

    const unparseableBlockCount = blocks
        .map((block) => normalizePath(block.filePath))
        .filter((filePath) => filePath.length === 0)
        .length;
    if (unparseableBlockCount > 0) {
        return [
            `Review context '${normalizedContextPath}' scoped diff output for ` +
            `'${options.expectedReviewType}' review contains ${unparseableBlockCount} diff file block(s) ` +
            `with an unparseable path. Output path: ${formatPathForDiagnostic(options.metadataOutputPath)}. ` +
            `Changed files: ${changedFilesText}.`
        ];
    }
    if (headerReferences.unparseableCount > 0) {
        return [
            `Review context '${normalizedContextPath}' scoped diff output for ` +
            `'${options.expectedReviewType}' review contains ${headerReferences.unparseableCount} diff header marker(s) ` +
            `with an unparseable path. Output path: ${formatPathForDiagnostic(options.metadataOutputPath)}. ` +
            `Changed files: ${changedFilesText}.`
        ];
    }

    const outputFiles = [...new Set([
        ...blocks.map((block) => normalizePath(block.filePath)),
        ...headerReferences.filePaths
    ])].sort();
    const unexpectedFiles = outputFiles.filter((filePath) => !expectedFileSet.has(filePath));
    if (unexpectedFiles.length === 0) {
        return [];
    }

    return [
        `Review context '${normalizedContextPath}' scoped diff output for ` +
        `'${options.expectedReviewType}' review contains files outside the current preflight scope. ` +
        `Expected changed files: ${changedFilesText}. ` +
        `Unexpected diff files: ${formatChangedFilesForDiagnostic(unexpectedFiles)}.`
    ];
}

function getPathBindingViolations(metadataSubject: string, fieldName: string, actualPath: unknown, expectedPath: unknown): string[] {
    const expected = normalizeOptionalString(expectedPath);
    const actual = normalizeOptionalString(actualPath);
    if (!expected || (actual && normalizePath(actual) === normalizePath(expected))) {
        return [];
    }
    return [
        `${metadataSubject} has stale ${fieldName}. ` +
        `Expected: ${formatPathForDiagnostic(expected)}. Actual: ${formatPathForDiagnostic(actual)}.`
    ];
}

function getHashBindingViolations(metadataSubject: string, fieldName: string, actualHash: unknown, expectedHash: unknown): string[] {
    const expected = normalizeOptionalHash(expectedHash);
    const actual = normalizeOptionalHash(actualHash);
    if (!expected || actual === expected) {
        return [];
    }
    return [`${metadataSubject} has stale ${fieldName}. Expected: ${expected}. Actual: ${actual || 'missing'}.`];
}

/** Compares the recorded metadata with the current preflight and with the path it was read from. */
function getScopedDiffBindingViolations(
    options: ScopedDiffContractOptions,
    metadataSubject: string,
    metadata: Record<string, unknown>,
    metadataPath: string | null
): string[] {
    const violations: string[] = [];
    const metadataReviewType = normalizeOptionalReviewType(metadata.review_type);
    if (metadataReviewType !== options.expectedReviewType) {
        violations.push(
            `Review context '${normalizePath(options.contextPath)}' scoped diff metadata has stale review_type. ` +
            `Expected '${options.expectedReviewType}'. Actual: '${metadataReviewType || 'missing'}'.`
        );
    }
    violations.push(
        ...getPathBindingViolations(metadataSubject, 'preflight_path', metadata.preflight_path, options.expectedPreflightPath),
        ...getHashBindingViolations(metadataSubject, 'preflight_sha256', metadata.preflight_sha256, options.expectedPreflightSha256),
        ...getHashBindingViolations(metadataSubject, 'changed_files_sha256', metadata.changed_files_sha256, options.expectedChangedFilesSha256),
        ...getHashBindingViolations(metadataSubject, 'scope_content_sha256', metadata.scope_content_sha256, options.expectedScopeContentSha256),
        ...getHashBindingViolations(metadataSubject, 'scope_sha256', metadata.scope_sha256, options.expectedScopeSha256)
    );
    if (options.expectedScopedDiffUseStaged != null) {
        const actualUseStaged = normalizeOptionalBoolean(metadata.use_staged);
        if (actualUseStaged !== options.expectedScopedDiffUseStaged) {
            violations.push(
                `${metadataSubject} has stale use_staged. ` +
                `Expected: ${options.expectedScopedDiffUseStaged}. ` +
                `Actual: ${actualUseStaged == null ? 'missing' : actualUseStaged}.`
            );
        }
    }
    violations.push(...getPathBindingViolations(
        metadataSubject, 'metadata_path', metadata.metadata_path, metadataPath ? normalizePath(metadataPath) : null
    ));
    return violations;
}

function getScopedDiffOutputViolations(
    options: ScopedDiffContractOptions,
    metadataSubject: string,
    metadata: Record<string, unknown>
): string[] {
    const violations: string[] = [];
    const metadataOutputPath = normalizeOptionalString(metadata.output_path);
    if (!metadataOutputPath) {
        violations.push(`${metadataSubject} is missing output_path.`);
    }
    const outputDiffSha256 = normalizeOptionalHash(metadata.output_diff_sha256);
    if (!outputDiffSha256) {
        violations.push(`${metadataSubject} is missing output_diff_sha256.`);
        return violations;
    }
    if (options.validateScopedDiffOutputFile === false) {
        return violations;
    }
    const actualOutputDiffSha256 = metadataOutputPath ? fileSha256(metadataOutputPath) : null;
    if (!actualOutputDiffSha256) {
        violations.push(
            `${metadataSubject} points to a missing or unreadable output diff file. ` +
            `Output path: ${formatPathForDiagnostic(metadataOutputPath)}.`
        );
    } else if (actualOutputDiffSha256 !== outputDiffSha256) {
        violations.push(
            `${metadataSubject} has stale output_diff_sha256. ` +
            `Expected: ${actualOutputDiffSha256}. Actual: ${outputDiffSha256}.`
        );
    } else {
        violations.push(...getScopedDiffOutputFileSetViolations({
            contextPath: options.contextPath,
            expectedReviewType: options.expectedReviewType,
            metadataOutputPath,
            expectedChangedFiles: options.expectedChangedFiles
        }));
    }
    return violations;
}

function getScopedDiffChangedFilesViolations(options: ScopedDiffContractOptions, metadata: Record<string, unknown>): string[] {
    const expectedChangedFiles = normalizePathList(options.expectedChangedFiles);
    const metadataChangedFiles = normalizePathList(metadata.changed_files);
    const missingFiles = expectedChangedFiles.filter((changedFile) => !metadataChangedFiles.includes(changedFile));
    const unexpectedFiles = metadataChangedFiles.filter((changedFile) => !expectedChangedFiles.includes(changedFile));
    if (expectedChangedFiles.length === 0
        || (metadataChangedFiles.length > 0 && missingFiles.length === 0 && unexpectedFiles.length === 0)) {
        return [];
    }
    return [
        `Review context '${normalizePath(options.contextPath)}' scoped diff metadata changed_files does not match the current preflight for ` +
        `'${options.expectedReviewType}' review. Expected: ${formatChangedFilesForDiagnostic(expectedChangedFiles)}. ` +
        `Missing: ${formatChangedFilesForDiagnostic(missingFiles)}. ` +
        `Unexpected: ${formatChangedFilesForDiagnostic(unexpectedFiles)}.`
    ];
}

export function getScopedDiffExpectedViolations(options: ScopedDiffContractOptions): string[] {
    const scopedDiff = isPlainRecord(options.reviewContext.scoped_diff)
        ? options.reviewContext.scoped_diff
        : null;
    const contextExpected = scopedDiff?.expected === true;
    const trustedExpected = options.expectedScopedDiff === true;
    if (!contextExpected && !trustedExpected) {
        return [];
    }

    const violations: string[] = [];
    const normalizedContextPath = normalizePath(options.contextPath);
    const metadataPath = normalizeOptionalString(scopedDiff?.metadata_path);
    const metadata = isPlainRecord(scopedDiff?.metadata)
        ? scopedDiff.metadata
        : null;
    const changedFilesText = formatChangedFilesForDiagnostic(normalizePathList(options.expectedChangedFiles));
    if (trustedExpected && !contextExpected) {
        violations.push(
            `Review context '${normalizedContextPath}' must declare scoped_diff.expected=true for required ` +
            `'${options.expectedReviewType}' review according to the current preflight scoped-diff policy. ` +
            `Changed files: ${changedFilesText}.`
        );
    }
    if (!metadata) {
        violations.push(
            `Review context '${normalizedContextPath}' expects scoped diff metadata for ` +
            `'${options.expectedReviewType}' review, but scoped_diff.metadata is missing. ` +
            `Metadata path: ${formatPathForDiagnostic(metadataPath)}. Changed files: ${changedFilesText}.`
        );
        return violations;
    }

    const metadataSubject = `Review context '${normalizedContextPath}' scoped diff metadata for '${options.expectedReviewType}' review`;
    violations.push(...getScopedDiffBindingViolations(options, metadataSubject, metadata, metadataPath));
    violations.push(...getScopedDiffOutputViolations(options, metadataSubject, metadata));
    violations.push(...getScopedDiffChangedFilesViolations(options, metadata));

    const parseError = normalizeOptionalString(metadata.parse_error);
    const outputDiffLineCount = Number(metadata.output_diff_line_count);
    if (parseError) {
        violations.push(`${metadataSubject} is invalid: ${parseError}. Metadata path: ${formatPathForDiagnostic(metadataPath)}.`);
    }
    if (!Number.isFinite(outputDiffLineCount) || outputDiffLineCount <= 0) {
        violations.push(
            `${metadataSubject} has no output diff lines. ` +
            `Metadata path: ${formatPathForDiagnostic(metadataPath)}. Changed files: ${changedFilesText}.`
        );
    }
    return violations;
}

/**
 * The scoped-diff part of the review context contract on its own. For metadata that has no review context yet,
 * every other contract check is inert, so this returns the same violations without a full contract derivation.
 */
export function getScopedDiffMetadataContractViolations(
    options: Parameters<typeof getScopedDiffExpectedViolations>[0]
): string[] {
    return getScopedDiffExpectedViolations({
        ...options,
        expectedReviewType: normalizeOptionalReviewType(options.expectedReviewType) || ''
    });
}
