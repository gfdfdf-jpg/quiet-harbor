import { readFocusedCommandHints, type FocusedCommandHint } from '../test-first/expected-red-evidence';
import { isIntermediateSelection } from '../../core/intermediate-selected-cases';
import { readPrintedTimeoutMs, withTimeoutMs } from './next-step-validation-commands';
import { groupedCommand } from './next-step-validation-routes';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { readValidationFile } from '../../core/project-validation-identity';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { buildCommand, quoteCommandValue } from './next-step-command-formatters';
import { attachNextStepCommandExecution, readNextStepCommandExecution } from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

const MINUTE_MS = 60_000;

export interface TimedOutIntermediateAttempt {
    readonly command: string;
    readonly commandSource: string;
    readonly durationMs: number;
    readonly timeoutMs?: number;
    readonly outputLines?: number;
    readonly groups?: FocusedCommandHint[];
    /** Twice the observed run time, rounded up to whole minutes: the limit offered for operator confirmation. */
    readonly suggestedTimeoutMs: number;
}

/** Checks the agent runs itself: selected tests and the validation commands of the approved plan. */
const AGENT_CHECK_SOURCES: readonly unknown[] = ['targeted-test', 'validation'];

interface RunningAttempt { command: string; executionId: string }

export function readTimedOutIntermediateAttempt(repoRoot: string, taskId: string): TimedOutIntermediateAttempt | null {
    const attempt = readIntermediateAttempt(repoRoot, taskId);
    return attempt && 'executionId' in attempt ? null : attempt;
}

export function readIntermediateAttempt(repoRoot: string, taskId: string, route?: NextStepDecisionRoutePayload):
    RunningAttempt | TimedOutIntermediateAttempt | null {
    try {
        const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
        const events = [...snapshot.events].reverse();
        const finished = new Set<string>();
        for (const event of events) {
            const d = event.details;
            if (!isPlainRecord(d) || typeof d.execution_id !== 'string') continue;
            if (event.event_type === 'INTERMEDIATE_COMMAND_RUN') finished.add(d.execution_id);
            if (event.event_type !== 'INTERMEDIATE_COMMAND_STARTED' || finished.has(d.execution_id)
                || !AGENT_CHECK_SOURCES.includes(d.command_source) || d.preflight_sha256 !== snapshot.preflight_sha256
                || typeof d.command !== 'string' || typeof d.deadline_ms !== 'number' || d.deadline_ms <= Date.now()
                || typeof d.owner_pid !== 'number' || !Number.isSafeInteger(d.owner_pid) || d.owner_pid <= 0) continue;
            if (route?.commands?.length && !route.commands.some(entry => {
                const op = readNextStepCommandExecution(entry)?.operation;
                return op?.operation_id === 'run-intermediate-command'
                    ? op.arguments.command === d.command || op.arguments.groups?.some(group => JSON.parse(group).command === d.command)
                    : entry.command.includes(`--command ${quoteCommandValue(String(d.command))}`);
            })) continue;
            try { process.kill(d.owner_pid, 0); } catch { continue; }
            return { command: d.command, executionId: d.execution_id };
        }
        const latest = events.find(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
            || event.event_type === 'INTERMEDIATE_COMMAND_RUN');
        const details = latest?.details;
        if (latest?.event_type !== 'INTERMEDIATE_COMMAND_RUN' || !isPlainRecord(details)
            || typeof details.command_source !== 'string' || !AGENT_CHECK_SOURCES.includes(details.command_source)
            || typeof details.command !== 'string'
            || typeof details.artifact_path !== 'string' || typeof details.artifact_sha256 !== 'string'
            || String(details.preflight_sha256 || '').toLowerCase() !== snapshot.preflight_sha256.toLowerCase()) return null;
        const retained = readValidationFile(repoRoot,
            path.relative(repoRoot, path.resolve(repoRoot, details.artifact_path)).replace(/\\/gu, '/'));
        if (retained.identity.sha256 !== details.artifact_sha256) return null;
        const record: unknown = JSON.parse(retained.bytes.toString('utf8'));
        if (!isPlainRecord(record) || record.task_id !== taskId || record.command !== details.command
            || record.timed_out !== true || record.status !== 'FAILED') return null;
        const durationMs = Number(record.duration_ms);
        if (!Number.isFinite(durationMs) || durationMs <= 0) return null;
        const selection = isPlainRecord(record.selected_case_binding) ? record.selected_case_binding.before : null;
        const cases = isIntermediateSelection(selection) ? selection.cases : [];
        const groups = cases.length > 1 ? readFocusedCommandHints(repoRoot, taskId,
            { sources: [...new Set(cases.map(item => item.source))], cases }) : null;
        const outputLines = isPlainRecord(record.output_telemetry) ? record.output_telemetry.raw_line_count : null;
        return { command: details.command, commandSource: details.command_source, durationMs,
            ...(typeof record.timeout_ms === 'number' && record.timeout_ms > 0 ? { timeoutMs: record.timeout_ms } : {}),
            ...(typeof outputLines === 'number' && outputLines >= 0 ? { outputLines } : {}),
            ...(groups && groups.length > 1 && groups.every(group => group.command !== details.command
                && group.cases.length && group.cases.length < cases.length) ? { groups } : {}),
            suggestedTimeoutMs: Math.ceil((durationMs * 2) / MINUTE_MS) * MINUTE_MS };
    } catch {
        // Unreadable validation evidence grants nothing; the ordinary route keeps its own diagnostics.
        return null;
    }
}

