import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { isPlainRecord } from '../../core/records';
import { readStaleCoherentRedAuthorityRejection } from '../../cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import { collectLostRecordedReviewEvidenceTypes } from '../review-remediation/review-evidence-only-restart-scope';
import { hasTestFirstExpectedRedDeclaration } from '../test-first/test-first-declaration';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { attachClassifyChangeExecution } from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import {
    buildStaleCompletionFailureDocCloseoutAllowance,
    readPreflightCycleReadiness
} from './next-step-doc-closeout-readiness';
import {
    buildClassifyChangeInvocation,
    getTaskModeDirtyWorkspaceBaselineChangedFiles,
    getTaskModeDirtyWorkspaceBaselineFileHashes,
    getTaskModePlannedChangedFiles
} from './next-step-lifecycle-command-builders';
import type { NavigatedTask } from './next-step-navigated-task';
import { resolveWorkspaceAuthorityRejection } from './next-step-navigation-audit';
import { resolveReviewRemediationOwner, type ReviewRemediationOwner } from './next-step-post-review-source-mutation-guard';
import {
    createPreflightWorkspaceReadinessReader,
    hasAuthenticatedZeroDiffAuditScope,
    type PreflightWorkspaceReadiness
} from './next-step-preflight-workspace-readiness';
import { readDocImpactEvidenceConflicts, type NextStepProjectMemoryReader } from './next-step-project-memory-closeout';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewCycleState } from './next-step-review-cycle-state';
import { resolveCoherentRecoveryAuthorityRoute } from './next-step-validation-routes';

type WorkspaceReadinessReader = ReturnType<typeof createPreflightWorkspaceReadinessReader>;

/** How the workspace compares with the classified scope before any failed review extends it. */
export interface PreflightWorkspace {
    read: WorkspaceReadinessReader;
    ready: PreflightWorkspaceReadiness;
    /** The same comparison without an accepted docs-only delta. */
    strict: PreflightWorkspaceReadiness;
}

/** The same scope once a failed review's fix may own the changed files. */
export interface PreflightScope {
    workspace: PreflightWorkspaceReadiness;
    strictWorkspace: PreflightWorkspaceReadiness;
    /** The one this cycle continues from: a passed review gate accepts a docs-only delta. */
    currentWorkspace: PreflightWorkspaceReadiness;
    cycle: ReturnType<typeof readPreflightCycleReadiness>;
    remediationOwner: ReviewRemediationOwner | null;
    /** Reviews that completion would refuse, or has refused, because evidence of their recorded result is lost. */
    lostReviewTypes: string[];
}

export function readPreflightWorkspace(
    { repoRoot, cliPrefix, taskMode, preflight, readinessArtifacts }: NextStepResolutionContext,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): PreflightWorkspace | { rejection: NextStepDecisionRoutePayload } {
    const read: WorkspaceReadinessReader = preflight
        ? createPreflightWorkspaceReadinessReader(repoRoot, preflight, {
            docImpactPath: readinessArtifacts.paths.docImpactPath,
            plannedChangedFiles: getTaskModePlannedChangedFiles(taskMode),
            dirtyWorkspaceBaselineChangedFiles: getTaskModeDirtyWorkspaceBaselineChangedFiles(repoRoot, taskMode),
            dirtyWorkspaceBaselineFileHashes: getTaskModeDirtyWorkspaceBaselineFileHashes(repoRoot, taskMode),
            workspaceSnapshotRequest
        })
        : () => ({ ready: false, reason: 'No current preflight exists.' });
    let ready: PreflightWorkspaceReadiness;
    try { ready = read(); }
    catch (error) {
        return { rejection: resolveWorkspaceAuthorityRejection(cliPrefix, error) };
    }
    return { read, ready, strict: read({ allowDocsOnlyDelta: false }) };
}

/** A test-first task whose recorded red run lost its authority recovers that authority before its changed files count. */
export function resolveStaleRedAuthorityRoute(
    { repoRoot, taskId, cliPrefix, preflight }: NextStepResolutionContext,
    { taskEntry, classified }: NavigatedTask,
    workspaceReady: boolean,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): NextStepDecisionRoutePayload | null {
    if (!preflight || classified.bytesChanged || workspaceReady
        || !isTaskQueueActiveStatus(taskEntry?.status ?? null) || !hasTestFirstExpectedRedDeclaration(taskEntry)) {
        return null;
    }
    const rejection = readStaleCoherentRedAuthorityRejection(repoRoot, taskId, workspaceSnapshotRequest);
    return rejection?.authorityIssue && (rejection.authorityIssue !== 'readmitted' || rejection.implementationStarted)
        ? resolveCoherentRecoveryAuthorityRoute({
            reason: rejection.reason, authorityIssue: rejection.authorityIssue,
            implementationStarted: rejection.implementationStarted === true, cliPrefix
        }) : null;
}

