import { attachNextStepCommandExecution } from './next-step-command-execution';
import type { TaskValidationDeclaration } from '../../core/task-validation-plan';
import {
    type FullSuiteValidationPlacement
} from '../../core/workflow-config';
import {
    type GateOutcome
} from '../task-audit/task-audit-summary-collectors';
import { buildCommand } from './next-step-command-formatters';
import { describeInterruptedRunProcesses } from './next-step-interrupted-run-processes';
import {
    redactSecretText
} from '../../core/redaction';
import type {
    NextStepCommand,
    NextStepRouteStatus
} from './';
import type { NextStepRouteDecision } from './next-step-progress-invariant';
import {
    buildSelectionAction,
    formatTaskTestSelectionGuidance,
    resolveTestSelectionRoute
} from './next-step-task-test-selection-routes';

export { resolveDeclaredTestRoleRefreshReason } from './next-step-declared-test-roles';
export { buildTaskTestSelectionCommand, buildTaskTestSelectionPrefill } from './next-step-task-test-selection-command';
export {
    caseReportSelection,
    resolveTestSelectionRoute,
    TASK_TEST_SELECTION_GUIDANCE
} from './next-step-task-test-selection-routes';

export interface NextStepFullSuiteValidationRoute {
    status: NextStepRouteStatus;
    nextGate: string;
    title: string;
    reason: string;
    commands: NextStepCommand[];
    decision?: NextStepRouteDecision;
}

export interface InterruptedFullSuiteValidationRunRouteInput {
    markerPath: string;
    startedAtUtc: string;
    command: string;
    timeoutMs: number;
    gatePid: number;
    gateProcessAlive: boolean | null;
    childPid: number | null;
    childProcessAlive: boolean | null;
    childCommand: string | null;
    descendantProcessCandidates?: Array<{
        pid: number;
        parentPid: number | null;
        commandLine: string;
    }>;
    processScanWarning?: string | null;
    windowsAncestryUnverified?: boolean;
    processCheckWarning?: string | null;
    markerState?: 'CURRENT' | 'STALE';
    markerStateReason?: string;
}

export interface NextStepFullSuiteValidationRoutingOptions {
    enabled: boolean;
    placement: FullSuiteValidationPlacement;
    notRequiredForCurrentScope: boolean;
    gateStatus: GateOutcome['status'] | null;
    gatePassed: boolean;
    timeoutBlockerExhausted: boolean;
    timeoutRepairTaskProposal: string | null;
    repeatedTimeoutBlockerAnalysis?: string | null;
    timeoutRepairTaskCommand?: string | null;
    taskRepairCommand?: string;
    scopeRepairHint?: string;
    timeoutRepairTaskMaterialized?: boolean;
    timedOutRetryAvailable: boolean;
    transientRetryEvidenceAvailable: boolean;
    transientRetryEvidenceReason: string | null;
    environmentFailure?: boolean;
    targetedDiagnosticRetryAvailable?: boolean;
    targetedDiagnosticRetryReason?: string | null;
    configPath: string;
    commandText: string;
    testSelectionViolations?: readonly string[];
    executionIntegrityViolations?: readonly string[];
    testSelectionCommand: string;
    testSelectionRequiresConfirmation: boolean;
    testSelectionReferenceCommand?: string;
    /** The selection command re-confirms this task's previous selection, which still covers every changed test. */
    testSelectionReconfirmsPrevious?: boolean;
    /** The selected test files changed since that selection, so the command asks for a new reason. */
    testSelectionTestFilesChanged?: boolean;
    /** Offer a fresh selection for a project-wide command or after a failed opaque selection. */
    testSelectionReselectCommand?: string;
    testSelectionDeclaration?: TaskValidationDeclaration;
    testSelectionMappingRequired?: readonly string[];
    /** Selected tests without a mapping, for a command that does not name them. */
    testSelectionPlanTargets?: readonly string[];
    outOfScopeFailure?: { refs: readonly string[]; repairCommand: string; narrowCommand?: string; narrowDeclaration?: TaskValidationDeclaration;
        narrowMappingRequired?: readonly string[]; narrowPlanTargets?: readonly string[]; widenScopeCommand: string; restoredRepairValidationCommand?: string;
        /** Runs the same tests again after the agent selected them once more following their failure. */
        confirmedSelectionCommand?: string;
        /** The typed materialize step, so `task <id> advance` and `finish` run it like the post-review route. */
        followUpCommand?: NextStepCommand; referenceCommand?: string; failedCommand?: string } | null;
    timeoutForecastLine: string | null;
    command: string;
    runMarkerRecoveryCommand: string;
    runMarkerCleanupCommand: string;
    navigatorCommand: string;
    nextReviewType: string | null;
    interruptedRun?: InterruptedFullSuiteValidationRunRouteInput | null;
    unresolvedRunMarkerPath?: string | null;
}

