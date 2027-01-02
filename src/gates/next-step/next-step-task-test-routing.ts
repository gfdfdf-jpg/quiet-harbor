import type { TaskQueueEntry } from '../../core/task-queue-read';
import {
    getActiveTaskLifecycleGateIds,
    resolveFirstActiveTaskLifecycleGate
} from '../../runtime/task-lifecycle-phase-runtime';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import { resolveBaselineCheckRoute } from './next-step-baseline-check-route';
import type { PostReviewCloseoutRouteState } from './next-step-closeout-routing';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { resolveFullSuiteDecisionRoute, type NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { FullSuiteReadiness, FullSuiteScopeExemption, FullSuiteSettings } from './next-step-full-suite-readiness';
import type { FullSuiteRecovery } from './next-step-full-suite-recovery';
import {
    buildFullSuiteEnvironmentRetryRoute,
    buildInterruptedRunRecoveryRoute,
    caseReportSelection,
    resolveOutOfScopeFullSuiteRoute,
    resolveTaskTestFailureRoute,
    resolveTestSelectionRoute,
    type NextStepFullSuiteValidationRoutingOptions
} from './next-step-full-suite-routing';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { peerFailureHint } from './next-step-peer-failure';
import {
    readRefusedTaskTestExecution,
    readTaskTestFailureRepair,
    type TaskTestFailureRepair
} from './next-step-task-test-failure';
import { readTaskTestSelectionProposal, type TaskTestSelectionProposal } from './next-step-task-test-selection';

/** The recorded task test evidence and settings of the current cycle. */
interface TaskTestEvidence {
    settings: FullSuiteSettings;
    exemption: FullSuiteScopeExemption;
    readiness: FullSuiteReadiness;
    recovery: FullSuiteRecovery;
}

/** Everything a task test route is decided from, read once before the validation phase. It selects no route. */
export interface TaskTestState extends TaskTestEvidence {
    command: string;
    configPath: string;
    changedFiles: string[];
    /** The review the launch plan names next; the before_test_review placement runs the tests just before 'test'. */
    nextReviewType: string | null;
    selectionRequired: boolean;
    selection: TaskTestSelectionProposal;
    repair: TaskTestFailureRepair;
    runMarker: Pick<NextStepFullSuiteValidationRoutingOptions, 'runMarkerRecoveryCommand' | 'runMarkerCleanupCommand'
        | 'interruptedRun' | 'unresolvedRunMarkerPath' | 'commandText' | 'command' | 'timeoutForecastLine' | 'navigatorCommand'>;
    firstRunIsMechanical: boolean;
    reportSelection: ReturnType<typeof caseReportSelection>;
}

export function readTaskTestState(context: NextStepResolutionContext, evidence: TaskTestEvidence, options: {
    configPath: string;
    navigatorCommand: string;
    nextReviewType: string | null;
    workflowConfig: Record<string, unknown> | null;
    /** The current preflight bytes are the ones its classification or compile recorded. */
    preflightAsClassified: boolean;
    taskEntries: ReadonlyMap<string, TaskQueueEntry>;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    reviewGatePassed: boolean;
    /** The workspace changed after the review gate passed, so a restart needs the user's approval. */
    reviewRestartApprovalRequired: boolean;
}): TaskTestState {
    const { taskId, cliPrefix, preflight, preflightCommandPath, readinessArtifacts } = context;
    const { settings, exemption, readiness, recovery } = evidence;
    const { config } = settings;
    const command = `${cliPrefix} gate task-test-validation --task-id "${taskId}" --preflight-path "${preflightCommandPath}" --repo-root "."`;
    const changedFiles = Array.isArray(preflight?.changed_files) ? preflight.changed_files.map(String) : [];
    const selectionRequired = config.enabled && !exemption.applies;
    const refusedExecution = readRefusedTaskTestExecution(context, readiness.artifactSha256);
    const selection = readTaskTestSelectionProposal(context, {
        settings, selectionRequired, changedFiles, workflowConfig: options.workflowConfig,
        preflightAsClassified: options.preflightAsClassified
    });
    const repair = readTaskTestFailureRepair(context, {
        readiness, selection, ownSelectionCurrent: selectionRequired && settings.selectionCurrent, validationCommand: command,
        refusedExecution, timeoutRepairTaskMaterialized: recovery.timeoutRepairTaskMaterialized, changedFiles,
        taskEntries: options.taskEntries, workspaceSnapshotRequest: options.workspaceSnapshotRequest,
        reviewGatePassed: options.reviewGatePassed, reviewRestartApprovalRequired: options.reviewRestartApprovalRequired
    });
    // Only the first run of the recorded selection for this cycle is mechanical. Choosing the tests, retrying after a
    // failure or timeout, and recovering an interrupted run need the agent's judgment and stay stops. A null gate status
    // also covers a current-cycle artifact rejected for process-evidence violations: its rerun is an agent recovery.
    // An artifact of an earlier cycle is no run of this cycle, so the first run of a rework cycle stays mechanical.
    const firstRunIsMechanical = settings.selectionCurrent
        && readiness.gateStatus === null
        && !(readiness.artifactMatchesCycle && readinessArtifacts.fullSuiteValidation && readiness.processViolations.length)
        && !recovery.interruptedRun && !recovery.unresolvedRunMarkerPath;
    const markerCommand = `${cliPrefix} gate full-suite-run-marker-recovery --task-id "${taskId}" --preflight-path "${preflightCommandPath}"`;
    return {
        ...evidence,
        command,
        configPath: options.configPath,
        changedFiles,
        nextReviewType: options.nextReviewType,
        selectionRequired,
        selection,
        repair,
        runMarker: {
            runMarkerRecoveryCommand: `${markerCommand} --repo-root "."`,
            runMarkerCleanupCommand: `${markerCommand} --clear-dead-marker --operator-confirmed yes --repo-root "."`,
            interruptedRun: recovery.interruptedRun,
            unresolvedRunMarkerPath: recovery.unresolvedRunMarkerPath,
            commandText: config.command, command,
            timeoutForecastLine: settings.timeoutForecastLine, navigatorCommand: options.navigatorCommand
        },
        firstRunIsMechanical,
        reportSelection: firstRunIsMechanical && !selection.rechecksRecordedFailure && !repair.failuresRecorded
            && !selection.routeOptions.testSelectionViolations.length && settings.selection.plan && !config.report_files?.length
            ? caseReportSelection(cliPrefix, taskId, settings.selection.plan, selection.requireConfirmation, command) : null
    };
}

function advisePeerFailure<T extends { reason: string } | null | undefined>(
    context: NextStepResolutionContext, tests: TaskTestState, route: T
): T {
    const artifact = context.readinessArtifacts.fullSuiteValidation;
    if (route && tests.readiness.currentRunFailed && tests.repair.outOfScopeFailure
        && !tests.repair.outOfScopeFailure.restoredRepairValidationCommand && !tests.repair.environmentFailure
        && artifact?.all_failures_outside_scope === true && !artifact.timed_out && !artifact.in_scope_failure_detected
        && !artifact.harness_failure_detected && !tests.readiness.processViolations.length) {
        route.reason = peerFailureHint(context.repoRoot, context.taskId, artifact.out_of_scope_failure_refs) + route.reason;
    }
    return route;
}

/** The task test step this cycle still needs before its reviews, where the configured placement asks for it. */
export function resolveTaskTestLifecycleRoute(
    context: NextStepResolutionContext,
    tests: TaskTestState
): NextStepDecisionRoutePayload | null {
    const route = resolveFullSuiteDecisionRoute(buildLifecycleRoutingOptions(context, tests));
    const { command, reportSelection } = tests;
    if (reportSelection && route?.nextGate === 'full-suite-validation' && route.commands[0]?.command === command) {
        if (reportSelection.route) return reportSelection.route;
        route.reason += ' ' + reportSelection.summary;
    }
    if (route?.commands.length === 1 && route.commands[0].command === command && tests.firstRunIsMechanical) {
        attachNextStepCommandExecution(route.commands[0], 'mechanical', {
            operation_id: 'task-test-validation',
            arguments: { task_id: context.taskId, preflight_path: context.preflightCommandPath }
        });
    }
    return advisePeerFailure(context, tests, route);
}

function buildLifecycleRoutingOptions(
    context: NextStepResolutionContext,
    tests: TaskTestState
): NextStepFullSuiteValidationRoutingOptions {
    const { settings, exemption, readiness, recovery, selection, repair } = tests;
    const { config, selectionCurrent } = settings;
    const proposal = recovery.timeoutRepairTaskProposal;
    const selectedProjectCommand = selectionCurrent && selection.changedTests.length > 0
        && settings.selection.command === selection.configuredCommand;
    return {
        enabled: config.enabled,
        placement: config.placement,
        notRequiredForCurrentScope: exemption.applies,
        gateStatus: readiness.gateStatus,
        gatePassed: readiness.gatePassed,
        executionIntegrityViolations: selectionCurrent && context.readinessArtifacts.fullSuiteValidation
            ? readiness.processViolations : [],
        timeoutBlockerExhausted: recovery.timeoutBlockerExhausted,
        timeoutRepairTaskProposal: proposal.summary,
        repeatedTimeoutBlockerAnalysis: proposal.repeatedBlockerAnalysis,
        timeoutRepairTaskCommand: proposal.suggestedTaskId ? repair.repairTaskCommand : null,
        timeoutRepairTaskMaterialized: recovery.timeoutRepairTaskMaterialized,
        taskRepairCommand: repair.taskRepairCommand,
        scopeRepairHint: repair.scopeRepairHint,
        timedOutRetryAvailable: recovery.timedOutRetryAvailable,
        transientRetryEvidenceAvailable: recovery.manualRetryEvidence.available,
        transientRetryEvidenceReason: recovery.manualRetryEvidence.reason,
        environmentFailure: repair.environmentFailure,
        targetedDiagnosticRetryAvailable: recovery.targetedDiagnosticEvidence.available,
        targetedDiagnosticRetryReason: recovery.targetedDiagnosticEvidence.reason,
        configPath: tests.configPath,
        ...tests.runMarker,
        ...selection.routeOptions,
        ...(selectedProjectCommand || readiness.gateStatus === 'FAIL'
            ? { testSelectionReselectCommand: repair.reselectCommand } : {}),
        outOfScopeFailure: repair.outOfScopeFailure,
        nextReviewType: tests.nextReviewType
    };
}

/** A declared baseline can require validation before the configured test checkpoint; the tests are selected first. */
export function resolveTaskTestBaselineRoute(
    { repoRoot, taskId }: NextStepResolutionContext,
    tests: TaskTestState
): NextStepDecisionRoutePayload | null {
    const route = resolveBaselineCheckRoute({
        repoRoot, taskId, taskTestValidationCommand: tests.command, navigatorCommand: tests.runMarker.navigatorCommand
    });
    return route?.nextGate === 'full-suite-validation' && tests.selectionRequired
        ? resolveTestSelectionRoute(tests.selection.routeOptions) ?? route : route;
}

export function resolveReviewBoundaryRoute(
    context: NextStepResolutionContext,
    tests: TaskTestState,
    reviewsRequired: boolean
): NextStepDecisionRoutePayload | null {
    const { config } = tests.settings;
    return resolveFirstActiveTaskLifecycleGate(
        getActiveTaskLifecycleGateIds('review', {
            reviews_required: reviewsRequired,
            full_suite_before_review_checkpoint: config.enabled && config.placement === 'before_test_review'
        }),
        { 'full-suite-validation': () => resolveTaskTestLifecycleRoute(context, tests) }
    );
}

/** What closeout has to know about the task test after the reviews passed. */
export function buildTaskTestCloseoutState(
    context: NextStepResolutionContext,
    tests: TaskTestState
): Pick<PostReviewCloseoutRouteState, 'fullSuiteEnabled' | 'fullSuiteGatePassed' | 'fullSuiteTimeoutBlockerResolvedByRepairTask'
    | 'fullSuiteNotRequiredForDocsOnly' | 'fullSuitePlacement' | 'fullSuiteConfigPath' | 'fullSuiteCommandText'
    | 'fullSuiteInterruptedRunRoute' | 'fullSuiteTestSelectionRoute' | 'fullSuiteTimeoutForecastLine' | 'fullSuiteCommand'
    | 'fullSuiteArguments'> {
    const { settings: { config, timeoutForecastLine }, exemption, recovery, reportSelection } = tests;
    const { taskId, preflightCommandPath } = context;
    return {
        fullSuiteEnabled: config.enabled,
        fullSuiteGatePassed: tests.readiness.gatePassed,
        fullSuiteTimeoutBlockerResolvedByRepairTask:
            recovery.timeoutBlockerExhausted && recovery.timeoutRepairTaskMaterialized,
        fullSuiteNotRequiredForDocsOnly: exemption.docsOnly,
        fullSuitePlacement: config.placement,
        fullSuiteConfigPath: tests.configPath,
        fullSuiteCommandText: config.command + (reportSelection ? '. ' + reportSelection.summary : ''),
        fullSuiteInterruptedRunRoute: config.placement === 'before_completion' ? buildInterruptedRunRecoveryRoute(tests.runMarker,
            'Recover interrupted task test validation run before completion.', 'Resume closeout after recovering the run marker.') : null,
        // A scope that needs no task test (docs-only, or an empty diff closed by an audited no-op) has nothing to select.
        fullSuiteTestSelectionRoute: tests.selectionRequired
            ? advisePeerFailure(context, tests, resolveCloseoutSelectionRoute(tests)) : null,
        fullSuiteTimeoutForecastLine: timeoutForecastLine,
        fullSuiteCommand: tests.command,
        // Garda decides the closeout task test step only for the first run of the recorded selection of this
        // cycle (as before reviews) or for the not-required record of a scope it classified as docs-only.
        fullSuiteArguments: tests.firstRunIsMechanical || exemption.docsOnly
            ? { task_id: taskId, preflight_path: preflightCommandPath } : null
    };
}

/** The selection still missing at closeout, otherwise the repair of the run that failed for the current selection. */
function resolveCloseoutSelectionRoute(tests: TaskTestState): PostReviewCloseoutRouteState['fullSuiteTestSelectionRoute'] {
    const { command, readiness, recovery, repair, selection } = tests;
    const selectionRoute = resolveTestSelectionRoute(selection.routeOptions) ?? tests.reportSelection?.route;
    if (selectionRoute) return selectionRoute;
    const failed = readiness.gateStatus === 'FAIL';
    const failureRoute = resolveOutOfScopeFullSuiteRoute(repair.outOfScopeFailure)
        ?? (failed ? resolveTaskTestFailureRoute(command, repair.taskRepairCommand, repair.reselectCommand,
            selection.routeOptions.testSelectionDeclaration, repair.scopeRepairHint,
            selection.routeOptions.testSelectionPlanTargets) : null);
    return failed && repair.environmentFailure && !recovery.timeoutBlockerExhausted
        ? buildFullSuiteEnvironmentRetryRoute(command, failureRoute) : failureRoute;
}