export function isZeroDiffAuditPolicyCurrent(preflight: Record<string, unknown> | null): boolean {
    const profileGuardrails = isPlainRecord(preflight?.profile_guardrails) ? preflight.profile_guardrails : {};
    const reviewSnapshot = isPlainRecord(preflight?.effective_review_snapshot) ? preflight.effective_review_snapshot : {};
    const reviewInputs = isPlainRecord(reviewSnapshot.inputs) ? reviewSnapshot.inputs : {};
    return profileGuardrails.zero_diff_no_reviewable_scope === true
        && reviewInputs.zero_diff_baseline_only === true;
}

export function resolveZeroDiffPolicyRefreshRoute(
    { repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflight, preflightCommandPath, rulePackCommandPath }: NextStepResolutionContext,
    { taskEntry, classified, restartTaskIntent }: NavigatedTask,
    classifyChangePassed: boolean,
    workspaceSnapshotRequest: WorkspaceSnapshotRequest
): NextStepDecisionRoutePayload | null {
    // A replaced copy must not lend this refresh its intent: when the lost-preflight recovery applies later, it restores
    // the classified bytes first. Without retained evidence the route stays as before (no new dead end).
    const onReplacedCopy = classifyChangePassed
        && isTaskQueueActiveStatus(taskEntry?.status ?? null) && classified.authenticatedReplaced !== null;
    if (!preflight || onReplacedCopy || !isPlainRecord(preflight.triggers)
        || preflight.triggers.zero_diff_review_policy_refresh_allowed !== true
        || isZeroDiffAuditPolicyCurrent(preflight)
        || !hasAuthenticatedZeroDiffAuditScope(repoRoot, preflight, workspaceSnapshotRequest)) {
        return null;
    }
    const refresh = buildClassifyChangeInvocation({
        rulePackCommandPath,
        repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflightCommandPath,
        includePlannedScope: false, changedFiles: [], taskIntent: restartTaskIntent
    });
    const refreshCommand = refresh.command.replace(' gate classify-change ', ' gate classify-change --use-staged ');
    return {
        status: 'BLOCKED', nextGate: 'classify-change',
        title: 'Refresh authenticated zero-diff audit policy.',
        reason: 'Current native ALREADY_DONE evidence proves an empty child audit beside unchanged parent work. Refresh the staged preflight policy, then bind a new native no-op to its hash before closeout.',
        commands: [attachClassifyChangeExecution({ label: 'Refresh staged audit policy', command: refreshCommand },
            refresh.arguments && { ...refresh.arguments, use_staged: true })]
    };
}

export function readPreflightScope(
    context: NextStepResolutionContext,
    { read, ready, strict }: PreflightWorkspace,
    { timeline, reviews, projectMemory }: {
        timeline: NavigatedTask['timeline'];
        reviews: ReviewCycleState;
        projectMemory: NextStepProjectMemoryReader;
    }
): PreflightScope {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, preflight, preflightPath, preflightSha256, readinessArtifacts } = context;
    let lostReviewTypes: string[] = [];
    const staleCompletionFailureAllowance = buildStaleCompletionFailureDocCloseoutAllowance(
        repoRoot, eventsRoot, taskId, preflightPath, preflightSha256, ready, readinessArtifacts.paths.docImpactPath, timeline,
        () => {
            lostReviewTypes = collectLostRecordedReviewEvidenceTypes({ repoRoot, reviewsRoot, taskId });
            return [...readDocImpactEvidenceConflicts(context, projectMemory), ...lostReviewTypes];
        }
    );
    // Completion refuses a DELTA result that stands on a lost earlier one, so its review repeats before closeout goes on.
    if (reviews.gatePassed && !lostReviewTypes.length) {
        lostReviewTypes = collectLostRecordedReviewEvidenceTypes({ repoRoot, reviewsRoot, taskId, earlierResultsOnly: true });
    }
    const cycle = readPreflightCycleReadiness(eventsRoot, taskId, { ...staleCompletionFailureAllowance, timelineSnapshot: timeline });
    const remediationOwner = resolveReviewRemediationOwner({
        repoRoot, taskId, preflightSha256: preflight ? preflightSha256 : null, reviewStates: reviews.lanes.reviewStates,
        preferredReviewType: reviews.launchPlan.next_review_type,
        workspaceStale: !strict.ready
    });
    const failedReview = remediationOwner?.state;
    const failedReviewPolicy = {
        failedReviewType: failedReview?.reviewType,
        failedReviewVerdict: failedReview?.verdictToken || failedReview?.failToken
    };
    const workspace = preflight && failedReview ? read(failedReviewPolicy) : ready;
    const strictWorkspace = preflight && failedReview
        ? read({ ...failedReviewPolicy, allowDocsOnlyDelta: false }) : strict;
    return {
        workspace, strictWorkspace, currentWorkspace: reviews.gatePassed ? workspace : strictWorkspace, cycle, remediationOwner, lostReviewTypes
    };
}
