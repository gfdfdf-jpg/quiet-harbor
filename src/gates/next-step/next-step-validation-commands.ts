import type { FocusedCommandHint } from '../test-first/expected-red-evidence';
import type { NextStepCommand } from './';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, buildGatePathCommandParts, quoteCommandValue } from './next-step-command-formatters';

export function buildFocusedValidationRecoveryCommand(options: {
    cliPrefix: string; taskId: string; preflightPath: string; hint: FocusedCommandHint; expectedFailure?: boolean;
}): string {
    return `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
        + ` --command-source targeted-test --command ${quoteCommandValue(options.hint.command)}`
        + ` --preflight-path ${quoteCommandValue(options.preflightPath)}`
        + options.hint.cases.map(claim => ` --selected-case ${quoteCommandValue(JSON.stringify(claim))}`).join('')
        + options.hint.reports.map(report => ` --report-file ${quoteCommandValue(JSON.stringify(report))}`).join('')
        + (options.expectedFailure ? ' --expect-failure' : '') + ' --repo-root "."';
}

export function buildRecipeCommand(options: { cliPrefix: string; taskId: string }, recipeId: string): string {
    return `${options.cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(options.taskId)}`
        + ` --recipe-id ${quoteCommandValue(recipeId)} --repo-root "."`;
}

/** A task command and its selected-case claims exactly as an authenticated gate record retains them. */
export interface RecordedTaskInvocation {
    command: string;
    commandSource: string;
    reports?: FocusedCommandHint['reports'];
    cases: ReadonlyArray<{ source: string; case_id: string; selector: string }>;
}

/** Reads the recorded invocation whose claims cover these cases; null keeps the placeholder (nothing is guessed). */
export type RecordedTaskInvocationReader = (cases: ReadonlyArray<{ source: string; case_id: string }>) => RecordedTaskInvocation | null;

export const EXACT_RECORDED_COMMAND_GUIDANCE = 'Run exactly this command: a different --command, or a run without these '
    + '--selected-case claims, is not accepted for these cases.';

export function buildSelectedCaseParts(cases: RecordedTaskInvocation['cases']): string {
    return [...new Set(cases.map(item => JSON.stringify({ source: item.source, case_id: item.case_id, selector: item.selector })))]
        .map(claim => ` --selected-case ${quoteCommandValue(claim)}`).join('');
}

export function buildNativeTaskCommandTemplate(cliPrefix: string, taskId: string, preflightPath: string, selectedCaseParts = '',
    recorded?: RecordedTaskInvocation): string {
    return `${cliPrefix} gate run-intermediate-command --task-id ${quoteCommandValue(taskId)}`
        + ` --command-source ${recorded ? quoteCommandValue(recorded.commandSource) : 'targeted-test'}`
        + ` --command ${quoteCommandValue(recorded?.command ?? '<task-test-command>')}`
        + ` ${buildGatePathCommandParts({ preflight_path: preflightPath }).join(' ')}`
        + (recorded ? buildSelectedCaseParts(recorded.cases) : selectedCaseParts)
        + (recorded?.reports ?? []).map(report => ` --report-file ${quoteCommandValue(JSON.stringify(report))}`).join('')
        + ' --repo-root "."';
}

/** The ready-to-run command of a recorded invocation: its exact --command, --command-source and every --selected-case. */
export function buildRecordedTaskCommand(cliPrefix: string, taskId: string, preflightPath: string,
    recorded: RecordedTaskInvocation): string {
    return buildNativeTaskCommandTemplate(cliPrefix, taskId, preflightPath, '', recorded);
}

/** A printed command carries its limit as the last option before --repo-root, so quoted values are never read. */
const PRINTED_TIMEOUT_AND_ROOT = /(?: --timeout-ms (\d+))? --repo-root "\."$/u;

export function readPrintedTimeoutMs(command: string): number | undefined {
    const printed = PRINTED_TIMEOUT_AND_ROOT.exec(command)?.[1];
    return printed === undefined ? undefined : Number(printed);
}

/** Sets the limit of a printed command, replacing the one it already has. */
export function withTimeoutMs(command: string, timeoutMs: number): string {
    return command.replace(PRINTED_TIMEOUT_AND_ROOT, ` --timeout-ms ${timeoutMs} --repo-root "."`);
}

export function groupedCommand(options: { cliPrefix: string; taskId: string }, groups: string[], preflightPath?: string) {
    return buildCommand('Run the selected validation groups', options.cliPrefix + ' gate run-intermediate-command --task-id '
        + quoteCommandValue(options.taskId) + groups.map(group => ' --group ' + quoteCommandValue(group)).join('')
        + (preflightPath ? ' --preflight-path ' + quoteCommandValue(preflightPath) : '') + ' --repo-root "."');
}

// A retained invocation may predate the current preflight. Present its exact claims for agent review.
// Only the gate can admit the command against the current files.
/** The runnable recorded command for these cases, or null to keep the route's placeholder guidance. */
export function readRecordedCaseCommand(options: { cliPrefix: string; taskId: string; preflightPath: string;
    readRecordedInvocation?: RecordedTaskInvocationReader }, cases: ReadonlyArray<{ source: string; case_id: string }>
): NextStepCommand | null {
    if (!cases.length || !options.preflightPath.trim() || !options.readRecordedInvocation) return null;
    try {
        const recorded = options.readRecordedInvocation(cases);
        if (recorded) return attachNextStepCommandExecution(buildCommand('Record current execution for the selected cases',
            buildRecordedTaskCommand(options.cliPrefix, options.taskId, options.preflightPath, recorded)), 'agent');
        if (cases.length === 1) return null;
        const groups = new Set<string>();
        for (const claim of cases) {
            const item = options.readRecordedInvocation([claim]);
            if (!item) return null;
            groups.add(JSON.stringify({ command: item.command, command_source: item.commandSource, selected_cases: item.cases }));
        }
        return attachNextStepCommandExecution(groupedCommand(options, [...groups], options.preflightPath), 'agent');
    } catch { return null; } // Unreadable evidence keeps the placeholder route.
}
