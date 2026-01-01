import { isPlainRecord } from '../../core/records';
import { inspectValidationCommand } from '../../core/validation-command-contract';
import {
    describeMissingTaskValidation,
    readMissingRequiredTaskValidations,
    taskTestAttemptReference,
    type MissingTaskValidation
} from '../completion/completion-full-suite-evidence';
import { readRequiredTaskPlanValidationCommands } from '../diagnostics/task-plan-diagnostics';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { FullSuiteReadiness } from './next-step-full-suite-readiness';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildTaskRepairScopeHint } from './next-step-task-mode-entry-commands';
import { buildRecordedTaskCommand, withTimeoutMs } from './next-step-validation-commands';

/** A full project check of an approved plan runs far longer than the default limit of a focused run. */
export const PLAN_VALIDATION_TIMEOUT_MS = 60 * 60_000;

function lastRunFailed(repoRoot: string, taskId: string, command: string): boolean {
    try {
        const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
        const details = snapshot.events.filter(event => event.event_type === 'INTERMEDIATE_COMMAND_RUN'
            && typeof event.details?.command === 'string' && event.details.command.trim() === command).at(-1)?.details;
        return isPlainRecord(details) && details.exit_code !== 0 && details.preflight_sha256 === snapshot.preflight_sha256;
    } catch {
        // An unreadable run only loses its advice; the command itself stays the way on.
        return false;
    }
}

function describeFailedRun({ repoRoot, taskId, cliPrefix, taskMode, preflight, preflightSha256 }: NextStepResolutionContext): string {
    const repairScope = taskMode
        ? buildTaskRepairScopeHint(repoRoot, cliPrefix, taskId, taskMode, String(preflight?.detection_source), preflightSha256, null) : '';
    return 'Its last run failed. This is not a stop: read its output. If this task caused the failure, fix it. If the failing tests '
        + 'have nothing to do with this task, run the check once more, because it may be unstable. If they fail again, find the cause '
        + `and fix it here when the fix is small.${repairScope} Otherwise record the defect in TASK.md as a CAND-<number> candidate `
        + 'and ask the operator to decide on it; the approved plan still requires this check.';
}

/** The plan is frozen since task entry, so only a reopened task can carry a corrected command. */
function buildUnrunnableValidationRoute(missing: MissingTaskValidation, refusal: string): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED',
        nextGate: 'task-reset',
        decision: 'operator',
        title: 'Ask the operator how to replace a required check that Garda cannot run.',
        reason: `${describeMissingTaskValidation(missing)} Garda refuses to run it: ${refusal} The approved plan is frozen since task `
            + 'entry. Propose a replacement, for example a project script that runs the same checks, and ask the operator whether to '
            + 'reopen the task with a corrected plan. The source changes stay.',
        commands: []
    };
}

export function buildMissingValidationRoute(
    context: NextStepResolutionContext, missing: readonly MissingTaskValidation[]
): NextStepDecisionRoutePayload {
    const { repoRoot, taskId, cliPrefix, preflightCommandPath } = context;
    const [first] = missing;
    const refusal = inspectValidationCommand(first.nextRun, 'validation').violation;
    if (refusal) return buildUnrunnableValidationRoute(first, refusal);
    const failed = lastRunFailed(repoRoot, taskId, first.nextRun);
    const command = withTimeoutMs(buildRecordedTaskCommand(cliPrefix, taskId, preflightCommandPath,
        { command: first.nextRun, commandSource: 'validation', cases: [] }), PLAN_VALIDATION_TIMEOUT_MS);
    return {
        status: 'READY',
        nextGate: 'run-intermediate-command',
        title: failed ? 'Repeat the failed required task validation.' : 'Run the required task validation.',
        reason: `${missing.map(describeMissingTaskValidation).join(' ')} Run the command below for #${first.position}, then rerun next-step.`
            + (first.nextRun === first.command ? '' : ' Its parts run one after the other; it counts as done when every part passed.')
            + (failed ? ` ${describeFailedRun(context)}` : ''),
        commands: [attachNextStepCommandExecution(buildCommand('Run the required task validation', command), 'agent')]
    };
}

/** The validation commands of the approved plan, read after the route below found none of them missing. */
export function readPassedPlanValidations({ repoRoot, taskId, taskMode }: NextStepResolutionContext): string[] {
    return taskMode?.plan ? readRequiredTaskPlanValidationCommands(repoRoot, taskId,
        { plan: taskMode.plan as TaskModeArtifact['plan'], markdown_working_plan: null }) : [];
}

/** The approved plan's own validation commands that have no accepted run in this cycle yet. */
export function resolveRequiredTaskValidationRoute(
    context: NextStepResolutionContext,
    readiness: FullSuiteReadiness
): NextStepDecisionRoutePayload | null {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, taskMode, preflightPath, preflightSha256 } = context;
    if (!taskMode?.plan) return null;
    const taskTest = context.readinessArtifacts.fullSuiteValidation;
    const taskTestSha256 = readiness.artifactSha256;
    try {
        const missing = readMissingRequiredTaskValidations({
            repoRoot, taskId, taskPlan: taskMode.plan as TaskModeArtifact['plan'], reviewsRoot, eventsRoot,
            preflightPath, preflightSha256,
            taskTestAttempt: typeof taskTest?.command === 'string' && typeof taskTestSha256 === 'string'
                ? { ...taskTestAttemptReference(taskTest.command, taskTestSha256, taskTest),
                    passed: readiness.selectedTestsAccepted && taskTest.status === 'PASSED' }
                : null
        });
        return missing.length ? buildMissingValidationRoute(context, missing) : null;
    } catch (error) {
        return {
            status: 'READY',
            nextGate: 'task-plan-integrity',
            title: 'Restore the approved task plan before its validation continues.',
            reason: `${error instanceof Error ? error.message : 'Approved JSON task plan cannot be read.'} Then rerun next-step.`,
            commands: []
        };
    }
}
