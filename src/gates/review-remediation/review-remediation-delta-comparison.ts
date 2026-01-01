import type { FileRoleBindings } from '../../core/file-role-bindings';
import { countNextStepWork } from '../../core/next-step-measurement';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import {
    buildReviewRemediationDeltaBase,
    getReviewRemediationDeltaBaseViolations,
    hasAlignedLineEvidence,
    matchesLegacyReviewRemediationSnapshot,
    matchesPreviousRedactionReviewRemediationSnapshot,
    REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES,
    type ReviewRemediationDeltaBase
} from './review-remediation-delta-contract';
import { compilePatterns, compileProjectRefactorPatterns } from './review-remediation-file-category';
import { measureFileDeltas } from './review-remediation-file-measurement';
import { isTestLikeRemediationPath } from './review-remediation-scope-boundary';

export interface ReviewRemediationComparisonOptions {
    fileRoles?: FileRoleBindings;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    baseline: ReviewRemediationBaselineArtifact;
    currentChangedFiles: readonly string[];
    testPathRegexes: readonly string[];
    structuralTestPathRegexes: readonly string[];
    refactorPathRegexes?: readonly string[];
    structuralTestChangedLinesThreshold: number;
    allowPrivateTestLineLimit: boolean;
    isOrdinaryDocument: (filePath: string) => boolean;
    recordedSnapshotSha256?: string;
}

export interface ReviewRemediationComparison {
    deltaBase: ReviewRemediationDeltaBase;
    /** The recorded hash when a recorded decision was rechecked against the current worktree. */
    currentSnapshotSha256: string;
    files: string[];
    membershipUnchanged: boolean;
    measured: ReturnType<typeof measureFileDeltas>;
}

function normalizeChangedFiles(files: readonly string[]): string[] {
    return [...new Set(files.map((file) => normalizePath(file)).filter(Boolean))].sort();
}

/** The baseline's complete delta evidence, and whether its redacted lines can be trusted beside its line hashes. */
function requireDeltaBase(options: {
    taskId: string;
    reviewType: string;
    baseline: ReviewRemediationBaselineArtifact;
    recordedDecision: boolean;
}): { deltaBase: ReviewRemediationDeltaBase; alignedLineEvidence: boolean } {
    const deltaBase = options.baseline.delta_base;
    if (!deltaBase) {
        throw new Error(
            `Review remediation delta requires a schema v${options.baseline.schema_version} baseline with delta_base evidence.`
        );
    }
    const baseViolations = getReviewRemediationDeltaBaseViolations(deltaBase, {
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: options.baseline.bindings.tree.review_tree_state_sha256
    });
    if (baseViolations.length > 0) {
        throw new Error(`Review remediation delta baseline is incomplete: ${baseViolations.join(' ')}`);
    }
    const alignedLineEvidence = hasAlignedLineEvidence(deltaBase);
    if (!alignedLineEvidence && !options.recordedDecision) {
        throw new Error(
            'Review remediation delta baseline predates aligned line evidence (no line_evidence_version), '
            + 'so its redacted lines cannot be trusted beside its line hashes.'
        );
    }
    return { deltaBase, alignedLineEvidence };
}

/** The worktree as the delta sees it; a recorded decision must still describe the same content. */
function captureCurrentSnapshot(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    reviewTreeStateSha256: string;
    changedFiles: readonly string[];
    isOrdinaryDocument: (filePath: string) => boolean;
    alignedLineEvidence: boolean;
    recordedSnapshotSha256?: string;
}): ReviewRemediationDeltaBase {
    const snapshotOptions = {
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: options.reviewTreeStateSha256,
        changedFiles: options.changedFiles,
        deferSnapshotPath: options.isOrdinaryDocument
    };
    const currentSnapshot = buildReviewRemediationDeltaBase(snapshotOptions);
    const { recordedSnapshotSha256 } = options;
    if (recordedSnapshotSha256 !== undefined) {
        // A decision recorded before the per-line redaction hashed the earlier redaction of the same content.
        const matches = options.alignedLineEvidence
            ? currentSnapshot.snapshot_sha256 === recordedSnapshotSha256
                || matchesPreviousRedactionReviewRemediationSnapshot(snapshotOptions, recordedSnapshotSha256)
            : matchesLegacyReviewRemediationSnapshot(snapshotOptions, recordedSnapshotSha256);
        if (!matches) throw new Error('Current remediation snapshot does not match the recorded decision.');
    }
    return currentSnapshot;
}

