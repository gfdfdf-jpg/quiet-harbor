import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { isPlainRecord } from '../../core/records';
import type { TaskQueueEntry } from '../../core/task-queue-read';
import type { findClosedReviewCycleBoundary } from '../preflight/pre-preflight-cycle-anchor';
import { formatInstalledBundleMaintenanceGuidance } from '../protected-control-plane/installed-bundle-guard';
import { resolveIgnoredRemediationCommandChangedFiles } from '../review-remediation/ignored-remediation-targets';
import { hasTestFirstExpectedRedDeclaration } from '../test-first/test-first-declaration';
import { buildNavigatorCommand } from './next-step-command-parts';
import { resolvePreGuardDecisionRoute, type NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { findFinishedReviewToRecord } from './next-step-finished-review';
import {
    buildOrchestratorWorkRestartCommand,
    buildPostPreflightRulePackBindInvocation,
    buildPostPreflightRulePackCommandForFiles,
    getPostPreflightRuleFileNames,
    getTaskModePlannedChangedFiles
} from './next-step-lifecycle-command-builders';
import {
    canTryFollowUpDelta,
    evaluatePostReviewSourceMutationGuard,
    hasAuthenticatedFixNowDisposition,
    hasRetainedTrialFindings
} from './next-step-post-review-source-mutation-guard';
import {
    buildExpectedRedTestFirstCommand,
    EXPECTED_RED_TEST_FIRST_TITLE,
    expectedRedTestFirstGuidance
} from './next-step-pre-implementation-routing';
import type { NextStepPreGuardRoutingOptions } from './next-step-pre-review-routing';
import {
    readCoherentCycleReadiness,
    readPostPreflightRulePackReadiness,
    type CoherentCycleReadiness,
    type RulePackReadiness
} from './next-step-preflight-recovery';
import {
    buildPreflightRefreshStep,
    type DiagnosticPrefixCommands,
    type PendingPreflightRefresh
} from './next-step-preflight-refresh';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import {
    buildFinishRunningReviewRecovery,
    buildPassedReviewRemediationRecovery,
    buildRecordFinishedReviewRecovery,
    resolvePassedReviewRemediationOrigin,
    type ScopeChangeAfterReviewRecovery
} from './next-step-scope-change-after-review';
import { findUnaffectedStartedReview } from './next-step-reviewer-launch-route';
import {
    buildOperatorIntentChangeCommand,
    buildPassedOriginRestartCommand,
    buildReviewRemediationRestartCommand,
    buildScopeCoherentRestartCommand,
    isChangedAfterReviewGate,
    type CurrentTaskScope
} from './next-step-scope-restart-commands';
import { resolveRulePackStage } from './next-step-startup-entry';
import type { ValidationPreflightRefresh } from './next-step-validation-routes';
import { hasCurrentValidationRepair } from './next-step-validation-repair';
import { isGardaSelfGuardDenyAgentEntry } from './next-step-workflow-guard-config';
import { getExpandedNonTestReviewRemediationFiles } from './next-step-workspace-scope';

/** Whether this cycle's events and rules are still in order, and what the failed review's fix adds to its scope. */
export interface PreGuardEvidence {
    coherentCycle: CoherentCycleReadiness;
    rulePackBinding: RulePackReadiness;
    expandedNonTestFiles: string[];
    ignoredRemediationFiles: readonly string[];
}

interface PreGuardInputs {
    evidence: PreGuardEvidence;
    reviews: RequiredReviewLanes;
    taskEntry: TaskQueueEntry | null;
    completionGatePassed: boolean;
    closedCycleBoundary: ReturnType<typeof findClosedReviewCycleBoundary>;
    preflightCycle: NextStepPreGuardRoutingOptions['preflightCycleReadiness'];
    pendingRefresh: PendingPreflightRefresh | null;
    diagnosticPrefix: DiagnosticPrefixCommands;
    /** classify-change for the recorded scope, and for the workspace as it is now. */
    refreshPreflight: ValidationPreflightRefresh;
    refreshWorkspace: ValidationPreflightRefresh;
    navigatorCommand: string;
    optionalSkillActivation: NextStepPreGuardRoutingOptions['optionalSkillActivation'];
}

export function readPreGuardEvidence(context: NextStepResolutionContext, scope: CurrentTaskScope): PreGuardEvidence {
    const { repoRoot, eventsRoot, reviewsRoot, taskId, taskMode, taskModePath, preflight, preflightPath, rulePackPath } = context;
    const failedReview = scope.remediationOwner?.state;
    return {
        coherentCycle: readCoherentCycleReadiness(
            repoRoot, eventsRoot, reviewsRoot, taskId, preflightPath, taskModePath, scope.taskIntent
        ),
        rulePackBinding: readPostPreflightRulePackReadiness(repoRoot, taskId, preflightPath, rulePackPath, taskModePath),
        expandedNonTestFiles: failedReview
            ? getExpandedNonTestReviewRemediationFiles({
                repoRoot, taskId, preflight, currentChangedFiles: scope.workspace.currentChangedFiles, taskMode
            })
            : [],
        ignoredRemediationFiles: failedReview
            ? resolveIgnoredRemediationCommandChangedFiles({
                repoRoot, taskId, reviewArtifactPaths: [failedReview.artifactPath], taskMode
            })
            : []
    };
}

/** Routes a stale preflight, workspace, cycle or rule binding before this cycle's guards and validation. */
export function resolvePreGuardPhaseRoute(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    inputs: PreGuardInputs
): NextStepDecisionRoutePayload | null {
    const { repoRoot, taskId, cliPrefix, taskMode, preflight, preflightCommandPath, rulePackCommandPath } = context;
    const { evidence, reviews, pendingRefresh, navigatorCommand } = inputs;
    const taskActive = isTaskQueueActiveStatus(inputs.taskEntry?.status ?? null);
    const sourceMutationGuard = evaluateSourceMutationGuard(context, scope, reviews);
    const postGateChange = isChangedAfterReviewGate(scope) && !!preflight && !scope.remediationOwner;
    const repairingCheck = (sourceMutationGuard.blocked || postGateChange) && taskActive && !inputs.completionGatePassed
        && hasCurrentValidationRepair(context);
    const writeAfterReviewGate = postGateChange && !repairingCheck;
    // A write after the review gate that the user approves as a new review cycle follows the same
    // rules as a write before it. With a passed review baseline to measure it against, restart-review-cycle keeps the
    // reviews it does not reach; without one the coherent restart repeats every review.
    const writeOriginReviewType = writeAfterReviewGate && taskActive && !inputs.completionGatePassed
        ? resolvePassedReviewRemediationOrigin({
            repoRoot, taskId, requiredReviewTypes: reviews.requiredReviewTypes, reviewStates: reviews.reviewStates
        })
        : null;
    const coherentRestartCommand = scope.remediationOwner || writeAfterReviewGate
        || pendingRefresh?.nextGate === 'restart-coherent-cycle'
        ? buildScopeCoherentRestartCommand(context, scope)
        : '';
    const trial = sourceMutationGuard.blocked && !repairingCheck && !inputs.completionGatePassed;
    const scopeChangeRecovery = taskActive ? resolveScopeChangeAfterReviewRecovery(context, scope, inputs, trial) : null;
    const readRefreshStep = (refresh: PendingPreflightRefresh) => buildPreflightRefreshStep(
        refresh.nextGate, inputs.diagnosticPrefix, inputs.refreshWorkspace, () => coherentRestartCommand
    );
    return resolvePreGuardDecisionRoute({
        preflightCycleReadiness: inputs.preflightCycle,
        get preflightCycleRefreshCommand() { return inputs.refreshPreflight().command; },
        get preflightCycleRefreshArguments() { return inputs.refreshPreflight().arguments; },
        protectedControlPlane: {
            touched: preflightTouchesProtectedControlPlane(preflight),
            taskModeHasOrchestratorWork: Boolean(taskMode?.orchestrator_work),
            selfGuardDeny: isGardaSelfGuardDenyAgentEntry(repoRoot),
            selfGuardGuidance: formatInstalledBundleMaintenanceGuidance(cliPrefix, taskId),
            maintenanceInspectionCommand: `${cliPrefix} doctor --target-root "."`,
            orchestratorWorkRestartCommand: buildOrchestratorWorkRestartCommand(repoRoot, cliPrefix, taskId, taskMode)
        },
        postReviewSourceMutationGuard: sourceMutationGuard.blocked && !repairingCheck && !(trial && scopeChangeRecovery)
            ? {
                ...sourceMutationGuard,
                // The operator routes the guard names: an operator-confirmed criteria change that repeats every
                // review in FULL, or the restored frozen state (the change goes to the follow-up task).
                operatorIntentChangeCommand: buildOperatorIntentChangeCommand(context, scope),
                navigatorCommand
            }
            : undefined,
        workspaceReadiness: scope.workspace,
        expectedRedTestFirst: hasTestFirstExpectedRedDeclaration(inputs.taskEntry) ? { title: EXPECTED_RED_TEST_FIRST_TITLE,
            reason: expectedRedTestFirstGuidance(true),
            command: buildExpectedRedTestFirstCommand({ cliPrefix, taskId, preflightCommandPath, rulePackCommandPath }) } : null,
        get workspaceRefreshCommand() { return inputs.refreshWorkspace().command; },
        get workspaceRefreshArguments() { return inputs.refreshWorkspace().arguments; },
        // Only a write without an authenticated remediation transition. Lost evidence with an unchanged
        // workspace keeps its ordinary restart route and needs no user approval.
        writeAfterReviewGate: writeAfterReviewGate
            ? describeWriteAfterReviewGate(context, scope, writeOriginReviewType, coherentRestartCommand) : null,
        workspaceRefreshRecovery: scopeChangeRecovery ?? (pendingRefresh ? {
            ...pendingRefresh,
            get command() { return readRefreshStep(pendingRefresh).command; },
            get operation() { return readRefreshStep(pendingRefresh).operation; }
        } : null),
        failedReviewRemediation: taskActive
            ? describeFailedReviewRemediation(context, scope, inputs, coherentRestartCommand) : null,
        coherentCycleReadiness: evidence.coherentCycle,
        interruptedReviewRestartCommand: evidence.coherentCycle.reviewRestartOrigin
            ? buildPassedOriginRestartCommand(context, scope, evidence.coherentCycle.reviewRestartOrigin, false) : undefined,
        navigatorCommand,
        postPreflightRulePack: describeRulePackBinding(context, evidence.rulePackBinding),
        optionalSkillActivation: inputs.optionalSkillActivation
    });
}

function preflightTouchesProtectedControlPlane(preflight: Record<string, unknown> | null): boolean {
    const triggers = isPlainRecord(preflight?.triggers) ? preflight.triggers : {};
    if (triggers.protected_control_plane_changed === true) {
        return true;
    }
    return Array.isArray(triggers.changed_protected_files) && triggers.changed_protected_files.length > 0;
}

function evaluateSourceMutationGuard(
    { repoRoot, preflight, taskMode }: NextStepResolutionContext,
    { workspace, remediationOwner, reviewGatePassed }: CurrentTaskScope,
    { requiredReviewTypes, reviewStates }: RequiredReviewLanes
): ReturnType<typeof evaluatePostReviewSourceMutationGuard> {
    return evaluatePostReviewSourceMutationGuard({
        repoRoot,
        preflight,
        workspaceReadiness: workspace,
        reviewStates,
        pendingTestPlan: !reviewGatePassed && requiredReviewTypes.includes('test') ? getTaskModePlannedChangedFiles(taskMode) : [],
        authorizedImplementationTransition: Boolean(remediationOwner
            && (remediationOwner.source !== 'current-evidence' || hasAuthenticatedFixNowDisposition(remediationOwner.state)))
    });
}

/**
 * A change while this cycle's reviews are under way follows the review rules (next-step-scope-change-after-review.ts).
 * Without a finished or unaffected running review to record or a passed review baseline, the coherent restart stays the route.
 */
function resolveScopeChangeAfterReviewRecovery(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    { reviews, pendingRefresh, closedCycleBoundary }: Pick<PreGuardInputs, 'reviews' | 'pendingRefresh' | 'closedCycleBoundary'>,
    trial: boolean
): ScopeChangeAfterReviewRecovery | null {
    if (scope.remediationOwner || scope.reviewGatePassed || !context.preflight || scope.workspace.ready
        || pendingRefresh?.nextGate !== 'restart-coherent-cycle'
        || pendingRefresh.boundaryEventType !== 'REVIEW_PHASE_STARTED') {
        return null;
    }
    const origins = trial ? reviews.reviewStates
        .filter(state => canTryFollowUpDelta(state) || hasRetainedTrialFindings(state))
        .map(state => state.reviewType) : reviews.requiredReviewTypes;
    if (!origins.length) return null;
    // A later reviewer can finish while an earlier lane is selected by the launch plan.
    const finished = findFinishedReviewToRecord(context, reviews);
    if (finished) return buildRecordFinishedReviewRecovery(finished);
    if (closedCycleBoundary) return null;
    const running = findUnaffectedStartedReview(context, reviews.reviewStates);
    if (running) return buildFinishRunningReviewRecovery(running);
    const { requiredReviewTypes, reviewStates } = reviews;
    const passedOrigin = (types: readonly string[]) => resolvePassedReviewRemediationOrigin({
        repoRoot: context.repoRoot, taskId: context.taskId, requiredReviewTypes: types, reviewStates
    });
    let originReviewType = passedOrigin(origins);
    // REUSE retains the old reviewed tree. Measure only this trial, not fixes a newer review already accepted.
    if (trial && originReviewType && reviewStates.some(state => state.reviewType === originReviewType && state.reusedExistingReview)) {
        const fresh = reviewStates.filter(state => !state.reusedExistingReview).map(state => state.reviewType);
        originReviewType = passedOrigin(fresh) ?? originReviewType;
    }
    if (!originReviewType) {
        return null;
    }
    if (trial) {
        return {
            nextGate: 'restart-review-cycle',
            title: 'Check the proposed follow-up fix before restarting reviews.',
            label: 'Try the fix only if DELTA suffices',
            reason: 'Measure the change against the accepted review. If FOLLOW_UP_DELTA_DEFERRED is returned, '
                + 'save the patch for the follow-up, restore only your trial edits and run next-step again.',
            command: buildPassedOriginRestartCommand(context, scope, originReviewType, false) + ' --try-follow-up-delta'
        };
    }
    return buildPassedReviewRemediationRecovery({
        originReviewType,
        passedReviewTypes: requiredReviewTypes.filter((reviewType) => reviewStates.some((state) => (
            state.reviewType === reviewType && state.receiptExists && !state.failed
        ))),
        command: buildPassedOriginRestartCommand(context, scope, originReviewType, false)
    });
}

function describeWriteAfterReviewGate(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    originReviewType: string | null,
    coherentRestartCommand: string
): NextStepPreGuardRoutingOptions['writeAfterReviewGate'] {
    return {
        changedFiles: scope.workspace.currentChangedFiles ?? [],
        detail: scope.workspace.reason.replace(/\s*Refresh classify-change for the current scope first\.\s*$/u, ''),
        // Both carry the user-approval placeholder (requiresReviewRestartApproval / reviewRestartApproval).
        ...(originReviewType
            ? { approvedRestartGate: 'restart-review-cycle' as const, originReviewType,
                approvedRestartCommand: buildPassedOriginRestartCommand(context, scope, originReviewType, true) }
            : { approvedRestartGate: 'restart-coherent-cycle' as const, approvedRestartCommand: coherentRestartCommand })
    };
}

function describeFailedReviewRemediation(
    context: NextStepResolutionContext,
    scope: CurrentTaskScope,
    { evidence, closedCycleBoundary }: Pick<PreGuardInputs, 'evidence' | 'closedCycleBoundary'>,
    coherentRestartCommand: string
): NextStepPreGuardRoutingOptions['failedReviewRemediation'] {
    const failedReview = scope.remediationOwner?.state;
    if (!failedReview) {
        return null;
    }
    return {
        reviewType: failedReview.reviewType,
        verdictToken: failedReview.verdictToken || failedReview.failToken || 'FAILED',
        expandedNonTestFiles: evidence.expandedNonTestFiles,
        closedCycleRestart: scope.reviewGatePassed || closedCycleBoundary
            ? {
                boundary: closedCycleBoundary?.event_type ?? 'REVIEW_GATE_PASSED',
                requiresApproval: isChangedAfterReviewGate(scope),
                command: coherentRestartCommand
            }
            : null,
        restartReviewCycleCommand: buildReviewRemediationRestartCommand(
            context, scope, failedReview.reviewType, evidence.ignoredRemediationFiles
        )
    };
}

function describeRulePackBinding(
    { repoRoot, cliPrefix, taskId, taskMode, taskModePath, preflight, preflightCommandPath, rulePack, rulePackCommandPath }: NextStepResolutionContext,
    binding: RulePackReadiness
): NextStepPreGuardRoutingOptions['postPreflightRulePack'] {
    const loadCommand = buildPostPreflightRulePackCommandForFiles(
        repoRoot, cliPrefix, taskId, getPostPreflightRuleFileNames(preflight, taskMode), taskModePath,
        preflightCommandPath, rulePackCommandPath
    );
    const bind = buildPostPreflightRulePackBindInvocation(
        repoRoot, cliPrefix, taskId, taskModePath, preflightCommandPath, rulePackCommandPath
    );
    return {
        stage: resolveRulePackStage(rulePack),
        ready: binding.ready,
        reason: binding.reason.replace(` Run ${buildNavigatorCommand(cliPrefix, taskId)}.`, ''),
        canBind: binding.rebind?.can_bind === true,
        rebindReason: binding.rebind?.reason,
        loadCommand,
        bindCommand: bind.command,
        bindArguments: bind.arguments
    };
}