const REGRESSION_CAUSE_GUIDANCE = 'Check the failing test and assertion in the run output. A test path outside the diff does not establish the failure cause. '
    + 'If the current change caused the regression, fix the task-owned code, refresh preflight and compile as required, retain the failing test in the selection, and rerun task test validation. '
    + 'Under AUDIT_AND_BLOCK, DONE requires passing validation evidence for the repaired regression. ';

export function resolveNextStepFullSuiteValidationRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    const afterCompile = shouldRunFullSuiteAfterCompileBeforeReviews(options.enabled, options.placement,
        options.notRequiredForCurrentScope);
    // An unsatisfied test run cannot preempt an independent lane or hide its own repair handoff.
    if (!afterCompile && !(shouldRunFullSuiteBeforeTestReview(options.enabled, options.placement,
        options.notRequiredForCurrentScope) && options.nextReviewType === 'test')) return null;
    const pendingTimeoutRepair = isTimeoutRepairPending(options);
    if (options.executionIntegrityViolations?.length && !pendingTimeoutRepair)
        return { status: 'BLOCKED', nextGate: 'full-suite-validation',
            title: afterCompile
                ? 'Run task test validation after compile before reviews with current task execution evidence.'
                : 'Run task test validation before test review with current task execution evidence.',
            reason: options.executionIntegrityViolations.join(' '),
            commands: [buildCommand('Run selected own task tests with fresh process evidence', options.command)] };
    const resolvePlacementRoute = afterCompile ? resolveAfterCompileBeforeReviewsRoute : resolveBeforeTestReviewRoute;
    if (options.environmentFailure && options.gateStatus === 'FAIL' && !pendingTimeoutRepair
        && !options.testSelectionViolations?.length && !options.interruptedRun && !options.unresolvedRunMarkerPath) {
        // The retry comes first; the ordinary failure remedies stay available when the failure persists.
        return buildFullSuiteEnvironmentRetryRoute(options.command, resolveOutOfScopeFullSuiteRoute(options.outOfScopeFailure)
            ?? resolvePlacementRoute({ ...options, timedOutRetryAvailable: false, transientRetryEvidenceAvailable: false,
                targetedDiagnosticRetryAvailable: false }));
    }
    return resolveTestSelectionRoute(options) ?? resolveOutOfScopeFullSuiteRoute(options.outOfScopeFailure)
        ?? withTaskTestReselection(resolvePlacementRoute(options), options);
}

export function buildFullSuiteEnvironmentRetryRoute(
    command: string, failureRoute: Pick<NextStepFullSuiteValidationRoute, 'reason' | 'commands'> | null
): NextStepFullSuiteValidationRoute & { status: 'BLOCKED' } {
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Retry task test validation after resolving the environment failure.',
        reason: 'The current task test command could not finish because its environment failed. Retry the same validation.'
            + (failureRoute ? ` If it fails the same way again, treat it as a task test failure: ${failureRoute.reason}` : ''),
        commands: [buildCommand('Retry task test validation', command),
            ...(failureRoute?.commands.filter(entry => entry.command !== command) ?? [])]
    };
}

/** A task that selected the project-wide command can always switch to its own tests before running it. */
function withTaskTestReselection(
    route: NextStepFullSuiteValidationRoute | null, options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    if (!route || route.nextGate !== 'full-suite-validation' || route.decision || !options.testSelectionReselectCommand) return route;
    return {
        ...route,
        reason: route.reason + ' The current task selection is the configured project-wide command. If this task has its own '
            + 'tests, first select only them with the second command (replace its command placeholder), then run task test '
            + 'validation; keep the project command only when it is exactly this task\'s own test command.',
        commands: [...route.commands, buildSelectionAction('Select only this task\'s tests', options.testSelectionReselectCommand,
            options.testSelectionDeclaration, options.testSelectionPlanTargets)]
    };
}

