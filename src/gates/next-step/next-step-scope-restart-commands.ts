import { buildCoherentCycleRestartCommand } from '../completion/completion-reporting';
import { getTaskManualValidationBoundaryFiles } from '../review-remediation/review-remediation-scope-boundary';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { ReviewRemediationOwner } from './next-step-post-review-source-mutation-guard';
import type { PreflightWorkspaceReadiness } from './next-step-preflight-workspace-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildRestartReviewCycleCommand } from './next-step-review-command-builders';
import { getCurrentRefreshCommandChangedFiles } from './next-step-workspace-scope';

type CoherentRestartOptions = Omit<NonNullable<Parameters<typeof buildCoherentCycleRestartCommand>[6]>, 'requiresOperatorConfirmation'>;

/** The workspace this cycle continues from, as its restart commands must name it. */
export interface CurrentTaskScope {
    workspace: PreflightWorkspaceReadiness;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    /** The failed review whose fix the workspace belongs to. */
    remediationOwner: ReviewRemediationOwner | null;
    reviewGatePassed: boolean;
    /** The classified intent every restart keeps. */
    taskIntent: string;
}

/** A write after REVIEW_GATE_PASSED: every restart that keeps it needs the user's approval. */
export function isChangedAfterReviewGate({ reviewGatePassed, workspace }: CurrentTaskScope): boolean {
    return reviewGatePassed && !workspace.ready;
}

/** restart-coherent-cycle for this task; protected work re-enters only with a fresh operator confirmation. */
export function buildTaskCoherentRestartCommand(
    { repoRoot, taskId, preflightCommandPath, taskModePath, taskMode }: NextStepResolutionContext,
    options: CoherentRestartOptions = {}
): string {
    return buildCoherentCycleRestartCommand(repoRoot, taskId, preflightCommandPath, taskModePath, null, null, {
        ...options,
        requiresOperatorConfirmation: taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true
    });
}

/** The coherent restart of the current scope; a failed review's fix names its full remediation scope. */
export function buildScopeCoherentRestartCommand(context: NextStepResolutionContext, scope: CurrentTaskScope): string {
    return buildTaskCoherentRestartCommand(context, {
        // restart-coherent-cycle refuses a write after REVIEW_GATE_PASSED without the user's approval.
        requiresReviewRestartApproval: isChangedAfterReviewGate(scope),
        taskIntent: scope.taskIntent,
        changedFiles: readScopeFiles(context, scope, scope.remediationOwner !== null)
    });
}

/** The same restart for criteria the operator changes: it keeps no classified intent. */
export function buildOperatorIntentChangeCommand(context: NextStepResolutionContext, scope: CurrentTaskScope): string {
    return buildTaskCoherentRestartCommand(context, {
        operatorStatedTaskIntentChange: true,
        requiresReviewRestartApproval: isChangedAfterReviewGate(scope),
        changedFiles: readScopeFiles(context, scope, false)
    });
}

/** restart-review-cycle measured against the passed review that anchors the change. */
export function buildPassedOriginRestartCommand(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    originReviewType: string,
    reviewRestartApproval: boolean
): string {
    return buildReviewRestartCommand(context, scope, readReviewRestartFiles(context, scope, false),
        { reviewType: originReviewType, reviewRestartApproval });
}

/** restart-review-cycle for the fix of a failed review, with the ignored files that review asked to change. */
export function buildReviewRemediationRestartCommand(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    failedReviewType: string,
    ignoredRemediationFiles: readonly string[]
): string {
    return buildReviewRestartCommand(context, scope,
        [...ignoredRemediationFiles, ...readReviewRestartFiles(context, scope, true)], { reviewType: failedReviewType });
}

function buildReviewRestartCommand(
    { repoRoot, cliPrefix, taskId, preflightCommandPath, taskModePath }: NextStepResolutionContext,
    { taskIntent }: CurrentTaskScope,
    changedFiles: string[],
    options: { reviewType: string; reviewRestartApproval?: boolean }
): string {
    return buildRestartReviewCycleCommand(
        repoRoot, cliPrefix, taskId, taskIntent, preflightCommandPath, taskModePath, changedFiles, options
    );
}

function readReviewRestartFiles(context: NextStepResolutionContext, scope: CurrentTaskScope, fullRemediationScope: boolean): string[] {
    return (readScopeFiles(context, scope, fullRemediationScope) ?? [])
        .filter((changedFile) => getTaskManualValidationBoundaryFiles(context.taskId, [changedFile], context.repoRoot).length === 0);
}

function readScopeFiles(
    context: NextStepResolutionContext,
    { workspace, workspaceSnapshotRequest }: CurrentTaskScope,
    includeFullFailedReviewRemediationScope: boolean
): string[] | undefined {
    return getCurrentRefreshCommandChangedFiles(context, workspaceSnapshotRequest, workspace.currentChangedFiles,
        { includeFullFailedReviewRemediationScope });
}
