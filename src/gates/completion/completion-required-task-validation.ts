import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { splitValidationConjunction } from '../../core/validation-command-contract';
import { requiredInputDigest } from '../diagnostics/required-validation-inputs';
import type { TaskAuditEvent } from '../task-audit/task-audit-summary-lifecycle';
import { readRequiredTaskPlanValidationCommands } from '../diagnostics/task-plan-diagnostics';
import { readInterruptedFullSuiteValidationRunMarker } from '../full-suite/full-suite-validation-run-marker';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { readBoundIntermediateCommandEvidence, readTaskOwnedIntermediateExecutionEvidence } from '../review/focused-intermediate-evidence';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import type { TimelineEventEntry } from './completion-evidence';

export const FULL_SUITE_TERMINAL_EVENT = /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u;

export interface TaskTestAttemptReference {
    command: string;
    artifactSha256: string;
    selectedAt: string | null;
}

export function taskTestAttemptReference(command: string, artifactSha256: string, artifact: unknown): TaskTestAttemptReference {
    const data = isPlainRecord(artifact) ? artifact : null;
    const plan = data?.task_test_validation_plan;
    const binding = isPlainRecord(plan) ? plan.binding : null;
    return { command, artifactSha256,
        selectedAt: isPlainRecord(binding) && typeof binding.selected_at === 'string' ? binding.selected_at : null };
}

const compilePassed = (event: TimelineEventEntry) => event.event_type === 'COMPILE_GATE_PASSED'
    && event.outcome === 'PASS' && event.details?.status === 'PASSED' && event.details.exit_code === 0;
const compileFailedIndexes = (event: TimelineEventEntry): Set<number> => {
    const invocations = event.details?.invocation_executions;
    return new Set(event.event_type === 'COMPILE_GATE_FAILED' && event.outcome === 'FAIL' && Array.isArray(invocations)
        ? invocations.flatMap(invocation => isPlainRecord(invocation)
            && typeof invocation.command_index === 'number' && Number.isSafeInteger(invocation.command_index)
            && (invocation.timed_out === true || invocation.cancelled === true || Boolean(invocation.execution_error)
                || (typeof invocation.exit_code === 'number' && invocation.exit_code !== 0))
            ? [invocation.command_index - 1] : []) : []);
};
const sequenceOf = (event: TimelineEventEntry | undefined) => Number(event?.integrity?.task_sequence ?? 0);

export interface RequiredTaskValidationInput {
    repoRoot: string;
    taskId: string;
    taskPlan: TaskModeArtifact['plan'];
    reviewsRoot: string;
    eventsRoot: string;
    preflightPath: string;
    preflightSha256: string | null;
    taskTestAttempt: (TaskTestAttemptReference & { passed: boolean }) | null;
}

/** The approved plan is readable, but its commands still need a current run. Plan failures never use this type. */
export class RequiredTaskValidationUnavailableError extends Error {
    constructor(readonly violations: readonly string[]) {
        super(`${violations.join(' ')} Run next-step before preparing a review.`);
    }
}

/** A command of the approved plan without a current successful execution, with its place in the plan. */
export interface MissingTaskValidation {
    position: number;
    command: string;
    /** What to run next: the command itself, or the first unproven part of `a && b`, which no single run accepts. */
    nextRun: string;
}

/** Compare current native execution proof, never execute a command taken from an attached plan. An unreadable plan throws. */
export function readMissingRequiredTaskValidations(input: RequiredTaskValidationInput): MissingTaskValidation[] {
    return missingRequiredTaskValidations(input, readRequiredTaskValidationCommands(input));
}

export function describeMissingTaskValidation({ position, command }: MissingTaskValidation): string {
    return `Required task validation #${position} has no current successful execution: ${JSON.stringify(
        command.length > 200 ? command.slice(0, 197) + '...' : command)}.`;
}

export function requiredTaskValidationViolations(input: RequiredTaskValidationInput): string[] {
    try {
        return readMissingRequiredTaskValidations(input).map(describeMissingTaskValidation);
    } catch (error) {
        return [error instanceof Error ? error.message : 'Approved JSON task plan cannot be read.'];
    }
}

/** Refuse review preparation; only a missing run is typed, so a caller can defer it without hiding a damaged plan. */
export function assertRequiredTaskValidation(input: RequiredTaskValidationInput): void {
    let required: string[];
    try {
        required = readRequiredTaskValidationCommands(input);
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Approved JSON task plan cannot be read.';
        throw new Error(`${message} Run next-step before preparing a review.`);
    }
    const missing = missingRequiredTaskValidations(input, required);
    if (missing.length > 0) throw new RequiredTaskValidationUnavailableError(missing.map(describeMissingTaskValidation));
}