export function resolveOutOfScopeFullSuiteRoute(
    failure: NextStepFullSuiteValidationRoutingOptions['outOfScopeFailure']
): (NextStepFullSuiteValidationRoute & { status: 'BLOCKED'; nextGate: 'task-test-selection' | 'materialize-full-suite-repair-task' | 'full-suite-validation' | 'materialize-review-follow-up-tasks' }) | null {
    if (!failure) return null;
    if (failure.followUpCommand && !failure.narrowCommand) {
        return { status: 'BLOCKED', nextGate: 'materialize-review-follow-up-tasks',
            title: 'Materialize the recorded broad failure follow-up.',
            reason: REGRESSION_CAUSE_GUIDANCE
                + 'For a confirmed unrelated failure, use the pending follow-up command. The grouped task exists once Garda creates or links a queue row. '
                + 'Garda uses recorded timeout evidence without another run and rechecks other failed commands once. A pass needs no follow-up. Unresolved failures keep their authenticated artifacts in a grouped child task. Test attribution is optional.',
            commands: [failure.followUpCommand] };
    }
    if (failure.restoredRepairValidationCommand) {
        return {
            status: 'BLOCKED', nextGate: 'full-suite-validation',
            title: 'Revalidate the restored parent after the linked repair completed.',
            reason: `The authenticated repair handoff completed and parent WIP was restored. Original failing tests: ${failure.refs.join(', ') || 'not attributed'}. `
                + 'Run the original test command on the restored parent before continuing. '
                + (failure.refs.length ? 'AUDIT_AND_BLOCK still blocks DONE until passing validation resolves the original failure; ' : 'DONE stays blocked until passing validation resolves the original failure; ')
                + 'completed repair tasks alone are not passing evidence.',
            commands: [buildCommand('Validate the original command after parent WIP restore', failure.restoredRepairValidationCommand)]
        };
    }
    if (failure.confirmedSelectionCommand) {
        return { status: 'BLOCKED', nextGate: 'full-suite-validation',
            title: 'Run the confirmed task tests again.',
            reason: 'The same tests were selected again after they failed, so they are this task\'s own tests. Run them once more. '
                + 'A pass replaces the failed run. If they fail again, fix the cause in this task.',
            commands: [buildCommand('Run the confirmed task tests again', failure.confirmedSelectionCommand)] };
    }
    return {
        status: 'BLOCKED', nextGate: failure.narrowCommand ? 'task-test-selection' : 'materialize-full-suite-repair-task',
        title: 'Narrow test selection only after checking the failure cause.',
        reason: REGRESSION_CAUSE_GUIDANCE
            + 'For a confirmed unrelated failure, narrow the selection to this task’s tests and relevant regressions. Carried regression targets and current changed tests must remain selected. '
            + 'A proposed follow-up is pending until Garda creates or links a queue row. '
            + `Failed command: ${redactSecretText(failure.failedCommand || 'see the task test artifact')}. Failure references (optional): ${failure.refs.join(', ') || 'not attributed'}. `
            + (failure.referenceCommand ? `Configured project command (reference to narrow from): ${redactSecretText(failure.referenceCommand)}. ` : '')
            + 'The entire failed run can be recorded in a grouped follow-up with its command and authenticated task test artifact; no per-test attribution is required. '
            + formatTaskTestSelectionGuidance(failure.narrowMappingRequired, failure.referenceCommand)
            + 'After the narrowed selection is accepted, use the follow-up command. Garda uses recorded timeout evidence without another run. For other failures it reruns the failed command once, and a pass needs no follow-up task. '
            + 'For an alternative repair handoff: Declare one meaningful linked repair task in TASK.md for the task-owned failure, with independent Repair scope paths; '
            + 'declare more only when the repairs are independent. Garda-instructed repair rows are approved work: create them without asking the operator. '
            + 'Then run the printed materialization command to preserve parent WIP and execute the repair task(s). '
            + 'Alternatively, obtain explicit operator approval to widen this task\'s scope and update its acceptance criteria/plan, '
            + 'then run the coherent restart command with the approved repair paths and intent. One confirmation covers this scope decision and its restart. '
            + `Operator-approved scope-upgrade command: ${failure.widenScopeCommand}`,
        commands: [...(failure.narrowCommand ? [buildSelectionAction('Narrow this task’s test selection after confirming an unrelated failure',
            failure.narrowCommand, failure.narrowDeclaration, failure.narrowPlanTargets)] : []),
            ...(failure.followUpCommand ? [buildCommand('Materialize recorded failure follow-up after selection', failure.followUpCommand.command)] : []),
            buildCommand('Materialize the linked out-of-scope task test repair', failure.repairCommand),
            buildCommand('Widen scope after explicit operator approval', failure.widenScopeCommand)]
    };
}