function namesAttemptCommand(route: NextStepDecisionRoutePayload, command: string): boolean {
    const quoted = `--command ${quoteCommandValue(command)}`;
    return (route.commands ?? []).some(entry => entry.command.includes(' gate run-intermediate-command ')
        && entry.command.includes(quoted)
        && (readPrintedTimeoutMs(entry.command) !== undefined || !/\s--timeout-ms\s/u.test(entry.command)));
}

/**
 * A check that timed out fails the same way when it is offered again unchanged. Offer the same
 * invocation with an explicit longer limit as an operator-confirmed step, and the `--selected-case` split
 * as the alternative. The default limit itself is never changed. A route that already prints a limit longer than
 * the one that ran out is left as it is.
 */
export function resolveTimedOutIntermediateRoute(options: {
    route: NextStepDecisionRoutePayload;
    /** Read only when the route offers the intermediate command. */
    readAttempt: () => TimedOutIntermediateAttempt | RunningAttempt | null;
    cliPrefix: string;
    taskId: string;
    preflightCommandPath: string;
}): NextStepDecisionRoutePayload {
    const { route } = options;
    if (!['run-intermediate-command', 'project-validation-evidence'].includes(route.nextGate || '')) return route;
    const attempt = options.readAttempt();
    if (!attempt) return route;
    if ('executionId' in attempt) return { status: 'BLOCKED', nextGate: 'await-project-validation',
        title: 'Wait for the running check.',
        reason: `Attempt ${attempt.executionId} is running. Wait for its result before checking again. Do not start a duplicate.`,
        commands: [] };
    const offered = (route.commands ?? []).find(entry => entry.command.includes(' gate run-intermediate-command '));
    if (offered ? !namesAttemptCommand(route, attempt.command) : route.nextGate !== 'run-intermediate-command') return route;
    const printedTimeoutMs = offered ? readPrintedTimeoutMs(offered.command) : undefined;
    if (printedTimeoutMs !== undefined && !(attempt.timeoutMs !== undefined && attempt.timeoutMs >= printedTimeoutMs)) return route;
    const base = offered?.command ?? `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
        + ` --command-source ${attempt.commandSource} --command ${quoteCommandValue(attempt.command)}`
        + ` --preflight-path ${quoteCommandValue(options.preflightCommandPath)} --repo-root "."`;
    const withTimeout = withTimeoutMs(base, attempt.suggestedTimeoutMs);
    const seconds = Math.round(attempt.durationMs / 1000);
    const progress = 'The last run of this check for the current preflight timed out after ' + seconds + ' s'
        + (attempt.timeoutMs ? ' (limit ' + attempt.timeoutMs + ' ms)' : '')
        + (attempt.outputLines !== undefined ? ' with ' + attempt.outputLines + ' output lines' : '') + '.';
    if (attempt.groups?.length && !offered?.command.includes('--expect-failure')) {
        const groups = attempt.groups.map(hint => JSON.stringify({ command: hint.command,
            selected_cases: hint.cases, report_files: hint.reports }));
        return { status: 'READY', nextGate: 'run-intermediate-command',
            title: 'Run the smaller recorded groups within the current limit.',
            reason: progress + ' These groups cover the selected cases. Keep the complete selection for task-test-validation.',
            commands: [groupedCommand(options, groups, options.preflightCommandPath)] };
    }
    return {
        status: 'BLOCKED',
        nextGate: 'run-intermediate-command',
        title: 'Confirm a longer limit for the timed-out project check, or split it.',
        reason: progress + ' Check whether smaller --selected-case runs can cover every required case within the limit. '
            + 'Keep field coverage in task-test-validation. If the same command is required, ask the operator before using the longer limit below.',
        commands: [attachNextStepCommandExecution(
            buildCommand('Run the check with an operator-confirmed longer limit', withTimeout), 'operator')]
    };
}
