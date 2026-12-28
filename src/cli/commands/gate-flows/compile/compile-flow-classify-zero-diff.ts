import * as fs from 'node:fs';
import * as path from 'node:path';
import { isTestScopePath } from '../../../../core/file-role-bindings';
import { loadFullSuiteValidationConfig } from '../../../../core/full-suite-validation-config';
import { isPlainRecord } from '../../../../core/records';
import { readRecordedFailureRecheck } from '../../../../gates/full-suite/recorded-out-of-scope-follow-ups';
import { hasAuthenticatedZeroDiffAuditScope } from '../../../../gates/next-step/next-step-preflight-workspace-readiness';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { getWorkspaceSnapshotCached } from '../../../../gates/workspace/workspace-snapshot-cache';
import type { classifyChangeWorkspace } from './compile-flow-classify-workspace';
import { isZeroDiffBaselineOnlyNoReviewableScope } from './compile-flow-shared-evidence';

type TaskModeEvidence = ReturnType<typeof getTaskModeEvidence>;
type WorkspaceClassification = ReturnType<typeof classifyChangeWorkspace>;

/** True when the previous preflight of this task already proved the same audited empty scope. */
function hasAuthenticatedNoOpScope(repoRoot: string, taskId: string, result: ClassifyChangeResult): boolean {
    try {
        const previousPath = gateHelpers.joinOrchestratorPath(repoRoot,
            path.join('runtime', 'reviews', `${taskId}-preflight.json`));
        const previous: unknown = JSON.parse(fs.readFileSync(previousPath, 'utf8'));
        return isPlainRecord(previous) && isPlainRecord(previous.metrics)
            && isPlainRecord(previous.triggers)
            && previous.task_id === taskId
            && previous.triggers.zero_diff_review_policy_refresh_allowed === true
            && (previous.detection_source === 'explicit_changed_files'
                || (previous.detection_source === result.detection_source
                    && previous.metrics.scope_sha256 === result.metrics.scope_sha256
                    && previous.metrics.scope_content_sha256 === result.metrics.scope_content_sha256
                    && previous.metrics.changed_files_sha256 === result.metrics.changed_files_sha256))
            && hasAuthenticatedZeroDiffAuditScope(repoRoot, previous);
    } catch {
        // Initial or malformed preflight evidence cannot remove profile reviews.
        return false;
    }
}

/** A recorded failure is rechecked only by a tests-only plan with the full suite on and an unchanged workspace. */
function isRecordedFailureRecheckScope(
    repoRoot: string,
    taskModeEvidence: TaskModeEvidence,
    classification: Pick<WorkspaceClassification, 'classificationConfig' | 'workspaceSnapshot' | 'includeUntracked'>
): boolean {
    const { classificationConfig, workspaceSnapshot, includeUntracked } = classification;
    return (taskModeEvidence.planned_changed_files || []).every(file =>
        isTestScopePath(file, classificationConfig.test_trigger_regexes, classificationConfig.file_roles))
        && (taskModeEvidence.profile_policy_snapshot?.review_execution_policy.full_suite_validation
            ?? loadFullSuiteValidationConfig(repoRoot)).enabled
        && (workspaceSnapshot.detection_source === 'git_auto' && includeUntracked
            || getWorkspaceSnapshotCached(repoRoot, 'git_auto', true, []).changed_files.length === 0);
}

/** Records whether an empty diff may refresh the review policy and returns true when it leaves nothing to review. */
export function recordZeroDiffReviewPolicy(input: {
    repoRoot: string;
    taskId: string;
    taskModeEvidence: TaskModeEvidence;
    taskQueueNotes: string | null | undefined;
    domainSurface: Record<string, boolean>;
    reviewsRequested: boolean;
    reviewsForced: boolean;
}, classification: WorkspaceClassification): boolean {
    const { repoRoot, taskId, taskModeEvidence } = input;
    const { result } = classification;
    // Declared lanes review a diff; an empty diff has nothing to review, so only an explicit
    // force flag keeps reviews on a zero-diff scope.
    const policyRefreshAllowed = !input.reviewsForced;
    const policyRefreshed = classification.actualZeroDiffDetected && policyRefreshAllowed;
    (result.triggers as unknown as Record<string, unknown>).zero_diff_review_policy_refresh_allowed = policyRefreshed;
    const authenticatedNoOpScope = policyRefreshed && result.detection_source === 'git_staged_only'
        && hasAuthenticatedNoOpScope(repoRoot, taskId, result);
    const recordedFailureRecheck = policyRefreshed && !input.reviewsRequested
        && input.taskQueueNotes?.includes('out_of_scope_follow_up=grouped')
        && !Object.values(input.domainSurface).some(Boolean)
        && isRecordedFailureRecheckScope(repoRoot, taskModeEvidence, classification)
        ? readRecordedFailureRecheck(repoRoot, taskId) : null;
    if (recordedFailureRecheck) {
        result.triggers.recorded_failure_recheck = true;
        result.recorded_failure_recheck = recordedFailureRecheck;
    }
    return !!recordedFailureRecheck || (policyRefreshAllowed && isZeroDiffBaselineOnlyNoReviewableScope(
        result,
        taskModeEvidence.planned_changed_files || [],
        taskModeEvidence.dirty_workspace_baseline?.changed_files || [],
        authenticatedNoOpScope
    ));
}
