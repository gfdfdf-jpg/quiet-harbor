import type { NextStepResult } from './next-step';
import {
    readNextStepCommandExecution,
    type NextStepCommandBoundaryKind, type NextStepCommandOperation, type NextStepEnterTaskModeArguments,
    type NextStepReviewerBookkeepingOperation
} from './next-step-command-execution';
import {
    isNextStepOperatorDecision, isNextStepSafeExitCommand, isOpenNextStepStatus, needsOperatorApproval
} from './next-step-progress-invariant';

export type TaskCompositeMode = 'start' | 'advance' | 'finish';

/**
 * Explicit agent inputs for task-mode entry; the runner never derives, defaults or widens them. Only the planned files the
 * navigator itself states beside unfinished tasks stand in for an empty list.
 */
export interface TaskCompositeEntryInputs {
    provider: string;
    routedTo: string | null;
    requestedDepth: string | null;
    taskSummary: string | null;
    plannedChangedFiles: string[];
    orchestratorWork: boolean;
    workflowConfigWork: boolean;
    operatorConfirmed: string | null;
    operatorConfirmedAtUtc: string | null;
}

export interface TaskCompositeReviewerInputs {
    phase: 'started' | 'returned';
    reviewType: string;
    reviewerIdentity: string;
    providerInvocationId: string | null;
    controllerInvocationId: string | null;
    attestationSource: string;
    launchInputMode: 'copy_paste_prompt' | 'launch_artifact_path';
    launchInputSha256: string;
    launchInputArtifactPath: string | null;
    reviewOutputPath: string | null;
    reviewOutputStdin?: boolean;
    forkContext: boolean;
    /** Optional operator-declared reviewer provider/model, recorded at delegation start only. */
    reviewerProvider?: string | null;
    reviewerModel?: string | null;
}

/** Explicit agent statements `finish` forwards unchanged to the gate that validates them. */
export interface TaskCompositeCloseoutInputs {
    /** The per-lane review authorship attestation JSON, as the required-reviews-check flag of the same name takes it. */
    reviewAuthorshipAttestationJson: string | null;
}

export type TaskCompositeStopKind =
    | Exclude<NextStepCommandBoundaryKind, 'mechanical'>
    | 'unclassified'
    | 'repeated-state'
    | 'step-limit';

export type TaskCompositeAction =
    | { kind: 'execute'; gate: string; operation: NextStepCommandOperation }
    | { kind: 'stop'; stop: TaskCompositeStopKind; reason: string };

/**
 * Effect kinds a composite may execute through the expected-hash executor; every effect of a plan must be listed.
 * After classification the navigator materializes the quality-checklist question reference and the editable answers
 * scaffold: gate-owned files that answer nothing, change no status or scope and leave every answer to the agent.
 * Restoring a lost task-mode entry only puts back the exact bytes its signed event names, so it decides nothing.
 * A parent has no own work, so its status follows its children and decides nothing: a TODO row with linked children
 * is marked DECOMPOSED (and DONE in the same publication when every child is already DONE), and a DECOMPOSED chain
 * whose children are all DONE is marked DONE (write-time revalidation and parent acceptance still apply). Other kinds
 * that change lifecycle status, suspend work or record a decision stay visible stops until a later sub-task classifies
 * them together with their stand scenarios.
 */
export const COMPOSITE_MECHANICAL_EFFECT_KINDS: ReadonlySet<string> = new Set<string>([
    'materialize-quality-checklist-question-reference',
    'materialize-quality-checklist-answers',
    'restore-task-mode-copy',
    'transition-linked-parent-to-decomposed',
    'complete-decomposed-parents'
]);

const SPLIT_STATUSES: ReadonlySet<NextStepResult['status']> = new Set(['DECOMPOSED', 'SPLIT_REQUIRED']);

/**
 * Operations this runner can execute directly; any other id, including one added to the navigator later, stops.
 * Startup: handshake, shell smoke, classification. Validation (each only after the agent's inputs are recorded and
 * current): POST_PREFLIGHT rebinding, recording complete quality answers, compile, the first run of the selected
 * task tests, a fresh run of an already bound project check whose old evidence went stale, and the reviewer's scoped
 * diff and review context. Reviewer launch recovery is eligible separately when the navigator supplies a pinned transition.
 */