const SELECTED_TEST_REPAIR = 'Check the failing assertion and its cause. Fix the regression in this task. '
    + 'If the requirement still holds but test data is stale, include the directly related test and fixtures in this task, '
    + 'even if omitted from the initial file list. Preserve assertions, scope protections and unrelated edits. '
    + 'Refresh preflight, compile and reselect all required tests before rerunning validation and review. '
    + 'Reserve a linked repair child for a separate, independently scoped defect.';

export function resolveTaskTestFailureRoute(command: string, repairCommand?: string, selectionCommand?: string,
    declaration?: TaskValidationDeclaration, scopeRepairHint = '', planTargets?: readonly string[]): NextStepFullSuiteValidationRoute & { status: 'BLOCKED'; nextGate: 'implementation' } {
    return { status: 'BLOCKED', nextGate: 'implementation',
        title: 'Fix the selected task tests before completion.',
        reason: 'The selected task tests failed. Required changed tests and carried regression targets cannot be dropped. ' + scopeRepairHint + ' ' + SELECTED_TEST_REPAIR,
        commands: [buildCommand('Validate selected tests after fixing this task', command),
            ...(selectionCommand ? [buildSelectionAction('Reselect task tests retaining all required targets', selectionCommand, declaration,
                planTargets)] : []),
            ...(repairCommand ? [buildCommand('Materialize a declared task repair child', repairCommand)] : [])] };
}

export function shouldRunFullSuiteAfterCompileBeforeReviews(
    enabled: boolean,
    placement: FullSuiteValidationPlacement,
    fullSuiteNotRequiredForCurrentScope: boolean
): boolean {
    return enabled
        && placement === 'after_compile_before_reviews'
        && !fullSuiteNotRequiredForCurrentScope;
}

export function shouldRunFullSuiteBeforeTestReview(
    enabled: boolean,
    placement: FullSuiteValidationPlacement,
    fullSuiteNotRequiredForCurrentScope: boolean
): boolean {
    return enabled
        && placement === 'before_test_review'
        && !fullSuiteNotRequiredForCurrentScope;
}

function resolveAfterCompileBeforeReviewsRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    const recoveryRoute = resolveTimeoutRepairOrRetryRoute(options, {
        repairTitle: 'Materialize a linked task test timeout repair task handoff before reviewer launch.',
        repairInstruction: 'Do not launch independent reviewers until the timeout blocker is resolved or an audited repair handoff is materialized.',
        retryInstruction: 'Rerun the selected task test command before launching independent reviewers.'
    });
    if (recoveryRoute) return recoveryRoute;
    if (options.gateStatus === 'FAIL') {
        return {
            status: 'BLOCKED',
            nextGate: 'implementation',
            title: 'Fix task test failures before reviewer launch.',
            reason:
                `Task test validation is configured for placement '${options.placement}' and already failed for the current compiled scope. ` +
                `Do not launch independent reviewers until the selected task test command passes; ` +
                formatFailureRemedy(options),
            commands: buildFailureCommands(options)
        };
    }
    if (options.gatePassed) return null;
    return buildInterruptedRunRecoveryRoute(
        options,
        'Recover interrupted task test validation run.',
        'Recover the interrupted task test run before launching independent reviewers.'
    ) ?? {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Run task test validation after compile before reviews.',
        reason:
            `Effective workflow config enables task test validation at ${options.configPath} with placement '${options.placement}'. ` +
            `Run it after compile-gate and before launching independent reviewers so suite failures fail fast on the same compiled scope. ` +
            `The final closeout can reuse this artifact only if no relevant task scope changes occur afterward. ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [buildCommand('Run task test validation', options.command)]
    };
}

function resolveBeforeTestReviewRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    const recoveryRoute = resolveTimeoutRepairOrRetryRoute(options, {
        repairTitle: 'Materialize a linked task test timeout repair task handoff before launching test review.',
        repairInstruction: 'Do not launch the mandatory test reviewer until the timeout blocker is resolved or an audited repair handoff is materialized.',
        retryInstruction: 'Rerun it before launching the mandatory test reviewer.'
    });
    if (recoveryRoute) return recoveryRoute;
    if (options.gateStatus === 'FAIL') {
        return {
            status: 'BLOCKED',
            nextGate: 'implementation',
            title: 'Fix task test failures before launching test review.',
            reason:
                `Task test validation is enabled and already failed for the current compiled scope. ` +
                `Do not launch the mandatory test reviewer until the selected task test command passes; ` +
                formatFailureRemedy(options),
            commands: buildFailureCommands(options)
        };
    }
    if (options.gatePassed) return null;
    return buildInterruptedRunRecoveryRoute(
        options,
        'Recover interrupted task test validation run.',
        'Recover the interrupted task test run before launching the mandatory test reviewer.'
    ) ?? {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Run task test validation before test review.',
        reason:
            `Effective workflow config enables task test validation at ${options.configPath} with placement '${options.placement}'. ` +
            `Run it before launching the mandatory test reviewer so suite failures fail fast on the same compiled scope. ` +
            `The final closeout can reuse this artifact only if no relevant task scope changes occur afterward. ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [buildCommand('Run task test validation', options.command)]
    };
}