function readRequiredTaskValidationCommands(input: RequiredTaskValidationInput): string[] {
    return readRequiredTaskPlanValidationCommands(input.repoRoot, input.taskId, {
        plan: input.taskPlan, markdown_working_plan: null
    });
}

/** What the journal proves about each tracked command, as task journal sequences, never wall-clock readings. */
interface CommandResults {
    tracked: ReadonlySet<string>;
    /** The newest proven launch lower bound. */
    passed: Map<string, number>;
    /** The newest unsuccessful terminal upper bound. */
    unsuccessful: Map<string, number>;
}

function retain(results: CommandResults, outcome: 'passed' | 'unsuccessful', command: unknown, sequence: number): void {
    if (typeof command !== 'string' || !results.tracked.has(command.trim())) return;
    const key = command.trim();
    results[outcome].set(key, Math.max(sequence, results[outcome].get(key) ?? 0));
}

type CurrentJournal = ReturnType<typeof readCurrentJournal>;

function readCurrentJournal({ repoRoot, taskId, preflightPath, preflightSha256 }: RequiredTaskValidationInput) {
    const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
    if (snapshot.preflight_sha256 !== preflightSha256
        || path.resolve(repoRoot, preflightPath) !== path.resolve(snapshot.preflight_path))
        throw new Error('Current native preflight differs.');
    const events = snapshot.events as unknown as TimelineEventEntry[];
    return { snapshot, events,
        currentGates: events.filter(event => event.actor === 'gate' && sequenceOf(event) > snapshot.preflight_sequence) };
}

/** Retains the finished compile runs of this scope and names the commands of those without exactly one matching terminal. */
function retainCompileResults(
    repoRoot: string, { snapshot, currentGates }: CurrentJournal, results: CommandResults
): { pendingCommands: Set<string>; openLegacyCompiles: number } {
    const attempts = new Map<number, { start: TimelineEventEntry; commands: unknown[]; result?: TimelineEventEntry | null }>();
    let openLegacyCompiles = 0;
    for (const event of currentGates) {
        const details = event.details;
        const matchesPreflight = details?.preflight_hash_sha256 === snapshot.preflight_sha256
            && details.scope_content_sha256 === snapshot.scope_content_sha256;
        if (event.event_type === 'IMPLEMENTATION_STARTED' && event.outcome === 'INFO'
            && typeof details?.preflight_path === 'string'
            && path.resolve(repoRoot, details.preflight_path) === path.resolve(snapshot.preflight_path)) {
            if (matchesPreflight && Array.isArray(details.compile_commands))
                attempts.set(sequenceOf(event), { start: event, commands: details.compile_commands });
            else if (details.compile_commands === undefined) openLegacyCompiles++;
            continue;
        }
        if (!matchesPreflight || !Array.isArray(details.compile_commands)
            || (event.event_type !== 'COMPILE_GATE_PASSED' && event.event_type !== 'COMPILE_GATE_FAILED')) continue;
        const commands: unknown[] = details.compile_commands;
        const startSequence = details.compile_start_task_sequence;
        const attempt = typeof startSequence === 'number' ? attempts.get(startSequence) : undefined;
        if (attempt && attempt.commands.length === commands.length
            && attempt.commands.every((command, index) => command === commands[index])) {
            attempt.result = attempt.result === undefined ? event : null;
        } else if (startSequence === undefined) {
            // Legacy terminals cannot prove a particular launch. A terminal with real
            // execution can settle one outstanding attempt and retain its exact negatives.
            const invocations = details.invocation_executions;
            const completedExecution = Array.isArray(invocations) && invocations.length > 0;
            if (openLegacyCompiles > 0 && (compilePassed(event) || completedExecution)) openLegacyCompiles--;
            for (const index of compileFailedIndexes(event)) retain(results, 'unsuccessful', commands[index], sequenceOf(event));
        }
    }
    const pendingCommands = new Set<string>();
    for (const { start, commands, result } of attempts.values()) {
        const failures = result ? compileFailedIndexes(result) : null;
        commands.forEach((command, index) => {
            if (!result) {
                if (typeof command === 'string') pendingCommands.add(command.trim());
            } else if (compilePassed(result)) retain(results, 'passed', command, sequenceOf(start));
            else if (failures?.has(index)) retain(results, 'unsuccessful', command, sequenceOf(result));
        });
    }
    return { pendingCommands, openLegacyCompiles };
}

