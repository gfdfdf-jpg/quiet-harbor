import { createHash } from 'node:crypto';
import type { FileRoleBindings } from '../../core/file-role-bindings';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { DEFAULT_REVIEW_TRIGGER_POLICY } from '../../policy/review-trigger-policy';
import type { ReviewRemediationDeltaCategory } from '../../policy/review-remediation-rerun-policy';
import {
    PRIVATE_TEST_LINE_LIMIT_FULL_REASON,
    type ReviewRemediationModeAssessment,
    type ReviewRemediationModePolicy,
    type ReviewRemediationProtectedBoundarySignal
} from '../../policy/review-remediation-mode-policy';
import { normalizePath } from '../shared/helpers';
import { isRemediationTestCode } from './review-remediation-scope-boundary';
import { buildReviewRemediationFindingScope } from './review-remediation-finding-scope';
import type { ReviewRemediationDeltaBaseEntry } from './review-remediation-delta-contract';
import {
    compareWithReviewedBaseline,
    type ReviewRemediationComparison,
    type ReviewRemediationComparisonOptions
} from './review-remediation-delta-comparison';
import { assessReviewRemediationDeltaMode } from './review-remediation-delta-mode';
import {
    aggregateFileCategories,
    areTestCategories,
    categorizeFile,
    compilePatterns,
    compileProjectRefactorPatterns
} from './review-remediation-file-category';
import {
    buildReviewRemediationReadableDiffEvidence,
    getLcsLength,
    type ReviewRemediationReadableDiffEvidence
} from './review-remediation-readable-diff';
import {
    validateReviewRemediationBaselineArtifact,
    type ReviewRemediationBaselineArtifact
} from './review-remediation-baseline';

export const REVIEW_REMEDIATION_DELTA_SCHEMA_VERSION = 1;
export { resolveRemediationTaskRoleConfig } from './review-remediation-task-roles';
export { sameRemediationEntry } from './review-remediation-file-measurement';
export {
    REVIEW_REMEDIATION_DELTA_DIFF_PAGE_MAX_BYTES,
    REVIEW_REMEDIATION_DELTA_MAX_DIFF_WORK_UNITS
} from './review-remediation-readable-diff';
export type {
    ReviewRemediationReadableDiffEvidence,
    ReviewRemediationReadableDiffLine,
    ReviewRemediationReadableDiffOperation,
    ReviewRemediationReadableDiffPage
} from './review-remediation-readable-diff';

export type { ReviewRemediationDeltaCategory } from '../../policy/review-remediation-rerun-policy';

export type ReviewRemediationDeltaOperation = 'added' | 'deleted' | 'modified' | 'type_changed';

export interface ReviewRemediationFileDelta {
    path: string;
    operation: ReviewRemediationDeltaOperation;
    category: ReviewRemediationDeltaCategory;
    reason: string;
    baseline_status: ReviewRemediationDeltaBaseEntry['status'];
    current_status: ReviewRemediationDeltaBaseEntry['status'];
    baseline_mode: number | null;
    current_mode: number | null;
    baseline_content_sha256: string | null;
    current_content_sha256: string | null;
    baseline_line_count: number | null;
    current_line_count: number | null;
    additions: number | null;
    deletions: number | null;
    changed_lines: number | null;
    line_limit_evidence?: {
        baseline: 'available' | 'line_count_limit_exceeded';
        current: 'available' | 'line_count_limit_exceeded';
    };
    /** The old path when Git records this path as the new side of a staged rename or copy. */
    previous_path?: string;
}

export interface ReviewRemediationDeltaScope {
    full_review_scope: string[];
    full_review_scope_sha256: string;
    required_delta_targets: string[];
    required_delta_targets_sha256: string;
    optional_context_files: string[];
    optional_context_files_sha256: string;
    membership_unchanged: boolean;
}

export interface ReviewRemediationDeltaClassification {
    schema_version: typeof REVIEW_REMEDIATION_DELTA_SCHEMA_VERSION;
    task_id: string;
    review_type: string;
    status: 'CLASSIFIED';
    category: ReviewRemediationDeltaCategory;
    reason: string;
    baseline: {
        artifact_path: string;
        artifact_sha256: string;
        review_tree_state_sha256: string;
        delta_base_snapshot_sha256: string;
    };
    current_snapshot_sha256: string;
    full_review_required: boolean;
    full_review_reasons: string[];
    scope: ReviewRemediationDeltaScope;
    /** The fix changed nothing but documents, so it carries no boundary signal and reaches no other review. */
    documents_only?: boolean;
    changed_files: string[];
    unchanged_files: string[];
    file_deltas: ReviewRemediationFileDelta[];
    additions_total: number | null;
    deletions_total: number | null;
    changed_lines_total: number | null;
    readable_diff: ReviewRemediationReadableDiffEvidence;
    /** Exact preflight bytes let the independent verifier authenticate task-local roles. */
    task_role_preflight_text?: string;
    mode_policy_assessment?: ReviewRemediationModeAssessment;
    /** Carried passed lanes may need their own earlier reviewed tree as the DELTA base. */
    lane_deltas?: Record<string, ReviewRemediationDeltaClassification>;
    classification_sha256: string;
}

