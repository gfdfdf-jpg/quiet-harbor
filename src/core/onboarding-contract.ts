export const RECOMMENDED_UI_ACTIONS_COMMAND = 'garda ui --actions';
export const DIRTY_ENTRY_SCOPE_WARNING_PREFIX = 'Warning: modified files outside task scope';

export function buildTaskRowLookup(cli: string, taskId = '<task-id>'): string {
    return `Read only the current Active Queue row with \`${cli} task "${taskId}" show\`.`;
}

export const DIRTY_ENTRY_LEFT_OUT_PREFIX = 'Left out of task scope';

/** Asks only while no planned, plan or staged scope was given; once a scope exists the rest is reported as information. */
export function buildDirtyEntryScopeWarning(files: readonly string[], scopeGiven = false): string {
    const list = files.map(file => JSON.stringify(file)).join(', ');
    return scopeGiven
        ? `${DIRTY_ENTRY_LEFT_OUT_PREFIX}: ${list}.`
        : `${DIRTY_ENTRY_SCOPE_WARNING_PREFIX}: ${list}. `
            + 'Ask the operator once before continuing: include these files in the task or leave them out?';
}

export const NOT_EVERY_REQUEST_IS_A_TASK_RULE =
    'Not every request is a task: answer questions, explanations, reviews of existing code, read-only commands, status checks and Garda setup (`agent-init`) directly, without a `TASK.md` row or task mode. '
    + 'Change code or config only through task mode for a `TASK.md` row that already exists or that the user explicitly asks to add. '
    + 'If a change is needed and no row matches, propose a row (ID, title, scope) or a `CAND-<number>` candidate and wait for the user\'s decision; never add a row and enter it without that decision. '
    + 'Rows that Garda materializes itself when next-step instructs (required review follow-ups through `materialize-review-follow-up-tasks`, linked repair children) are part of the approved work: create them without asking.';

export function buildTaskStartNavigatorPrompt(taskId = '<task-id>'): string {
    return `Execute task ${taskId} from TASK.md strictly through the orchestrator. Use \`next-step\` as the navigator; when independent review is required, launch a sub-agent using your internal tools.`;
}

export function buildActiveProfileGuidance(activeProfile?: string | null, cliCommand = 'node bin/garda.js'): string {
    const prefix = activeProfile
        ? `Current active profile: ${activeProfile}.`
        : 'Active profile selection comes from the workspace profile config.';
    return `${prefix} Inspect, switch, or create profiles with \`${cliCommand} profile current|list|use|create --target-root "."\`.`;
}

export function buildNextStepNavigatorGuidance(cliCommand = 'node bin/garda.js'): string {
    return `Run \`${cliCommand} next-step "<task-id>" --repo-root "."\` before the first gate and whenever the preceding output gives no current next action. Run its recommended composite command when offered, otherwise its single-step command.`;
}

export function buildFullSuiteDisabledGuidance(cliCommand = 'node bin/garda.js'): string {
    return `Task-test validation is currently disabled. Do not silently enable it; ask for explicit permission or show: \`${cliCommand} workflow set --task-tests on --task-test-command "<project test command>" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --target-root "."\`. If a valid command is already configured, use \`${cliCommand} workflow set --task-tests on --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --target-root "."\`.`;
}
