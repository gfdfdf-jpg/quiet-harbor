import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileRoleBindings } from '../../core/file-role-bindings';
import { hasGitWorktreeMetadata, readGitRenamePairs } from '../../core/git-helpers';
import { observedIndexHasNoChanges } from '../../core/git-change-classification';
import { DEFAULT_GIT_TIMEOUT_MS } from '../../core/subprocess';
import { PRIVATE_TEST_LINE_LIMIT_FULL_REASON } from '../../policy/review-remediation-mode-policy';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationDeltaOperation, ReviewRemediationFileDelta } from './review-remediation-delta';
import type { ReviewRemediationDeltaBaseEntry } from './review-remediation-delta-contract';
import { categorizeFile } from './review-remediation-file-category';
import {
    buildReviewRemediationLineDelta,
    REVIEW_REMEDIATION_DELTA_MAX_DIFF_WORK_UNITS,
    type ReviewRemediationLineComparisonBudget,
    type ReviewRemediationLineDelta,
    type ReviewRemediationReadableDiffLine
} from './review-remediation-readable-diff';
import { isTestLikeRemediationPath } from './review-remediation-scope-boundary';

const EMPTY_TEXT_SHA256 = createHash('sha256').update('').digest('hex');
const MISSING_PATH_LINE_DELTA: ReviewRemediationLineDelta = {
    additions: null,
    deletions: null,
    changedLines: null,
    unavailableReason: 'path entered the current task scope after the baseline and is now missing',
    readableLines: null
};

export function sameRemediationEntry(left: ReviewRemediationDeltaBaseEntry, right: ReviewRemediationDeltaBaseEntry): boolean {
    // Fail closed when bounded snapshot evidence has no content hash: size or path metadata
    // cannot authenticate that an unreviewable file retained the same content.
    const comparableContent = left.content_sha256 !== null
        || left.status === 'missing'
        || (left.status === 'symbolic_link' && left.link_sha256 !== null);
    return comparableContent
        && left.status === right.status
        && left.mode === right.mode
        && left.content_sha256 === right.content_sha256
        && left.link_sha256 === right.link_sha256;
}

function missingEntry(filePath: string): ReviewRemediationDeltaBaseEntry {
    return {
        path: filePath,
        status: 'missing',
        mode: null,
        content_sha256: null,
        link_sha256: null,
        line_hashes: [],
        redacted_lines: [],
        redacted_lines_sha256: EMPTY_TEXT_SHA256,
        redaction_applied: false,
        line_count: 0,
        line_analysis: 'available'
    };
}

function getOperation(
    baseline: ReviewRemediationDeltaBaseEntry,
    current: ReviewRemediationDeltaBaseEntry
): ReviewRemediationDeltaOperation {
    if (baseline.status === 'missing' && current.status !== 'missing') {
        return 'added';
    }
    if (baseline.status !== 'missing' && current.status === 'missing') {
        return 'deleted';
    }
    if (baseline.status !== current.status) {
        return 'type_changed';
    }
    return 'modified';
}

function getPrivateTestLineLimitEvidence(baseline: ReviewRemediationDeltaBaseEntry, current: ReviewRemediationDeltaBaseEntry):
    ReviewRemediationFileDelta['line_limit_evidence'] {
    const before = baseline.line_analysis;
    const after = current.line_analysis;
    if (baseline.status !== 'text' || current.status !== 'text'
        || baseline.mode === null || baseline.mode !== current.mode || (baseline.mode & 0o111) !== 0
        || baseline.content_sha256 === null || current.content_sha256 === null
        || baseline.content_sha256 === current.content_sha256
        || (before !== 'available' && before !== 'line_count_limit_exceeded')
        || (after !== 'available' && after !== 'line_count_limit_exceeded')
        || (before === 'available' && after === 'available')) return undefined;
    return { baseline: before, current: after };
}

/**
 * Without line evidence the shebang is read from the current file itself; a file that cannot be read, or no longer has
 * the captured content, reads as a shebang so the check fails closed. A baseline entry carries no bytes to read.
 */
function currentFirstLine(entry: ReviewRemediationDeltaBaseEntry, repoRoot: string | undefined): string {
    if (repoRoot === undefined) return '';
    try {
        const content = fs.readFileSync(path.join(repoRoot, entry.path));
        return createHash('sha256').update(content).digest('hex') === entry.content_sha256 ? content.toString('utf8', 0, 5) : '#!';
    } catch {
        return '#!';
    }
}

/**
 * A document may hold a redacted value (`API_KEY=...` in a README) and stays a document even when that line changes:
 * any reviewer sees the same redacted text. Only an executable shape (exec bit, shebang, MDX code) keeps it code-like.
 */
