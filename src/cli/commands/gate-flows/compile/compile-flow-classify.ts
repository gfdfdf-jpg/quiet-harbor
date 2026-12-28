import { captureClosedReviewGate } from '../../../../gates/review-attempts/review-closed-cycle-capture';
import { publishClosedReviewAfterGate } from '../../../../gates/review-attempts/review-closed-cycle-gate-hooks';
import { computeTaskCriteriaBinding } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { appendMandatoryTaskEvent } from '../../../../gate-runtime/task-events';
import { releaseFilesystemLock } from '../../../../gate-runtime/task-events-locking';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import { detectCodeChanged } from '../../../../gates/preflight/preflight-code-change';
import { buildClassifiedRulePackBinding } from '../../../../gates/rule-pack/rule-pack-binding';
import { getNonTestScopeContentSha256 } from '../../../../gates/scope/domain-scope-fingerprints';
import { findNewForeignChanges } from '../../../../gates/workspace/foreign-file-changes';
import type { TaskBaselineDriftResult } from '../../../../gates/workspace/task-baseline-drift';
import { normalizeOptionalPath, removeArtifactIfExists } from '../../../gate-cli/gates-artifacts';
import { carryQualityChecklistToRoleRefresh } from '../quality-checklist/quality-checklist-carry';
import { getErrorMessage } from './gate-flow-helpers';
import { appendClassificationMetrics, recordClassifyFailure, startClassifyAttempt } from './compile-flow-classify-attempt';
import type { PreflightFailures } from './compile-flow-classify-failure';
import { publishClassifiedPreflight } from './compile-flow-classify-publication';
import { restoreLostPreflight } from './compile-flow-classify-restoration';
import { classifyScope } from './compile-flow-classify-scope';
import { formatNewForeignChanges } from './compile-flow-foreign-changes';
import { retainClassifiedPreflight } from './compile-flow-preflight-retention';

export { applyEffectiveTaskPolicyToPreflightResult } from './compile-flow-classify-required-reviews';
export { collectRestartRequiredReviewTypes } from './compile-restart-required-reviews';

export interface ClassifyChangeCommandOptions {
    repoRoot?: string;
    changedFiles?: unknown;
    detectionSource?: unknown;
    includeUntracked?: unknown;
    useStaged?: boolean;
    taskIntent?: unknown;
    fastPathMaxFiles?: unknown;
    fastPathMaxChangedLines?: unknown;
    performanceHeuristicMinLines?: unknown;
    taskId?: unknown;
    taskModePath?: string;
    rulePackPath?: string;
    forceAllDomainReviews?: unknown;
    forceCodeReview?: unknown;
    remediationRequiredReviewTypes?: readonly string[];
    /** Internal authority from the native review restart, never a classify-change CLI option. */
    reviewRestartOrigin?: { reviewType: string; taskModeSha256: string };
    validateCoherentScopeClassification?: import('../../../../gate-runtime/timeline/task-events-io-types').AppendTaskEventOptions['validateBeforeCanonicalAppend'];
    /** Set by the standalone gate only: a restart classifies the current tree even when the preflight is lost. */
    restoreReviewedPreflight?: boolean;
    outputPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

export interface ClassifyChangeCommandResult {
    /** A new classification recorded the link to a previous POST_PREFLIGHT stage. */
    boundRulePack?: boolean;
    /** Full preflight JSON of this run. */
    outputText: string;
    /** Written preflight artifact, or null when neither a task id nor an output path selects one. */
    preflightPath: string | null;
    /** Lines about files outside the task that changed again since the last gate named them. */
    foreignChanges?: string[];
}

/** Retains the written preflight, records PREFLIGHT_CLASSIFIED and returns whether it bound the rule pack. */
function recordClassifiedPreflight(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    outputPath: string | null;
    outputText: string;
    codeChanged: boolean;
    /** Beside other unfinished tasks: since when this task holds the files it classified before. */
    claimedSince: Record<string, string>;
    /** Files outside the task that changed again, with their present state. */
    leftAloneFiles: TaskBaselineDriftResult['left_alone_files'];
    optionalSkillSelectionArtifactPath: string | null;
    options: Pick<ClassifyChangeCommandOptions,
        'taskModePath' | 'rulePackPath' | 'reviewRestartOrigin' | 'validateCoherentScopeClassification'>;
}, result: ClassifyChangeResult): boolean {
    const { repoRoot, orchestratorRoot, taskId, outputPath, outputText, options } = input;
    const { outputSha256, retainedText, executionPreflight } =
        retainClassifiedPreflight(repoRoot, taskId, outputPath, outputText);
    const ruleBinding = outputPath && outputSha256 && retainedText === outputText
        ? buildClassifiedRulePackBinding(repoRoot, taskId, outputPath, outputSha256, {
            taskModePath: String(options.taskModePath || ''), artifactPath: options.rulePackPath
        }) : null;
    const admittedPreflight = appendMandatoryTaskEvent(
        orchestratorRoot,
        taskId,
        'PREFLIGHT_CLASSIFIED',
        'INFO',
        result.zero_diff_guard && result.zero_diff_guard.zero_diff_detected
            ? `Preflight completed with mode ${result.mode} (zero-diff baseline only).`
            : `Preflight completed with mode ${result.mode}.`,
        {
            mode: result.mode,
            output_path: normalizeOptionalPath(outputPath),
            intermediate_execution_preflight: executionPreflight,
            output_sha256: outputSha256,
            ...(ruleBinding ? { post_preflight_rule_pack: ruleBinding } : {}),
            ...(result.declared_test_role_refresh ? { declared_test_role_refresh: result.declared_test_role_refresh } : {}),
            ...(options.reviewRestartOrigin && outputSha256 ? {
                review_restart_origin: {
                    review_type: options.reviewRestartOrigin.reviewType,
                    task_mode_sha256: options.reviewRestartOrigin.taskModeSha256
                }
            } : {}),
            ...(Object.keys(input.claimedSince).length > 0 ? { claimed_since: input.claimedSince } : {}),
            ...(input.leftAloneFiles ? { dirty_workspace_protection: { left_alone_files: input.leftAloneFiles } } : {}),
            changed_files_count: result.metrics.changed_files_count,
            changed_lines_total: result.metrics.changed_lines_total,
            scope_sha256: result.metrics.scope_sha256,
            scope_content_sha256: result.metrics.scope_content_sha256,
            non_test_scope_content_sha256: getNonTestScopeContentSha256(result.metrics.domain_scope_fingerprints),
            task_criteria_sha256: computeTaskCriteriaBinding({ repoRoot, taskId,
                preflight: result as unknown as Record<string, unknown> }).sha256,
            code_changed: input.codeChanged,
            required_reviews: result.required_reviews,
            review_execution_policy: result.review_execution_policy ?? null,
            profile_selection: result.profile_selection ?? null,
            profile_guardrails: result.profile_guardrails ?? null,
            profile_policy_snapshot: result.profile_policy_snapshot ?? null,
            effective_review_snapshot: result.effective_review_snapshot ?? null,
            optional_skill_selection_artifact_path: input.optionalSkillSelectionArtifactPath,
            zero_diff_guard: result.zero_diff_guard,
            budget_forecast: result.budget_forecast || null,
            depth_escalation: result.depth_escalation || null
        }, { validateBeforeCanonicalAppend: options.validateCoherentScopeClassification }
    );
    publishClosedReviewAfterGate(captureClosedReviewGate, { repoRoot, taskId, kind: 'preflight' }, admittedPreflight);
    return !!ruleBinding;
}

