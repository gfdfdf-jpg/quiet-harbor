import { WHOLE_SCRIPT_SELECTOR_HINT } from '../../core/intermediate-selected-cases';
import type { ProjectValidationAuthorityIssue } from '../../core/project-validation-errors';
import {
    getActiveTaskLifecycleGateIds,
    resolveFirstActiveTaskLifecycleGate
} from '../../runtime/task-lifecycle-phase-runtime';
import { describeRunningValidationCheck } from '../project-validation/execution-lock';
import type { ValidationRecipeRuns } from '../project-validation/recipe-runs';
import type { QualityRecipeExecution, QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import { attachClassifyChangeExecution, attachNextStepCommandExecution, type NextStepClassifyChangeArguments } from './next-step-command-execution';
import {
    buildCommand,
    buildNavigatorCommand,
    formatNextStepInlineList,
    formatNextStepInlineValue,
    quoteCommandValue
} from './next-step-command-formatters';
import type {
    NextStepDecisionRoutePayload
} from './next-step-decision-route-groups';
import type {
    NextStepQualityChecklistReadiness, NextStepValidationRejectionFacts
} from './next-step-quality-checklist-readiness';
import {
    buildFocusedValidationRecoveryCommand,
    buildNativeTaskCommandTemplate,
    buildRecipeCommand,
    buildSelectedCaseParts,
    EXACT_RECORDED_COMMAND_GUIDANCE,
    groupedCommand,
    readRecordedCaseCommand,
    type RecordedTaskInvocationReader
} from './next-step-validation-commands';

export {
    resolveReviewCycleGuardDecisionRoute,
    resolveScopeBudgetGuardDecisionRoute,
    type NextStepGuardDecision
} from './next-step-guard-decision-routes';
export {
    buildFocusedValidationRecoveryCommand,
    buildRecordedTaskCommand,
    EXACT_RECORDED_COMMAND_GUIDANCE,
    groupedCommand,
    type RecordedTaskInvocation,
    type RecordedTaskInvocationReader
} from './next-step-validation-commands';

type ValidationRoute = NextStepDecisionRoutePayload;
type CoherentValidationRoute = ValidationRoute & { nextGate: 'project-validation-evidence' | 'classify-change' };

/** The navigator's preflight refresh for the current task scope (classify-change), built only when a route needs it. */
export type ValidationPreflightRefresh = () => { command: string; arguments: NextStepClassifyChangeArguments | null };

/** The retry gate of a typed validation inspection race (listed in NEXT_STEP_RETRY_GATES). */
export const VALIDATION_INSPECTION_RETRY_GATE = 'validation-inspection';

function outstanding(phases: QualityValidationPhases) {
    return phases.obligations.filter(item => item.execution !== 'OBSERVED');
}

function obligationCases(phases: QualityValidationPhases): Array<{ source: string; case_id: string }> {
    return outstanding(phases).map(obligation => ({ source: obligation.source_identity.path, case_id: obligation.target_id }));
}

/**
 * Complete checklist answers whose selected trust-boundary cases have no current focused run yet. The checklist
 * freezes the validation phases it reads, so recording it now would freeze PENDING execution, the focused run would
 * then make that record stale and the checklist would run twice. Run the focused cases first; the next navigator
 * call offers the checklist once, with their observed execution. Nothing is skipped: the gates still own every
 * admission, scope and evidence check of the run and of the checklist that follows it.
 */
export function resolveFocusedRunBeforeChecklistRoute(options: {
    phases: QualityValidationPhases | null | undefined; cliPrefix: string; taskId: string; preflightPath: string;
    readRecordedInvocation?: RecordedTaskInvocationReader;
}): ValidationRoute | null {
    const phases = options.phases;
    if (!phases || phases.execution_kind !== 'task-command' || phases.structural !== 'BOUND' || phases.execution !== 'PENDING'
        || phases.obligations.length === 0) return null;
    const remaining = outstanding(phases);
    const cases = [...new Set(remaining.map(obligation => `${obligation.source_identity.path}#${obligation.target_id}`))];
    const recorded = readRecordedCaseCommand(options, obligationCases(phases));
    // Each obligation is bound to its case by --selected-case, so a runner that names a class but no source file still
    // proves the selected case rather than an unrelated passing run.
    const claims = new Map(remaining.map(obligation => {
        const claim = JSON.stringify({ source: obligation.source_identity.path, case_id: obligation.target_id,
            selector: obligation.selector });
        return [claim, ` --selected-case ${quoteCommandValue(claim)}`];
    }));
    const template = buildNativeTaskCommandTemplate(options.cliPrefix, options.taskId, options.preflightPath, [...claims.values()].join(''));
    return {
        status: 'BLOCKED', nextGate: 'run-intermediate-command',
        title: 'Run the selected focused cases before recording the quality checklist.',
        reason: `The completed quality-checklist answers select ${formatNextStepInlineList(cases)}, and no focused run bound to `
            + 'the current preflight covers them yet. ' + (recorded ? 'Run the recorded focused command for these cases, then '
                + 'rerun next-step: it offers the quality checklist once, recorded with their observed execution. '
                + EXACT_RECORDED_COMMAND_GUIDANCE
                : 'Run the actual focused project check for these cases through gate '
            + 'run-intermediate-command with --command-source targeted-test, then rerun next-step: it offers the quality '
            + 'checklist once, recorded with their observed execution. No runner or command is inferred from the source language. '
            + 'Keep each --selected-case source and case_id. Match the selector to a literal value in --command '
            + '(for example a full runner ID such as Class#method). ' + WHOLE_SCRIPT_SELECTOR_HINT + ' '
            + `Declare the actual command and record it using: ${template}`),
        // The agent declares the project command; a template with an unresolved command is never queued for execution.
        commands: recorded ? [recorded] : []
    };
}

/** Null unless a recipe that must run has no approved attempt left. Only an operator can approve more. */
export function resolveUsedUpRecipeRoute(cliPrefix: string, runs: ValidationRecipeRuns | undefined,
    recipeIds: readonly string[], cause = ''): ValidationRoute & { nextGate: 'project-validation-evidence' } | null {
    const used = runs?.exhausted.filter(item => recipeIds.includes(item.recipeId)) ?? [];
    if (!used.length) return null;
    return { status: 'BLOCKED', nextGate: 'project-validation-evidence',
        title: 'Ask the operator to decide about the used-up validation attempts.',
        reason: `${cause ? `${cause} ` : ''}${used.map(item => `Recipe ${formatNextStepInlineValue(item.recipeId)} has used all `
            + `${item.used} of its ${item.limit} approved attempts, so another run is refused.`).join(' ')} The operator can raise `
            + 'max_attempts of the recipe (10 at most) in the project validation contract and approve it '
            + `(${cliPrefix} workflow set --project-validation-contract "<contract path>" with their confirmation); `
            + 'then rerun the Navigator. The attempts already used still count.',
        commands: [], decision: 'operator' };
}

export function resolveDeclaredValidationDecisionRoute(options: {
    readiness: NextStepQualityChecklistReadiness | null; cliPrefix: string; taskId: string; preflightPath: string;
    readRetryNavigatorCommand?: () => string;
    refreshPreflight?: ValidationPreflightRefresh; readRecordedInvocation?: RecordedTaskInvocationReader;
}): ValidationRoute | null {
    const readiness = options.readiness;
    const rejected = readiness?.validationRejectionFacts;
    const cases = rejected?.source === 'phases' && rejected.executionKind === 'task-command' ? rejected.cases
        : readiness?.validationPhases?.execution_kind === 'task-command' ? obligationCases(readiness.validationPhases) : undefined;
    const nativeCommand = buildNativeTaskCommandTemplate(options.cliPrefix, options.taskId, options.preflightPath,
        cases ? buildSelectedCaseParts(cases.map(item => ({ ...item, selector: item.case_id }))) : '');
    if (readiness?.validationRejection) return resolveBoundRecoveryRoute(options, readiness, readiness.validationRejection)
        ?? resolveRejectedValidationRoute({ ...options, rejection: readiness.validationRejection,
            facts: readiness.validationRejectionFacts, answersPath: readiness.answersTemplatePath, nativeCommand,
            recipeRuns: readiness.validationRecipeRuns });
    const phases = readiness?.ready && readiness.evidenceStatus === 'current' ? readiness.validationPhases : null;
    if (!phases || phases.execution === 'OBSERVED') return null;
    const pending = phases.executions.find(execution => execution.execution === 'PENDING' && execution.attempt_id)
        ?? phases.executions.find(execution => execution.execution === 'PENDING');
    if (!pending) return resolveRejectedValidationRoute({ ...options, rejection: 'No current pending execution can be selected.',
        facts: { source: 'phases', executionKind: phases.execution_kind === 'task-command' ? 'task-command' : 'declared',
            structural: phases.structural, rejectedRecipeIds: phases.execution_kind === 'task-command' ? []
                : phases.executions.filter(execution => execution.execution === 'REJECTED').map(execution => execution.recipe_id) },
        answersPath: readiness?.answersTemplatePath ?? null, nativeCommand, recipeRuns: readiness?.validationRecipeRuns });
    const recorded = phases.execution_kind === 'task-command' ? readRecordedCaseCommand(options, obligationCases(phases)) : null;
    if (phases.execution_kind === 'task-command') return {
        status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Execute the current project check.',
        reason: recorded ? 'Structural source/case references are bound. Run the recorded focused command through gate '
            + 'run-intermediate-command; retain its current output. Independent per-case resolution remains required. '
            + EXACT_RECORDED_COMMAND_GUIDANCE
            : 'Structural source/case references are bound. Run the explicit project check through gate run-intermediate-command '
            + 'with --command-source targeted-test and the actual focused --command; retain its current output. '
            + 'No runner or command is inferred from the source language. Independent per-case resolution remains required. '
            + `Declare the actual command and record it using: ${nativeCommand}`,
        // This is the initial agent declaration step. A template containing an unresolved
        // project command is guidance, never a command queued for automatic execution.
        commands: recorded ? [recorded] : []
    };
    return resolvePendingRecipeRoute(options, pending, readiness?.validationRecipeRuns,
        phases.executions.filter(item => item.execution === 'PENDING').map(item => item.recipe_id));
}

/** The run that repeats a check Garda already bound, or the operator decision when its recipe has no attempt left. */
function resolveBoundRecoveryRoute(options: { cliPrefix: string; taskId: string },
    readiness: Pick<NextStepQualityChecklistReadiness, 'validationRecovery' | 'validationRecipeRuns'>, rejection: string): ValidationRoute | null {
    const recovery = readiness.validationRecovery;
    if (!recovery) return null;
    if (recovery.kind === 'groups') {
        const groups = recovery.hints.map(hint => JSON.stringify({ command: hint.command,
            selected_cases: hint.cases, report_files: hint.reports }));
        const command = groupedCommand(options, groups, recovery.preflightPath);
        return { status: 'BLOCKED', nextGate: 'project-validation-evidence',
            title: 'Refresh the recorded validation groups.', reason: rejection,
            commands: [attachNextStepCommandExecution(command, 'mechanical', {
                operation_id: 'run-intermediate-command', arguments: { task_id: options.taskId, groups,
                    recipe_id: null, command: null, command_source: null, preflight_path: recovery.preflightPath,
                    selected_cases: [], report_files: [] }
            })] };
    }
    const usedUp = recovery.kind === 'recipe' ? resolveUsedUpRecipeRoute(options.cliPrefix, readiness.validationRecipeRuns,
        [recovery.recipeId], rejection) : null;
    if (usedUp) return usedUp;
    const command = recovery.kind === 'native' ? buildFocusedValidationRecoveryCommand({ ...options,
        preflightPath: recovery.preflightPath, hint: recovery.hint }) : buildRecipeCommand(options, recovery.recipeId);
    return { status: 'BLOCKED', nextGate: 'project-validation-evidence',
        title: 'Resolve rejected declared validation evidence.', reason: rejection
            + ' The old execution is outside current evidence authority and still does not count. Record a genuine fresh owning run.',
        // The run repeats a check Garda already bound (the agent's own retained focused run or an admitted
        // recipe); the gate still owns every admission, scope and evidence check of the fresh run.
        commands: [attachNextStepCommandExecution(buildCommand('Record fresh current validation', command), 'mechanical', {
            operation_id: 'run-intermediate-command',
            arguments: recovery.kind === 'native' ? {
                task_id: options.taskId, recipe_id: null, command: recovery.hint.command, command_source: 'targeted-test',
                preflight_path: recovery.preflightPath,
                selected_cases: recovery.hint.cases.map(claim => JSON.stringify(claim)),
                report_files: recovery.hint.reports.map(report => JSON.stringify(report))
            } : {
                task_id: options.taskId, recipe_id: recovery.recipeId, command: null, command_source: null,
                preflight_path: null, selected_cases: [], report_files: []
            }
        })] };
}

/** Waits for the attempt that still runs, continues an interrupted one, or runs what is pending while attempts remain. */
function resolvePendingRecipeRoute(options: { cliPrefix: string; taskId: string }, pending: QualityRecipeExecution,
    recipeRuns: ValidationRecipeRuns | undefined, pendingRecipeIds: readonly string[]): ValidationRoute {
    const runningCheck = recipeRuns?.runningCheck;
    if (runningCheck || pending.attempt_id && !recipeRuns?.ownerGone) return { status: 'BLOCKED', nextGate: 'await-project-validation',
        title: runningCheck ? 'Wait for the project check that is still running.' : 'Collect the existing declared validation attempt.',
        reason: runningCheck ? `${describeRunningValidationCheck(runningCheck)} Wait for it, then rerun next-step.`
            : `Await and collect the existing attempt ${formatNextStepInlineValue(String(pending.attempt_id))} for recipe ${formatNextStepInlineValue(pending.recipe_id)} through its executing owner, then evaluate its retained result. Do not launch a duplicate execution.`,
        commands: [] };
    const abandoned = pending.attempt_id ? `The process that ran attempt ${formatNextStepInlineValue(pending.attempt_id)} of recipe `
        + `${formatNextStepInlineValue(pending.recipe_id)} ended without a recorded result.` : '';
    const usedUp = resolveUsedUpRecipeRoute(options.cliPrefix, recipeRuns, pendingRecipeIds, abandoned);
    if (usedUp) return usedUp;
    if (abandoned) return { status: 'BLOCKED', nextGate: 'run-intermediate-command',
        title: 'Continue the interrupted declared recipe.',
        reason: `${abandoned} Run the recipe command again: it records the result of a finished run, or repeats an interrupted `
            + 'run as another of its approved attempts.',
        commands: [buildCommand('Continue the declared recipe', buildRecipeCommand(options, pending.recipe_id))] };
    const groups = pendingRecipeIds.map(recipeId => JSON.stringify({ recipe_id: recipeId }));
    if (groups.length > 1) return { status: 'BLOCKED', nextGate: 'run-intermediate-command',
        title: 'Execute the admitted declared recipes.', reason: 'Each pending recipe runs in its frozen working directory.',
        commands: [groupedCommand(options, groups)] };
    return { status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Execute the admitted declared recipe.',
        reason: `Structural evidence is bound; recipe ${formatNextStepInlineValue(pending.recipe_id)} still requires a genuine current execution. Independent semantic obligations remain pending.`,
        commands: [buildCommand('Execute declared recipe', buildRecipeCommand(options, pending.recipe_id))] };
}

const READMITTED_CAUSE = 'The current project validation contract has an audited admission newer than the one this preflight froze.';
const APPROVAL_CAUSE = 'The approved project validation contract or its audited authority changed.';

function reapprovalStep(cliPrefix: string): string {
    return `confirm or re-approve the project validation contract (${cliPrefix} workflow set --project-validation-contract `
        + '"<contract path>" with their confirmation)';
}

function resolveWorkflowAuditRepairRoute(reason: string): CoherentValidationRoute {
    return { status: 'BLOCKED', nextGate: 'project-validation-evidence',
        title: 'Ask the operator to repair the workflow-config audit.',
        reason: `${reason} The operator must repair the audit, then rerun the Navigator.`, commands: [], decision: 'operator' };
}

/**
 * Garda's typed authority rejection behind a prepared coherent RED recovery. Its checkpoint binds the preflight path and
 * the authorized scope, not the preflight bytes, so the same-path refresh that binds an audited readmission keeps it.
 * RED recorded under the earlier admission does not carry across a changed authority, so the refresh is the agent's
 * step while this cycle has not started implementation (RED can still precede it); afterwards the operator decides.
 */
export function resolveCoherentRecoveryAuthorityRoute(options: {
    reason: string; authorityIssue: ProjectValidationAuthorityIssue; implementationStarted: boolean; cliPrefix: string;
    refreshPreflight?: ValidationPreflightRefresh;
}): CoherentValidationRoute {
    const operator = (decision: string): CoherentValidationRoute => ({ status: 'BLOCKED', nextGate: 'project-validation-evidence',
        title: 'Ask the operator to resolve project validation authority.',
        reason: `${options.reason} ${decision}`, commands: [], decision: 'operator' });
    if (options.authorityIssue === 'audit-repair') return resolveWorkflowAuditRepairRoute(options.reason);
    if (options.authorityIssue !== 'readmitted') return operator(`${APPROVAL_CAUSE} The operator must `
        + `${reapprovalStep(options.cliPrefix)}; then rerun the Navigator.`);
    if (options.implementationStarted) return operator(`${READMITTED_CAUSE} RED recorded under the earlier admission does `
        + 'not carry across a changed authority, and this coherent cycle has already started implementation, so no '
        + 'refreshed RED can precede it. The operator decides how the task continues; reopening the task starts a fresh cycle.');
    const invocation = options.refreshPreflight?.();
    const reason = `${options.reason} ${READMITTED_CAUSE} The prepared coherent recovery keeps its checkpoint across a `
        + 'same-path refresh within its authorized scope, and implementation has not started, so RED can still be '
        + 'recorded under that admission. Refresh the preflight so it binds the admission, then rerun the Navigator.';
    const title = 'Refresh preflight for the admitted validation contract.';
    if (!invocation) return operator('The admitted validation contract has no authorized preflight refresh. Reopen the task to start a fresh cycle.');
    return { status: 'BLOCKED', nextGate: 'classify-change', title, reason,
        commands: [attachClassifyChangeExecution(buildCommand('Refresh preflight', invocation.command), invocation.arguments)] };
}

/** Reuse the same bounded refusal for an authenticated batch dependency rejected at invocation exit. */
export function resolveValidationInspectionRefusalRoute(options: {
    taskId: string; preflightPath: string; rejection: string; facts: NextStepValidationRejectionFacts;
    navigatorCommand: string;
}): ValidationRoute {
    return resolveRejectedValidationRoute({ ...options, cliPrefix: '', answersPath: null, nativeCommand: '',
        readRetryNavigatorCommand: () => options.navigatorCommand });
}

/** An operator decision about evidence that no agent run can restore. */
function buildRejectedEvidenceDecision(rejection: string, decision: string): ValidationRoute {
    return { status: 'BLOCKED', nextGate: 'project-validation-evidence',
        title: 'Ask the operator to resolve rejected declared validation evidence.', reason: `${rejection} ${decision}`,
        commands: [], decision: 'operator' };
}

/** Null when no authorized refresh of the preflight exists. */
function buildRejectedEvidenceRefresh(refreshPreflight: ValidationPreflightRefresh | undefined, rejection: string,
    title: string, why: string): ValidationRoute | null {
    const invocation = refreshPreflight?.();
    if (!invocation) return null;
    return { status: 'BLOCKED', nextGate: 'classify-change', title, reason: `${rejection} ${why}`,
        commands: [attachClassifyChangeExecution(buildCommand('Refresh preflight', invocation.command), invocation.arguments)] };
}

/** The way on from a typed inspection race; null for an unknown inspection failure. */
function resolveInspectionRejectionRoute(options: {
    cliPrefix: string; taskId: string; rejection: string; readRetryNavigatorCommand?: () => string; refreshPreflight?: ValidationPreflightRefresh;
}, facts: Extract<NextStepValidationRejectionFacts, { source: 'inspection' }>): ValidationRoute | null {
    const { rejection } = options;
    if (facts.retry === 'classify-change') {
        const route = buildRejectedEvidenceRefresh(options.refreshPreflight, rejection,
            'Refresh preflight before inspecting declared validation.',
            'The declared recipes froze a different preflight file than the one this run read. Refresh the preflight at '
            + 'the navigator path so both name one classification, then rerun the Navigator.');
        if (route) return route;
    }
    if (facts.stop === 'preflight-identity') return buildRejectedEvidenceDecision(rejection, 'The preflight file is '
        + 'stable and equal to the classification the declared recipes froze, but this run identified its preflight '
        + 'differently, so nothing is changing and a retry would repeat the mismatch. Ask the operator to check the preflight '
        + 'identity or refresh the classification, then rerun the Navigator.');
    if (facts.stop === 'unchanged') return buildRejectedEvidenceDecision(rejection, 'The same validation inspection race '
        + 'repeated on unchanged preflight, timeline and recipe content, so it is not a concurrent change and a retry cannot clear '
        + 'it. Ask the operator to repair the reported evidence, then rerun the Navigator.');
    if (facts.stop === 'exhausted') return buildRejectedEvidenceDecision(rejection, `Validation inputs kept changing `
        + `across ${facts.attempts ?? 0} fresh inspections in a row. Ask the operator to stop whatever keeps changing the `
        + 'preflight, the task timeline or the declared recipe inputs, then rerun the Navigator.');
    if (facts.retry === 'next-step' && facts.retryToken) {
        // Bounded: the stated retry carries the attempt and the inputs' content witness, which the next answer compares.
        return { status: 'BLOCKED', nextGate: VALIDATION_INSPECTION_RETRY_GATE,
            title: 'Retry next-step with a fresh validation inspection.',
            reason: `${rejection} Validation inputs changed while this run inspected them; nothing was accepted. `
                + 'Wait for running checks or edits to finish, then retry next-step with a fresh inspection.',
            commands: [buildCommand('Retry next-step', (options.readRetryNavigatorCommand?.() ?? buildNavigatorCommand(options.cliPrefix, options.taskId))
                + ` --inspection-retry ${quoteCommandValue(facts.retryToken)}`)] };
    }
    return null;
}

/**
 * A rejected declared validation without a bound fresh run. Every class names its way on: the agent's own fresh run
 * (an admitted recipe, or the focused native check it declares), its own checklist correction, or an operator decision
 * marked as such. The gates still own every admission, scope and evidence check of whatever runs next.
 */
function resolveRejectedValidationRoute(options: {
    cliPrefix: string; taskId: string; preflightPath: string; rejection: string; facts: NextStepValidationRejectionFacts | undefined;
    answersPath: string | null; nativeCommand: string; readRetryNavigatorCommand?: () => string; refreshPreflight?: ValidationPreflightRefresh;
    readRecordedInvocation?: RecordedTaskInvocationReader; recipeRuns?: ValidationRecipeRuns;
}): ValidationRoute {
    // Routing reads the typed facts only: the rejection text also carries user-supplied case ids and paths.
    const { rejection, facts } = options;
    const operator = (decision: string) => buildRejectedEvidenceDecision(rejection, decision);
    if (facts?.source === 'review-lanes') return operator('The operator decides the task scope, review lanes or validation '
        + 'contract named above; an agent must not change them to pass this gate.');
    const authorityIssue = facts?.source === 'authority' ? facts.issue
        : facts?.source === 'phases' ? facts.authorityIssue : undefined;
    if (authorityIssue === 'audit-repair') return resolveWorkflowAuditRepairRoute(rejection);
    // The audited admission is already recorded: refreshing the preflight only binds it; nothing is approved here.
    const readmitted = authorityIssue === 'readmitted' ? buildRejectedEvidenceRefresh(options.refreshPreflight, rejection,
        'Refresh preflight for the admitted validation contract.',
        'The current project validation contract has an audited admission newer than the one this preflight froze. '
        + 'Refresh the preflight so it binds that admission, then rerun the Navigator.') : null;
    if (readmitted) return readmitted;
    if (authorityIssue) return operator(
        'The operator must confirm or re-approve the project validation contract '
        + `(${options.cliPrefix} workflow set --project-validation-contract "<contract path>" with their confirmation); `
        + 'then refresh preflight with classify-change and rerun the Navigator.');
    if (facts?.source === 'inspection') {
        const route = resolveInspectionRejectionRoute(options, facts);
        if (route) return route;
    }
    if (facts?.source === 'phases' && facts.executionKind === 'task-command' && facts.structural === 'BOUND') {
        const recorded = readRecordedCaseCommand(options, facts.cases ?? []);
        return { status: 'BLOCKED', nextGate: 'run-intermediate-command', title: 'Record current execution for the selected cases.',
            reason: recorded ? `${rejection} ${EXACT_RECORDED_COMMAND_GUIDANCE}`
                : `${rejection} Declare the actual command and record it using: ${options.nativeCommand}`,
            commands: recorded ? [recorded] : [] };
    }
    if (facts?.source === 'phases' && facts.structural !== 'BOUND') return { status: 'BLOCKED', nextGate: 'quality-checklist',
        title: 'Correct the trust-boundary matrix in the checklist answers.',
        reason: `${rejection} Correct the trust-boundary matrix so each selected case cites a declared validation target `
            + `(answer in ${options.answersPath ? formatNextStepInlineValue(options.answersPath) : 'the checklist answers file'}), `
            + 'resubmit it through quality-checklist and rerun the Navigator. '
            + 'If the case the task needs has no declared target, only the operator can change the validation contract.',
        commands: [] };
    const usedUp = facts?.source === 'phases' ? resolveUsedUpRecipeRoute(options.cliPrefix, options.recipeRuns,
        facts.rejectedRecipeIds, rejection) : null;
    if (usedUp) return usedUp;
    if (facts?.source === 'phases' && facts.rejectedRecipeIds.length > 0) return { status: 'BLOCKED',
        nextGate: 'project-validation-evidence', title: 'Record a fresh run of the rejected declared recipe.',
        reason: `${rejection} The rejected execution does not count. Fix the failure it reports if there is one, `
            + 'then record a genuine fresh run of the admitted recipe.',
        // An agent step, not a mechanical one: a retained failure needs the agent's fix before the rerun can pass.
        commands: [...new Set(facts.rejectedRecipeIds)].map(recipeId => attachNextStepCommandExecution(
            buildCommand(`Record a fresh run of recipe ${recipeId}`, buildRecipeCommand(options, recipeId)), 'agent')) };
    if (facts?.source === 'phases') return operator('The declared validation phases are bound but name no pending or rejected '
        + 'recipe execution Garda can select, so no agent run can be stated safely. '
        + 'Ask the operator to repair the reported evidence or validation contract, then rerun the Navigator.');
    return operator('Garda could not inspect this declared validation evidence, so no agent run can be stated safely. '
        + 'Ask the operator to repair the reported evidence or validation contract, then rerun the Navigator.');
}

interface BaselineOnlyRoute {
    nextGate: string;
    title: string;
    reason: string;
    commands?: NextStepDecisionRoutePayload['commands'];
}

interface TestFirstExpectedFailureRoute {
    nextGate: string;
    title: string;
    reason: string;
    commands: NextStepDecisionRoutePayload['commands'];
    decision?: NextStepDecisionRoutePayload['decision'];
}

export function resolveValidationDecisionRoute(options: {
    returnedSibling?: string;
    auditedNoOpRebindRoute?: ValidationRoute | null;
    unchangedScopeFixNowRoute?: ValidationRoute | null;
    lifecycleGateIds?: readonly string[];
    resolveDeclaredValidationRoute?: () => ValidationRoute | null;
    /** The focused run the checklist about to be recorded needs first; see resolveFocusedRunBeforeChecklistRoute. */
    resolveChecklistFocusedRunRoute?: () => ValidationRoute | null;
    resolveQualityChecklistRoute: () => ValidationRoute | null;
    resolveBaselineOnlyPreImplementationRoute: () => BaselineOnlyRoute | null;
    resolveTestFirstExpectedFailureRoute?: () => TestFirstExpectedFailureRoute | null;
    resolveCompileGateRoute: () => ValidationRoute | null;
    resolveAuditedNoOpState: () => {
        required: boolean;
        passed: boolean;
        evidenceStatus: string;
        command: string;
    };
    resolveFullSuiteValidationRoute: () => ValidationRoute | null;
}): NextStepDecisionRoutePayload | null {
    // Record a returned sibling on the compiled scope before the fix. Do not refresh stale
    // validation evidence while a no-op rebind or an unchanged review failure takes priority.
    if (options.returnedSibling) return null;
    if (options.auditedNoOpRebindRoute) return options.auditedNoOpRebindRoute;
    if (options.unchangedScopeFixNowRoute) return options.unchangedScopeFixNowRoute;

    const gateIds = options.lifecycleGateIds ?? getActiveTaskLifecycleGateIds('validation', {
        changes_exist: true,
        optional_quality_checks_enabled: true,
        full_suite_after_compile_before_reviews: true
    });
    let baselineChecked = false;
    let testFirstChecked = false;
    let noOpChecked = false;
    const resolveBaselineRoute = (): ValidationRoute | null => {
        baselineChecked = true;
        const route = options.resolveBaselineOnlyPreImplementationRoute();
        return route
            ? {
                status: 'BLOCKED',
                nextGate: route.nextGate,
                title: route.title,
                reason: route.reason,
                commands: route.commands ?? []
            }
            : null;
    };
    const resolveTestFirstRoute = (): ValidationRoute | null => {
        testFirstChecked = true;
        const route = options.resolveTestFirstExpectedFailureRoute?.() ?? null;
        return route
            ? {
                status: 'BLOCKED',
                nextGate: route.nextGate,
                title: route.title,
                reason: route.reason,
                commands: route.commands,
                // The producing route alone knows it is an operator decision: dropping the marker makes a dead end.
                ...(route.decision ? { decision: route.decision } : {})
            }
            : null;
    };
    const resolveNoOpRoute = (): ValidationRoute | null => {
        noOpChecked = true;
        const state = options.resolveAuditedNoOpState();
        if (!state.required || state.passed) {
            return null;
        }
        return {
            status: 'BLOCKED',
            nextGate: 'record-no-op',
            title: 'Record audited zero-diff no-op evidence.',
            reason:
                'The current preflight is BASELINE_ONLY with no reviewable diff and requires audited no-op evidence before review or completion gates can pass. ' +
                `Record no-op evidence or implement changes and refresh preflight; current no-op evidence status: ${state.evidenceStatus}.`,
            commands: [buildCommand('Record audited no-op evidence', state.command)]
        };
    };
    const declaredRoute = options.resolveDeclaredValidationRoute?.();
    if (declaredRoute) return resolveBaselineRoute() ?? resolveTestFirstRoute() ?? declaredRoute;
    const route = resolveFirstActiveTaskLifecycleGate(gateIds, {
        // Like a declared validation run, the checklist's focused run waits for the planned diff and the expected RED.
        'optional-quality-checklist': () => {
            const focusedRun = options.resolveChecklistFocusedRunRoute?.() ?? null;
            return focusedRun
                ? resolveBaselineRoute() ?? resolveTestFirstRoute() ?? focusedRun
                : options.resolveQualityChecklistRoute();
        },
        'compile-gate': () => (
            resolveBaselineRoute()
            ?? resolveTestFirstRoute()
            ?? options.resolveCompileGateRoute()
        ),
        'full-suite-validation': () => resolveNoOpRoute() ?? options.resolveFullSuiteValidationRoute()
    });
    if (route) {
        return route;
    }
    return (!baselineChecked ? resolveBaselineRoute() : null)
        ?? (!testFirstChecked ? resolveTestFirstRoute() : null)
        ?? (!noOpChecked ? resolveNoOpRoute() : null);
}