const DIRECTLY_EXECUTABLE_MECHANICAL_OPERATIONS: ReadonlySet<string> = new Set<NextStepCommandOperation['operation_id']>([
    'handshake-diagnostics', 'shell-smoke-preflight', 'classify-change',
    'bind-rule-pack-to-preflight', 'quality-checklist', 'compile-gate', 'task-test-validation', 'build-scoped-diff', 'build-review-context',
    'record-review-routing', 'prepare-reviewer-launch', 'run-intermediate-command',
    'required-reviews-check', 'project-memory-impact', 'completion-gate', 'task-audit-summary', 'materialize-review-follow-up-tasks'
]);

/** Closeout operations run only in `finish`; `start` and `advance` stop before them. */
const CLOSEOUT_OPERATIONS: ReadonlySet<string> = new Set<NextStepCommandOperation['operation_id']>([
    'required-reviews-check', 'project-memory-impact', 'completion-gate', 'task-audit-summary'
]);

/**
 * What `finish` may run: closeout operations, the closeout task test step and Garda-instructed follow-up rows (which
 * the rules say to create without asking). Every earlier lifecycle step, including a refresh that a docs or memory
 * edit made necessary, stops `finish`.
 */
const FINISH_OPERATIONS: ReadonlySet<string> = new Set<string>([
    ...CLOSEOUT_OPERATIONS, 'task-test-validation', 'materialize-review-follow-up-tasks'
]);

/** A step `finish` owns: a closeout operation or the task test step the closeout route marked as its own. */
function isCloseoutOperation(operation: NextStepCommandOperation): boolean {
    return CLOSEOUT_OPERATIONS.has(operation.operation_id)
        || (operation.operation_id === 'task-test-validation' && operation.arguments.closeout === true);
}

/** The stop for an attestation only the agent can state, naming the exact flag `finish` accepts in one call. */
export function buildAttestationStopReason(template: string | null): string {
    return 'Garda\'s delegated-review evidence does not prove every required lane, so the review authorship attestation '
        + 'is your statement: rerun task <id> finish --review-authorship-attestation-json '
        + `'${template ?? '{"<review-type>":false}'}' with a lane set to true only when you observed its real delegated `
        + 'review and receipt. The required-reviews check validates it unchanged.';
}

/**
 * Selecting task tests is an agent decision. Task-test-validation reuses a passing intermediate run of the
 * same selected command after the latest compile.
 */
export const TASK_TEST_SELECTION_STOP_REASON = 'Select the task tests first (the printed selection command, with the '
    + 'task-only test command and reason), then rerun advance. While fixing, run only narrow tests. '
    + 'Run the full selected set once at the task-test step. If the same selected command already passed through '
    + 'gate run-intermediate-command after the latest compile, task-test-validation reuses that run only when it also '
    + 'started after this selection was recorded; a run started before the selection runs again at the task-test step, '
    + 'so record the selection before a full selected run.';

/** Closeout judgments: the agent runs the printed command with its own decision through the existing gate. */
const AGENT_JUDGMENT_STOP_REASONS: Readonly<Record<string, string>> = Object.freeze({
    'task-test-selection': TASK_TEST_SELECTION_STOP_REASON,
    'doc-impact-gate': 'Documentation impact is your decision: check the printed doc-impact-gate decision against '
        + 'the change, adjust it if needed, run it, then rerun finish.',
    'project-memory-impact': 'Project-memory impact is your decision: update or skip the affected memory files, run '
        + 'the printed project-memory-impact command accordingly, then rerun finish.'
});

/** A prepared launch waits for the agent: only the agent's own client can start the reviewer. */
export const REVIEWER_LAUNCH_STOP_REASON = 'Use the exact prepared launch input to launch one fresh delegated reviewer.';

function stop(stopKind: TaskCompositeStopKind, reason: string): TaskCompositeAction {
    return { kind: 'stop', stop: stopKind, reason };
}

/** Executable steps that also have an agent-run form: a rerun after a failure, a repair or the agent's own check. */
const AGENT_RERUN_GATES: ReadonlySet<string> = new Set(['compile-gate', 'quality-checklist', 'run-intermediate-command']);

/**
 * The stop for a command without a descriptor. It only explains who acts: nothing here makes a command executable, and an
 * untyped step the navigator should have typed stays `unclassified`.
 */