export interface ClassifyReviewRemediationDeltaOptions {
    fileRoles?: FileRoleBindings;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    baselineArtifactPath: string;
    baselineArtifactSha256: string;
    currentChangedFiles: readonly string[];
    testPathRegexes?: readonly string[];
    structuralTestPathRegexes?: readonly string[];
    refactorPathRegexes?: readonly string[];
    structuralTestChangedLinesThreshold?: number;
    /** Frozen policy allows a FULL test rerun without discarding unrelated accepted reviews. */
    allowPrivateTestLineLimit?: boolean;
    /** Documents never reach a review: preflight's own test for an ordinary document decides. */
    isOrdinaryDocument?: (filePath: string) => boolean;
    /**
     * The intent the new preflight is classified with. When given, task criteria are compared by the shared
     * rule: the binding recorded in the failed review's context against the current one.
     */
    currentTaskIntent?: string | null;
    modePolicy?: ReviewRemediationModePolicy;
    modePolicyLegacyFallback?: boolean;
    consecutiveDeltaReviews?: number;
    protectedBoundarySignals?: readonly ReviewRemediationProtectedBoundarySignal[];
    taskCriteriaChanged?: boolean;
    policyChanged?: boolean;
    /**
     * Derives the protected-boundary, task-criteria and policy guards from the
     * classified delta files. When present it replaces the three static inputs above.
     */
    resolveModeGuards?: (deltaChangedFiles: readonly string[], deltaChangedLines: readonly string[], fileDeltas: readonly ReviewRemediationFileDelta[], redactedChangedLine: boolean, taskCriteriaChanged: boolean, taskCriteriaBindingRecorded: boolean) => {
        protectedBoundarySignals: readonly ReviewRemediationProtectedBoundarySignal[];
        scopeReviewTypes?: readonly string[] | null;
        taskCriteriaChanged: boolean;
        policyChanged: boolean;
        uncertainCrossFileImpact?: boolean;
    };
    scopeReviewTypes?: readonly string[] | null;
    uncertainCrossFileImpact?: boolean;
}

function sha256Text(value: string): string {
    return createHash('sha256').update(value).digest('hex');
}

/**
 * A private test beyond the per-file line limit keeps its own FULL reason only when every changed file is test code;
 * otherwise its missing line evidence makes it ambiguous.
 */
function settlePrivateTestLineLimit(fileDeltas: readonly ReviewRemediationFileDelta[]): string | null {
    if (!fileDeltas.some(entry => entry.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON)) return null;
    if (fileDeltas.every(isRemediationTestCode)) return PRIVATE_TEST_LINE_LIMIT_FULL_REASON;
    const reason = 'per-file line evidence is unavailable in mixed or non-private test remediation';
    for (const entry of fileDeltas) {
        if (entry.reason === PRIVATE_TEST_LINE_LIMIT_FULL_REASON) {
            entry.category = 'ambiguous';
            entry.reason = reason;
            delete entry.line_limit_evidence;
        }
    }
    return reason;
}

function describeDeltaCategory(fileDeltas: readonly ReviewRemediationFileDelta[], category: ReviewRemediationDeltaCategory): string {
    const categories = [...new Set(fileDeltas.map((entry) => entry.category))].sort();
    return fileDeltas.length === 0
        ? 'no post-baseline file content changes were detected'
        : category === 'ambiguous' && categories.length === 1
            ? `ambiguous remediation delta: ${fileDeltas.map((entry) => `${entry.path}: ${entry.reason}`).join('; ')}`
        : categories.length === 1
            ? `all changed files classify as ${categories[0]}`
            : areTestCategories(categories)
                ? `compatible test remediation classes: ${categories.join(', ')}; classified as ${category}`
                : `mixed remediation delta classes: ${categories.join(', ')}`;
}

