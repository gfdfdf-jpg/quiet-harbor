import * as fs from 'node:fs';
import * as path from 'node:path';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change';
import {
    assessExplicitIgnoredRemediationTargets,
    readTaskReviewArtifactTexts,
    type IgnoredRemediationTargetAssessment
} from '../../../../gates/review-remediation/ignored-remediation-targets';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { resolveTaskProfileReviewTriggerPolicy } from '../../../../policy/task-profile-policy-snapshot';
import type { RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import {
    assessReviewRemediationScopeBoundary,
    classifyReviewRemediationFix,
    getTaskManualValidationBoundaryFiles,
    resolveCurrentRemediationChangedFiles,
    writeReviewRemediationCycleArtifact
} from './recovery-flow-remediation';
import { resolveOrdinaryDocumentTest } from './recovery-flow-remediation-mode-guards';
import { normalizeChangedFiles } from './recovery-flow-shared';
import type {
    ResolvedReplayScope,
    ReviewRemediationFixClassification,
    ReviewRemediationScopeBoundary
} from './recovery-flow-types';

type RestartReviewTriggerPolicy = ReturnType<typeof resolveRestartReviewTriggerPolicy>;

/** What the fix changed compared with the previous preflight. */
export interface DetectedRemediationScope {
    previousChangedFiles: string[];
    currentChangedFiles: string[];
    allowedBoundaryFiles: string[];
    reviewTriggerPolicy: RestartReviewTriggerPolicy;
    scopeBoundary: ReviewRemediationScopeBoundary;
    fixClassification: ReviewRemediationFixClassification;
}

/** The fix's scope with the approved ignored files it also changed. */
export interface ConfirmedRemediationScope {
    scopeBoundary: ReviewRemediationScopeBoundary;
    fixClassification: ReviewRemediationFixClassification;
    ignoredTargets: IgnoredRemediationTargetAssessment;
}

function resolveRestartReviewTriggerPolicy(
    repoRoot: string,
    taskMode: RecoveryFlowPreflightPipelineOutput['previousTaskMode']
) {
    if (!taskMode.profile_policy_snapshot) {
        throw new Error('Review-cycle recovery requires the authenticated task profile policy snapshot.');
    }
    const frozenReviewTriggerPolicy = resolveTaskProfileReviewTriggerPolicy(taskMode.profile_policy_snapshot);
    return { ...frozenReviewTriggerPolicy, file_roles: getClassificationConfig(repoRoot, {
        reviewTriggerPolicy: frozenReviewTriggerPolicy
    }).file_roles };
}

export function getTestRefactorOptions(reviewTriggerPolicy: RestartReviewTriggerPolicy) {
    return {
        testRefactorChangedLinesThreshold: reviewTriggerPolicy.test_refactor_changed_lines_threshold,
        testRefactorStructuralPathRegexes: reviewTriggerPolicy.test_refactor_structural_path_regexes,
        refactorPathRegexes: reviewTriggerPolicy.refactor_path_regexes
    };
}

export function detectRemediationScope(
    cycle: RecoveryFlowPreflightPipelineOutput,
    replayScope: ResolvedReplayScope,
    reviewEvidenceOnly: boolean
): DetectedRemediationScope {
    const { repoRoot, resolvedTaskModePath, previousTaskMode } = cycle;
    const previousChangedFiles = normalizeChangedFiles(cycle.previousPreflight.changed_files as unknown[]);
    const currentChangedFiles = reviewEvidenceOnly
        ? []
        : resolveCurrentRemediationChangedFiles(repoRoot, replayScope, previousTaskMode.dirty_workspace_baseline, cycle.resolvedTaskId);
    const taskModeArtifactRelativePath = resolvedTaskModePath
        ? gateHelpers.normalizePath(path.relative(repoRoot, path.resolve(resolvedTaskModePath)))
        : '';
    const taskModeIndexRelativePath = taskModeArtifactRelativePath
        ? gateHelpers.normalizePath(path.join(path.dirname(taskModeArtifactRelativePath), 'reviews-index.json'))
        : '';
    const allowedBoundaryFiles = [
        ...(previousTaskMode.dirty_workspace_baseline?.changed_files || []),
        taskModeArtifactRelativePath,
        taskModeIndexRelativePath,
        ...getTaskManualValidationBoundaryFiles(cycle.resolvedTaskId, currentChangedFiles, repoRoot)
    ].filter(Boolean);
    const reviewTriggerPolicy = resolveRestartReviewTriggerPolicy(repoRoot, previousTaskMode);
    const scopeBoundary = assessReviewRemediationScopeBoundary(
        previousChangedFiles,
        currentChangedFiles,
        allowedBoundaryFiles,
        reviewTriggerPolicy.test_path_regexes,
        reviewTriggerPolicy.file_roles,
        resolveOrdinaryDocumentTest(repoRoot, previousTaskMode.profile_policy_snapshot)
    );
    return {
        previousChangedFiles,
        currentChangedFiles,
        allowedBoundaryFiles,
        reviewTriggerPolicy,
        scopeBoundary,
        fixClassification: classifyReviewRemediationFix(scopeBoundary, [],
            reviewTriggerPolicy.test_path_regexes, undefined, getTestRefactorOptions(reviewTriggerPolicy))
    };
}

export function buildRemediationScopeRecord(scopeBoundary: ReviewRemediationScopeBoundary) {
    return {
        status: scopeBoundary.status,
        previous_changed_files: scopeBoundary.previousChangedFiles,
        current_changed_files: scopeBoundary.currentChangedFiles,
        expanded_files: scopeBoundary.expandedFiles,
        expanded_non_test_files: scopeBoundary.expandedNonTestFiles,
        allowed_test_only_expansion_files: scopeBoundary.allowedTestOnlyExpansionFiles
    };
}

export function buildIgnoredTargetsRecord(ignoredTargets: IgnoredRemediationTargetAssessment) {
    return {
        status: ignoredTargets.violations.length > 0 ? 'BLOCKED' : 'OK',
        targets: ignoredTargets.targets,
        violations: ignoredTargets.violations
    };
}

export function buildReuseBoundariesRecord(ignoredTargetsAssessed: boolean) {
    return {
        non_test_changes_must_stay_within_previous_preflight_scope: true,
        test_only_expansion_allowed: true,
        ...(ignoredTargetsAssessed ? { explicit_ignored_remediation_targets_require_hash_and_review_relevance: true } : {}),
        expanded_non_test_files_block_reuse: true
    };
}

export function readPreflightSha256IfPresent(preflightPath: string): string | null {
    return fs.existsSync(preflightPath) ? gateHelpers.fileSha256(preflightPath) : null;
}

/** Records why the restart stopped before it refreshed anything, and names the artifact for the error message. */
function writeBlockedRemediationArtifact(
    cycle: RecoveryFlowPreflightPipelineOutput,
    detectionSource: string,
    blocked: {
        reason: string;
        refreshStatus: string;
        ignoredTargets?: IgnoredRemediationTargetAssessment;
        fixClassification: ReviewRemediationFixClassification;
        scopeBoundary: ReviewRemediationScopeBoundary;
    }
): string {
    const artifactPath = writeReviewRemediationCycleArtifact(cycle.repoRoot, cycle.resolvedTaskId, {
        schema_version: 1,
        task_id: cycle.resolvedTaskId,
        status: 'BLOCKED',
        reason: blocked.reason,
        previous_preflight_path: gateHelpers.normalizePath(cycle.resolvedPreflightPath),
        previous_preflight_sha256: readPreflightSha256IfPresent(cycle.resolvedPreflightPath),
        detection_source: detectionSource,
        ...(blocked.ignoredTargets ? { ignored_remediation_targets: buildIgnoredTargetsRecord(blocked.ignoredTargets) } : {}),
        remediation_fix_classification: blocked.fixClassification,
        remediation_scope: buildRemediationScopeRecord(blocked.scopeBoundary),
        refresh_points: {
            preflight: blocked.refreshStatus,
            post_preflight_rule_pack: blocked.refreshStatus,
            compile: blocked.refreshStatus,
            review_contexts: blocked.refreshStatus
        },
        reuse_boundaries: buildReuseBoundariesRecord(Boolean(blocked.ignoredTargets))
    });
    return `Artifact: ${gateHelpers.normalizePath(artifactPath)}.`;
}

function requireValidIgnoredTargets(
    cycle: RecoveryFlowPreflightPipelineOutput,
    replayScope: ResolvedReplayScope,
    detected: DetectedRemediationScope
): IgnoredRemediationTargetAssessment {
    const ignoredTargets = assessExplicitIgnoredRemediationTargets({
        repoRoot: cycle.repoRoot,
        taskId: cycle.resolvedTaskId,
        currentChangedFiles: detected.scopeBoundary.currentChangedFiles,
        explicitChangedFiles: replayScope.changedFiles ?? [],
        reviewEvidenceTexts: readTaskReviewArtifactTexts(cycle.repoRoot, cycle.resolvedTaskId),
        taskMode: cycle.previousTaskMode as unknown as Record<string, unknown>
    });
    if (ignoredTargets.violations.length > 0) {
        const artifact = writeBlockedRemediationArtifact(cycle, replayScope.detectionSource, {
            reason: 'ignored_remediation_target_invalid',
            refreshStatus: 'not_run_ignored_remediation_target_blocked',
            ignoredTargets,
            fixClassification: detected.fixClassification,
            scopeBoundary: detected.scopeBoundary
        });
        throw new Error(
            `restart-review-cycle blocked ignored remediation target evidence: ` +
            `${ignoredTargets.violations.join('; ')}. ${artifact}`
        );
    }
    return ignoredTargets;
}

export function confirmRemediationScope(
    cycle: RecoveryFlowPreflightPipelineOutput,
    replayScope: ResolvedReplayScope,
    detected: DetectedRemediationScope,
    reviewEvidenceOnly: boolean
): ConfirmedRemediationScope {
    const { reviewTriggerPolicy } = detected;
    const ignoredTargets = requireValidIgnoredTargets(cycle, replayScope, detected);
    const scopeBoundary = assessReviewRemediationScopeBoundary(
        detected.previousChangedFiles,
        normalizeChangedFiles([...detected.currentChangedFiles, ...ignoredTargets.allowedBoundaryFiles]),
        [...detected.allowedBoundaryFiles, ...ignoredTargets.allowedBoundaryFiles],
        reviewTriggerPolicy.test_path_regexes,
        reviewTriggerPolicy.file_roles,
        resolveOrdinaryDocumentTest(cycle.repoRoot, cycle.previousTaskMode.profile_policy_snapshot)
    );
    const fixClassification = classifyReviewRemediationFix(scopeBoundary, [],
        reviewTriggerPolicy.test_path_regexes, undefined, getTestRefactorOptions(reviewTriggerPolicy));
    if (scopeBoundary.status === 'BLOCKED' && reviewEvidenceOnly) {
        const artifact = writeBlockedRemediationArtifact(cycle, replayScope.detectionSource, {
            reason: 'failed_review_remediation_scope_expanded',
            refreshStatus: 'not_run_scope_blocked',
            fixClassification,
            scopeBoundary
        });
        throw new Error(
            `restart-review-cycle blocked failed-review remediation because non-test files outside the failed review scope changed: ` +
            `${scopeBoundary.expandedNonTestFiles.join(', ')}. ${artifact} ` +
            'Refresh the normal preflight/classification path or split the expanded work into a separate task.'
        );
    }
    return { scopeBoundary, fixClassification, ignoredTargets };
}