/** Retains the latest task test only when it is the passed attempt that the caller authenticated. */
function retainTaskTestResult(
    { taskId, taskTestAttempt }: RequiredTaskValidationInput, { snapshot, events, currentGates }: CurrentJournal, results: CommandResults
): void {
    const taskTest = currentGates.slice().reverse().find(event => FULL_SUITE_TERMINAL_EVENT.test(event.event_type));
    if (!taskTestAttempt?.passed || taskTest?.event_type !== 'FULL_SUITE_VALIDATION_PASSED'
        || taskTest.details?.command !== taskTestAttempt.command
        || taskTest.details.artifact_sha256 !== taskTestAttempt.artifactSha256) return;
    const selection = taskTestAttempt.selectedAt ? events.slice().reverse().find(event => {
        if (event.event_type !== 'TASK_TEST_SELECTION_RECORDED' || event.actor !== 'task-selection-command' || event.outcome !== 'PASS'
            || sequenceOf(event) <= 0 || sequenceOf(event) >= sequenceOf(taskTest)) return false;
        const authority = event.details?.task_test_selection_authority;
        return isPlainRecord(authority) && authority.task_id === taskId
            && authority.preflight_sha256 === snapshot.preflight_sha256
            && authority.decision_utc === taskTestAttempt.selectedAt && authority.command === taskTestAttempt.command;
    }) : undefined;
    // The bound selection is a lower bound, not a launch time. If it predates
    // competing evidence, this success cannot settle the ordering dispute.
    retain(results, 'passed', taskTestAttempt.command, sequenceOf(selection));
}

function retainIntermediateResults(
    { repoRoot, taskId, reviewsRoot, eventsRoot }: RequiredTaskValidationInput, { snapshot, currentGates }: CurrentJournal, results: CommandResults
): void {
    // Use native launch observations for freshness and terminal sequences only to verify proof.
    const starts = new Map<string, TimelineEventEntry>();
    const latest = new Map<string, { start: TimelineEventEntry; event: TimelineEventEntry }>();
    for (const event of currentGates) {
        const key = typeof event.details?.command === 'string' ? event.details.command.trim() : '';
        if (!results.tracked.has(key)) continue;
        if (event.event_type === 'FULL_SUITE_VALIDATION_WARNED' || event.event_type === 'FULL_SUITE_VALIDATION_FAILED') {
            if (event.details?.command_executed !== false) retain(results, 'unsuccessful', key, sequenceOf(event));
            continue;
        }
        if (!['INTERMEDIATE_COMMAND_STARTED', 'INTERMEDIATE_COMMAND_RUN'].includes(event.event_type)) continue;
        const id = typeof event.details?.execution_id === 'string' ? event.details.execution_id : '';
        if (id && event.event_type === 'INTERMEDIATE_COMMAND_STARTED') starts.set(id, event);
        const start = starts.get(id) ?? event;
        if (sequenceOf(start) >= sequenceOf(latest.get(key)?.start)) latest.set(key, { start, event });
    }
    const eventTaskSequences = new Set([...latest.values()]
        .filter(attempt => attempt.event.event_type === 'INTERMEDIATE_COMMAND_RUN')
        .map(attempt => sequenceOf(attempt.event)));
    const confirmed = new Set(eventTaskSequences.size ? readTaskOwnedIntermediateExecutionEvidence({
        repoRoot, taskId, reviewsRoot, eventsRoot,
        expectedPreflightPath: snapshot.preflight_path, expectedPreflightSha256: snapshot.preflight_sha256,
        expectedScopeContentSha256: snapshot.scope_content_sha256, eventTaskSequences, maxEntries: eventTaskSequences.size
    }).entries.map(entry => entry.event_task_sequence) : []);
    for (const [command, attempt] of latest) {
        const launch = attempt.start.event_type === 'INTERMEDIATE_COMMAND_STARTED' ? attempt.start : undefined;
        const digest = launch?.details?.validation_inputs_sha256;
        const success = confirmed.has(sequenceOf(attempt.event)) && (digest === undefined
            || (digest === attempt.event.details?.validation_inputs_sha256 && digest === requiredInputDigest(repoRoot, taskId, command)));
        if (success) retain(results, 'passed', command, sequenceOf(launch));
        else retain(results, 'unsuccessful', command, sequenceOf(attempt.event));
    }
}

/** An overlapping launch or result for the same command precludes carrying the older proof. */
export function latestDeclaredAttempts(events: TimelineEventEntry[], tracked: ReadonlySet<string>) {
    const attempts = new Map<string, { start: TimelineEventEntry; result?: TimelineEventEntry }>();
    for (const event of events) {
        const details = event.details;
        if (event.event_type === 'TASK_RESET' || event.event_type === 'TASK_DISCARDED'
            || (event.event_type === 'TASK_MODE_ENTERED' && !details?.scope_upgrade_from_sha256)) attempts.clear();
        if (event.actor !== 'gate' || !details) continue;
        if (Array.isArray(details.compile_commands)) for (const command of details.compile_commands) attempts.delete(String(command).trim());
        const key = typeof details.command === 'string' ? details.command.trim() : '';
        if (!key || !tracked.has(key)) continue;
        const attempt = attempts.get(key);
        if (event.event_type === 'INTERMEDIATE_COMMAND_STARTED' && details.validation_inputs_sha256) {
            attempts.set(key, { start: event });
        } else if (event.event_type === 'INTERMEDIATE_COMMAND_RUN' && attempt && !attempt.result
            && details.execution_id && details.execution_id === attempt.start.details?.execution_id) {
            attempt.result = event;
        } else attempts.delete(key);
    }
    return attempts;
}

