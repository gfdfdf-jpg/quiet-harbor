export const RECOMMENDED_UI_ACTIONS_COMMAND = 'garda ui --actions';

export function buildTaskRowLookup(cli: string, taskId = '<task-id>'): string {
    return `Read only the current Active Queue row with \`${cli} task "${taskId}" show\`.`;
}

const TELL_USER_PREFIX = 'TellUser: ';
const TAKE_FILES_IN_PREFIX = 'AgentNote: Only if you changed ';

/** The line task entry prints for the user. The files stay outside the task, untouched and uncommitted, so it asks nothing. */
export function buildForeignChangesNote(fileCount: number): string {
    return `${TELL_USER_PREFIX}The work goes on in a folder with other changes: ${fileCount} changed ${fileCount === 1 ? 'file' : 'files'} `
        + `outside this task ${fileCount === 1 ? 'is' : 'are'} left alone.`;
}

/** The line a gate prints for the user when files outside the task changed again. */
export function buildForeignFilesChangedAgainNote(files: readonly string[]): string {
    return `${TELL_USER_PREFIX}${files.map(file => `"${file}"`).join(', ')} changed again; `
        + (files.length === 1 ? 'it does not belong to this task and is left alone.' : 'they do not belong to this task and are left alone.');
}

/** The line for the agent beside it: the one command that makes its own change part of the task. */
export function buildTakeFilesInNote(files: readonly string[], classifyCommand: string): string {
    return TAKE_FILES_IN_PREFIX
        + (files.length === 1 ? 'this file for the task yourself, run: ' : 'one of these files for the task yourself, run this without the others: ')
        + classifyCommand;
}

/** Lines about files outside the task; a composite repeats them for every step. */
export function isForeignChangesNote(line: string): boolean {
    return line.startsWith(TELL_USER_PREFIX) || line.startsWith(TAKE_FILES_IN_PREFIX);
}

export const FOREIGN_CHANGES_RULE =
    'Changed files outside your task never stop it and are no reason to ask the operator. '
    + 'If a required check fails in pending files of another task, coordinate with its owner and retry after the fix. '
    + 'Name only the files of your own task: '
    + '`--planned-changed-file` at start, or `--changed-file` when the printed classification command asks for them. '
    + 'Leave every other changed file as it is and never stage or commit it. Show the user every `TellUser` line once and go on.';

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

/** The line status and agent-init print about the task test setting. */
export function buildTaskTestsLine(enabled: boolean): string {
    return enabled
        ? "Task tests: enabled (only this task's tests, full suite not required)"
        : 'Task tests: disabled (no tests required)';
}

export function buildFullSuiteDisabledGuidance(cliCommand = 'node bin/garda.js'): string {
    return `Task-test validation is currently disabled. Do not silently enable it; ask for explicit permission or show: \`${cliCommand} workflow set --task-tests on --task-test-command "<project test command>" --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --target-root "."\`. If a valid command is already configured, use \`${cliCommand} workflow set --task-tests on --operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>" --target-root "."\`.`;
}