function buildDeltaScope(
    files: string[],
    requiredTargets: string[],
    contextFiles: string[],
    membershipUnchanged: boolean
): ReviewRemediationDeltaScope {
    return {
        full_review_scope: files,
        full_review_scope_sha256: sha256Text(files.join('\n')),
        required_delta_targets: requiredTargets,
        required_delta_targets_sha256: sha256Text(requiredTargets.join('\n')),
        optional_context_files: contextFiles,
        optional_context_files_sha256: sha256Text(contextFiles.join('\n')),
        membership_unchanged: membershipUnchanged
    };
}

/** Null when any changed file has no line evidence. */
function sumLineStats(fileDeltas: readonly ReviewRemediationFileDelta[], side: 'additions' | 'deletions'): number | null {
    return fileDeltas.every((entry) => entry.changed_lines !== null)
        ? fileDeltas.reduce((total, entry) => total + (entry[side] || 0), 0)
        : null;
}

/**
 * Places the document edits: a fix of documents alone still closes the failed review, beside code they only add
 * context. Returns whether documents are all that changed.
 */
function settleDocumentDeltas(measured: ReviewRemediationComparison['measured']): boolean {
    const { fileDeltas, documentDeltas, unchangedFiles, readableDiffFiles, readableDocumentFiles, fullReviewReasons } = measured;
    const documentsOnly = fileDeltas.length === 0 && documentDeltas.length > 0;
    if (documentsOnly) {
        fileDeltas.push(...documentDeltas);
        readableDiffFiles.push(...readableDocumentFiles);
        // A reviewer cites reviewed code, and no reviewed code changed, so the failed review repeats whole.
        fullReviewReasons.push('a fix of documents alone leaves nothing for a DELTA review to cite');
    } else {
        unchangedFiles.push(...documentDeltas.map((entry) => entry.path));
        unchangedFiles.sort();
    }
    return documentsOnly;
}

function classifyFromBaseline(options: ReviewRemediationComparisonOptions & {
    baselineArtifactPath: string;
    baselineArtifactSha256: string;
}): ReviewRemediationDeltaClassification {
    const { deltaBase, currentSnapshotSha256, files, membershipUnchanged, measured } = compareWithReviewedBaseline(options);
    const { fileDeltas, unchangedFiles, fullReviewReasons } = measured;
    const lineLimitReason = settlePrivateTestLineLimit(fileDeltas);
    if (lineLimitReason) fullReviewReasons.push(lineLimitReason);
    const documentsOnly = settleDocumentDeltas(measured);
    const category = aggregateFileCategories(fileDeltas);
    const baseReason = describeDeltaCategory(fileDeltas, category);
    const findingScope = buildReviewRemediationFindingScope(
        options.baseline, fileDeltas.map((entry) => entry.path), files
    );
    fullReviewReasons.push(...findingScope.fullReviewReasons);
    const normalizedFullReviewReasons = [...new Set(fullReviewReasons)].sort();
    const reason = normalizedFullReviewReasons.length > 0
        ? `${baseReason}; FULL review required: ${normalizedFullReviewReasons.join('; ')}`
        : baseReason;
    const additionsTotal = sumLineStats(fileDeltas, 'additions');
    const deletionsTotal = sumLineStats(fileDeltas, 'deletions');
    const requiredDeltaTargets = fileDeltas.map((entry) => entry.path);
    const readableDiff = buildReviewRemediationReadableDiffEvidence(measured.readableDiffFiles);
    const baseResult: Omit<ReviewRemediationDeltaClassification, 'classification_sha256'> = {
        schema_version: REVIEW_REMEDIATION_DELTA_SCHEMA_VERSION,
        task_id: options.taskId,
        review_type: options.reviewType,
        status: 'CLASSIFIED' as const,
        category,
        reason,
        baseline: {
            artifact_path: normalizePath(options.baselineArtifactPath),
            artifact_sha256: options.baselineArtifactSha256,
            review_tree_state_sha256: deltaBase.review_tree_state_sha256,
            delta_base_snapshot_sha256: deltaBase.snapshot_sha256
        },
        current_snapshot_sha256: currentSnapshotSha256,
        full_review_required: normalizedFullReviewReasons.length > 0,
        full_review_reasons: normalizedFullReviewReasons,
        scope: buildDeltaScope(files, requiredDeltaTargets, unchangedFiles, membershipUnchanged),
        documents_only: documentsOnly,
        changed_files: requiredDeltaTargets,
        unchanged_files: unchangedFiles,
        file_deltas: fileDeltas,
        additions_total: additionsTotal,
        deletions_total: deletionsTotal,
        changed_lines_total: additionsTotal === null || deletionsTotal === null
            ? null
            : additionsTotal + deletionsTotal,
        readable_diff: readableDiff
    };
    return {
        ...baseResult,
        classification_sha256: sha256RedactedJsonPayload(baseResult)
    };
}