function formatFailureRemedy(options: Pick<NextStepFullSuiteValidationRoutingOptions, 'scopeRepairHint'>): string {
    return 'fix the failures in the selected task tests. ' + (options.scopeRepairHint ?? '') + ' ' + SELECTED_TEST_REPAIR;
}

function buildFailureCommands(options: Pick<NextStepFullSuiteValidationRoutingOptions, 'command' | 'testSelectionReselectCommand'
    | 'testSelectionDeclaration' | 'testSelectionPlanTargets' | 'taskRepairCommand'>): NextStepCommand[] {
    return [
        buildCommand('Rerun task test validation after fixing implementation', options.command),
        ...(options.testSelectionReselectCommand ? [buildSelectionAction('Reselect task tests retaining all required targets',
            options.testSelectionReselectCommand, options.testSelectionDeclaration, options.testSelectionPlanTargets)] : []),
        ...(options.taskRepairCommand ? [buildCommand('Materialize a declared task repair child', options.taskRepairCommand)] : [])
    ];
}

/** The repair handoff of an exhausted timeout, otherwise the retry that the evidence of a failed run allows. */
function resolveTimeoutRepairOrRetryRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    wording: { repairTitle: string; repairInstruction: string; retryInstruction: string }
): NextStepFullSuiteValidationRoute | null {
    if (isTimeoutRepairPending(options)) {
        return buildTimeoutBlockerRepairRoute(options, wording.repairTitle, wording.repairInstruction);
    }
    // A repair handoff resolves who repairs the timeout; it is not passing suite evidence.
    if (options.gateStatus !== 'FAIL') return null;
    if (options.timedOutRetryAvailable) return buildRetryRoute(options, wording.retryInstruction);
    if (options.transientRetryEvidenceAvailable) return buildManualTransientRetryRoute(options, wording.retryInstruction);
    if (options.targetedDiagnosticRetryAvailable) return buildTargetedDiagnosticRetryRoute(options, wording.retryInstruction);
    return null;
}

type RunMarkerRouteOptions = Pick<NextStepFullSuiteValidationRoutingOptions, 'commandText' | 'timeoutForecastLine'
    | 'runMarkerRecoveryCommand' | 'runMarkerCleanupCommand' | 'navigatorCommand'>;
type BlockedFullSuiteRoute = NextStepFullSuiteValidationRoute & { status: 'BLOCKED' };