function isOrdinaryDocumentRevision(entry: ReviewRemediationDeltaBaseEntry, repoRoot?: string): boolean {
    if (entry.status === 'missing') return true;
    if (entry.status !== 'text' || ((entry.mode ?? 0) & 0o111) !== 0
        || (entry.redacted_lines?.[0] ?? currentFirstLine(entry, repoRoot)).replace(/^\uFEFF/u, '').startsWith('#!')) return false;
    // MDX can execute ESM, JSX and expressions in otherwise ordinary documentation directories.
    return !/\.mdx$/iu.test(entry.path) || entry.redacted_lines !== null && entry.redacted_lines.every(line =>
        !/[{}]|<[A-Za-z/>]|^\s*(?:import|export)\b/u.test(line.replace(/^\uFEFF/u, '')));
}

/** The changed files show only the new side of a staged rename. */
function readStagedRenames(repoRoot: string): { previousPaths: Map<string, string>; queryFailed: boolean } {
    try {
        return {
            previousPaths: observedIndexHasNoChanges(repoRoot) ? new Map()
                : new Map(readGitRenamePairs(repoRoot, ['diff', '--cached', '-M'], { timeoutMs: DEFAULT_GIT_TIMEOUT_MS })
                    .map(([source, destination]) => [normalizePath(destination), normalizePath(source)])),
            queryFailed: false
        };
    } catch {
        // Outside a Git repository nothing is staged, so no rename is recorded.
        // Inside one, a failed query (a timeout, an unreadable index) is no empty answer: a moved code file
        // could pass as a new test, so the review repeats in FULL.
        let insideGit = true;
        try { insideGit = hasGitWorktreeMetadata(repoRoot); } catch { /* unknown counts as inside */ }
        return { previousPaths: new Map(), queryFailed: insideGit };
    }
}

/** Why one changed file cannot be reviewed as a DELTA. */
function getFileFullReviewReasons(delta: ReviewRemediationFileDelta, testLike: boolean, unavailableReason: string | null): string[] {
    const reasons: string[] = [];
    const addedTest = delta.operation === 'added' && delta.current_status === 'text'
        && (delta.category === 'leaf_test' || delta.category === 'shared_test_helper_or_harness')
        && testLike;
    if (delta.operation !== 'modified' && !addedTest) {
        reasons.push(`${delta.path}: ${delta.operation} paths require FULL review`);
    }
    if (delta.operation === 'modified' && delta.baseline_mode !== delta.current_mode) {
        reasons.push(`${delta.path}: file mode changed after the authenticated baseline`);
    }
    if (!addedTest && (delta.baseline_status !== 'text' || delta.current_status !== 'text')) {
        reasons.push(`${delta.path}: ${delta.baseline_status} -> ${delta.current_status} content is not an ordinary text modification`);
    }
    if (unavailableReason && delta.reason !== PRIVATE_TEST_LINE_LIMIT_FULL_REASON) {
        reasons.push(`${delta.path}: ${unavailableReason}`);
    }
    return reasons;
}

interface ReadableDiffFile {
    path: string;
    lines: ReviewRemediationReadableDiffLine[];
}

interface MeasuredFileDeltas {
    fileDeltas: ReviewRemediationFileDelta[];
    /** Ordinary document edits: beside code they only add context. */
    documentDeltas: ReviewRemediationFileDelta[];
    unchangedFiles: string[];
    readableDiffFiles: ReadableDiffFile[];
    readableDocumentFiles: ReadableDiffFile[];
    fullReviewReasons: string[];
}

