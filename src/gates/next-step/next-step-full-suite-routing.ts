import { attachNextStepCommandExecution } from './next-step-command-execution';
import { createTaskTestScopeMatcher, normalizeFileRoleBindings } from '../../core/file-role-bindings';
import { isPlainRecord } from '../../core/records';
import { taskValidationRequiresSemanticReview, type TaskValidationDeclaration, type TaskValidationPlan } from '../../core/task-validation-plan';
import { inspectValidationCommand } from '../../core/validation-command-contract';
import { taskCaseReports } from '../full-suite/task-test-case-reports';
import { isTestFixtureCandidate } from '../review-remediation/review-remediation-scope-boundary';
import { isDeepStrictEqual } from 'node:util';
import {
    type FullSuiteValidationPlacement
} from '../../core/workflow-config';
import {
    type GateOutcome
} from '../task-audit/task-audit-summary-collectors';
import {
    buildCommand,
    quoteCommandValue
} from './next-step-command-formatters';
import {
    redactSecretText
} from '../../core/redaction';
import type {
    NextStepCommand,
    NextStepStatus
} from './';
import type { NextStepRouteDecision } from './next-step-progress-invariant';

export interface NextStepFullSuiteValidationRoute {
    status: NextStepStatus;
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
    /** Offer a fresh selection for a project-wide command or after a failed opaque selection. */
    testSelectionReselectCommand?: string;
    testSelectionDeclaration?: TaskValidationDeclaration;
    testSelectionMappingRequired?: readonly string[];
    outOfScopeFailure?: { refs: readonly string[]; repairCommand: string; narrowCommand?: string; narrowDeclaration?: TaskValidationDeclaration;
        narrowMappingRequired?: readonly string[]; widenScopeCommand: string; restoredRepairValidationCommand?: string;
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

export const TASK_TEST_SELECTION_GUIDANCE =
    'Choose the tests that verify this task\'s changes and acceptance criteria; the selection applies to this task only. '
    + 'Supply a command that runs only this task\'s tests and relevant regressions. Every changed test and every target carried from a failed selection must run. '
    + 'While fixing, run only narrow tests. Run the full selected set once at the task-test step. '
    + 'For each selected test that is not a changed task file, add one --reason clause "<test path> verifies <changed file path>" with the real repository-relative paths, separated by semicolons. '
    + 'For opaque entrypoints declare target and helper/data mappings with --task-test-plan (JSON or @file). Several literal commands may be joined by &&; each needs bound targets. ';

const REFERENCE_COMMAND_GUIDANCE = 'Use the configured project command only as a reference to narrow from. ';
const REGRESSION_CAUSE_GUIDANCE = 'Check the failing test and assertion in the run output. A test path outside the diff does not establish the failure cause. '
    + 'If the current change caused the regression, fix the task-owned code, refresh preflight and compile as required, retain the failing test in the selection, and rerun task test validation. '
    + 'Under AUDIT_AND_BLOCK, DONE requires passing validation evidence for the repaired regression. ';

export function resolveNextStepFullSuiteValidationRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    const requiresEvidenceNow = shouldRunFullSuiteAfterCompileBeforeReviews(options.enabled, options.placement,
        options.notRequiredForCurrentScope) || shouldRunFullSuiteBeforeTestReview(options.enabled, options.placement,
        options.notRequiredForCurrentScope) && options.nextReviewType === 'test';
    // An unsatisfied test run cannot preempt an independent lane or hide its own repair handoff.
    const pendingTimeoutRepair = options.timeoutBlockerExhausted && !isTimeoutBlockerResolvedByRepairTask(options);
    if (requiresEvidenceNow && options.executionIntegrityViolations?.length && !pendingTimeoutRepair)
        return { status: 'BLOCKED', nextGate: 'full-suite-validation',
            title: options.placement === 'after_compile_before_reviews'
                ? 'Run task test validation after compile before reviews with current task execution evidence.'
                : 'Run task test validation before test review with current task execution evidence.',
            reason: options.executionIntegrityViolations.join(' '),
            commands: [buildCommand('Run selected own task tests with fresh process evidence', options.command)] };
    if (requiresEvidenceNow && options.environmentFailure && options.gateStatus === 'FAIL' && !pendingTimeoutRepair
        && !options.testSelectionViolations?.length && !options.interruptedRun && !options.unresolvedRunMarkerPath) {
        // The retry comes first; the ordinary failure remedies stay available when the failure persists.
        const failureOptions = { ...options, timedOutRetryAvailable: false, transientRetryEvidenceAvailable: false,
            targetedDiagnosticRetryAvailable: false };
        return buildFullSuiteEnvironmentRetryRoute(options.command, resolveOutOfScopeFullSuiteRoute(options.outOfScopeFailure)
            ?? (shouldRunFullSuiteAfterCompileBeforeReviews(options.enabled, options.placement, options.notRequiredForCurrentScope)
                ? resolveAfterCompileBeforeReviewsRoute(failureOptions) : resolveBeforeTestReviewRoute(failureOptions)));
    }
    if (shouldRunFullSuiteAfterCompileBeforeReviews(
        options.enabled,
        options.placement,
        options.notRequiredForCurrentScope
    )) {
        return resolveTestSelectionRoute(options) ?? resolveOutOfScopeFullSuiteRoute(options.outOfScopeFailure)
            ?? withTaskTestReselection(resolveAfterCompileBeforeReviewsRoute(options), options);
    }

    if (
        shouldRunFullSuiteBeforeTestReview(
            options.enabled,
            options.placement,
            options.notRequiredForCurrentScope
        )
        && options.nextReviewType === 'test'
    ) {
        return resolveTestSelectionRoute(options) ?? resolveOutOfScopeFullSuiteRoute(options.outOfScopeFailure)
            ?? withTaskTestReselection(resolveBeforeTestReviewRoute(options), options);
    }

    return null;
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
    if (!route || route.nextGate !== 'full-suite-validation' || route.decision === 'operator' || !options.testSelectionReselectCommand) return route;
    return {
        ...route,
        reason: route.reason + ' The current task selection is the configured project-wide command. If this task has its own '
            + 'tests, first select only them with the second command (replace its command placeholder), then run task test '
            + 'validation; keep the project command only when it is exactly this task\'s own test command.',
        commands: [...route.commands, buildSelectionAction('Select only this task\'s tests', options.testSelectionReselectCommand,
            options.testSelectionDeclaration)]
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
    return {
        status: 'BLOCKED', nextGate: failure.narrowCommand ? 'task-test-selection' : 'materialize-full-suite-repair-task',
        title: 'Narrow test selection only after checking the failure cause.',
        reason: REGRESSION_CAUSE_GUIDANCE
            + 'For a confirmed unrelated failure, narrow the selection to this task’s tests and relevant regressions. Carried regression targets and current changed tests must remain selected. '
            + 'A proposed follow-up is pending until Garda creates or links a queue row. '
            + `Failed command: ${redactSecretText(failure.failedCommand || 'see the task test artifact')}. Failure references (optional): ${failure.refs.join(', ') || 'not attributed'}. `
            + (failure.referenceCommand ? `Configured project command (reference to narrow from): ${redactSecretText(failure.referenceCommand)}. ` : '')
            + 'The entire failed run can be recorded in a grouped follow-up with its command and authenticated task test artifact; no per-test attribution is required. '
            + TASK_TEST_SELECTION_GUIDANCE + formatRequiredMappings(failure.narrowMappingRequired)
            + (failure.referenceCommand ? REFERENCE_COMMAND_GUIDANCE : '')
            + 'After the narrowed selection is accepted, use the follow-up command. Garda uses recorded timeout evidence without another run. For other failures it reruns the failed command once, and a pass needs no follow-up task. '
            + 'For an alternative repair handoff: Declare one meaningful linked repair task in TASK.md for the task-owned failure, with independent Repair scope paths; '
            + 'declare more only when the repairs are independent. Garda-instructed repair rows are approved work: create them without asking the operator. '
            + 'Then run the printed materialization command to preserve parent WIP and execute the repair task(s). '
            + 'Alternatively, obtain explicit operator approval to widen this task\'s scope and update its acceptance criteria/plan, '
            + 'then run the coherent restart command with the approved repair paths and intent. One confirmation covers this scope decision and its restart. '
            + `Operator-approved scope-upgrade command: ${failure.widenScopeCommand}`,
        commands: [...(failure.narrowCommand ? [buildSelectionAction('Narrow this task’s test selection after confirming an unrelated failure',
            failure.narrowCommand, failure.narrowDeclaration)] : []),
            ...(failure.followUpCommand ? [buildCommand('Materialize recorded failure follow-up after selection', failure.followUpCommand.command)] : []),
            buildCommand('Materialize the linked out-of-scope task test repair', failure.repairCommand),
            buildCommand('Widen scope after explicit operator approval', failure.widenScopeCommand)]
    };
}

function formatRequiredMappings(paths?: readonly string[]): string {
    return paths?.length ? `Supply an exact argv association or revise the opaque entrypoint mapping for: ${paths.join(', ')}. ` : '';
}

function buildSelectionAction(label: string, command: string, declaration?: TaskValidationDeclaration): NextStepCommand {
    return attachNextStepCommandExecution({
        ...buildCommand(label, command),
        ...(declaration ? { test_plan_declaration: declaration } : {})
    }, 'agent');
}

/** Present a new audited selection before the first mechanical run. Keep the existing command available for custom runners. */
export function caseReportSelection(cliPrefix: string, taskId: string, plan: TaskValidationPlan,
    requireConfirmation: boolean, originalGate: string) {
    const cases = taskCaseReports(plan, taskId);
    const files = cases.flatMap(item => item.report_files);
    const missing = cases.flatMap((item, index) => !item.report_files.length
        && plan.targets.some(target => target.invocation === index) ? [index + 1] : []);
    if (!files.length && (cases.length < 2 || !missing.length)) return null;
    const summary = (files.length ? 'Fresh report_files for test review: ' + JSON.stringify(files) : '')
        + (missing.length ? ' No automatic case report for command(s) ' + missing.join(', ')
            + '. Inspect their project settings and output. If case evidence is needed, use run-intermediate-command with --report-file for those commands only. Keep the selected validation mandatory.' : '');
    if (!cases.some((item, index) => item.proposed.length !== plan.descriptor.invocations[index].argv.length + 1))
        return { summary, route: null };
    const command = cases.map(item => item.proposed.map(arg => !arg || /[\s"'|&;<>\\]/u.test(arg)
        ? JSON.stringify(arg) : arg).join(' ')).join(' && ');
    const declaration: TaskValidationDeclaration = {
        targets: plan.targets.map(({ path, invocation, selector, association, reason }) => ({ path, invocation,
            ...(association === 'symbolic' ? { entrypoint: selector } : { selector }), ...(reason ? { reason } : {}) })),
        support: plan.support.map(({ path, role, targets }) => ({ path, role, targets }))
    };
    const selected = buildTaskTestSelectionCommand(cliPrefix, taskId, [], requireConfirmation, undefined,
        { command, reason: `${taskId} verifies <task behavior and regression relationships>` }, declaration);
    const route = {
        status: 'BLOCKED' as const, nextGate: 'task-test-selection' as const,
        title: 'Select fresh per-case test reports before validation.',
        reason: 'Confirm the proposed selection with the original relevance reason and supplied mappings. '
            + 'Gradle --rerun forces test execution. CTest --output-junit writes case results. '
            + summary + '. '
            + (requireConfirmation ? 'Obtain operator confirmation before changing the selection. ' : '')
            + 'Keep the original command if it already provides equivalent evidence.',
        commands: [buildSelectionAction('Select tests with fresh XML reports', selected, declaration),
            buildCommand('Run the unchanged selection', originalGate)]
    };
    return { summary, route };
}

export function resolveTestSelectionRoute(options: Pick<NextStepFullSuiteValidationRoutingOptions,
    'testSelectionViolations' | 'testSelectionCommand' | 'testSelectionRequiresConfirmation' | 'testSelectionReferenceCommand'
    | 'testSelectionReconfirmsPrevious' | 'testSelectionDeclaration' | 'testSelectionMappingRequired'>):
    (NextStepFullSuiteValidationRoute & { status: 'BLOCKED'; nextGate: 'task-test-selection' }) | null {
    if (!options.testSelectionViolations?.length) return null;
    return { status: 'BLOCKED', nextGate: 'task-test-selection',
        title: 'Select tests for the implemented task before running validation.',
        reason: options.testSelectionViolations.join(' ') + ' Select your own task\'s tests with this command; '
            + 'do not manually change the project-wide test command. The selection is bound to this task and its current evidence. '
            + (options.testSelectionReconfirmsPrevious
                ? 'This task\'s previous selection still covers every changed test: the command re-confirms its test command, targets and reason '
                    + 'for the current preflight as a new audited selection. Change them first if the task\'s tests changed. '
                : 'Changed test files and carried regression targets are prefilled. Replace the command placeholder with your task-only test command and supply the reason. ')
            + (options.testSelectionReferenceCommand ? `Configured project command (reference to narrow from): ${redactSecretText(options.testSelectionReferenceCommand)}. ` : '')
            + (options.testSelectionRequiresConfirmation
                ? 'Obtain genuine operator confirmation and use its fresh timestamp before running the command. ' : '')
            + TASK_TEST_SELECTION_GUIDANCE + formatRequiredMappings(options.testSelectionMappingRequired)
            + (options.testSelectionReferenceCommand ? REFERENCE_COMMAND_GUIDANCE : ''),
        // Choosing the tests is the agent's decision; the typed boundary lets a composite stop with a classified reason.
        commands: [buildSelectionAction('Select current task tests', options.testSelectionCommand, options.testSelectionDeclaration)] };
}

const REGRESSION_TEST_PATH = '<path to an existing regression test>';

export function buildTaskTestSelectionCommand(
    cliPrefix: string, taskId: string, changedTests: readonly string[], requireConfirmation: boolean,
    recordedCommand?: string, previousSelection?: { command: string; reason: string },
    declaration?: TaskValidationDeclaration
): string {
    const command = recordedCommand ?? previousSelection?.command;
    const parts = [`${cliPrefix} workflow set`,
        `--task-test-command ${quoteCommandValue(command ?? '<command that runs only this task\'s tests and required regressions>')}`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--reason ${quoteCommandValue(recordedCommand ? `${taskId} verifies the authenticated original failing test command.`
            : previousSelection?.reason ?? `${taskId} verifies <task behavior and regression relationships>`)}`,
        ...(changedTests.length || declaration?.targets?.length ? changedTests : [REGRESSION_TEST_PATH])
            .map(file => `--focused-required-test-path ${quoteCommandValue(file)}`)
    ];
    if (declaration) parts.push('--task-test-plan "@<path to task test plan JSON>"');
    if (requireConfirmation) parts.push('--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp of operator approval>"');
    parts.push('--target-root "."');
    return parts.join(' ');
}

export function buildTaskTestSelectionPrefill(input: {
    changedTests: readonly string[];
    carriedTargets: readonly string[];
    recordedTargets: readonly string[];
    selectedPlan?: TaskValidationPlan;
    previous?: { command: string; reason: string; targets: string[]; plan?: TaskValidationPlan };
    recordedCommand?: string;
    recordedDeclaration?: TaskValidationDeclaration;
    narrowFrom?: string;
}) {
    // An e2e directory under scripts can contain harness code. Only a conventionally named
    // test or a target already declared by this task should be passed as a focused test here.
    const prior = input.previous;
    const plan = input.selectedPlan ?? prior?.plan;
    const carriedSupport = input.recordedDeclaration?.support ?? plan?.support;
    const knownSupport = new Set(carriedSupport?.map(item => item.path));
    const supportCandidates = input.changedTests.filter(file => !knownSupport.has(file)
        && !input.carriedTargets.includes(file) && !input.recordedTargets.includes(file)
        && (isTestFixtureCandidate(file) || (/(?:^|\/)scripts\//u.test(file)
            && !/\.(?:test|spec)\.[^./]+$|(?:^|\/)(?:(?:tests|__tests__)\/|test_[^/]+\.py$)/iu.test(file))));
    const targets = [...new Set([...input.changedTests.filter(file => !supportCandidates.includes(file) && !knownSupport.has(file)),
        ...input.carriedTargets, ...input.recordedTargets])];
    const previous = !input.recordedCommand && prior && prior.command !== input.narrowFrom
        && targets.every(file => prior.targets.includes(file)) ? prior : undefined;
    const command = input.recordedCommand ?? previous?.command;
    const descriptor = command ? inspectValidationCommand(command, 'test', { allowConjunction: true }).descriptor : null;
    const selectedTargets = plan?.targets.filter(target => targets.includes(target.path)) ?? [];
    const explicitlyMapped = new Set(selectedTargets.filter(target => target.association === 'symbolic' || target.reason)
        .map(target => target.path));
    const exactMappings = input.recordedDeclaration?.targets ?? (descriptor && isDeepStrictEqual(descriptor, plan?.descriptor)
        ? selectedTargets.filter(target => explicitlyMapped.has(target.path)).map(target => ({
            path: target.path, invocation: target.invocation, reason: target.reason,
            ...(target.association === 'symbolic' ? { entrypoint: target.selector } : { selector: target.selector })
        })) : []);
    const support: NonNullable<TaskValidationDeclaration['support']> = [
        ...(carriedSupport?.filter(item => !targets.includes(item.path) && item.targets.every(target => targets.includes(target)))
            .map(({ path, role, targets }) => ({ path, role, targets })) ?? []),
        ...supportCandidates.map(file => ({
            path: file, role: isTestFixtureCandidate(file) ? 'fixture' as const : 'helper' as const,
            targets: targets.length ? targets : [REGRESSION_TEST_PATH]
        }))
    ];
    const declaration: TaskValidationDeclaration | undefined = exactMappings.length || support.length
        ? { ...(exactMappings.length ? { targets: exactMappings } : {}), ...(support.length ? { support } : {}) } : undefined;
    const focusedTargets = targets.filter(file => !exactMappings.some(target => target.path === file));
    const mappingRequired = [...new Set(selectedTargets.filter(target => target.association === 'symbolic'
        && focusedTargets.includes(target.path)).map(target => target.path))];
    return { targets, focusedTargets, previous, declaration, mappingRequired };
}

/** Explains why the current preflight must be reclassified to honor the task's declared test roles; null when it already does. */
export function resolveDeclaredTestRoleRefreshReason({ preflight, taskMode, selection, fullSuiteValidation, fullSuiteProcessViolations }: {
    preflight: Record<string, unknown> | null;
    taskMode: Record<string, unknown> | null;
    selection: { status: 'missing' | 'current' | 'stale'; plan?: TaskValidationPlan };
    fullSuiteValidation: Record<string, unknown> | null;
    fullSuiteProcessViolations: readonly string[];
}): string | null {
    if (!preflight || (fullSuiteValidation && fullSuiteProcessViolations.length)
        || selection.status !== 'current' || !selection.plan) return null;
    const preflightSnapshot = isPlainRecord(preflight.profile_policy_snapshot) ? preflight.profile_policy_snapshot : {};
    const snapshot = isPlainRecord(preflightSnapshot.review_trigger_policy) ? preflightSnapshot
        : isPlainRecord(taskMode?.profile_policy_snapshot) ? taskMode.profile_policy_snapshot : {};
    if (!isPlainRecord(snapshot.review_trigger_policy)) return null;
    const policy = snapshot.review_trigger_policy;
    const patterns = Array.isArray(policy.test_path_regexes) ? policy.test_path_regexes.map(String) : [];
    const declared = Array.isArray(preflight.declared_test_paths) ? preflight.declared_test_paths.map(String) : [];
    const isClassifiedTest = createTaskTestScopeMatcher(patterns, normalizeFileRoleBindings(policy.file_roles), declared);
    const changed = new Set(Array.isArray(preflight.changed_files) ? preflight.changed_files.map(String) : []);
    if (taskValidationRequiresSemanticReview(selection.plan, [...changed], patterns)
        && !(isPlainRecord(preflight.required_reviews) && preflight.required_reviews.test === true))
        return 'The task validation mapping requires mandatory test review. Refresh classification to include the test lane.';
    return selection.plan.targets.some(target => changed.has(target.path) && !isClassifiedTest(target.path))
        ? 'The task declares test sources that the current preflight has not classified as tests. Refresh classification so review lanes and source domains use these task-local roles.' : null;
}

const SELECTED_TEST_REPAIR = 'Check the failing assertion and its cause. Fix the regression in this task. '
    + 'If the requirement still holds but test data is stale, include the directly related test and fixtures in this task, '
    + 'even if omitted from the initial file list. Preserve assertions, scope protections and unrelated edits. '
    + 'Refresh preflight, compile and reselect all required tests before rerunning validation and review. '
    + 'Reserve a linked repair child for a separate, independently scoped defect.';

export function resolveTaskTestFailureRoute(command: string, repairCommand?: string, selectionCommand?: string,
    declaration?: TaskValidationDeclaration, scopeRepairHint = ''): NextStepFullSuiteValidationRoute & { status: 'BLOCKED'; nextGate: 'implementation' } {
    return { status: 'BLOCKED', nextGate: 'implementation',
        title: 'Fix the selected task tests before completion.',
        reason: 'The selected task tests failed. Required changed tests and carried regression targets cannot be dropped. ' + scopeRepairHint + ' ' + SELECTED_TEST_REPAIR,
        commands: [buildCommand('Validate selected tests after fixing this task', command),
            ...(selectionCommand ? [buildSelectionAction('Reselect task tests retaining all required targets', selectionCommand, declaration)] : []),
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
    const timeoutBlockerResolvedByRepairTask = isTimeoutBlockerResolvedByRepairTask(options);
    if (options.timeoutBlockerExhausted && !timeoutBlockerResolvedByRepairTask) {
        return buildTimeoutBlockerRepairRoute(
            options,
            'Materialize a linked task test timeout repair task handoff before reviewer launch.',
            'Do not launch independent reviewers until the timeout blocker is resolved or an audited repair handoff is materialized.'
        );
    }

    // A repair handoff resolves who repairs the timeout; it is not passing suite evidence.
    if (options.gateStatus === 'FAIL') {
        if (options.timedOutRetryAvailable) {
            return buildRetryRoute(
                options,
                'Retry task test validation with updated timeout forecast.',
                'Rerun the selected task test command before launching independent reviewers.'
            );
        }
        if (options.transientRetryEvidenceAvailable) {
            return buildManualTransientRetryRoute(
                options,
                'Retry task test validation after focused transient evidence.',
                'Rerun the selected task test command before launching independent reviewers.'
            );
        }
        if (options.targetedDiagnosticRetryAvailable) {
            return buildTargetedDiagnosticRetryRoute(
                options,
                'Retry task test validation after targeted diagnostics.',
                'Rerun the selected task test command before launching independent reviewers.'
            );
        }
        return {
            status: 'BLOCKED',
            nextGate: 'implementation',
            title: 'Fix task test failures before reviewer launch.',
            reason:
                `Task test validation is configured for placement '${options.placement}' and already failed for the current compiled scope. ` +
                `Do not launch independent reviewers until the selected task test command passes; ` +
                'fix the failures in the selected task tests. ' + (options.scopeRepairHint ?? '') + ' ' + SELECTED_TEST_REPAIR,
            commands: [
                buildCommand(
                    'Rerun task test validation after fixing implementation',
                    options.command
                ),
                ...(options.testSelectionReselectCommand ? [buildSelectionAction('Reselect task tests retaining all required targets',
                    options.testSelectionReselectCommand, options.testSelectionDeclaration)] : []),
                ...(options.taskRepairCommand ? [buildCommand('Materialize a declared task repair child', options.taskRepairCommand)] : [])
            ]
        };
    }

    if (!options.gatePassed) {
        const interruptedRoute = buildInterruptedRunRecoveryRoute(
            options,
            'Recover interrupted task test validation run.',
            'Recover the interrupted task test run before launching independent reviewers.'
        );
        if (interruptedRoute) {
            return interruptedRoute;
        }
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-validation',
            title: 'Run task test validation after compile before reviews.',
            reason:
                `Effective workflow config enables task test validation at ${options.configPath} with placement '${options.placement}'. ` +
                `Run it after compile-gate and before launching independent reviewers so suite failures fail fast on the same compiled scope. ` +
                `The final closeout can reuse this artifact only if no relevant task scope changes occur afterward. ` +
                `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
            commands: [
                buildCommand(
                    'Run task test validation',
                    options.command
                )
            ]
        };
    }

    return null;
}

function resolveBeforeTestReviewRoute(
    options: NextStepFullSuiteValidationRoutingOptions
): NextStepFullSuiteValidationRoute | null {
    const timeoutBlockerResolvedByRepairTask = isTimeoutBlockerResolvedByRepairTask(options);
    if (options.timeoutBlockerExhausted && !timeoutBlockerResolvedByRepairTask) {
        return buildTimeoutBlockerRepairRoute(
            options,
            'Materialize a linked task test timeout repair task handoff before launching test review.',
            'Do not launch the mandatory test reviewer until the timeout blocker is resolved or an audited repair handoff is materialized.'
        );
    }

    if (options.gateStatus === 'FAIL') {
        if (options.timedOutRetryAvailable) {
            return buildRetryRoute(
                options,
                'Retry task test validation with updated timeout forecast.',
                'Rerun it before launching the mandatory test reviewer.'
            );
        }
        if (options.transientRetryEvidenceAvailable) {
            return buildManualTransientRetryRoute(
                options,
                'Retry task test validation after focused transient evidence.',
                'Rerun it before launching the mandatory test reviewer.'
            );
        }
        if (options.targetedDiagnosticRetryAvailable) {
            return buildTargetedDiagnosticRetryRoute(
                options,
                'Retry task test validation after targeted diagnostics.',
                'Rerun it before launching the mandatory test reviewer.'
            );
        }
        return {
            status: 'BLOCKED',
            nextGate: 'implementation',
            title: 'Fix task test failures before launching test review.',
            reason:
                `Task test validation is enabled and already failed for the current compiled scope. ` +
                `Do not launch the mandatory test reviewer until the selected task test command passes; ` +
                'fix the failures in the selected task tests. ' + (options.scopeRepairHint ?? '') + ' ' + SELECTED_TEST_REPAIR,
            commands: [
                buildCommand(
                    'Rerun task test validation after fixing implementation',
                    options.command
                ),
                ...(options.testSelectionReselectCommand ? [buildSelectionAction('Reselect task tests retaining all required targets',
                    options.testSelectionReselectCommand, options.testSelectionDeclaration)] : []),
                ...(options.taskRepairCommand ? [buildCommand('Materialize a declared task repair child', options.taskRepairCommand)] : [])
            ]
        };
    }

    if (!options.gatePassed) {
        const interruptedRoute = buildInterruptedRunRecoveryRoute(
            options,
            'Recover interrupted task test validation run.',
            'Recover the interrupted task test run before launching the mandatory test reviewer.'
        );
        if (interruptedRoute) {
            return interruptedRoute;
        }
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-validation',
            title: 'Run task test validation before test review.',
            reason:
                `Effective workflow config enables task test validation at ${options.configPath} with placement '${options.placement}'. ` +
                `Run it before launching the mandatory test reviewer so suite failures fail fast on the same compiled scope. ` +
                `The final closeout can reuse this artifact only if no relevant task scope changes occur afterward. ` +
                `Selected task test command: ${options.commandText}. ${options.timeoutForecastLine || ''}`.trim(),
            commands: [
                buildCommand(
                    'Run task test validation',
                    options.command
                )
            ]
        };
    }

    return null;
}

export function buildInterruptedRunRecoveryRoute(
    options: Pick<NextStepFullSuiteValidationRoutingOptions, 'interruptedRun' | 'unresolvedRunMarkerPath'
        | 'commandText' | 'timeoutForecastLine' | 'runMarkerRecoveryCommand' | 'runMarkerCleanupCommand' | 'navigatorCommand' | 'command'>,
    title: string,
    retryInstruction: string
): (NextStepFullSuiteValidationRoute & { status: 'BLOCKED' }) | null {
    const interruptedRun = options.interruptedRun;
    if (!interruptedRun) {
        if (options.unresolvedRunMarkerPath) {
            return {
                status: 'BLOCKED',
                nextGate: 'full-suite-validation',
                title: 'Inspect unresolved task test run marker state.',
                reason:
                    `A task test run marker exists at ${options.unresolvedRunMarkerPath}, but it is stale, invalid, malformed, or not bound to the current preflight/compile cycle. ` +
                    `Do not start a fresh task test run until the marker is inspected because a new run would overwrite the diagnostic marker. ` +
                    `Run the recovery command to preserve evidence and report the exact marker state before any cleanup. ${retryInstruction} ` +
                    `Retry command after recovery: ${redactDiagnosticText(options.commandText)}. ${options.timeoutForecastLine || ''}`.trim(),
                commands: [
                    buildCommand(
                        'Inspect unresolved task test run marker state',
                        options.runMarkerRecoveryCommand
                    )
                ]
            };
        }
        return null;
    }
    const markerStateDetail = interruptedRun.markerState === 'STALE'
        ? ` The marker is stale for the current cycle: ${redactDiagnosticText(interruptedRun.markerStateReason || 'cycle binding mismatch')}.`
        : '';
    if (interruptedRun.gateProcessAlive !== false) {
        const gateStateUnknown = interruptedRun.gateProcessAlive === null;
        return {
            status: 'BLOCKED',
            nextGate: 'full-suite-validation',
            ...(!gateStateUnknown ? { decision: 'operator' as const } : {}),
            title: gateStateUnknown
                ? 'Inspect unverifiable task test validation process state.'
                : 'Wait for active task test validation run.',
            reason:
                `A task test validation run marker started at ${interruptedRun.startedAtUtc} and its owner process is ${gateStateUnknown ? 'not safely verifiable' : 'still active'} for the current compiled scope. ` +
                `The run marker is ${interruptedRun.markerPath}; gate pid ${interruptedRun.gatePid} is ${gateStateUnknown ? 'unverifiable' : 'still alive'}.${markerStateDetail} ` +
                `Do not start a second task test run or clear this marker. ${gateStateUnknown ? 'Run recovery to preserve the exact process-check blocker.' : 'Wait for the active run to write terminal evidence, or inspect only task-owned processes if the run appears stuck.'} ` +
                `Interrupted command: ${redactDiagnosticText(interruptedRun.command)}. Timeout configured for this run: ${interruptedRun.timeoutMs} ms. ${options.timeoutForecastLine || ''}`.trim(),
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

    const childState = interruptedRun.childPid == null
        ? 'no child PID was recorded'
        : interruptedRun.childProcessAlive
            ? `child pid ${interruptedRun.childPid} is still alive`
            : `child pid ${interruptedRun.childPid} is no longer alive`;
    const childCommand = interruptedRun.childCommand
        ? ` Child command: ${redactDiagnosticText(interruptedRun.childCommand)}.`
        : '';
    const descendantCandidates = interruptedRun.descendantProcessCandidates || [];
    const hasLiveChildTree =
        interruptedRun.childPid == null
        || interruptedRun.childProcessAlive === true
        || (interruptedRun.childPid != null && interruptedRun.childProcessAlive === null)
        || descendantCandidates.length > 0
        || !!interruptedRun.processScanWarning
        || !!interruptedRun.processCheckWarning;
    const descendantState = descendantCandidates.length > 0
        ? ` Live descendant candidates from the recorded child process: ${formatProcessCandidates(descendantCandidates)}.`
        : interruptedRun.processScanWarning || interruptedRun.processCheckWarning
            ? ` No descendant process candidates were listed because process verification failed: ${redactDiagnosticText(interruptedRun.processScanWarning || interruptedRun.processCheckWarning || '')}.`
            : interruptedRun.windowsAncestryUnverified
                ? ' Windows parent PIDs cannot prove that all descendants exited. Ask the operator to verify that no task-owned processes survive and confirm marker cleanup.'
                : ' No live descendant process candidates were discovered from the recorded child pid; do not kill generic node.exe or IDE/Codex Node processes without separate task-owned command-line or working-directory evidence.';
    const actionCommand = hasLiveChildTree
        ? options.runMarkerRecoveryCommand
        : interruptedRun.windowsAncestryUnverified
            ? options.runMarkerCleanupCommand.replace('--operator-confirmed yes', '--operator-confirmed "<operator-confirmed yes>"')
            : options.runMarkerCleanupCommand;
    const actionLabel = hasLiveChildTree
        ? 'Inspect interrupted task test run marker'
        : interruptedRun.windowsAncestryUnverified
            ? 'Clear interrupted task test run marker after operator confirmation'
            : 'Clear dead task test run marker after preserving recovery evidence';

    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title,
        reason:
            `A previous task test validation run started at ${interruptedRun.startedAtUtc}, but no terminal task test artifact was materialized for the current compiled scope. ` +
            `The run marker is ${interruptedRun.markerPath}; gate pid ${interruptedRun.gatePid} is no longer alive; ${childState}.${markerStateDetail}${childCommand}${descendantState} ` +
            `Inspect and terminate only task-owned processes confirmed by the marker, descendant scan, command line, or working-directory evidence, then rerun task-test-validation. ${retryInstruction} ` +
            `Interrupted command: ${redactDiagnosticText(interruptedRun.command)}. Retry command: ${redactDiagnosticText(options.commandText)}. Timeout configured for the interrupted run: ${interruptedRun.timeoutMs} ms. ${options.timeoutForecastLine || ''}`.trim(),
        commands: [
            attachNextStepCommandExecution(buildCommand(actionLabel, actionCommand),
                !hasLiveChildTree && interruptedRun.windowsAncestryUnverified ? 'operator' : 'agent')
        ]
    };
}

function formatProcessCandidates(candidates: Array<{
    pid: number;
    parentPid: number | null;
    commandLine: string;
}>): string {
    return candidates.slice(0, 5).map((candidate) => {
        const parent = candidate.parentPid == null ? 'unknown' : String(candidate.parentPid);
        const redactedCommandLine = redactDiagnosticText(candidate.commandLine);
        const commandLine = redactedCommandLine.length > 160
            ? `${redactedCommandLine.slice(0, 157)}...`
            : redactedCommandLine;
        return `pid=${candidate.pid}, ppid=${parent}, command=${commandLine || '<unavailable>'}`;
    }).join('; ');
}

function redactDiagnosticText(text: string): string {
    return redactSecretText(text);
}

function isTimeoutBlockerResolvedByRepairTask(
    options: NextStepFullSuiteValidationRoutingOptions
): boolean {
    return options.timeoutBlockerExhausted && options.timeoutRepairTaskMaterialized === true;
}

function buildRetryRoute(
    options: NextStepFullSuiteValidationRoutingOptions,
    title: string,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title,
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
    title: string,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    const evidenceReason = options.transientRetryEvidenceReason
        ? ` ${options.transientRetryEvidenceReason}`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title,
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
    title: string,
    retryInstruction: string
): NextStepFullSuiteValidationRoute {
    const evidenceReason = options.targetedDiagnosticRetryReason
        ? ` ${options.targetedDiagnosticRetryReason}`
        : '';
    return {
        status: 'BLOCKED',
        nextGate: 'full-suite-validation',
        title,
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
