import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTestScopePath } from '../../../../core/file-role-bindings';
import { REVIEW_CAPABILITY_KEYS } from '../../../../core/review-capabilities';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../../../core/review-follow-up-task-closure-policy';
import { readTaskQueueEntries } from '../../../../core/task-queue-read';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from '../../../../gates/next-step/next-step-review-artifact-readers';
import { isSafeOrdinaryDocumentationPath, type ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import {
    applyTaskRequiredReviewDeclaration,
    isAutomaticFollowUpLane,
    mergeTaskRequiredReviewDeclarations,
    resolveTaskPlanRequiredReviewDeclaration,
    resolveTaskRequiredReviewDeclaration,
    restrictAutomaticFollowUpReviews
} from '../../../../gates/preflight/classify-change-task-required-reviews';
import { resolveInitialReviewCoverageChangedFiles } from '../../../../gates/review-context/review-coverage-scope';
import { resolveReviewReuseClassificationConfig } from '../../../../gates/review-reuse/review-reuse';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { readTaskQueueMetadata } from '../../../../gates/task-audit/task-audit-summary-collectors';
import { getTaskModeEvidenceViolations, type getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { hasTestFirstExpectedRedDeclaration } from '../../../../gates/test-first/test-first-declaration';
import {
    resolveTaskProfileSelectionFromSnapshot,
    summarizeTaskProfilePolicySnapshot
} from '../../../../policy/task-profile-policy-snapshot';
import { resolveTaskProfileSelection, type TaskProfileSelectionOptions } from '../../../../policy/task-profile-selection';
import { pathScopeContainsAll, readApprovedTaskPlan } from './compile-flow-classify-plan-scope';
import {
    applyEffectiveTaskPolicyToPreflightResult,
    reconcileProfileGuardrailsWithRequiredReviews,
    type EffectiveTaskPolicy
} from './compile-flow-classify-required-reviews';
import type { classifyChangeWorkspace } from './compile-flow-classify-workspace';
import { recordZeroDiffReviewPolicy } from './compile-flow-classify-zero-diff';
import { buildDomainReviewSurface, readCurrentTaskSummary } from './compile-flow-shared-evidence';
import { getErrorMessage } from './gate-flow-helpers';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;
type WorkspaceClassification = ReturnType<typeof classifyChangeWorkspace>;

function isLocalizationOnlyReviewTriggerScope(result: ClassifyChangeResult): boolean {
    return result.triggers.ui_i18n_review_trigger_suppressed === true
        && result.triggers.ui_i18n_companion_driver_files.length === 0
        && result.triggers.ui_i18n_companion_files.length > 0;
}

/** Records the reviews that the task row and its approved plan declare. */
function recordTaskReviewDeclaration(
    repoRoot: string,
    taskId: string,
    taskModeEvidence: TaskModeEvidence,
    notes: string | null | undefined,
    { reviewCapabilities, actualZeroDiffDetected, result }: Pick<WorkspaceClassification, 'reviewCapabilities' | 'actualZeroDiffDetected' | 'result'>
): boolean {
    const requested = resolveTaskRequiredReviewDeclaration({ taskId, notes, reviewCapabilities });
    const declaration = mergeTaskRequiredReviewDeclarations(
        requested,
        resolveTaskPlanRequiredReviewDeclaration({
            taskId,
            requiredReviews: readApprovedTaskPlan(repoRoot, taskId, taskModeEvidence)?.required_reviews,
            reviewCapabilities
        })
    );
    if (!declaration) return false;
    result.task_required_review_declaration = declaration;
    if (actualZeroDiffDetected) {
        // Keep the baseline-only review policy used by audited no-op.
        applyTaskRequiredReviewDeclaration(result.required_reviews, declaration, () => true);
    }
    return requested?.applied_reviews.includes('test') === true;
}

/** Applies the profile policy bound at task entry, or the live profile when the entry evidence is not reusable. */
function applyTaskProfilePolicy(
    orchestratorRoot: string,
    taskModeEvidence: TaskModeEvidence,
    taskQueueProfile: string | null | undefined,
    guardrailOptions: TaskProfileSelectionOptions,
    result: ClassifyChangeResult,
    errors: string[]
): EffectiveTaskPolicy | null {
    const rawTaskProfile = taskModeEvidence.task_profile || taskQueueProfile || null;
    const profilesConfigPath = path.join(orchestratorRoot, 'live', 'config', 'profiles.json');
    const scopeCategory = typeof result.scope_category === 'string' ? result.scope_category : null;
    let effectiveTaskPolicy: EffectiveTaskPolicy | null = null;
    if (
        taskModeEvidence.evidence_status === 'PASS'
        && taskModeEvidence.profile_policy_snapshot_status === 'PASS'
        && taskModeEvidence.profile_policy_snapshot
    ) {
        try {
            const resolvedProfile = resolveTaskProfileSelectionFromSnapshot(
                taskModeEvidence.profile_policy_snapshot,
                scopeCategory,
                guardrailOptions
            );
            effectiveTaskPolicy = resolvedProfile.effective_policy;
            result.profile_selection = resolvedProfile.selection;
            result.profile_policy_snapshot = summarizeTaskProfilePolicySnapshot(taskModeEvidence.profile_policy_snapshot);
            result.review_execution_policy = {
                mode: taskModeEvidence.profile_policy_snapshot.review_execution_policy.mode,
                visible_summary_line: taskModeEvidence.profile_policy_snapshot.review_execution_policy.visible_summary_line
            };
            applyEffectiveTaskPolicyToPreflightResult(result, effectiveTaskPolicy);
        } catch (error: unknown) {
            errors.push(getErrorMessage(error));
        }
    } else if (taskModeEvidence.profile_policy_snapshot_status === 'PASS' && taskModeEvidence.profile_policy_snapshot) {
        errors.push(
            `Task-mode profile policy snapshot is not reusable because task-mode evidence is ${taskModeEvidence.evidence_status}. ` +
            `${getTaskModeEvidenceViolations(taskModeEvidence).join(' ') || 'Snapshot evidence validation failed.'}`
        );
    } else if (
        fs.existsSync(profilesConfigPath)
        && fs.statSync(profilesConfigPath).isFile()
        && taskModeEvidence.evidence_status === 'PASS'
    ) {
        errors.push(
            `Task-mode profile policy snapshot is required but not reusable (${taskModeEvidence.profile_policy_snapshot_status}). ` +
            `${taskModeEvidence.profile_policy_snapshot_violations.join(' ') || 'Profile policy snapshot is missing from task-mode evidence.'} ` +
            'Ask the operator to preserve the task evidence and source work, reset the task (garda gate task-reset), then enter it again.'
        );
    } else if (fs.existsSync(profilesConfigPath) && fs.statSync(profilesConfigPath).isFile()) {
        try {
            const resolvedProfile = resolveTaskProfileSelection(orchestratorRoot, rawTaskProfile, scopeCategory, guardrailOptions);
            effectiveTaskPolicy = resolvedProfile.effective_policy;
            result.profile_selection = resolvedProfile.selection;
            applyEffectiveTaskPolicyToPreflightResult(result, effectiveTaskPolicy);
        } catch (error: unknown) {
            errors.push(getErrorMessage(error));
        }
    } else if (String(rawTaskProfile || '').trim() && String(rawTaskProfile || '').trim().toLowerCase() !== 'default') {
        errors.push(
            `Task profile '${String(rawTaskProfile).trim()}' cannot be resolved because profiles config is missing: ${gateHelpers.normalizePath(profilesConfigPath)}`
        );
    }
    return effectiveTaskPolicy;
}

/** Keeps each declared lane that has something to review in the current diff. */
function applyDeclaredReviewLanes(
    repoRoot: string,
    classification: Pick<WorkspaceClassification, 'classificationConfig' | 'semanticTestReviewRequired' | 'result'>,
    declaration: NonNullable<ClassifyChangeResult['task_required_review_declaration']>,
    testRequestedInNotes: boolean
): void {
    const { classificationConfig, semanticTestReviewRequired, result } = classification;
    const preflight = result as unknown as Record<string, unknown>;
    const testScopeConfig = resolveReviewReuseClassificationConfig(preflight, repoRoot, classificationConfig);
    const laneFiles = (lane: string) => resolveInitialReviewCoverageChangedFiles({ reviewType: lane, preflight, repoRoot }, classificationConfig);
    // Tests can live inside source files, so code-lane files also give the test lane a scope.
    applyTaskRequiredReviewDeclaration(result.required_reviews, declaration, lane => (
        lane === 'test'
            ? (testRequestedInNotes && result.scope_category === 'docs-only' && laneFiles(lane).length > 0)
                || result.changed_files.some(file => (
                isTestScopePath(file, testScopeConfig.test_trigger_regexes, testScopeConfig.file_roles)
                && !isSafeOrdinaryDocumentationPath(file, testScopeConfig)
            )) || laneFiles('code').some(file => !isSafeOrdinaryDocumentationPath(file, testScopeConfig))
            : laneFiles(lane).length > 0
    ));
    if (semanticTestReviewRequired) result.required_reviews.test = true;
    result.profile_guardrails = reconcileProfileGuardrailsWithRequiredReviews(result.profile_guardrails, result.required_reviews);
}

/** Drops the code and test reviews of the built-in free profile unless the actual change still needs them. */
function applyFreeProfileScope(
    repoRoot: string,
    taskId: string,
    taskModeEvidence: TaskModeEvidence,
    reviewsRequested: boolean,
    guardrailOptions: TaskProfileSelectionOptions,
    result: ClassifyChangeResult
): { freeScope: boolean; freeFollowUpNeedsReview: boolean } {
    const snapshot = taskModeEvidence.profile_policy_snapshot;
    const freeFollowUp = isConfirmedReviewFollowUpTaskSnapshot(snapshot)
        ? resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, readTaskQueueEntries(repoRoot).get(taskId) ?? null)
        : null;
    const freeScope = !reviewsRequested
        && (!freeFollowUp || (freeFollowUp.status === 'valid' && pathScopeContainsAll(freeFollowUp.files, result.changed_files)))
        && !Object.values(snapshot?.review_lane_selection.profile_review_policy ?? {}).includes(true)
        && !guardrailOptions.forceCodeReview && !guardrailOptions.forceAllDomainReviews
        && !guardrailOptions.protectedControlPlaneChanged && !taskModeEvidence.orchestrator_work
        && !taskModeEvidence.workflow_config_work && !result.triggers.refactor_path
        && !Object.entries(guardrailOptions.domainSurface ?? {}).some(([lane, active]) => lane !== 'test' && active)
        && !Object.entries(result.required_reviews).some(([lane, active]) => !['code', 'test'].includes(lane) && active);
    if (freeScope) {
        result.required_reviews.code = false;
        result.required_reviews.test = false;
    } else if (freeFollowUp && !guardrailOptions.zeroDiffBaselineOnly) {
        // A small diff outside the reviewed scope still needs independent review.
        result.required_reviews.code = true;
        return { freeScope, freeFollowUpNeedsReview: true };
    }
    return { freeScope, freeFollowUpNeedsReview: false };
}

/** Independent case checks still need an owner even when the executor chooses the runner. */
function freeNeedsTestReview(classification: WorkspaceClassification, notes: string): boolean {
    const { result, semanticTestReviewRequired, actualZeroDiffDetected, caseInputPaths } = classification;
    if (semanticTestReviewRequired) return true;
    if (!actualZeroDiffDetected && hasTestFirstExpectedRedDeclaration({ notes })) return true;
    return !['docs-only', 'empty'].includes(result.scope_category) && result.changed_files.some(file => caseInputPaths.has(file));
}

/** Strong signals suppressed by the follow-up policy are still useful to the executor. */
function suggestFollowUpReviews({ result, reviewCapabilities }: WorkspaceClassification): void {
    const { triggers, required_reviews } = result;
    for (const lane of REVIEW_CAPABILITY_KEYS) {
        if (isAutomaticFollowUpLane(lane) || !reviewCapabilities[lane] || required_reviews[lane]
            || !triggers[lane] || triggers.review_suggestions?.some(hint => hint.lane === lane)) continue;
        (triggers.review_suggestions ??= []).push({ lane, reason: 'matched the follow-up change' });
    }
}

/** Decides which reviews the classified change needs under the task's declaration, profile and follow-up policy. */
export function applyTaskReviewPolicy(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskModeEvidence: TaskModeEvidence;
    forceAllDomainReviews: boolean;
    forceCodeReview: boolean;
}, classification: WorkspaceClassification, errors: string[]) {
    const { repoRoot, orchestratorRoot, taskId, taskModeEvidence, forceAllDomainReviews, forceCodeReview } = input;
    const { reviewCapabilities, semanticTestReviewRequired, actualZeroDiffDetected, result } = classification;
    const taskQueueMetadata = readTaskQueueMetadata(repoRoot, taskId);
    const snapshot = taskModeEvidence.profile_policy_snapshot;
    const entryPolicyAuthenticated = taskModeEvidence.evidence_status === 'PASS'
        && taskModeEvidence.profile_policy_snapshot_status === 'PASS';
    const freeProfile = entryPolicyAuthenticated
        && snapshot?.source?.effective_profile_source === 'built_in' && snapshot.source.effective_profile === 'free';
    // Free must still see declared and sensitive lanes if the actual change needs them.
    const confirmedReviewFollowUpTask = !freeProfile && entryPolicyAuthenticated
        && isConfirmedReviewFollowUpTaskSnapshot(snapshot);
    const currentTaskSummary = readCurrentTaskSummary(repoRoot, taskId, taskModeEvidence.task_summary);
    let testRequestedInNotes = false;
    try {
        testRequestedInNotes = recordTaskReviewDeclaration(repoRoot, taskId, taskModeEvidence,
            taskQueueMetadata?.notes, classification);
    } catch (error: unknown) {
        errors.push(getErrorMessage(error));
    }
    const domainSurface = buildDomainReviewSurface(result);
    const declaredReviews = (result.task_required_review_declaration?.declared_reviews.length || 0) > 0;
    const reviewsRequested = semanticTestReviewRequired || declaredReviews;
    const zeroDiffBaselineOnly = recordZeroDiffReviewPolicy({
        repoRoot,
        taskId,
        taskModeEvidence,
        taskQueueNotes: taskQueueMetadata?.notes,
        domainSurface,
        reviewsRequested,
        reviewsForced: forceAllDomainReviews || forceCodeReview
    }, classification);
    const guardrailOptions = {
        domainSurface,
        forceAllDomainReviews,
        forceCodeReview,
        localizationOnlyScope: isLocalizationOnlyReviewTriggerScope(result),
        protectedControlPlaneChanged: result.triggers.protected_control_plane_changed === true,
        protectedControlPlaneDocsOnly: result.triggers.protected_control_plane_docs_only === true,
        zeroDiffBaselineOnly
    };
    const effectiveTaskPolicy = applyTaskProfilePolicy(orchestratorRoot, taskModeEvidence, taskQueueMetadata?.profile,
        guardrailOptions, result, errors);
    if (confirmedReviewFollowUpTask) {
        // Restrict automatic selection before applying this task's own declarations.
        restrictAutomaticFollowUpReviews(result.required_reviews);
        if (reviewCapabilities.code === true && !zeroDiffBaselineOnly) result.required_reviews.code = true;
        result.profile_guardrails = reconcileProfileGuardrailsWithRequiredReviews(
            result.profile_guardrails, result.required_reviews
        );
    }
    if (result.task_required_review_declaration && !actualZeroDiffDetected) {
        applyDeclaredReviewLanes(repoRoot, classification, result.task_required_review_declaration, testRequestedInNotes);
    }
    if (confirmedReviewFollowUpTask && !actualZeroDiffDetected) suggestFollowUpReviews(classification);
    const { freeScope, freeFollowUpNeedsReview } = freeProfile
        ? applyFreeProfileScope(repoRoot, taskId, taskModeEvidence, declaredReviews, guardrailOptions, result)
        : { freeScope: false, freeFollowUpNeedsReview: false };
    const freeTestReview = freeProfile && !result.required_reviews.code && !result.required_reviews.test
        && freeNeedsTestReview(classification, taskQueueMetadata?.notes ?? '');
    if (freeTestReview) result.required_reviews.test = true;
    return {
        currentTaskSummary,
        effectiveTaskPolicy,
        zeroDiffBaselineOnly,
        confirmedReviewFollowUpTask,
        freeScope,
        freeTestReview,
        freeFollowUpNeedsReview
    };
}

export type TaskReviewPolicy = ReturnType<typeof applyTaskReviewPolicy>;