/** Compare every file with its authenticated baseline entry and classify each one that changed. */
export function measureFileDeltas(options: {
    repoRoot: string;
    files: readonly string[];
    baselineEntries: ReadonlyMap<string, ReviewRemediationDeltaBaseEntry>;
    currentEntries: ReadonlyMap<string, ReviewRemediationDeltaBaseEntry>;
    fileRoles?: FileRoleBindings;
    testPathRegexes: readonly string[];
    structuralPatterns: readonly RegExp[];
    projectRefactorPatterns: readonly RegExp[];
    structuralThreshold: number;
    allowPrivateTestLineLimit: boolean;
    isOrdinaryDocument: (filePath: string) => boolean;
}): MeasuredFileDeltas {
    const measured: MeasuredFileDeltas = {
        fileDeltas: [], documentDeltas: [], unchangedFiles: [],
        readableDiffFiles: [], readableDocumentFiles: [], fullReviewReasons: []
    };
    const lineComparisonBudget: ReviewRemediationLineComparisonBudget = {
        remainingWorkUnits: REVIEW_REMEDIATION_DELTA_MAX_DIFF_WORK_UNITS
    };
    const documentComparisonBudget: ReviewRemediationLineComparisonBudget = {
        remainingWorkUnits: REVIEW_REMEDIATION_DELTA_MAX_DIFF_WORK_UNITS
    };
    const isTestLike = (filePath: string): boolean => (
        isTestLikeRemediationPath(filePath, options.testPathRegexes, options.fileRoles)
    );
    // Git is asked once, and only for an added test path.
    let stagedRenames: ReturnType<typeof readStagedRenames> | null = null;
    for (const filePath of options.files) {
        const capturedBaselineEntry = options.baselineEntries.get(filePath);
        const baselineEntry = capturedBaselineEntry || missingEntry(filePath);
        const currentEntry = options.currentEntries.get(filePath) || missingEntry(filePath);
        const currentOnlyMissing = !capturedBaselineEntry && currentEntry.status === 'missing';
        if (!currentOnlyMissing && sameRemediationEntry(baselineEntry, currentEntry)) {
            measured.unchangedFiles.push(filePath);
            continue;
        }
        const operation = currentOnlyMissing ? 'deleted' : getOperation(baselineEntry, currentEntry);
        const documentPath = options.isOrdinaryDocument(filePath);
        const testLike = !documentPath && isTestLike(filePath);
        let renamedSource: string | undefined;
        if (operation === 'added' && testLike) {
            stagedRenames ??= readStagedRenames(options.repoRoot);
            renamedSource = stagedRenames.previousPaths.get(filePath);
        }
        // Only code moved into a test path keeps the refactor review; a test renamed within tests stays a leaf test.
        const previousPath = renamedSource !== undefined && !isTestLike(renamedSource) ? renamedSource : undefined;
        // A document never makes a change global, whatever its redaction or line evidence: a FULL reviewer reads the
        // same redacted text. Only an executable shape (exec bit, shebang, MDX code) or a mode change keeps it code-like.
        const document = documentPath
            && isOrdinaryDocumentRevision(baselineEntry) && isOrdinaryDocumentRevision(currentEntry, options.repoRoot)
            && !(operation === 'modified' && baselineEntry.mode !== currentEntry.mode);
        const lineDelta = currentOnlyMissing
            ? MISSING_PATH_LINE_DELTA
            : buildReviewRemediationLineDelta(baselineEntry, currentEntry, document ? documentComparisonBudget : lineComparisonBudget);
        const lineLimitEvidence = options.allowPrivateTestLineLimit
            ? getPrivateTestLineLimitEvidence(baselineEntry, currentEntry) : undefined;
        const classification = currentOnlyMissing
            ? { category: 'ambiguous' as const, reason: lineDelta.unavailableReason as string }
            : document ? { category: 'production' as const, reason: 'path is a document' }
            : documentPath ? {
                category: 'global' as const,
                reason: lineDelta.unavailableReason ?? 'document revision requires review'
            } : categorizeFile({
                filePath,
                operation,
                changedLines: lineDelta.changedLines,
                lineDeltaUnavailableReason: lineDelta.unavailableReason,
                baselineStatus: baselineEntry.status,
                currentStatus: currentEntry.status,
                testPathRegexes: options.testPathRegexes,
                fileRoles: options.fileRoles,
                structuralPatterns: options.structuralPatterns,
                projectRefactorPatterns: options.projectRefactorPatterns,
                previousPath,
                structuralThreshold: options.structuralThreshold,
                readableLines: lineDelta.readableLines ?? undefined,
                privateTestLineLimit: lineLimitEvidence !== undefined
            });
        const fileDelta: ReviewRemediationFileDelta = {
            path: filePath,
            operation,
            category: classification.category,
            reason: classification.reason,
            baseline_status: baselineEntry.status,
            current_status: currentEntry.status,
            baseline_mode: baselineEntry.mode,
            current_mode: currentEntry.mode,
            baseline_content_sha256: baselineEntry.content_sha256,
            current_content_sha256: currentEntry.content_sha256,
            baseline_line_count: baselineEntry.line_count,
            current_line_count: currentEntry.line_count,
            additions: lineDelta.additions,
            deletions: lineDelta.deletions,
            changed_lines: lineDelta.changedLines,
            ...(lineLimitEvidence && classification.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON
                ? { line_limit_evidence: lineLimitEvidence } : {}),
            ...(previousPath ? { previous_path: previousPath } : {})
        };
        const contextDocument = document && !currentOnlyMissing;
        (contextDocument ? measured.documentDeltas : measured.fileDeltas).push(fileDelta);
        if (lineDelta.readableLines) {
            (contextDocument ? measured.readableDocumentFiles : measured.readableDiffFiles)
                .push({ path: filePath, lines: lineDelta.readableLines });
        }
        if (!contextDocument) {
            for (const reason of getFileFullReviewReasons(fileDelta, testLike, lineDelta.unavailableReason)) {
                measured.fullReviewReasons.push(reason);
            }
        }
    }
    if (stagedRenames?.queryFailed) {
        measured.fullReviewReasons.push('the staged rename query failed, so a code file moved into a test path cannot be told from a new test');
    }
    return measured;
}