/**
 * Classifies the delta only. The rerun policy selects the lanes to repeat, and recovery routing applies it.
 */
export function classifyReviewRemediationDelta(
    options: ClassifyReviewRemediationDeltaOptions
): ReviewRemediationDeltaClassification {
    return measureReviewRemediationDelta(options);
}

/** Recheck an already authenticated decision against the current worktree. */
export function recheckRecordedReviewRemediationDelta(
    options: ClassifyReviewRemediationDeltaOptions,
    recordedSnapshotSha256: string
): ReviewRemediationDeltaClassification {
    return measureReviewRemediationDelta(options, recordedSnapshotSha256);
}

function requireReviewedBaseline(
    options: ClassifyReviewRemediationDeltaOptions,
    reviewType: string
): { artifact: ReviewRemediationBaselineArtifact; sha256: string } {
    const baselineValidation = validateReviewRemediationBaselineArtifact({
        artifactPath: options.baselineArtifactPath,
        expectedArtifactSha256: options.baselineArtifactSha256,
        expectedTaskId: options.taskId,
        expectedReviewType: reviewType
    });
    if (!baselineValidation.valid || !baselineValidation.artifact || !baselineValidation.artifact_sha256) {
        throw new Error(
            `Review remediation delta requires a current authenticated baseline: ${baselineValidation.violations.join(' ')}`
        );
    }
    return { artifact: baselineValidation.artifact, sha256: baselineValidation.artifact_sha256 };
}

/** Joins the reasons of the mode policy with those of the measured delta and seals the result again. */
function applyModeAssessment(
    delta: ReviewRemediationDeltaClassification,
    assessment: ReviewRemediationModeAssessment
): ReviewRemediationDeltaClassification {
    const deltaWithoutHash = { ...delta } as Omit<ReviewRemediationDeltaClassification, 'classification_sha256'>
        & { classification_sha256?: string };
    delete deltaWithoutHash.classification_sha256;
    const fullReviewReasons = [...new Set([
        ...delta.full_review_reasons,
        ...assessment.full_review_reasons
    ])].sort();
    const classified = {
        ...deltaWithoutHash,
        reason: fullReviewReasons.length > 0
            ? `${delta.reason}; conservative mode policy requires FULL: ${fullReviewReasons.join('; ')}`
            : delta.reason,
        full_review_required: fullReviewReasons.length > 0,
        full_review_reasons: fullReviewReasons,
        mode_policy_assessment: assessment
    };
    return {
        ...classified,
        classification_sha256: sha256RedactedJsonPayload(classified)
    };
}

function measureReviewRemediationDelta(
    options: ClassifyReviewRemediationDeltaOptions,
    recordedSnapshotSha256?: string
): ReviewRemediationDeltaClassification {
    const reviewType = String(options.reviewType || '').trim().toLowerCase();
    const baseline = requireReviewedBaseline(options, reviewType);
    const structuralThreshold = options.structuralTestChangedLinesThreshold
        ?? DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_changed_lines_threshold;
    if (!Number.isInteger(structuralThreshold) || structuralThreshold < 1) {
        throw new Error('Review remediation delta structural test changed-lines threshold must be a positive integer.');
    }
    const delta = classifyFromBaseline({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        reviewType,
        baselineArtifactPath: options.baselineArtifactPath,
        baselineArtifactSha256: baseline.sha256,
        baseline: baseline.artifact,
        currentChangedFiles: options.currentChangedFiles,
        testPathRegexes: options.testPathRegexes ?? DEFAULT_REVIEW_TRIGGER_POLICY.test_path_regexes,
        fileRoles: options.fileRoles,
        structuralTestPathRegexes: options.structuralTestPathRegexes
            ?? DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_structural_path_regexes,
        refactorPathRegexes: options.refactorPathRegexes,
        structuralTestChangedLinesThreshold: structuralThreshold,
        allowPrivateTestLineLimit: options.allowPrivateTestLineLimit === true,
        isOrdinaryDocument: options.isOrdinaryDocument ?? (() => false),
        recordedSnapshotSha256
    });
    if (!options.modePolicy) {
        return delta;
    }
    return applyModeAssessment(delta, assessReviewRemediationDeltaMode(options, options.modePolicy, baseline, delta));
}

export const reviewRemediationDeltaInternals = {
    aggregateFileCategories,
    categorizeFile,
    compilePatterns,
    compileProjectRefactorPatterns,
    getLcsLength,
    sha256Text
};
