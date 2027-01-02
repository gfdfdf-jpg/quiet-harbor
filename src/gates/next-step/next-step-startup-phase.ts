import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { isPlainRecord } from '../../core/records';
import { readRoleRefreshSource } from '../preflight/declared-test-role-refresh';
import { readLostPreflightSnapshot } from '../preflight/preflight-restoration';
import { resolveRestartTaskIntent } from '../review-context/review-context-task-criteria-binding';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import { differsFromRecordedEntry, getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import { quoteCommandValue } from './next-step-command-formatters';
import type { CurrentScopeReader } from './next-step-current-scope';
import { resolveStartupDecisionRoute, type NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { resolveDeclaredTestRoleRefreshReason } from './next-step-full-suite-routing';
import {
    buildEnterTaskModeCommand,
    buildFreshEnterTaskModeArguments,
    buildReviewPolicyAdoptionCommand
} from './next-step-lifecycle-command-builders';
import type { NavigatedCycle } from './next-step-navigated-cycle';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed } from './next-step-navigation-audit';
import { readPendingPreflightRefresh } from './next-step-preflight-recovery';
import type { DiagnosticPrefixCommands, PendingPreflightRefresh } from './next-step-preflight-refresh';
import type { PreflightScope } from './next-step-preflight-scope';
import type { EntryBesideTasks } from './next-step-task-mode-entry-commands';
import { withProtectedEntryScopeHint } from './next-step-protected-entry-hint';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { resolvePendingPolicyReviewRoute } from './next-step-reviewer-launch-route';
import { buildTaskCoherentRestartCommand } from './next-step-scope-restart-commands';
import type { StartupDiagnosticCommands } from './next-step-startup-diagnostics';
import {
    buildTaskEntryRulePackCommand,
    hasAdoptableReviewPolicyDrift,
    readFreshEntryProtectedPlan,
    readProfilePolicyAdoptionRoute,
    readUnpinnedTaskModePolicyRoute,
    resolveRulePackStage
} from './next-step-startup-entry';
import {
    readAttachedTaskPlanIntegrityFailure,
    readStartupCycleReadiness,
    type StartupCycleReadiness
} from './next-step-startup-readiness';
import {
    readFailedTaskModePublicationRecoveryRoute,
    readLostTaskModePolicyRecoveryRoute,
    readTaskModeProtectedManifestRecoveryRoute
} from './next-step-startup-routing';
import {
    describeSeparateEntry,
    readPlannedFilesBesideTasks,
    readUnfinishedTasksDecision,
    resolveUnfinishedTasksRoute
} from './next-step-unfinished-tasks';
import { isGardaSelfGuardDenyAgentEntry } from './next-step-workflow-guard-config';

/** What the recorded classification still needs before this cycle can continue from it. */
export interface PreflightRefreshState {
    /** Why the declared test roles need another classification; with unchanged files nothing else is repeated. */
    declaredTestRoleReason: string | null;
    pending: PendingPreflightRefresh | null;
    /** The authenticated classification whose bytes are lost, replaced or stale. */
    lostPreflight: ReturnType<typeof readLostPreflightSnapshot>;
    /** The classified intent a new classification keeps. */
    taskIntent: string;
    diagnosticPrefix: DiagnosticPrefixCommands;
}

export function readPreflightRefreshState(
    context: NextStepResolutionContext,
    { taskEntry, classified, restartTaskIntent }: NavigatedTask,
    { taskTests: { settings, readiness } }: Pick<NavigatedCycle, 'taskTests'>,
    scope: PreflightScope,
    { classifyChangePassed, diagnostics }: { classifyChangePassed: boolean; diagnostics: StartupDiagnosticCommands }
): PreflightRefreshState {
    const { repoRoot, eventsRoot, taskId, cliPrefix, taskMode, taskModePath, preflight, preflightPath } = context;
    const { fullSuiteValidation } = context.readinessArtifacts;
    // The violations of an earlier cycle's or another selection's result say nothing about a run of the current selection.
    const isRunOfCurrentSelection = readiness.artifactMatchesCycle
        && String(fullSuiteValidation?.command || '').trim() === settings.config.command;
    const declaredTestRoleReason = resolveDeclaredTestRoleRefreshReason({
        preflight, taskMode, selection: settings.selection, fullSuiteValidation,
        fullSuiteProcessViolations: isRunOfCurrentSelection ? readiness.processViolations : []
    });
    const pending = !declaredTestRoleReason && scope.currentWorkspace.ready ? null
        : readRefreshPrefix(readPendingPreflightRefresh(eventsRoot, taskId), !!declaredTestRoleReason
            && scope.strictWorkspace.ready && scope.strictWorkspace.scopeFingerprintMatched === true
            && readRoleRefreshSource({ repoRoot, taskId, preflightPath }) !== null);
    const lostPreflight = classifyChangePassed
        && isTaskQueueActiveStatus(taskEntry?.status ?? null)
        && (!preflight || !scope.strictWorkspace.ready || classified.bytesChanged)
        ? readLostPreflightSnapshot(repoRoot, taskId, preflightPath) : null;
    // A lost or stale preflight must use the authenticated snapshot's classified intent, not the task title
    // or the bytes of the untrusted replacement, so an unchanged classification can be restored exactly.
    const taskIntent = lostPreflight
        ? resolveRestartTaskIntent({ repoRoot, taskId, preflight: lostPreflight.payload, taskMode }) || restartTaskIntent
        : restartTaskIntent;
    return {
        declaredTestRoleReason,
        pending,
        lostPreflight,
        taskIntent,
        diagnosticPrefix: {
            'load-rule-pack': buildTaskEntryRulePackCommand(
                repoRoot, cliPrefix, taskId, taskMode, taskModePath, context.rulePackCommandPath),
            'handshake-diagnostics': diagnostics.handshake,
            'shell-smoke-preflight': diagnostics.shellSmoke,
            diagnosticArguments: diagnostics.arguments
        }
    };
}

/** New roles for exactly the classified files need no new rules, handshake or shell smoke; every other refresh does. */
function readRefreshPrefix(pending: PendingPreflightRefresh | null, rolesOnly: boolean): PendingPreflightRefresh | null {
    return rolesOnly && pending?.nextGate === 'load-rule-pack' ? null : pending;
}

interface StartupPhaseInputs {
    task: NavigatedTask;
    summary: TaskAuditSummaryResult;
    reviews: NavigatedCycle['reviews'];
    /** The comparison before any failed review extends the scope. */
    workspaceReady: boolean;
    scope: PreflightScope;
    refresh: PreflightRefreshState;
    diagnosticTaskModePath: string | null;
    workflowConfigLoaded: boolean;
    resolveProtectedScopeRoute: CurrentScopeReader['resolveProtectedScopeRoute'];
}

/** Routes task entry and the startup evidence of the entered task, with the policy advice found on the way. */
export function resolveStartupPhaseRoute(
    context: NextStepResolutionContext,
    inputs: StartupPhaseInputs
): { route: NextStepDecisionRoutePayload | null; warning?: string } {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix, taskMode, taskModePath, preflight, rulePack } = context;
    const { task: { taskEntries, taskEntry, timeline, requiredReviews }, summary, scope, refresh } = inputs;
    const { lostPreflight, diagnosticPrefix } = refresh;
    const defaultExecutionProvider = null;
    const enterTaskModePassed = !!taskMode && isGatePassed(summary, 'enter-task-mode');
    const startupCycleReadiness = readStartupCycle(context, scope, refresh);
    let unfinishedTasks = readUnfinishedTasksDecision(context, inputs.task);
    const readFilesBesideTasks = () => unfinishedTasks?.entry.files ?? readPlannedFilesBesideTasks(context, inputs.task);
    const protectedManifestRecovery = readTaskModeProtectedManifestRecoveryRoute(
        repoRoot, eventsRoot, taskId, cliPrefix, readFilesBesideTasks);
    if (unfinishedTasks && !taskMode && protectedManifestRecovery?.requestedFiles.length) {
        unfinishedTasks = readUnfinishedTasksDecision(context, inputs.task, protectedManifestRecovery.requestedFiles);
    }
    const besideTasks = unfinishedTasks;
    const beside = besideTasks?.entry ?? null;
    const buildEntryCommand = (entry: EntryBesideTasks | null, files?: readonly string[]) => buildEnterTaskModeCommand(
        repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, taskMode, entry, files
    );
    let freshEntrySelfGuard: boolean | undefined;
    const readFreshEntrySelfGuard = (): boolean => freshEntrySelfGuard ??= isGardaSelfGuardDenyAgentEntry(repoRoot);
    const profilePolicy = readProfilePolicyAdoptionRoute(repoRoot, taskEntry, taskMode, rulePack, timeline.events,
        (policyDigest) => buildReviewPolicyAdoptionCommand(
            repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, taskMode, policyDigest,
            readPlannedFilesBesideTasks(context, inputs.task)
        ), requiredReviews.frozenConflict);
    const route = resolveStartupDecisionRoute({
        taskId,
        enterTaskModeArguments: () => taskMode ? null : buildFreshEnterTaskModeArguments(repoRoot, taskId, taskEntry, beside),
        enterTaskModePassed,
        unfinishedTasks: besideTasks && {
            note: protectedWork => describeSeparateEntry(besideTasks, protectedWork),
            conflict: !!besideTasks.awaitingScope || besideTasks.conflicts.length > 0,
            route: protectedPlan => resolveUnfinishedTasksRoute(context, besideTasks, taskEntries,
                protectedPlan?.buildEntryCommand ?? buildEntryCommand)
        },
        protectedManifestRecovery,
        failedPublicationRecovery: readFailedTaskModePublicationRecoveryRoute(repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, taskModePath),
        lostTaskModePolicyRecovery: () => taskMode && enterTaskModePassed
            && !differsFromRecordedEntry(getTaskModeEvidence(repoRoot, taskId, taskModePath))
            ? readUnpinnedTaskModePolicyRoute(repoRoot, taskId, cliPrefix, taskMode, taskModePath, () => !!preflight && !lostPreflight
                && isGatePassed(summary, 'classify-change') && scope.cycle.ready && scope.workspace.ready)
            : readLostTaskModePolicyRecoveryRoute(repoRoot, eventsRoot, taskId, cliPrefix, reviewsRoot, taskModePath),
        defaultExecutionProvider,
        enterTaskModeCommand: buildEntryCommand(beside),
        freshEntryProtectedPlan: () => taskMode ? null : readFreshEntryProtectedPlan({
            repoRoot, cliPrefix, taskId, taskEntry, defaultExecutionProvider, beside,
            workflowConfigLoaded: inputs.workflowConfigLoaded, readSelfGuard: readFreshEntrySelfGuard
        }),
        startupCycleReadiness,
        loadRulePackPassed: isGatePassed(summary, 'load-rule-pack'),
        rulePackStage: resolveRulePackStage(rulePack),
        preflightExists: Boolean(preflight || lostPreflight),
        taskEntryRulePackCommand: diagnosticPrefix['load-rule-pack'],
        handshakeDiagnosticsPassed: isGatePassed(summary, 'handshake-diagnostics'),
        handshakeDiagnosticsCommand: diagnosticPrefix['handshake-diagnostics'],
        diagnosticTaskModePath: inputs.diagnosticTaskModePath,
        shellSmokePreflightPassed: isGatePassed(summary, 'shell-smoke-preflight'),
        shellSmokePreflightCommand: diagnosticPrefix['shell-smoke-preflight'],
        coherentCycleRestartCommand: () => buildTaskCoherentRestartCommand(context, {
            requiresReviewRestartApproval: inputs.reviews.gatePassed && !inputs.workspaceReady,
            taskIntent: inputs.task.restartTaskIntent
        }),
        pendingPolicyReview: () => resolveReviewBeforePolicyAdoption(context, inputs, Boolean(profilePolicy?.warning)),
        profilePolicyAdoption: profilePolicy?.route,
        taskResetPreviewCommand: `${cliPrefix} gate task-reset --task-id ${quoteCommandValue(taskId)} --reopen --dry-run --repo-root "."`
    }) ?? resolveAttachedPlanIntegrityRoute(context);
    // Fresh entry names no planned files here, so the protected-scope requirement is stated before the call.
    return {
        route: route?.nextGate === 'enter-task-mode' && !taskMode && !readFreshEntrySelfGuard()
            ? withProtectedEntryScopeHint(repoRoot, route) : route,
        warning: profilePolicy?.warning
    };
}