/** Recheck the approved inputs and the original signed native run, never just a matching command string. */
function retainDeclaredResults(input: RequiredTaskValidationInput, journal: CurrentJournal, results: CommandResults,
    parts: ReadonlyMap<string, readonly string[]>): void {
    const { snapshot, events } = journal;
    if (!events.some(event => event.details?.validation_inputs_sha256)) return;
    const eligible = new Set([...results.tracked].filter(command => !results.passed.has(command)));
    for (const [command, commands] of parts) {
        if (commands.length <= 1) continue;
        // Do not compose old parts across a failure of a conjunction or a new attempt.
        if (events.some(event => event.details?.command === command || (Array.isArray(event.details?.compile_commands)
            && event.details.compile_commands.includes(command)))) {
            for (const part of commands) eligible.delete(part);
        }
    }
    for (const [key, { start, result }] of latestDeclaredAttempts(events, eligible)) {
        if (!result || result.details?.command_source !== 'validation' || sequenceOf(result) >= snapshot.preflight_sequence) continue;
        const digest = requiredInputDigest(input.repoRoot, input.taskId, key);
        if (!digest || digest !== result.details.validation_inputs_sha256) continue;
        const { entry } = readBoundIntermediateCommandEvidence({ repoRoot: input.repoRoot, taskId: input.taskId,
            reviewsRoot: input.reviewsRoot, event: result as unknown as TaskAuditEvent, expectedPreflightPath: snapshot.preflight_path,
            expectedPreflightSha256: snapshot.preflight_sha256, executionOnly: true, requiredInputs: digest });
        if (entry?.command === key) retain(results, 'passed', key, sequenceOf(start));
    }
}

function missingRequiredTaskValidations(input: RequiredTaskValidationInput, required: readonly string[]): MissingTaskValidation[] {
    if (!required.length) return [];

    const parts = new Map(required.map(command => [command, splitValidationConjunction(command)]));
    const results: CommandResults = {
        tracked: new Set([...required, ...[...parts.values()].flat()]), passed: new Map(), unsuccessful: new Map()
    };
    const { passed, unsuccessful } = results;
    // `a && b` is proven only by parts that passed in their order after the last failure of the whole command.
    const firstUnprovenPart = (command: string) => {
        let previous = unsuccessful.get(command) ?? 0;
        return parts.get(command)!.find(part => {
            const launched = passed.get(part) ?? 0;
            if (launched <= previous) return true;
            previous = launched;
            return false;
        });
    };
    try {
        const journal = readCurrentJournal(input);
        const { snapshot } = journal;
        const { pendingCommands, openLegacyCompiles } = retainCompileResults(input.repoRoot, journal, results);
        retainTaskTestResult(input, journal, results);
        retainIntermediateResults(input, journal, results);
        if (passed.size < results.tracked.size) retainDeclaredResults(input, journal, results, parts);
        // The native task test already records a current process marker before its terminal event.
        const pendingTaskTest = readInterruptedFullSuiteValidationRunMarker(input.repoRoot, input.taskId,
            snapshot.preflight_path, snapshot.preflight_sha256);
        if (pendingTaskTest) pendingCommands.add(pendingTaskTest.command.trim());
        for (const command of pendingCommands) passed.delete(command);
        if (openLegacyCompiles > 0) passed.clear();
        for (const [command, terminal] of unsuccessful) {
            if ((passed.get(command) ?? 0) <= terminal) passed.delete(command);
        }
        for (const [command, runs] of parts) {
            if (runs.length > 1 && !pendingCommands.has(command) && firstUnprovenPart(command) === undefined) {
                passed.set(command, Math.min(...runs.map(part => passed.get(part)!)));
            }
        }
        // Task test publishes its terminal before removing the run marker. Accept the
        // combined observation only if the journal still matches the one we evaluated.
        if (passed.size > 0 && readImmutableValidationEventSnapshot(input.repoRoot, input.taskId).timeline_sha256
            !== snapshot.timeline_sha256) passed.clear();
    } catch {
        passed.clear();
    }
    return required.flatMap((command, index) => passed.has(command) ? [] : [{
        position: index + 1, command, nextRun: firstUnprovenPart(command) ?? command
    }]);
}