function stopUntypedCommand(result: NextStepResult, command: NextStepResult['commands'][number]): TaskCompositeAction {
    const gate = result.next_gate;
    if (needsOperatorApproval(command)
        || isNextStepOperatorDecision({ nextGate: result.next_gate, reason: result.reason, decision: result.route_decision ?? null })) {
        return stop('operator', `The '${gate || 'unknown'}' step needs the operator: run its command only after their explicit approval.`);
    }
    if (/<[^<>]+>/u.test(command.command)) {
        return stop('agent', `The '${gate || 'unknown'}' step needs your input: replace every <placeholder> in the printed command, `
            + 'run it, then rerun this command.');
    }
    if (!gate || (DIRECTLY_EXECUTABLE_MECHANICAL_OPERATIONS.has(gate) && !AGENT_RERUN_GATES.has(gate))) {
        return stop('unclassified', `The '${gate || 'unknown'}' step has no typed execution descriptor.`);
    }
    return stop('agent', `The '${gate}' step is a recovery or agent step that this command never runs: do what the reason below asks, `
        + 'run the printed command yourself, then rerun this command.');
}

function selectReviewerBookkeeping(result: NextStepResult, inputs: TaskCompositeReviewerInputs): TaskCompositeAction {
    for (const command of result.commands) {
        const execution = readNextStepCommandExecution(command);
        if (!execution?.operation || (execution.boundary !== 'agent' && execution.boundary !== 'mechanical')) continue;
        const operation = execution.operation as NextStepReviewerBookkeepingOperation;
        const gate = operation.operation_id;
        const matchesPhase = inputs.phase === 'started'
            ? gate === 'record-reviewer-delegation-started'
            : gate === 'complete-reviewer-launch' || gate === 'record-review-invocation' || gate === 'record-review-result';
        if (!matchesPhase || gate !== result.next_gate) continue;
        const args = operation.arguments;
        if (execution.boundary === 'mechanical' && !args.recover_publication_sha256) continue;
        if (args.task_id === result.task_id && args.review_type === inputs.reviewType
            && args.launch_input_mode === inputs.launchInputMode && args.launch_input_sha256 === inputs.launchInputSha256
            && ((inputs.phase === 'started' && !args.recover_publication_sha256) || (args.reviewer_identity === inputs.reviewerIdentity
                && args.provider_invocation_id === inputs.providerInvocationId
                && args.controller_invocation_id === inputs.controllerInvocationId))) {
            return { kind: 'execute', gate, operation };
        }
    }
    return stop('agent', 'No current navigator action matches the supplied reviewer phase, lane and launch input.');
}

const NAME_TASK_FILES = 'Other tasks are unfinished in this worktree: rerun start with --planned-changed-file for every file '
    + 'this task will change. Separate files need no operator confirmation.';

/** Beside unfinished tasks an entry declares its files; neither the navigator nor the caller named any. */
function missesPlannedFiles(
    operation: { arguments: NextStepEnterTaskModeArguments }, inputs: { plannedChangedFiles: readonly string[] }
): boolean {
    return operation.arguments.planned_changed_files?.length === 0 && inputs.plannedChangedFiles.length === 0;
}

/**
 * Decides from the navigator's typed descriptor alone whether the next step is executable. A gate name, status,
 * label or command text never authorizes execution.
 */
