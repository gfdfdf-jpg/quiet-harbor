import * as path from 'node:path';
import * as fs from 'node:fs';
import { loadFullSuiteValidationConfig } from '../../core/full-suite-validation-config';
import { inspectFullSuiteReports } from '../full-suite/full-suite-report-evidence';
import { taskTestProcessEvidenceViolations } from '../full-suite/task-test-execution-proof';
import { readInterruptedFullSuiteValidationRunMarker } from '../full-suite/full-suite-validation-run-marker';
import { loadTaskFullSuiteConfig } from '../full-suite/task-full-suite-config';

import { normalizePath, stringSha256 } from '../shared/helpers';
import { isPlainRecord } from '../../core/records';
import {
    getCycleBindingSnapshotFromPayload,
    resolveTaskCycleBindingSnapshot,
    taskCycleScopeBindingsMatch
} from '../task-events-summary/task-events-summary';
import {
    type FullSuiteValidationCycleBinding,
    type FullSuiteValidationResult
} from '../full-suite/full-suite-validation';
import type { TimelineEventEntry } from './completion-evidence';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import { readRequiredTaskPlanValidationCommands } from '../diagnostics/task-plan-diagnostics';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { readTaskOwnedIntermediateExecutionEvidence } from '../review/focused-intermediate-evidence';

const FULL_SUITE_TERMINAL_EVENT = /^FULL_SUITE_VALIDATION_(?:PASSED|WARNED|FAILED|SKIPPED)$/u;

