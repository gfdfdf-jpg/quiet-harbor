import {
    recordTaskCompositeRecommendationStop,
    taskCompositeExecutableStateKey as executableStateKey
} from '../../../gates/next-step/next-step-composite-recommendation-context';
import { resolveNextStep, type NextStepResult } from '../../../gates/next-step';
import { REVIEWER_HANDSHAKE_HINT } from '../../../gates/diagnostics/handshake-diagnostics-rendering';
import { readNextStepCommandExecution, type NextStepCommandOperation } from '../../../gates/next-step/next-step-command-execution';
import { buildNextStepInstruction, formatNextStepOperatorDecisionLines, formatNextStepTestPlanLines, isOnlySafeExit } from '../../../gates/next-step/next-step-command-formatters';
import { selectNextStepHints } from '../../../gates/next-step/next-step-hints';
import { isOpenNextStepStatus } from '../../../gates/next-step/next-step-progress-invariant';
import { selectNextStepRecommendedAction } from '../../../gates/next-step/next-step-recommended-action';
import type { PreparedReviewerLaunch } from '../../../gates/review/reviewer-launch-handoff';
import { quoteCommandValue } from '../../../core/command-quoting';
import { snapshotFailure } from '../../../gate-runtime/review/concurrent-review-publication-error';
import { resolveGardaCliPrefix } from '../../../core/garda-cli-prefix';
import {
    executeTaskCompositeOperation,
    readUnnamedChangedFiles,
    type TaskCompositeOperationContext,
    type TaskCompositeOperationOutcome
} from './task-composite-actions';
import {
    COMPOSITE_MECHANICAL_EFFECT_KINDS, REVIEWER_LAUNCH_STOP_REASON, selectTaskCompositeAction,
    type TaskCompositeCloseoutInputs, type TaskCompositeEntryInputs, type TaskCompositeMode, type TaskCompositeReviewerInputs,
    type TaskCompositeStopKind
} from '../../../gates/next-step/next-step-composite-action';

/** A composite never needs more sub-gates than the longest mechanical startup chain plus its recoveries. */
export const TASK_COMPOSITE_MAX_SUBGATES = 12;

export interface TaskCompositeStepRecord {
    gate: string;
    operation_id: NextStepCommandOperation['operation_id'];
    outcome: 'PASS' | 'FAIL';
    output_lines: string[];
}

/** What failed outside a gate: the navigator itself or the pre-entry workspace scan, plus any executed operation. */
export type TaskCompositeFailureSource = NextStepCommandOperation['operation_id'] | 'next-step-resolution' | 'dirty-workspace-scan';

export interface TaskCompositeNextAction {
    status: NextStepResult['status'];
    next_gate: string | null;
    title: string;
    reason: string;
    commands: { label: string; command: string }[];
    /** The prepared launch the first command records; the text output prints it instead of the title and the reason. */
    reviewer_launch?: PreparedReviewerLaunch;
    navigator_command: string;
    /** Every navigator warning plus any warning about retaining the composite stall advisory. */
    warnings: string[];
    /** The compact operator-decision lines of a review-cycle stop; empty when no decision is pending. */
    operator_decision: string[];
    /** One-line navigator hints for this step (advice only; never checked by Garda). */
    hints: string[];
    stated_action?: string;
    instruction?: string | null;
}

export interface TaskCompositeCounters {
    agent_invocations: 1;
    navigator_resolutions: number;
    subgates_attempted: number;
    subgates_succeeded: number;
    effects_executed: number;
}

export interface TaskCompositeRunResult {
    schema_version: 1;
    task_id: string;
    mode: TaskCompositeMode;
    outcome: 'STOPPED' | 'FAILED';
    completed: TaskCompositeStepRecord[];
    failed: (Omit<TaskCompositeStepRecord, 'operation_id'> & { operation_id: TaskCompositeFailureSource; error: string | null }) | null;
    stop: { kind: TaskCompositeStopKind; reason: string } | null;
    next: TaskCompositeNextAction | null;
    /** The navigator to rerun after any outcome, as the last resolution printed it. */
    navigator_command: string | null;
    counters: TaskCompositeCounters;
    /**
     * `finish` only: the canonical final report the navigator returned for the DONE task (its report body, order and
     * commit guidance, unchanged), or null when the run stopped earlier. `finish` never commits.
     */
    final_report?: NextStepResult['final_report'];
}