export function selectTaskCompositeAction(
    result: NextStepResult,
    mode: TaskCompositeMode,
    entryInputs: TaskCompositeEntryInputs | null,
    effectAllowlist: ReadonlySet<string> = COMPOSITE_MECHANICAL_EFFECT_KINDS,
    reviewerInputs: TaskCompositeReviewerInputs | null = null,
    closeoutInputs: TaskCompositeCloseoutInputs | null = null
): TaskCompositeAction {
    if (result.status === 'DONE') {
        return stop('terminal', 'The task is DONE.');
    }
    if (SPLIT_STATUSES.has(result.status)) {
        return stop('agent', `The task is ${result.status}; follow the navigator's decomposition instruction.`);
    }
    // Both open statuses carry work left; the typed descriptor below decides the mode.
    if (!isOpenNextStepStatus(result.status)) {
        return stop('unclassified', `Navigator status ${result.status} has no executable step.`);
    }
    if (mode === 'advance' && reviewerInputs) return selectReviewerBookkeeping(result, reviewerInputs);
    // The safe-exit preview is the operator's read-only fallback, never an alternative the agent chooses: it stays
    // in the printed commands, and the step is classified from the navigator's own commands alone.
    const commands = result.commands.filter((command) => !isNextStepSafeExitCommand(command));
    if (commands.length < result.commands.length && (commands.length === 0
        || isNextStepOperatorDecision({ nextGate: result.next_gate, reason: result.reason, decision: result.route_decision ?? null }))) {
        return stop('operator', `The '${result.next_gate || 'unknown'}' step is an operator decision: no agent command can `
            + 'progress it; the listed reopen preview is read-only.');
    }
    if (result.route_decision === 'agent') {
        return stop('agent', `The '${result.next_gate || 'unknown'}' step is your own work: do what the title and the reason below say. `
            + 'The printed command is only the alternative they describe.');
    }
    if (commands.length > 1 && result.status === 'WAITING_FOR_OPERATOR') {
        return stop('operator', `The '${result.next_gate || 'unknown'}' step offers ${commands.length} commands: ask the operator `
            + 'which one applies and run only that one.');
    }
    if (commands[0]?.reviewer_launch) return stop('agent', REVIEWER_LAUNCH_STOP_REASON);
    if (commands.length !== 1) {
        return commands.length === 0
            ? stop('agent', 'The navigator offers no command; follow its instruction.')
            : stop('agent', `The navigator offers ${commands.length} commands; choosing between them is an agent decision.`);
    }
    const execution = readNextStepCommandExecution(commands[0]);
    if (!execution) return stopUntypedCommand(result, commands[0]);
    const operation = execution.operation;
    if (!operation) {
        const judgment = execution.boundary === 'agent' ? AGENT_JUDGMENT_STOP_REASONS[result.next_gate || ''] : undefined;
        if (judgment) return stop('agent', judgment);
        return execution.boundary === 'mechanical'
            ? stop('unclassified', 'The mechanical descriptor carries no operation.')
            : stop(execution.boundary, `The '${result.next_gate || 'unknown'}' step is an ${execution.boundary} boundary.`);
    }
    if (mode === 'finish' && execution.boundary === 'mechanical' && !FINISH_OPERATIONS.has(operation.operation_id)) {
        return stop('agent', `'${operation.operation_id}' is not a closeout step: run task <id> advance, then finish.`);
    }
    if (mode !== 'finish' && isCloseoutOperation(operation)) {
        return stop('agent', `'${operation.operation_id}' is a closeout step: run task <id> finish.`);
    }
    if (operation.operation_id === 'required-reviews-check' && execution.boundary === 'agent') {
        // Only an explicit attestation from the agent runs this step; Garda never supplies or defaults one.
        return mode === 'finish' && closeoutInputs?.reviewAuthorshipAttestationJson
            ? { kind: 'execute', gate: operation.operation_id, operation }
            : stop('agent', buildAttestationStopReason(operation.arguments.review_authorship_attestation_template));
    }
    if (operation.operation_id === 'enter-task-mode') {
        if (execution.boundary === 'operator' && mode === 'start' && entryInputs?.orchestratorWork
            && entryInputs.operatorConfirmed?.toLowerCase() === 'yes' && entryInputs.operatorConfirmedAtUtc) {
            // The entry gate validates freshness, scope and protected authority before it writes evidence.
            return { kind: 'execute', gate: operation.operation_id, operation };
        }
        if (execution.boundary !== 'agent') {
            // Entry consumes agent-supplied inputs; any other declared boundary is not an entry this runner may take.
            return stop(execution.boundary === 'mechanical' ? 'unclassified' : execution.boundary,
                `The 'enter-task-mode' step is declared ${execution.boundary}, not an agent-input entry.`);
        }
        if (mode === 'start' && entryInputs && missesPlannedFiles(operation, entryInputs)) return stop('agent', NAME_TASK_FILES);
        return mode === 'start' && entryInputs
            ? { kind: 'execute', gate: 'enter-task-mode', operation }
            : stop('agent', 'Task-mode entry needs explicit provider and scope inputs: use task <id> start.');
    }
    if (execution.boundary !== 'mechanical') {
        return stop(execution.boundary, `The '${operation.operation_id}' step is an ${execution.boundary} boundary.`);
    }
    if ((operation.operation_id === 'record-reviewer-delegation-started' || operation.operation_id === 'complete-reviewer-launch')
        && mode === 'advance' && operation.arguments.recover_publication_sha256) {
        return { kind: 'execute', gate: operation.operation_id, operation };
    }
    if (operation.operation_id === 'execute-next-step-effects') {
        const unlisted = operation.arguments.effect_kinds.filter((effectKind) => !effectAllowlist.has(effectKind));
        return unlisted.length === 0 && operation.arguments.effect_kinds.length > 0
            ? { kind: 'execute', gate: 'next-step-effect', operation }
            : stop('unclassified', `Effect kinds not classified as mechanical: ${unlisted.join(', ') || '(none)'}.`);
    }
    return DIRECTLY_EXECUTABLE_MECHANICAL_OPERATIONS.has(operation.operation_id)
        ? { kind: 'execute', gate: operation.operation_id, operation }
        : stop('unclassified', `Operation '${String(operation.operation_id)}' is not executable by the composite runner.`);
}

