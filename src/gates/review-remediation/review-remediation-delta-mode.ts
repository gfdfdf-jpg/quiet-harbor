import * as path from 'node:path';
import { fileSha256 } from '../../gate-runtime/hash';
import {
    evaluateReviewRemediationMode,
    type ReviewRemediationModeAssessment,
    type ReviewRemediationModePolicy
} from '../../policy/review-remediation-mode-policy';
import { readReviewTaskCard } from '../review-context/review-context-task-card';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationBaselineArtifact } from './review-remediation-baseline';
import type { ClassifyReviewRemediationDeltaOptions, ReviewRemediationDeltaClassification } from './review-remediation-delta';
import { collectReviewRemediationChangedLineEvidence } from './review-remediation-readable-diff';
import { resolveFailedReviewTaskCriteriaChange } from './review-remediation-task-criteria';

/**
 * Older comparison, kept only for a failed review whose context records no task-criteria binding: compare the
 * same linked card and section that supplied the authenticated coverage contract.
 */
function linkedTaskCardChanged(repoRoot: string, taskId: string, baseline: ReviewRemediationBaselineArtifact,
    currentChangedFiles: readonly string[]): boolean {
    const card = readReviewTaskCard(repoRoot, taskId);
    const previous = baseline.origin_coverage_contract?.obligations
        .filter((entry) => entry.kind === 'criterion').map((entry) => entry.task_criterion);
    if (!card) return Boolean(previous?.length);
    if (!previous) return true;
    const current = card.acceptance_criteria.map((text) => ({ text, source: card.path, section_sha256: card.sha256 }));
    if (JSON.stringify(previous) !== JSON.stringify(current)) return true;
    // The card may have no acceptance items, or may also have changed outside its linked section.
    // If it was in the reviewed file snapshot, compare its full authenticated content as well.
    const entry = baseline.delta_base?.entries.find((item) => item.path === card.path);
    if (entry) return entry.status !== 'text' || !entry.content_sha256
        || entry.content_sha256 !== fileSha256(path.resolve(repoRoot, card.path));
    // An added card in the task scope has no authenticated old file bytes to compare.
    return current.length === 0 || currentChangedFiles.some((file) => normalizePath(file).toLowerCase() === card.path.toLowerCase());
}

/** Applies the frozen mode policy to a measured delta: whether its review may read the delta alone or must run in FULL. */
export function assessReviewRemediationDeltaMode(
    options: Pick<ClassifyReviewRemediationDeltaOptions, 'repoRoot' | 'taskId' | 'currentChangedFiles' | 'currentTaskIntent'
        | 'modePolicyLegacyFallback' | 'consecutiveDeltaReviews' | 'resolveModeGuards' | 'protectedBoundarySignals'
        | 'scopeReviewTypes' | 'taskCriteriaChanged' | 'policyChanged' | 'uncertainCrossFileImpact'>,
    policy: ReviewRemediationModePolicy,
    baseline: { artifact: ReviewRemediationBaselineArtifact; sha256: string },
    delta: ReviewRemediationDeltaClassification
): ReviewRemediationModeAssessment {
    // One rule with the passed-review path: the failed review's recorded criteria binding against the current one.
    const recordedCriteriaChange = typeof options.currentTaskIntent === 'string'
        ? resolveFailedReviewTaskCriteriaChange({ repoRoot: options.repoRoot, taskId: options.taskId,
            baseline: baseline.artifact, baselineSha256: baseline.sha256,
            currentTaskIntent: options.currentTaskIntent })
        : null;
    const taskCardChanged = recordedCriteriaChange ?? linkedTaskCardChanged(options.repoRoot, options.taskId,
        baseline.artifact, options.currentChangedFiles);
    const changedLineEvidence = delta.documents_only ? { lines: [], redactedChangedLine: false }
        : collectReviewRemediationChangedLineEvidence(delta.readable_diff);
    const secretChanged = changedLineEvidence.redactedChangedLine;
    const modeGuards = options.resolveModeGuards
        ? options.resolveModeGuards(
            delta.documents_only ? [] : delta.changed_files,
            changedLineEvidence.lines,
            delta.documents_only ? [] : delta.file_deltas,
            secretChanged,
            taskCardChanged,
            recordedCriteriaChange !== null
        )
        : options;
    return evaluateReviewRemediationMode({
        policy,
        legacyFallback: options.modePolicyLegacyFallback,
        reviewType: delta.review_type,
        category: delta.category,
        changedFilesCount: delta.changed_files.length,
        changedLinesTotal: delta.changed_lines_total,
        consecutiveDeltaReviews: options.consecutiveDeltaReviews ?? 0,
        protectedBoundarySignals: [...new Set([...(modeGuards.protectedBoundarySignals ?? []),
            ...(secretChanged ? ['secret' as const] : [])])],
        scopeReviewTypes: modeGuards.scopeReviewTypes,
        taskCriteriaChanged: modeGuards.taskCriteriaChanged === true || taskCardChanged,
        policyChanged: modeGuards.policyChanged,
        scopeMembershipChanged: !delta.scope.membership_unchanged,
        uncertainCrossFileImpact: options.uncertainCrossFileImpact === true || modeGuards.uncertainCrossFileImpact === true,
        existingFullReviewReasons: delta.full_review_reasons
    });
}
