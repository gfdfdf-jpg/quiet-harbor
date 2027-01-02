import * as path from 'node:path';
import { loadFullSuiteValidationConfig } from '../../../../core/full-suite-validation-config';
import { readReviewCatalogConfigFile } from '../../../../core/review-catalog';
import { isAutomaticFollowUpLane } from '../../../../gates/preflight/classify-change-task-required-reviews';
import { listCodeScopePaths } from '../../../../gates/preflight/classify-change-scope-category';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { buildSwitchedOffReviewRefusal } from '../../../../policy/effective-review-lane-selection';
import {
    buildEffectiveReviewSnapshot,
    collectKnownReviewSkillIds,
    resolveEffectiveReviewTaskIntent
} from '../../../../policy/effective-review-snapshot';
import {
    resolveLegacyCompatibilityReviewCatalogBinding,
    resolveProfileReviewCatalogPolicy
} from '../../../../policy/profile-review-catalog-policy';
import { readSkillsHeadlinesIfPresent } from '../../../../runtime/skill-headlines-store';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import { reconcileProfileGuardrailsWithRequiredReviews, requiresCodeReviewSafetyFloor } from './compile-flow-classify-required-reviews';
import type { TaskReviewPolicy } from './compile-flow-classify-review-policy';
import type { classifyChangeWorkspace } from './compile-flow-classify-workspace';
import { collectRestartRequiredReviewTypes } from './compile-restart-required-reviews';

type TaskProfileSnapshot = ReturnType<typeof getTaskModeEvidence>['profile_policy_snapshot'];
type WorkspaceClassification = ReturnType<typeof classifyChangeWorkspace>;

/** The review catalog with the lane policy bound at task entry, or the compatibility binding of an entry without one. */
function resolveCatalogBinding(
    orchestratorRoot: string,
    taskProfileSnapshot: TaskProfileSnapshot,
    reviewCapabilities: WorkspaceClassification['reviewCapabilities']
) {
    const knownReviewSkillIds = collectKnownReviewSkillIds(
        readSkillsHeadlinesIfPresent(orchestratorRoot)?.payload.skills
    );
    const catalog = readReviewCatalogConfigFile(
        path.join(orchestratorRoot, 'live', 'config', 'review-catalog.json'),
        { knownSkillIds: knownReviewSkillIds }
    );
    const legacyCompatibilityBinding = taskProfileSnapshot
        ? null
        : resolveLegacyCompatibilityReviewCatalogBinding(reviewCapabilities, catalog);
    const profilePolicy = taskProfileSnapshot
        ? resolveProfileReviewCatalogPolicy(
            taskProfileSnapshot.source.effective_profile,
            taskProfileSnapshot.review_lane_selection.profile_review_policy,
            taskProfileSnapshot.review_lane_selection.review_capabilities,
            catalog
        )
        : legacyCompatibilityBinding!.profile_policy;
    return {
        catalog,
        profilePolicy,
        profileSnapshotSha256: taskProfileSnapshot?.snapshot_hash
            || legacyCompatibilityBinding!.profile_snapshot_sha256
    };
}

/** Settles the review lanes of this preflight and records the snapshot that later gates bind to. */
export function recordEffectiveReviewSnapshot(input: {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskProfileSnapshot: TaskProfileSnapshot;
    reviewPolicy: TaskReviewPolicy;
    optionalSkillIds: string[];
    options: Pick<ClassifyChangeCommandOptions, 'taskIntent' | 'remediationRequiredReviewTypes'>;
}, classification: WorkspaceClassification): void {
    const { repoRoot, orchestratorRoot, taskId, taskProfileSnapshot, reviewPolicy, options } = input;
    const { reviewCapabilities, reviewExecutionPolicy, semanticTestReviewRequired, testReviewRequiredByScope, result } = classification;
    const { confirmedReviewFollowUpTask } = reviewPolicy;
    const { catalog, profilePolicy, profileSnapshotSha256 } =
        resolveCatalogBinding(orchestratorRoot, taskProfileSnapshot, reviewCapabilities);
    const fullSuiteValidation = taskProfileSnapshot?.review_execution_policy.full_suite_validation
        || loadFullSuiteValidationConfig(repoRoot);
    // Name the test selection as the source only when it adds the lane. Otherwise the same reviews would get another
    // snapshot hash after the selection, and a lost preflight could not be restored for finished reviews.
    const testLaneAddedBySelection = semanticTestReviewRequired && !(testReviewRequiredByScope
        && result.required_reviews.test === true
        && profilePolicy.lanes.some(lane => lane.id === 'test' && lane.active));
    const codeReviewSafetyFloor = !reviewPolicy.freeScope && requiresCodeReviewSafetyFloor(result, reviewPolicy.effectiveTaskPolicy);
    if (codeReviewSafetyFloor && !reviewPolicy.zeroDiffBaselineOnly
        && profilePolicy.lanes.some(lane => lane.id === 'code' && !lane.capability_enabled)) {
        throw new Error(buildSwitchedOffReviewRefusal('code',
            listCodeScopePaths(result.changed_files, classification.classificationConfig, result.declared_test_paths)));
    }
    const effectiveReviewSnapshot = buildEffectiveReviewSnapshot({
        catalog,
        profilePolicy,
        profileSnapshotSha256,
        legacyRequiredReviews: result.required_reviews,
        codeReviewSafetyFloor,
        taskRequiredReviewIds: [...new Set([
            ...(testLaneAddedBySelection || reviewPolicy.freeTestReview ? ['test'] : []),
            ...result.task_required_review_declaration?.applied_reviews ?? [],
            ...[...options.remediationRequiredReviewTypes ?? [],
                ...collectRestartRequiredReviewTypes(orchestratorRoot, taskId),
                ...(confirmedReviewFollowUpTask || reviewPolicy.freeFollowUpNeedsReview ? ['code'] : [])]
                .filter((id) => (!confirmedReviewFollowUpTask || isAutomaticFollowUpLane(id))
                    && profilePolicy.lanes.some((lane) => lane.id === id && lane.capability_enabled))
        ])],
        scopeCategory: result.scope_category,
        taskIntent: resolveEffectiveReviewTaskIntent(options.taskIntent, reviewPolicy.currentTaskSummary),
        changedFiles: result.changed_files,
        taskTriggers: Object.fromEntries(
            Object.entries(result.triggers)
                .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
                .map(([key, value]): [string, boolean] => [key,
                    key === 'security_intent' && confirmedReviewFollowUpTask ? false : value])
        ),
        optionalSkillIds: input.optionalSkillIds,
        zeroDiffBaselineOnly: reviewPolicy.zeroDiffBaselineOnly,
        reviewExecutionPolicyMode: taskProfileSnapshot?.review_execution_policy.mode
            || reviewExecutionPolicy.mode,
        reviewDependencyGraph:
            taskProfileSnapshot?.review_execution_policy.review_dependency_graph,
        fullSuiteValidation
    });
    result.effective_review_snapshot = effectiveReviewSnapshot;
    if (result.review_execution_policy && effectiveReviewSnapshot.review_dependency_graph) {
        result.review_execution_policy.dependency_graph = effectiveReviewSnapshot.review_dependency_graph;
    }
    result.required_reviews = { ...effectiveReviewSnapshot.required_reviews };
    result.profile_guardrails = reconcileProfileGuardrailsWithRequiredReviews(
        result.profile_guardrails,
        result.required_reviews
    );
}
