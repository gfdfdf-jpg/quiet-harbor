import { readFocusedCommandHints, type FocusedCommandHint } from '../test-first/expected-red-evidence';
import { isIntermediateSelection } from '../../core/intermediate-selected-cases';
import { groupedCommand } from './next-step-validation-routes';
import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import { readValidationFile } from '../../core/project-validation-identity';
import { readImmutableValidationEventSnapshot } from '../project-validation/attempt-evidence';
import { buildCommand, quoteCommandValue } from './next-step-command-formatters';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';

const MINUTE_MS = 60_000;

export interface TimedOutIntermediateAttempt {
    readonly command: string;
    readonly durationMs: number;
    readonly timeoutMs?: number;
    readonly outputLines?: number;
    readonly groups?: FocusedCommandHint[];
    /** Twice the observed run time, rounded up to whole minutes: the limit offered for operator confirmation. */
    readonly suggestedTimeoutMs: number;
}

/**
 * The latest targeted-test attempt of the current preflight when it timed out and nothing ran after it.
 * Only an attempt whose retained artifact still matches its recorded hash and says `timed_out` counts.
 */
export function readTimedOutIntermediateAttempt(repoRoot: string, taskId: string): TimedOutIntermediateAttempt | null {
    try {
        const snapshot = readImmutableValidationEventSnapshot(repoRoot, taskId);
        const latest = [...snapshot.events].reverse().find(event => event.event_type === 'INTERMEDIATE_COMMAND_STARTED'
            || event.event_type === 'INTERMEDIATE_COMMAND_RUN');
        const details = latest?.details;
        if (latest?.event_type !== 'INTERMEDIATE_COMMAND_RUN' || !isPlainRecord(details)
            || details.command_source !== 'targeted-test' || typeof details.command !== 'string'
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
        return { command: details.command, durationMs,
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
        && entry.command.includes(quoted) && !/\s--timeout-ms\s/u.test(entry.command));
}

/**
 * A targeted-test run that timed out fails the same way when it is offered again unchanged. Offer the same
 * invocation with an explicit longer limit as an operator-confirmed step, and the `--selected-case` split
 * as the alternative. The default limit itself is never changed.
 */
export function resolveTimedOutIntermediateRoute(options: {
    route: NextStepDecisionRoutePayload;
    /** Read only when the route offers the intermediate command. */
    readAttempt: () => TimedOutIntermediateAttempt | null;
    cliPrefix: string;
    taskId: string;
    preflightCommandPath: string;
}): NextStepDecisionRoutePayload {
    const { route } = options;
    if (!['run-intermediate-command', 'project-validation-evidence'].includes(route.nextGate || '')) return route;
    const attempt = options.readAttempt();
    if (!attempt) return route;
    const offered = (route.commands ?? []).find(entry => entry.command.includes(' gate run-intermediate-command '));
    if (offered ? !namesAttemptCommand(route, attempt.command) : route.nextGate !== 'run-intermediate-command') return route;
    const base = offered?.command ?? `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
        + ` --command-source targeted-test --command ${quoteCommandValue(attempt.command)}`
        + ` --preflight-path ${quoteCommandValue(options.preflightCommandPath)} --repo-root "."`;
    const withTimeout = base.replace(/ --repo-root "\."$/u, '') + ` --timeout-ms ${attempt.suggestedTimeoutMs} --repo-root "."`;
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