export function buildInterruptedRunRecoveryRoute(
    options: RunMarkerRouteOptions & Pick<NextStepFullSuiteValidationRoutingOptions, 'interruptedRun' | 'unresolvedRunMarkerPath' | 'command'>,
    title: string,
    retryInstruction: string
): BlockedFullSuiteRoute | null {
    const interruptedRun = options.interruptedRun;
    if (!interruptedRun) {
        return options.unresolvedRunMarkerPath
            ? buildUnresolvedRunMarkerRoute(options, options.unresolvedRunMarkerPath, retryInstruction)
            : null;
    }
    const markerStateDetail = interruptedRun.markerState === 'STALE'
        ? ` The marker is stale for the current cycle: ${redactSecretText(interruptedRun.markerStateReason || 'cycle binding mismatch')}.`
        : '';
    return interruptedRun.gateProcessAlive !== false
        ? buildActiveRunRoute(options, interruptedRun, markerStateDetail)
        : buildDeadRunRoute(options, interruptedRun, markerStateDetail, title, retryInstruction);
}

function buildUnresolvedRunMarkerRoute(
    options: RunMarkerRouteOptions,
    markerPath: string,
    retryInstruction: string
): BlockedFullSuiteRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Inspect unresolved task test run marker state.',
        reason:
            `A task test run marker exists at ${markerPath}, but it is stale, invalid, malformed, or not bound to the current preflight/compile cycle. ` +
            `Do not start a fresh task test run until the marker is inspected because a new run would overwrite the diagnostic marker. ` +
            `Run the recovery command to preserve evidence and report the exact marker state before any cleanup. ${retryInstruction} ` +
            `Retry command after recovery: ${redactSecretText(options.commandText)}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [buildCommand('Inspect unresolved task test run marker state', options.runMarkerRecoveryCommand)]
    };
}

/** The owner process is alive or cannot be checked, so neither a second run nor a cleanup is safe. */
function buildActiveRunRoute(
    options: RunMarkerRouteOptions,
    interruptedRun: InterruptedFullSuiteValidationRunRouteInput,
    markerStateDetail: string
): BlockedFullSuiteRoute {
    const gateStateUnknown = interruptedRun.gateProcessAlive === null;
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        ...(!gateStateUnknown ? { decision: 'agent' as const } : {}),
        title: gateStateUnknown
            ? 'Inspect unverifiable task test validation process state.'
            : 'Wait for active task test validation run.',
        reason:
            `A task test validation run marker started at ${interruptedRun.startedAtUtc} and its owner process is ${gateStateUnknown ? 'not safely verifiable' : 'still active'} for the current compiled scope. ` +
            `The run marker is ${interruptedRun.markerPath}; gate pid ${interruptedRun.gatePid} is ${gateStateUnknown ? 'unverifiable' : 'still alive'}.${markerStateDetail} ` +
            `Do not start a second task test run or clear this marker. ${gateStateUnknown ? 'Run recovery to preserve the exact process-check blocker.' : 'Wait for the active run to write terminal evidence, or inspect only task-owned processes if the run appears stuck.'} ` +
            `Interrupted command: ${redactSecretText(interruptedRun.command)}. Timeout configured for this run: ${interruptedRun.timeoutMs} ms. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            buildCommand(
                gateStateUnknown
                    ? 'Inspect unverifiable task test run marker state'
                    : 'Rerun navigator after the active task test run completes',
                gateStateUnknown ? options.runMarkerRecoveryCommand : options.navigatorCommand
            )
        ]
    };
}

function buildDeadRunRoute(
    options: RunMarkerRouteOptions,
    interruptedRun: InterruptedFullSuiteValidationRunRouteInput,
    markerStateDetail: string,
    title: string,
    retryInstruction: string
): BlockedFullSuiteRoute {
    const { childState, descendantState, mayHaveLiveProcesses } = describeInterruptedRunProcesses(interruptedRun);
    const childCommand = interruptedRun.childCommand
        ? ` Child command: ${redactSecretText(interruptedRun.childCommand)}.`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title,
        reason:
            `A previous task test validation run started at ${interruptedRun.startedAtUtc}, but no terminal task test artifact was materialized for the current compiled scope. ` +
            `The run marker is ${interruptedRun.markerPath}; gate pid ${interruptedRun.gatePid} is no longer alive; ${childState}.${markerStateDetail}${childCommand}${descendantState} ` +
            `Inspect and terminate only task-owned processes confirmed by the marker, descendant scan, command line, or working-directory evidence, then rerun task-test-validation. ${retryInstruction} ` +
            `Interrupted command: ${redactSecretText(interruptedRun.command)}. Retry command: ${redactSecretText(options.commandText)}. Timeout configured for the interrupted run: ${interruptedRun.timeoutMs} ms. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [mayHaveLiveProcesses
            ? attachNextStepCommandExecution(buildCommand('Inspect interrupted task test run marker', options.runMarkerRecoveryCommand), 'agent')
            : interruptedRun.windowsAncestryUnverified
                ? attachNextStepCommandExecution(buildCommand('Clear interrupted task test run marker after operator confirmation',
                    options.runMarkerCleanupCommand.replace('--operator-confirmed yes', '--operator-confirmed "<operator-confirmed yes>"')), 'operator')
                : attachNextStepCommandExecution(buildCommand('Clear dead task test run marker after preserving recovery evidence',
                    options.runMarkerCleanupCommand), 'agent')]
    };
}

function isTimeoutRepairPending(
    options: Pick<NextStepFullSuiteValidationRoutingOptions, 'timeoutBlockerExhausted' | 'timeoutRepairTaskMaterialized'>
): boolean {
    return options.timeoutBlockerExhausted && options.timeoutRepairTaskMaterialized !== true;
}

function buildRetryRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Retry task test validation with updated timeout forecast.',
        reason:
            `Task test validation timed out for the current compiled scope, and duration history now recommends a longer timeout. ` +
            `${retryInstruction} ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            buildCommand(
                'Retry task test validation',
                options.command
            )
        ]
    };
}

function buildTimeoutBlockerRepairRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    title: string,
    blockerInstruction: string
): NextStepFullSuiteValidationRoute {
    const proposal = options.timeoutRepairTaskProposal
        ? ` Diagnostic repair suggestion: ${options.timeoutRepairTaskProposal}.`
        : ' No structured repair-task proposal was found in the task test artifact; inspect the artifact before continuing.';
    const repairCommand = options.timeoutRepairTaskCommand || options.navigatorCommand;
    const repeatedBlocker = options.repeatedTimeoutBlockerAnalysis
        ? ` Repeated-blocker analysis: ${options.repeatedTimeoutBlockerAnalysis}. `
            + 'The same blocker fingerprint must not create another automatic nested repair child; '
            + 'continue only with a true independently scoped multi-child decomposition or an explicit recovery decision.'
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-timeout-repair-task',
        title: options.repeatedTimeoutBlockerAnalysis
            ? 'Analyze repeated task test blocker before any nested repair routing.'
            : title,
        reason:
            `Task test validation timed out for the current compiled scope after exhausting the configured retry policy. ` +
            `${blockerInstruction}${proposal}${repeatedBlocker} ` +
            `Before materialization, declare one meaningful linked repair task with independent Repair scope paths; ` +
            `declare more only when the repairs are independent. Create these Garda-instructed rows without asking the operator, then run the printed command. ` +
            `The suggested_task_id alone does not declare or link a repair row. After the repair handoff is materialized ` +
            `or the timeout/runtime issue is fixed, rerun the navigator before any review launch. ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            buildCommand(
                options.timeoutRepairTaskCommand
                    ? 'Validate and materialize linked timeout repair handoff'
                    : 'Rerun navigator after audited timeout repair handoff is materialized',
                repairCommand
            )
        ]
    };
}

function buildManualTransientRetryRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    const evidenceReason = options.transientRetryEvidenceReason
        ? ` ${options.transientRetryEvidenceReason}`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Retry task test validation after focused transient evidence.',
        reason:
            `Task test validation failed for the current compiled scope, but task-scoped focused validation evidence marks the failure as transient or already cleared.${evidenceReason} ` +
            `${retryInstruction} Focused validation is recovery guidance only and does not replace mandatory task test evidence. ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            buildCommand(
                'Retry task test validation',
                options.command
            )
        ]
    };
}

function buildTargetedDiagnosticRetryRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    const evidenceReason = options.targetedDiagnosticRetryReason
        ? ` ${options.targetedDiagnosticRetryReason}`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title: 'Retry task test validation after targeted diagnostics.',
        reason:
            `Task test validation failed for the current compiled scope, and task-scoped targeted diagnostic evidence passed afterward.${evidenceReason} ` +
            `${retryInstruction} Targeted diagnostics are recovery guidance only and do not replace mandatory task test evidence; ` +
            `use full-suite-retry-evidence.json only when the focused evidence is intentionally promoted as supported retry evidence. ` +
            `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            buildCommand(
                'Retry task test validation',
                options.command
            )
        ]
    };
}
