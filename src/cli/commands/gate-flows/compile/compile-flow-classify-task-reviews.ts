import { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import type { ClassifyChangeCommandOptions } from './compile-flow-classify';
import { admitTaskScope } from './compile-flow-classify-admission';
import { recordDepthAndBudget, refreshBudgetForRequiredReviews } from './compile-flow-classify-budget';
import type { ProtectedManifestEvidence } from './compile-flow-classify-control-plane';
import type { PreflightFailures } from './compile-flow-classify-failure';
import { previewOptionalSkillSelection } from './compile-flow-classify-optional-skills';
import { applyTaskReviewPolicy, type TaskReviewPolicy } from './compile-flow-classify-review-policy';
import { recordEffectiveReviewSnapshot } from './compile-flow-classify-review-snapshot';
import type { classifyChangeWorkspace } from './compile-flow-classify-workspace';

/** A classification that belongs to a task. */
export interface TaskClassification {
    repoRoot: string;
    orchestratorRoot: string;
    taskId: string;
    taskModePath: string;
    options: ClassifyChangeCommandOptions;
    classification: ReturnType<typeof classifyChangeWorkspace>;
}

/** Applies the task's review policy and checks that the task may own the scope. Throws with every collected refusal. */
export function admitTaskClassification(
    { repoRoot, orchestratorRoot, taskId, options, classification }: TaskClassification,
    manifestEvidence: ProtectedManifestEvidence,
    failures: PreflightFailures
) {
    const taskModeEvidence = classification.taskModeEvidenceForClassification!;
    const reviewPolicy = applyTaskReviewPolicy({
        repoRoot,
        orchestratorRoot,
        taskId,
        taskModeEvidence,
        forceAllDomainReviews: parseBooleanOption(options.forceAllDomainReviews, false),
        forceCodeReview: parseBooleanOption(options.forceCodeReview, false)
    }, classification, failures.messages);
    const admission = admitTaskScope({
        repoRoot,
        orchestratorRoot,
        taskId,
        taskModeEvidence,
        currentTaskSummary: reviewPolicy.currentTaskSummary,
        manifestEvidence,
        classification,
        options
    }, failures);
    if (failures.messages.length > 0) {
        throw new Error(failures.messages.join(' '));
    }
    return { reviewPolicy, ...admission };
}

export function recordTaskDepthAndBudget(
    { repoRoot, taskId, taskModePath, classification }: TaskClassification, reviewPolicy: TaskReviewPolicy
): void {
    const requestedDepth = getTaskModeEvidence(repoRoot, taskId, taskModePath).requested_depth || 2;
    recordDepthAndBudget(repoRoot, taskId, requestedDepth, classification.workspaceSnapshot.changed_files_count,
        reviewPolicy.effectiveTaskPolicy, classification.result);
}

/** Selects optional skills, settles the final review lanes and refreshes the budget for them. */
export function settleTaskReviews(
    { repoRoot, orchestratorRoot, taskId, taskModePath, options, classification }: TaskClassification, reviewPolicy: TaskReviewPolicy
): ReturnType<typeof previewOptionalSkillSelection> {
    const { result } = classification;
    const taskModeEvidence = getTaskModeEvidence(repoRoot, taskId, taskModePath);
    const optionalSkills = previewOptionalSkillSelection({
        repoRoot,
        orchestratorRoot,
        taskId,
        taskModeEvidence,
        taskIntent: options.taskIntent,
        currentTaskSummary: reviewPolicy.currentTaskSummary,
        explicitChangedFilesProvided: classification.explicitChangedFilesProvided
    }, result);
    recordEffectiveReviewSnapshot({
        repoRoot,
        orchestratorRoot,
        taskId,
        taskProfileSnapshot: taskModeEvidence.profile_policy_snapshot,
        reviewPolicy,
        optionalSkillIds: optionalSkills?.preview?.payload.selected_installed_skills.map((skill) => skill.id) || [],
        options
    }, classification);
    refreshBudgetForRequiredReviews(taskId, classification.workspaceSnapshot.changed_files_count, reviewPolicy.effectiveTaskPolicy, result);
    return optionalSkills;
}