export function runClassifyChangeCommand(options: ClassifyChangeCommandOptions): ClassifyChangeCommandResult {
    const attempt = startClassifyAttempt(options);
    const { repoRoot, orchestratorRoot, taskId, lostPreflight } = attempt;
    const failures: PreflightFailures = { messages: [], diagnostics: null };
    try {
        const { classification, admission } = classifyScope(attempt, options, failures);
        const { result } = classification;
        const { outputPath, outputText, restored, claimedSince, optionalSkillSelectionArtifactPath } =
            publishClassifiedPreflight(attempt, admission, result, options);
        if (restored) return { outputText, preflightPath: outputPath };
        appendClassificationMetrics(attempt, options.metricsPath || classification.classificationConfig.metrics_path,
            options.emitMetrics, outputPath, result);

        let boundRulePack = false;
        let foreignChanges: string[] = [];
        if (taskId) {
            const codeChanged = detectCodeChanged(result as unknown as Record<string, unknown>, repoRoot);
            const protectionDrift = admission?.protectionDrift;
            try {
                const restoredText = lostPreflight && outputPath
                    ? restoreLostPreflight(repoRoot, orchestratorRoot, taskId, outputPath, lostPreflight, result)
                    : null;
                if (restoredText) return { outputText: restoredText, preflightPath: outputPath };
                attempt.emitStarted();
                if (protectionDrift?.left_alone_files) {
                    foreignChanges = formatNewForeignChanges({
                        repoRoot, taskId, taskModeEvidence: classification.taskModeEvidenceForClassification!,
                        preflightPath: outputPath, rulePackPath: String(options.rulePackPath || ''),
                        detectionSource: classification.workspaceSnapshot.detection_source, authorizedFiles: classification.authorizedFiles
                    }, findNewForeignChanges(repoRoot, taskId, protectionDrift));
                }
                boundRulePack = recordClassifiedPreflight({
                    repoRoot,
                    orchestratorRoot,
                    taskId,
                    outputPath,
                    outputText,
                    codeChanged,
                    claimedSince,
                    leftAloneFiles: protectionDrift?.left_alone_files,
                    optionalSkillSelectionArtifactPath,
                    options
                }, result);
            } catch (error: unknown) {
                removeArtifactIfExists(outputPath);
                throw new Error(
                    `classify-change failed because mandatory lifecycle event 'PREFLIGHT_CLASSIFIED' could not be appended. ${getErrorMessage(error)}`
                );
            }
        }

        if (taskId && outputPath && result.declared_test_role_refresh) {
            carryQualityChecklistToRoleRefresh(repoRoot, taskId, outputPath, result.declared_test_role_refresh);
        }

        return {
            outputText,
            ...(boundRulePack ? { boundRulePack } : {}),
            ...(foreignChanges.length > 0 ? { foreignChanges } : {}),
            preflightPath: outputPath
        };
    } catch (error: unknown) {
        recordClassifyFailure(attempt, options.taskIntent, error, failures.diagnostics);
        throw error;
    } finally {
        releaseFilesystemLock(attempt.sequenceLock);
    }
}