/** The files a delta covers: the reviewed scope together with the current one, and how that scope moved. */
function resolveDeltaFileScope(
    baselineChangedFiles: readonly string[],
    currentChangedFiles: readonly string[],
    isReviewedCode: (filePath: string) => boolean
): { files: string[]; membershipUnchanged: boolean; fullReviewReasons: string[] } {
    if (currentChangedFiles.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES) {
        throw new Error(
            `Review remediation delta accepts at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES} current changed files.`
        );
    }
    const baselineReviewScope = normalizeChangedFiles(baselineChangedFiles);
    const currentReviewScope = normalizeChangedFiles(currentChangedFiles);
    const membershipUnchanged = JSON.stringify(baselineReviewScope.filter(isReviewedCode))
        === JSON.stringify(currentReviewScope.filter(isReviewedCode));
    const files = normalizeChangedFiles([
        ...baselineChangedFiles,
        ...currentChangedFiles
    ]);
    if (files.length > REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES) {
        throw new Error(
            `Review remediation delta union accepts at most ${REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_FILES} changed files.`
        );
    }
    const fullReviewReasons = membershipUnchanged ? [] : ['full review scope membership changed after the authenticated baseline'];
    // A file reverted to HEAD (often a test or document) leaves the current scope but stays in the union, so a DELTA
    // contract could never match the current preflight scope. Name it and review the current scope in FULL instead.
    const currentScopeSet = new Set(currentReviewScope);
    const leftScopeFiles = baselineReviewScope.filter((file) => !currentScopeSet.has(file));
    if (leftScopeFiles.length > 0) {
        fullReviewReasons.push(
            `left the task scope after the authenticated baseline (reverted to HEAD): ${leftScopeFiles.join(', ')}`
        );
    }
    return { files, membershipUnchanged, fullReviewReasons };
}

/** Compares the current worktree with the authenticated baseline of the failed review, over the files of both scopes. */
export function compareWithReviewedBaseline(options: ReviewRemediationComparisonOptions): ReviewRemediationComparison {
    const { recordedSnapshotSha256 } = options;
    const { deltaBase, alignedLineEvidence } = requireDeltaBase({
        taskId: options.taskId,
        reviewType: options.reviewType,
        baseline: options.baseline,
        recordedDecision: recordedSnapshotSha256 !== undefined
    });
    const isDocument = options.isOrdinaryDocument;
    // New documents and tests widen no review except the test review, which reads them as its delta.
    const { files: allFiles, membershipUnchanged, fullReviewReasons: scopeFullReviewReasons } = resolveDeltaFileScope(
        deltaBase.changed_files,
        options.currentChangedFiles,
        (filePath) => !isDocument(filePath)
            && !isTestLikeRemediationPath(filePath, options.testPathRegexes, options.fileRoles)
    );
    const currentSnapshot = captureCurrentSnapshot({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: deltaBase.review_tree_state_sha256,
        changedFiles: allFiles,
        isOrdinaryDocument: isDocument,
        alignedLineEvidence,
        recordedSnapshotSha256
    });
    const baselineEntries = new Map(deltaBase.entries.map((entry) => (countNextStepWork('visit:review-remediation-delta:event:312'), [entry.path, entry])));
    const currentEntries = new Map(currentSnapshot.entries.map((entry) => (countNextStepWork('visit:review-remediation-delta:event:313'), [entry.path, entry])));
    const measured = measureFileDeltas({
        repoRoot: options.repoRoot,
        files: allFiles,
        baselineEntries,
        currentEntries,
        fileRoles: options.fileRoles,
        testPathRegexes: options.testPathRegexes,
        structuralPatterns: compilePatterns(options.structuralTestPathRegexes, 'structural test path policy'),
        projectRefactorPatterns: compileProjectRefactorPatterns(options.refactorPathRegexes ?? []),
        structuralThreshold: options.structuralTestChangedLinesThreshold,
        allowPrivateTestLineLimit: options.allowPrivateTestLineLimit && options.reviewType === 'test',
        isOrdinaryDocument: isDocument
    });
    measured.fullReviewReasons.push(...scopeFullReviewReasons);
    return {
        deltaBase,
        currentSnapshotSha256: recordedSnapshotSha256 ?? currentSnapshot.snapshot_sha256,
        files: allFiles,
        membershipUnchanged,
        measured
    };
}
