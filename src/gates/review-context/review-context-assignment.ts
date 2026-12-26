import { fileSha256 } from '../shared/helpers';
import {
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope
} from '../split-required/split-checkpoint-scope';
import { resolveRuntimeReviewerIdentity, type RuntimeReviewerIdentity } from '../review/reviewer-routing';
import { buildReviewCoverageContract } from '../review/review-coverage-ledger';
import type {
    ReviewRemediationReviewContract,
    ReviewRemediationReviewContractValidationAuthority
} from '../review-remediation/review-remediation-review-contract';
import { getTaskModeEvidence } from '../task-mode/task-mode';
import { resolveAuthoritativeReviewValidationObligations, resolveTaskAcceptanceCriteria } from './review-context-coverage';
import { readReviewContextChangedFiles } from './review-context-diff';
import { resolveAuthorizedReviewExecution } from './review-context-execution';
import type { ReviewContextLaneBinding } from './review-context-lane';
import { assertReviewerLaunchReady } from './review-context-reviewer-routing';
import { buildTaskCriteria } from './review-context-task-criteria';
import { computeTaskCriteriaBinding } from './review-context-task-criteria-binding';
import { resolveReviewCoverageChangedFiles } from './review-coverage-scope';

export interface ReviewAssignmentOptions {
    repoRoot: string;
    reviewType: string;
    preflightPath: string;
    taskModePath?: string | null;
    taskModeEvidence?: ReturnType<typeof getTaskModeEvidence> | null;
    runtimeReviewerIdentity?: RuntimeReviewerIdentity | null;
    reviewExecutionContract?: ReviewRemediationReviewContract | null;
    reviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
}

export type ReviewAssignment = ReturnType<typeof resolveReviewAssignment>;

/**
 * Who reviews which files, against which criteria and under which authority. Reviewer identity, review execution
 * and split checkpoint refusals are raised here, before the diff and the validation evidence are read.
 */
export function resolveReviewAssignment(
    options: ReviewAssignmentOptions,
    preflight: Record<string, unknown>,
    customReviewLaneBinding: ReviewContextLaneBinding | null
) {
    const { repoRoot, reviewType, preflightPath } = options;
    const taskId = String(preflight.task_id || '').trim() || null;
    const taskModeEvidence = options.taskModeEvidence || (
        taskId
            ? getTaskModeEvidence(repoRoot, taskId, options.taskModePath || '')
            : null
    );
    const runtimeIdentity = options.runtimeReviewerIdentity || resolveRuntimeReviewerIdentity({
        repoRoot,
        taskId,
        taskModePath: options.taskModePath || '',
        taskModeEvidence
    });
    assertReviewerLaunchReady(runtimeIdentity, taskId, reviewType);

    const taskCriteria = buildTaskCriteria({ repoRoot, taskId, reviewType, preflight, taskModeEvidence });
    const taskCriteriaBinding = computeTaskCriteriaBinding({ repoRoot, taskId: taskId || '', preflight });
    const changedFiles = readReviewContextChangedFiles(preflight.changed_files);
    const preflightSha256 = fileSha256(preflightPath);
    if (!preflightSha256) {
        throw new Error('Review context cannot be built because the preflight artifact is not hashable.');
    }
    const fullReviewScope = resolveReviewCoverageChangedFiles({ reviewType, preflight, repoRoot });
    const reviewExecution = resolveAuthorizedReviewExecution({
        taskId: taskId || '',
        reviewType,
        preflightSha256,
        fullReviewScope,
        suppliedContract: options.reviewExecutionContract,
        suppliedValidationAuthority: options.reviewExecutionValidationAuthority
    });
    const coverageChangedFiles = reviewExecution.contract.mode === 'DELTA'
        ? [...(reviewExecution.contract.delta?.required_delta_targets ?? [])]
        : fullReviewScope;
    const coverageContract = buildReviewCoverageContract({
        reviewType,
        changedFiles: coverageChangedFiles,
        acceptanceCriteria: resolveTaskAcceptanceCriteria(repoRoot, taskId || ''),
        categoryIds: customReviewLaneBinding?.coverage_category_ids,
        validationObligations: resolveAuthoritativeReviewValidationObligations({ reviewType, preflight, repoRoot, preflightPath,
            taskModePath: options.taskModePath || taskModeEvidence?.evidence_path || undefined })
    });
    if (parseSplitCheckpointDetectionSource(preflight.detection_source)) {
        resolveAuthenticatedSplitCheckpointPreflightScope(
            repoRoot,
            taskId,
            preflight.detection_source,
            changedFiles
        );
    }
    return {
        taskId, taskModeEvidence, runtimeIdentity, taskCriteria, taskCriteriaBinding, changedFiles, preflightSha256,
        reviewExecution, coverageChangedFiles, coverageContract
    };
}