function readStartupCycle(
    { repoRoot, eventsRoot, taskId, taskModePath, preflight }: NextStepResolutionContext,
    scope: PreflightScope,
    { lostPreflight, pending }: PreflightRefreshState
): StartupCycleReadiness {
    return !lostPreflight && pending?.nextGate === 'load-rule-pack' ? {
        ready: false,
        nextGate: 'load-rule-pack',
        title: 'Refresh TASK_ENTRY rules before the implementation diagnostic prefix.',
        reason: pending.reason
    } : readStartupCycleReadiness(repoRoot, eventsRoot, taskId, taskModePath, {
        staleClassifiedPreflight: !!preflight && !lostPreflight && !scope.cycle.ready,
        enforceLateRulePackAfterReviewPhase:
            !lostPreflight && (!preflight || !scope.cycle.ready || !scope.workspace.ready)
    });
}

/** A review already under way finishes on the frozen policy before a changed policy may be adopted. */
function resolveReviewBeforePolicyAdoption(
    context: NextStepResolutionContext,
    { task: { taskEntry }, reviews, scope, refresh, resolveProtectedScopeRoute }: StartupPhaseInputs,
    policyWarned: boolean
): ReturnType<typeof resolvePendingPolicyReviewRoute> {
    const { repoRoot, taskMode, preflight } = context;
    if (!preflight || refresh.lostPreflight || !scope.cycle.ready || !scope.strictWorkspace.ready
        || reviews.gatePassed || !isTaskQueueActiveStatus(taskEntry?.status ?? null)
        || !isPlainRecord(taskMode?.profile_policy_snapshot)) return null;
    return resolvePendingPolicyReviewRoute(context, reviews.lanes.reviewStates, () => (
        hasAdoptableReviewPolicyDrift(repoRoot, taskMode, policyWarned ? undefined : taskEntry?.profile)
        && !resolveProtectedScopeRoute()
    ));
}

function resolveAttachedPlanIntegrityRoute(
    { repoRoot, taskId, taskMode }: NextStepResolutionContext
): NextStepDecisionRoutePayload | null {
    const attachedPlanFailure = readAttachedTaskPlanIntegrityFailure(repoRoot, taskId, taskMode);
    return attachedPlanFailure ? {
        status: 'BLOCKED',
        nextGate: 'task-plan-integrity',
        title: 'Restore the frozen attached JSON task plan before continuing.',
        reason: attachedPlanFailure,
        commands: []
    } : null;
}