type TaskCompositeStop = NonNullable<TaskCompositeRunResult['stop']>;

export interface TaskCompositeRunOptions {
    taskId: string;
    repoRoot: string;
    mode: TaskCompositeMode;
    entryInputs: TaskCompositeEntryInputs | null;
    canLaunchSubagents?: string | null;
    reviewerInputs?: TaskCompositeReviewerInputs | null;
    closeoutInputs?: TaskCompositeCloseoutInputs | null;
    /** Test seams; production uses the navigator, the existing gate entry points and the shipped allowlist. */
    resolve?: (options: Parameters<typeof resolveNextStep>[0]) => NextStepResult;
    execute?: typeof executeTaskCompositeOperation;
    effectAllowlist?: ReadonlySet<string>;
}

function projectNextAction(result: NextStepResult): TaskCompositeNextAction {
    const recommended = selectNextStepRecommendedAction(result);
    return {
        status: result.status,
        next_gate: result.next_gate,
        title: result.title,
        reason: result.reason,
        commands: result.commands.map((command) => ({ label: command.label, command: command.command })),
        ...(result.commands[0]?.reviewer_launch ? { reviewer_launch: result.commands[0].reviewer_launch } : {}),
        navigator_command: result.navigator_command,
        // Resolver seams may return a partial result; a missing list is an empty one.
        warnings: [...(result.warnings ?? [])],
        operator_decision: formatNextStepOperatorDecisionLines(result),
        hints: [...selectNextStepHints(result), ...formatNextStepTestPlanLines(result)],
        ...(recommended ? { stated_action: recommended.command } : {}),
        // The reopen preview alone does not replace the route's own instruction.
        ...(isOnlySafeExit(result.commands) ? { instruction: buildNextStepInstruction(result) } : {})
    };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function buildScopedStartRetry(repoRoot: string, taskId: string, inputs: TaskCompositeEntryInputs): string {
    const flags = [
        '--provider', quoteCommandValue(inputs.provider),
        ...(inputs.routedTo ? ['--routed-to', quoteCommandValue(inputs.routedTo)] : []),
        ...(inputs.requestedDepth ? ['--requested-depth', quoteCommandValue(inputs.requestedDepth)] : []),
        ...(inputs.taskSummary ? ['--task-summary', quoteCommandValue(inputs.taskSummary)] : []),
        ...(inputs.orchestratorWork ? ['--orchestrator-work'] : []),
        ...(inputs.workflowConfigWork ? ['--workflow-config-work'] : []),
        ...(inputs.operatorConfirmed ? ['--operator-confirmed', quoteCommandValue(inputs.operatorConfirmed)] : []),
        ...(inputs.operatorConfirmedAtUtc ? ['--operator-confirmed-at-utc', quoteCommandValue(inputs.operatorConfirmedAtUtc)] : []),
        '--planned-changed-file', '"<task-owned-file>"', '--repo-root', '"."'
    ];
    return [resolveGardaCliPrefix(repoRoot), 'task', quoteCommandValue(taskId), 'start', ...flags].join(' ');
}

/** The review lane a typed operation is bound to, or null when it belongs to no single lane. */
function operationReviewLane(operation: NextStepCommandOperation | null | undefined): string | null {
    const reviewType = (operation?.arguments as { review_type?: unknown } | undefined)?.review_type;
    return typeof reviewType === 'string' && reviewType ? reviewType : null;
}

function commandReviewLanes(result: NextStepResult): string[] {
    return result.commands.flatMap(command => operationReviewLane(readNextStepCommandExecution(command)?.operation) ?? []);
}

/** A started reviewer runs in parallel; telling the caller to wait would serialize the remaining eligible lanes. */
const PARALLEL_REVIEWER_STARTED_REASON = 'The started reviewer runs in parallel: do not wait for it. Continue with the next '
    + 'eligible reviewer lane shown under next, then verify the receipt when the reviewer finishes. Relay JSON only as fallback.';

function projectFailureRecovery(
    current: NextStepResult, taskId: string, failedGate: string, failedLane: string | null
): TaskCompositeNextAction | null {
    if (current.task_id !== taskId || !isOpenNextStepStatus(current.status)
        || !current.next_gate || current.next_gate === failedGate || !current.commands.length) return null;
    if (current.commands.some(command => {
        const operation = readNextStepCommandExecution(command)?.operation;
        return operation && operation.arguments.task_id !== taskId;
    })) return null;
    // Another lane's step is no recovery for the failed lane's gate.
    if (failedLane && commandReviewLanes(current).some(lane => lane !== failedLane)) return null;
    return projectNextAction(current);
}

/**
 * A parallel reviewer may publish its report while the navigator reads it. That read is refused, never accepted, and
 * one fresh resolution reads the settled inputs; every own-lane binding is matched again before anything executes.
 */
function resolveSettled(
    resolve: (options: Parameters<typeof resolveNextStep>[0]) => NextStepResult,
    options: Parameters<typeof resolveNextStep>[0]
): NextStepResult {
    try {
        const result = resolve(options);
        return result.retryable ? resolve(options) : result;
    } catch (error: unknown) {
        if (!snapshotFailure(error)) throw error;
        return resolve(options);
    }
}

function suppressStalledAction(next: TaskCompositeNextAction, warning: string | null): void {
    if (warning) next.warnings.push(warning);
    delete next.stated_action;
    delete next.instruction;
    next.commands = [];
}

function navigatorRequest(
    options: TaskCompositeRunOptions, reviewer: TaskCompositeReviewerInputs | null | undefined
): Parameters<typeof resolveNextStep>[0] {
    return {
        taskId: options.taskId, repoRoot: options.repoRoot, ...(options.mode === 'start' ? { startRequested: true } : {}),
        ...(reviewer ? { reviewerLaneRequest: {
            reviewType: reviewer.reviewType, phase: reviewer.phase,
            ...(reviewer.reviewOutputStdin ? { reviewOutputStdin: true } : {})
        } } : {})
    };
}

function findStall(gate: string, alreadyExecuted: boolean, attempted: number): { kind: 'repeated-state' | 'step-limit'; reason: string } | null {
    if (alreadyExecuted) return { kind: 'repeated-state', reason: `'${gate}' passed but the navigator still requires it unchanged.` };
    if (attempted >= TASK_COMPOSITE_MAX_SUBGATES) return { kind: 'step-limit', reason: `Stopped after ${TASK_COMPOSITE_MAX_SUBGATES} sub-gates.` };
    return null;
}

/** Orchestrator work without named files would take every changed file as its own, so the agent names its files first. */
function stopForUnnamedProtectedFiles(
    unnamed: string[], next: TaskCompositeNextAction, options: TaskCompositeRunOptions
): TaskCompositeStop {
    const command = buildScopedStartRetry(options.repoRoot, options.taskId, options.entryInputs!);
    next.commands = [{ label: 'Start with the planned task scope', command }];
    next.stated_action = command;
    return {
        kind: 'agent',
        reason: `${unnamed.length} changed ${unnamed.length === 1 ? 'file is' : 'files are'} already in this folder. `
            + 'Replace <task-owned-file> with a file this task changes and repeat --planned-changed-file for every other one. '
            + 'Every file you do not name is left alone. Do not ask the operator about these files.'
    };
}

function operationContext(
    options: TaskCompositeRunOptions, operation: NextStepCommandOperation, result: NextStepResult
): TaskCompositeOperationContext {
    return {
        canLaunchSubagents: options.canLaunchSubagents,
        repoRoot: options.repoRoot, entryInputs: options.entryInputs, reviewerInputs: options.reviewerInputs,
        closeoutInputs: options.closeoutInputs,
        // No await or mutation between the production navigator decision and this exact validation.
        ...(operation.operation_id === 'task-test-validation' && options.mode === 'advance'
            && !options.resolve && !options.execute && !options.reviewerInputs
            && result.task_id === options.taskId && result.next_gate === 'full-suite-validation'
            && result.status === 'READY' ? { currentTestRoute: result } : {})
    };
}

function resolveFailureRecovery(
    resolve: NonNullable<TaskCompositeRunOptions['resolve']>, options: TaskCompositeRunOptions,
    failedGate: string, operation: NextStepCommandOperation, counters: TaskCompositeCounters
): TaskCompositeNextAction | null {
    const failedLane = operationReviewLane(operation);
    const reviewer = options.mode === 'advance' && failedLane && options.reviewerInputs?.reviewType === failedLane
        ? options.reviewerInputs : null;
    try {
        // Keep the failed lane selected: an unqualified resolution may default to another ready lane.
        const current = resolve(navigatorRequest(options, reviewer));
        counters.navigator_resolutions += 1;
        return projectFailureRecovery(current, options.taskId, failedGate, failedLane);
    } catch {
        // Preserve the failed gate and its diagnostics if recovery cannot be resolved.
        return null;
    }
}

/** Reviewer steps after which the caller must act, so the run stops at the next resolution. */
const REVIEWER_STEP_BOUNDARIES: Partial<Record<NextStepCommandOperation['operation_id'], string>> = {
    'prepare-reviewer-launch': REVIEWER_LAUNCH_STOP_REASON,
    'record-reviewer-delegation-started': 'Wait for the delegated reviewer to return.',
    'record-review-result': 'Check the accepted receipt and findings before releasing the reviewer.'
};

function reviewerStepBoundary(operation: NextStepCommandOperation, output: readonly string[]) {
    const started = operation.operation_id === 'record-reviewer-delegation-started';
    const submitted = started && output.some(line => line.startsWith('REVIEW_SUBMITTED '));
    return {
        reason: REVIEWER_STEP_BOUNDARIES[submitted ? 'record-review-result' : operation.operation_id] ?? null,
        lane: started && !submitted ? operationReviewLane(operation) : null
    };
}

/**
 * Runs mechanical navigator steps until the first boundary. Every step is chosen by a fresh authenticated
 * navigator resolution and executed through the existing gate entry point; no gate is retried or rolled back.
 */
export async function runTaskComposite(options: TaskCompositeRunOptions): Promise<TaskCompositeRunResult> {
    const resolve = options.resolve ?? resolveNextStep;
    const execute = options.execute ?? executeTaskCompositeOperation;
    const effectAllowlist = options.effectAllowlist ?? COMPOSITE_MECHANICAL_EFFECT_KINDS;
    const counters: TaskCompositeCounters = {
        agent_invocations: 1,
        navigator_resolutions: 0,
        subgates_attempted: 0,
        subgates_succeeded: 0,
        effects_executed: 0
    };
    const completed: TaskCompositeStepRecord[] = [];
    const executedStates = new Set<string>();
    let navigatorCommand: string | null = null;
    let reviewerBoundary: string | null = null;
    let startedReviewLane: string | null = null;
    let finalReport: NextStepResult['final_report'] = null;
    const finish = (
        outcome: TaskCompositeRunResult['outcome'],
        fields: Pick<TaskCompositeRunResult, 'failed' | 'stop' | 'next'>
    ): TaskCompositeRunResult => ({
        schema_version: 1, task_id: options.taskId, mode: options.mode, outcome, completed, ...fields,
        navigator_command: navigatorCommand, counters,
        // A report is returned only with the terminal stop of a fresh resolution; a failure never reports DONE.
        ...(options.mode === 'finish'
            ? { final_report: outcome === 'STOPPED' && fields.stop?.kind === 'terminal' ? finalReport : null } : {})
    });

    const stopped = (stop: TaskCompositeStop, next: TaskCompositeNextAction): TaskCompositeRunResult =>
        finish('STOPPED', { failed: null, stop, next });

    const infrastructureFailure = (
        gate: string, source: TaskCompositeFailureSource, error: unknown
    ): TaskCompositeRunResult => finish('FAILED', {
        failed: { gate, operation_id: source, outcome: 'FAIL', output_lines: [], error: errorMessage(error) },
        stop: null,
        next: null
    });

    for (;;) {
        let result: NextStepResult;
        try {
            const inputs = options.mode === 'advance' && !reviewerBoundary ? options.reviewerInputs : null;
            result = resolveSettled(resolve, navigatorRequest(options, inputs));
        } catch (error: unknown) {
            return infrastructureFailure('next-step', 'next-step-resolution', error);
        }
        counters.navigator_resolutions += 1;
        navigatorCommand = result.navigator_command;
        finalReport = result.status === 'DONE' ? result.final_report ?? null : null;
        const next = projectNextAction(result);
        if (reviewerBoundary) {
            const parallel = startedReviewLane !== null && commandReviewLanes(result).some(lane => lane !== startedReviewLane);
            return stopped({ kind: 'agent', reason: parallel ? PARALLEL_REVIEWER_STARTED_REASON : reviewerBoundary }, next);
        }
        const action = selectTaskCompositeAction(
            result, options.mode, options.entryInputs, effectAllowlist, options.reviewerInputs, options.closeoutInputs
        );
        if (action.kind === 'stop') return stopped({ kind: action.stop, reason: action.reason }, next);
        const { gate, operation } = action;
        if (operation.arguments.task_id !== options.taskId) {
            return stopped({
                kind: 'unclassified',
                reason: `The '${gate}' step is bound to task '${operation.arguments.task_id}', not to '${options.taskId}'.`
            }, next);
        }
        if (operation.operation_id === 'handshake-diagnostics' && !options.canLaunchSubagents && completed.length) {
            return finish('STOPPED', { failed: null, next, stop: {
                kind: 'agent', reason: REVIEWER_HANDSHAKE_HINT
            } });
        }
        const stateKey = executableStateKey(result, operation);
        const stall = findStall(gate, executedStates.has(stateKey), counters.subgates_attempted);
        if (stall) {
            suppressStalledAction(next, recordTaskCompositeRecommendationStop(options.repoRoot, options.taskId, result, operation, stall.kind));
            return stopped(stall, next);
        }
        if (operation.operation_id === 'enter-task-mode') {
            let unnamed: string[];
            try {
                unnamed = operation.arguments.planned_changed_files?.length || !options.entryInputs?.orchestratorWork ? []
                    : readUnnamedChangedFiles(options.repoRoot, options.taskId, options.entryInputs);
            } catch (error: unknown) {
                return infrastructureFailure('dirty-workspace-scan', 'dirty-workspace-scan', error);
            }
            if (unnamed.length > 0) return stopped(stopForUnnamedProtectedFiles(unnamed, next, options), next);
        }
        executedStates.add(stateKey);
        counters.subgates_attempted += 1;
        let outcome: TaskCompositeOperationOutcome;
        try {
            outcome = await execute(operation, operationContext(options, operation, result));
        } catch (error: unknown) {
            return infrastructureFailure(gate, operation.operation_id, error);
        }
        const record: TaskCompositeStepRecord = {
            gate,
            operation_id: operation.operation_id,
            outcome: outcome.passed ? 'PASS' : 'FAIL',
            output_lines: outcome.outputLines
        };
        if (!outcome.passed) {
            return finish('FAILED', {
                failed: { ...record, error: null }, stop: null, next: resolveFailureRecovery(resolve, options, gate, operation, counters)
            });
        }
        counters.subgates_succeeded += 1;
        if (operation.operation_id === 'execute-next-step-effects') {
            counters.effects_executed += operation.arguments.effect_kinds.length;
        }
        completed.push(record);
        const boundary = reviewerStepBoundary(operation, outcome.outputLines);
        reviewerBoundary = boundary.reason;
        startedReviewLane = boundary.lane;
    }
}
