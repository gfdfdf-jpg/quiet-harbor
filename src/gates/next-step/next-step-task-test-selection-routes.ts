import { redactSecretText } from '../../core/redaction';
import type { TaskValidationDeclaration, TaskValidationPlan } from '../../core/task-validation-plan';
import { taskCaseReports } from '../full-suite/task-test-case-reports';
import type { NextStepCommand } from './';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepFullSuiteValidationRoute, NextStepFullSuiteValidationRoutingOptions } from './next-step-full-suite-routing';
import { buildTaskTestSelectionCommand } from './next-step-task-test-selection-command';

export const TASK_TEST_SELECTION_GUIDANCE =
    'Choose the tests that verify this task\'s changes and acceptance criteria; the selection applies to this task only. '
    + 'Supply a command that runs only this task\'s tests and relevant regressions. Every changed test and every target carried from a failed selection must run. '
    + 'While fixing, run only narrow tests. Run the full selected set once at the task-test step. '
    + 'For each selected test that is not a changed task file, add one --reason clause "<test path> verifies <changed file path>" with the real repository-relative paths, separated by semicolons. '
    + 'Several literal commands may be joined by &&; each needs bound targets. ';

const REFERENCE_COMMAND_GUIDANCE = 'Use the configured project command only as a reference to narrow from. ';

/** The selection rules with the mappings this selection still needs; the project command is only a reference to narrow from. */
export function formatTaskTestSelectionGuidance(mappingRequired: readonly string[] | undefined, referenceCommand: string | undefined): string {
    return TASK_TEST_SELECTION_GUIDANCE
        + (mappingRequired?.length ? `Supply an exact argv association or revise the opaque entrypoint mapping for: ${mappingRequired.join(', ')}. ` : '')
        + (referenceCommand ? REFERENCE_COMMAND_GUIDANCE : '');
}

export function buildSelectionAction(
    label: string, command: string, declaration?: TaskValidationDeclaration, planTargets?: readonly string[]
): NextStepCommand {
    return attachNextStepCommandExecution({
        ...buildCommand(label, command),
        ...(declaration ? { test_plan_declaration: declaration } : {}),
        ...(planTargets?.length ? { test_plan_targets: [...planTargets] } : {})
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
    | 'testSelectionReconfirmsPrevious' | 'testSelectionTestFilesChanged' | 'testSelectionDeclaration' | 'testSelectionMappingRequired'
    | 'testSelectionPlanTargets'>):
    (NextStepFullSuiteValidationRoute & { status: 'BLOCKED'; nextGate: 'task-test-selection' }) | null {
    if (!options.testSelectionViolations?.length) return null;
    return { status: 'BLOCKED', nextGate: 'task-test-selection',
        title: 'Select tests for the implemented task before running validation.',
        reason: options.testSelectionViolations.join(' ') + ' Select your own task\'s tests with this command; '
            + 'do not manually change the project-wide test command. The selection is bound to this task and its current evidence. '
            + (options.testSelectionReconfirmsPrevious && options.testSelectionTestFilesChanged
                ? 'This task\'s previous selection still covers every changed test, but its test files changed since then: the command keeps the test '
                    + 'command and targets, and --reason needs a new description of what the tests check. '
                : options.testSelectionReconfirmsPrevious
                ? 'This task\'s previous selection still covers every changed test: the command re-confirms its test command, targets and reason '
                    + 'for the current preflight as a new audited selection. Change them first if the task\'s tests changed. '
                : 'Changed test files and carried regression targets are prefilled. Replace the command placeholder with your task-only test command and supply the reason. ')
            + (options.testSelectionReferenceCommand ? `Configured project command (reference to narrow from): ${redactSecretText(options.testSelectionReferenceCommand)}. ` : '')
            + (options.testSelectionRequiresConfirmation
                ? 'Obtain genuine operator confirmation and use its fresh timestamp before running the command. ' : '')
            + formatTaskTestSelectionGuidance(options.testSelectionMappingRequired, options.testSelectionReferenceCommand),
        // Choosing the tests is the agent's decision; the typed boundary lets a composite stop with a classified reason.
        commands: [buildSelectionAction('Select current task tests', options.testSelectionCommand, options.testSelectionDeclaration,
            options.testSelectionPlanTargets)] };
}