interface TaskTestAttemptReference {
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

interface RequiredTaskValidationInput {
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

/** Compare current native execution proof, never execute a command taken from an attached plan. */
export function requiredTaskValidationViolations(input: RequiredTaskValidationInput): string[] {
    try {
        return missingRequiredTaskValidations(input, readRequiredTaskValidationCommands(input));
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
    const violations = missingRequiredTaskValidations(input, required);
    if (violations.length > 0) throw new RequiredTaskValidationUnavailableError(violations);
}

function readRequiredTaskValidationCommands(input: RequiredTaskValidationInput): string[] {
    return readRequiredTaskPlanValidationCommands(input.repoRoot, input.taskId, {
        plan: input.taskPlan, markdown_working_plan: null
    });
}

function missingRequiredTaskValidations(input: RequiredTaskValidationInput, required: readonly string[]): string[] {
    if (!required.length) return [];

    // Retain the newest proven launch lower bound and unsuccessful terminal upper bound.
    // These are task journal sequences, never wall-clock readings.
    const passed = new Map<string, number>();
    const unsuccessful = new Map<string, number>();
    const retain = (results: Map<string, number>, command: unknown, sequence: number) => {
        if (typeof command !== 'string' || !required.includes(command.trim())) return;
        const key = command.trim();
        results.set(key, Math.max(sequence, results.get(key) ?? 0));
    };
    try {
        const snapshot = readImmutableValidationEventSnapshot(input.repoRoot, input.taskId);
        if (snapshot.preflight_sha256 !== input.preflightSha256
            || path.resolve(input.repoRoot, input.preflightPath) !== path.resolve(snapshot.preflight_path))
            throw new Error('Current native preflight differs.');
        const events = snapshot.events as unknown as TimelineEventEntry[];
        const sequenceOf = (event: TimelineEventEntry | undefined) => Number(event?.integrity?.task_sequence ?? 0);
        const currentGates = events.filter(event => event.actor === 'gate' && sequenceOf(event) > snapshot.preflight_sequence);
        const compileAttempts = new Map<number, { start: TimelineEventEntry; commands: unknown[]; result?: TimelineEventEntry | null }>();
        const pendingCommands = new Set<string>();
        let openLegacyCompiles = 0;
        for (const event of currentGates) {
            const sequence = sequenceOf(event);
            const details = event.details;
            const matchesPreflight = details?.preflight_hash_sha256 === snapshot.preflight_sha256
                && details.scope_content_sha256 === snapshot.scope_content_sha256;
            if (event.event_type === 'IMPLEMENTATION_STARTED' && event.outcome === 'INFO'
                && typeof details?.preflight_path === 'string'
                && path.resolve(input.repoRoot, details.preflight_path) === path.resolve(snapshot.preflight_path)) {
                if (matchesPreflight && Array.isArray(details.compile_commands))
                    compileAttempts.set(sequence, { start: event, commands: details.compile_commands });
                else if (details.compile_commands === undefined) openLegacyCompiles++;
            } else if (matchesPreflight && Array.isArray(details.compile_commands)
                && (event.event_type === 'COMPILE_GATE_PASSED' || event.event_type === 'COMPILE_GATE_FAILED')) {
                const startSequence = details.compile_start_task_sequence;
                const attempt = typeof startSequence === 'number' ? compileAttempts.get(startSequence) : undefined;
                if (attempt && attempt.commands.length === details.compile_commands.length
                    && attempt.commands.every((command, index) => command === (details.compile_commands as unknown[])[index])) {
                    attempt.result = attempt.result === undefined ? event : null;
                } else if (startSequence === undefined) {
                    // Legacy terminals cannot prove a particular launch. A terminal with real
                    // execution can settle one outstanding attempt and retain its exact negatives.
                    const invocations = details.invocation_executions;
                    const completedExecution = Array.isArray(invocations) && invocations.length > 0;
                    if (openLegacyCompiles > 0 && (compilePassed(event) || completedExecution)) openLegacyCompiles--;
                    for (const index of compileFailedIndexes(event)) retain(unsuccessful, details.compile_commands[index], sequence);
                }
            }
        }
        for (const { start, commands, result } of compileAttempts.values()) {
            const failures = result ? compileFailedIndexes(result) : null;
            commands.forEach((command, index) => {
                if (!result) {
                    if (typeof command === 'string') pendingCommands.add(command.trim());
                } else if (compilePassed(result)) retain(passed, command, sequenceOf(start));
                else if (failures?.has(index)) retain(unsuccessful, command, sequenceOf(result));
            });
        }

        const taskTest = currentGates.slice().reverse().find(event => FULL_SUITE_TERMINAL_EVENT.test(event.event_type));
        const boundTaskTest = input.taskTestAttempt && taskTest
            && taskTest.details?.command === input.taskTestAttempt.command
            && taskTest.details?.artifact_sha256 === input.taskTestAttempt.artifactSha256
            ? input.taskTestAttempt : null;
        if (taskTest?.event_type === 'FULL_SUITE_VALIDATION_PASSED' && boundTaskTest?.passed) {
            const selection = boundTaskTest.selectedAt ? events.slice().reverse().find(event => {
                if (event.event_type !== 'TASK_TEST_SELECTION_RECORDED' || event.actor !== 'task-selection-command' || event.outcome !== 'PASS'
                    || sequenceOf(event) <= 0 || sequenceOf(event) >= sequenceOf(taskTest)) return false;
                const authority = event.details?.task_test_selection_authority;
                return isPlainRecord(authority) && authority.task_id === input.taskId
                    && authority.preflight_sha256 === snapshot.preflight_sha256
                    && authority.decision_utc === boundTaskTest.selectedAt && authority.command === boundTaskTest.command;
            }) : undefined;
            // The bound selection is a lower bound, not a launch time. If it predates
            // competing evidence, this success cannot settle the ordering dispute.
            retain(passed, boundTaskTest.command, sequenceOf(selection));
        }

        // Use native launch observations for freshness and terminal sequences only to verify proof.
        const starts = new Map<string, TimelineEventEntry>();
        const latest = new Map<string, { start: TimelineEventEntry; event: TimelineEventEntry }>();
        for (const event of currentGates) {
            const key = typeof event.details?.command === 'string' ? event.details.command.trim() : '';
            if (!required.includes(key)) continue;
            if (event.event_type === 'FULL_SUITE_VALIDATION_WARNED' || event.event_type === 'FULL_SUITE_VALIDATION_FAILED') {
                if (event.details?.command_executed !== false) retain(unsuccessful, key, sequenceOf(event));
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
            repoRoot: input.repoRoot, taskId: input.taskId, reviewsRoot: input.reviewsRoot, eventsRoot: input.eventsRoot,
            expectedPreflightPath: snapshot.preflight_path, expectedPreflightSha256: snapshot.preflight_sha256,
            expectedScopeContentSha256: snapshot.scope_content_sha256, eventTaskSequences, maxEntries: eventTaskSequences.size
        }).entries.map(entry => entry.event_task_sequence) : []);
        for (const [command, attempt] of latest) {
            const success = confirmed.has(sequenceOf(attempt.event));
            const launch = attempt.start.event_type === 'INTERMEDIATE_COMMAND_STARTED' ? attempt.start : undefined;
            if (success) retain(passed, command, sequenceOf(launch));
            else retain(unsuccessful, command, sequenceOf(attempt.event));
        }
        // The native task test already records a current process marker before its terminal event.
        const pendingTaskTest = readInterruptedFullSuiteValidationRunMarker(input.repoRoot, input.taskId,
            snapshot.preflight_path, snapshot.preflight_sha256);
        if (pendingTaskTest) pendingCommands.add(pendingTaskTest.command.trim());
        for (const command of pendingCommands) passed.delete(command);
        if (openLegacyCompiles > 0) passed.clear();
        for (const [command, terminal] of unsuccessful) {
            if ((passed.get(command) ?? 0) <= terminal) passed.delete(command);
        }
        // Task test publishes its terminal before removing the run marker. Accept the
        // combined observation only if the journal still matches the one we evaluated.
        if (passed.size > 0 && readImmutableValidationEventSnapshot(input.repoRoot, input.taskId).timeline_sha256
            !== snapshot.timeline_sha256) passed.clear();
    } catch {
        passed.clear();
    }
    return required.flatMap((command, index) => passed.has(command) ? [] : [
        `Required task validation #${index + 1} has no current successful execution: ${JSON.stringify(
            command.length > 200 ? command.slice(0, 197) + '...' : command)}.`
    ]);
}

export interface CompletionFullSuiteEvidence {
    enabled: boolean;
    artifact_path: string;
    status: string | null;
    cycle_binding: FullSuiteValidationCycleBinding | null;
    cycle_binding_valid: boolean | null;
    authenticated_task_test?: TaskTestAttemptReference;
    violations: string[];
}

export function collectFullSuiteValidationEvidence(input: {
    enabled: boolean;
    required: boolean;
    reviewsRoot: string;
    taskId: string;
    repoRoot: string;
    timelinePath: string;
    orderedEvents: readonly TimelineEventEntry[];
    expectedPreflightPath: string;
    expectedPreflightSha256: string;
    expectedCompileGateTimestamp: string | null;
    expectedCommand: string;
    fullSuiteNotRequiredForDocsOnly: boolean;
    errors: string[];
}): CompletionFullSuiteEvidence {
    const fullSuiteValidationPath = path.join(input.reviewsRoot, `${input.taskId}-full-suite-validation.json`);
    const evidence: CompletionFullSuiteEvidence = {
        enabled: input.enabled,
        artifact_path: normalizePath(fullSuiteValidationPath),
        status: null,
        cycle_binding: null,
        cycle_binding_valid: null,
        violations: []
    };

    if (!input.required) {
        evidence.status = 'NOT_REQUIRED';
        return evidence;
    }

    // Hash the same bytes this reader already needs; do not add another file/hash probe.
    let artifactHash: string | null = null;
    let fullSuiteArtifact: FullSuiteValidationResult | null = null;
    if (!fs.existsSync(fullSuiteValidationPath) || !fs.statSync(fullSuiteValidationPath).isFile())
        input.errors.push(`Full suite validation artifact not found: ${normalizePath(fullSuiteValidationPath)}`);
    else try {
        const bytes = fs.readFileSync(fullSuiteValidationPath, 'utf8');
        fullSuiteArtifact = JSON.parse(bytes) as FullSuiteValidationResult;
        artifactHash = stringSha256(bytes);
    } catch { input.errors.push(`Full suite validation artifact is not valid JSON: ${normalizePath(fullSuiteValidationPath)}`); }
    const timelineEventTypes = new Set(input.orderedEvents.map(e => e.event_type));
    const hasFullSuiteTimelineEvent =
        timelineEventTypes.has('FULL_SUITE_VALIDATION_PASSED')
        || timelineEventTypes.has('FULL_SUITE_VALIDATION_WARNED')
        || timelineEventTypes.has('FULL_SUITE_VALIDATION_FAILED')
        || timelineEventTypes.has('FULL_SUITE_VALIDATION_SKIPPED');
    if (!hasFullSuiteTimelineEvent) {
        const message = `Task timeline '${normalizePath(input.timelinePath)}' is missing full-suite validation lifecycle evidence.`;
        input.errors.push(message);
        evidence.violations.push(message);
    }

    if (!fullSuiteArtifact) {
        evidence.status = 'MISSING';
        return evidence;
    }

    const artifactStatus = String(fullSuiteArtifact.status || '').trim().toUpperCase();
    const native = [...input.orderedEvents].reverse().find(event => FULL_SUITE_TERMINAL_EVENT.test(event.event_type));
    if (native?.actor === 'gate' && artifactHash && native.details?.artifact_sha256 === artifactHash
        && native.details?.command === fullSuiteArtifact.command && typeof fullSuiteArtifact.command === 'string') {
        evidence.authenticated_task_test = taskTestAttemptReference(fullSuiteArtifact.command, artifactHash, fullSuiteArtifact);
    }
    if (['PASSED', 'WARNED'].includes(artifactStatus)) {
        const selection = loadTaskFullSuiteConfig(input.repoRoot, input.taskId).selection;
        const processViolations = taskTestProcessEvidenceViolations(selection.plan, fullSuiteArtifact);
        if (!evidence.authenticated_task_test)
            processViolations.push('Task test artifact integrity: hash or authenticated execution binding is missing or differs. Select current own tests and rerun full-suite-validation.');
        input.errors.push(...processViolations); evidence.violations.push(...processViolations);
        try {
            inspectFullSuiteReports({ repoRoot: input.repoRoot, taskId: input.taskId, reviewsRoot: input.reviewsRoot,
                artifact: fullSuiteArtifact as unknown as Record<string, unknown>,
                declarations: loadFullSuiteValidationConfig(input.repoRoot).report_files });
        } catch (error) {
            if (!selection.plan) {
            const message = `Full-suite report evidence rejected: ${String(error)}`;
            input.errors.push(message); evidence.violations.push(message);
            }
        }
    }
    evidence.status = artifactStatus || null;
    validateFullSuiteCycleBinding(fullSuiteArtifact, evidence, input);

    const artifactIsAcceptedDocsOnlySkip =
        artifactStatus === 'SKIPPED'
        && input.fullSuiteNotRequiredForDocsOnly
        && String(fullSuiteArtifact.skip_reason || '').trim() === 'DOCS_ONLY_SCOPE_NOT_REQUIRED'
        && fullSuiteArtifact.required === false;
    if (artifactStatus !== 'PASSED' && artifactStatus !== 'WARNED' && !artifactIsAcceptedDocsOnlySkip) {
        const message =
            `Full suite validation artifact '${normalizePath(fullSuiteValidationPath)}' must have status PASSED or WARNED when enabled, ` +
            `or SKIPPED with skip_reason DOCS_ONLY_SCOPE_NOT_REQUIRED for docs-only scopes, got '${artifactStatus || 'UNKNOWN'}'.`;
        input.errors.push(message);
        evidence.violations.push(message);
    }
    if (String(fullSuiteArtifact.command || '').trim() !== input.expectedCommand) {
        const message =
            `Full suite validation artifact '${normalizePath(fullSuiteValidationPath)}' command does not match the current effective task command.`;
        input.errors.push(message);
        evidence.violations.push(message);
    }

    return evidence;
}

function validateFullSuiteCycleBinding(
    fullSuiteArtifact: FullSuiteValidationResult,
    evidence: CompletionFullSuiteEvidence,
    input: {
        taskId: string;
        repoRoot: string;
        reviewsRoot: string;
        orderedEvents: readonly TimelineEventEntry[];
        expectedPreflightPath: string;
        expectedPreflightSha256: string;
        expectedCompileGateTimestamp: string | null;
        errors: string[];
    }
): void {
    const rawCycleBinding = fullSuiteArtifact.cycle_binding;
    if (!rawCycleBinding || typeof rawCycleBinding !== 'object' || Array.isArray(rawCycleBinding)) {
        const message = `Full suite validation artifact '${evidence.artifact_path}' is missing cycle_binding.`;
        input.errors.push(message);
        evidence.violations.push(message);
        return;
    }

    const cycleBindingRecord = rawCycleBinding as unknown as Record<string, unknown>;
    const cycleBinding: FullSuiteValidationCycleBinding = {
        task_id: String(cycleBindingRecord.task_id || '').trim(),
        preflight_path: normalizePath(cycleBindingRecord.preflight_path || ''),
        preflight_sha256: String(cycleBindingRecord.preflight_sha256 || '').trim().toLowerCase(),
        compile_gate_timestamp: cycleBindingRecord.compile_gate_timestamp == null
            ? null
            : String(cycleBindingRecord.compile_gate_timestamp || '').trim() || null
    };
    evidence.cycle_binding = cycleBinding;
    const expectedCycleBinding: FullSuiteValidationCycleBinding = {
        task_id: input.taskId,
        preflight_path: normalizePath(input.expectedPreflightPath),
        preflight_sha256: String(input.expectedPreflightSha256 || '').trim().toLowerCase(),
        compile_gate_timestamp: input.expectedCompileGateTimestamp
    };
    const currentCycle = resolveTaskCycleBindingSnapshot(
        input.taskId,
        input.orderedEvents as unknown as ReadonlyArray<Record<string, unknown>>,
        input.repoRoot,
        input.reviewsRoot
    );
    const candidateCycle = getCycleBindingSnapshotFromPayload({ cycle_binding: cycleBindingRecord }, input.repoRoot);
    const sameScopeBinding = taskCycleScopeBindingsMatch(currentCycle, candidateCycle);
    const cycleBindingValid =
        cycleBinding.task_id === expectedCycleBinding.task_id
        && (
            (
                cycleBinding.preflight_path === expectedCycleBinding.preflight_path
                && cycleBinding.preflight_sha256 === expectedCycleBinding.preflight_sha256
                && cycleBinding.compile_gate_timestamp === expectedCycleBinding.compile_gate_timestamp
            )
            || (
                sameScopeBinding
                && cycleBinding.preflight_path === expectedCycleBinding.preflight_path
            )
        );
    evidence.cycle_binding_valid = cycleBindingValid;
    if (!cycleBindingValid) {
        const message =
            `Full suite validation artifact '${evidence.artifact_path}' is stale for the current task cycle. ` +
            `Expected task_id='${expectedCycleBinding.task_id}', preflight_path='${expectedCycleBinding.preflight_path}', ` +
            `preflight_sha256='${expectedCycleBinding.preflight_sha256}', compile_gate_timestamp='${expectedCycleBinding.compile_gate_timestamp || 'null'}'.`;
        input.errors.push(message);
        evidence.violations.push(message);
    }
}

