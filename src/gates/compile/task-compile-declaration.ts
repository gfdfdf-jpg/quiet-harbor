import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';
import { isPlainRecord } from '../../core/records';
import { validateCompileGateCommand } from './compile-command-contract';

export type TaskCompileDeclaration = { kind: 'command'; command: string }
    | { kind: 'not_applicable'; reason: string };

/** Task-scoped input, captured in the ordinary authenticated compile evidence. */
export function taskCompileDeclaration(command: unknown, notApplicableReason: unknown,
    configuredCommand: string | null): TaskCompileDeclaration | null {
    const declared = String(command ?? '').trim();
    const reason = String(notApplicableReason ?? '').trim();
    if (declared && reason) throw new Error('Declare a compile command or compile not-applicable, not both.');
    if (reason) {
        if (configuredCommand && configuredCommand !== UNCONFIGURED_COMPILE_GATE_COMMAND)
            throw new Error('A configured mandatory compile command cannot be replaced by not-applicable. Run the required compile command.');
        if (reason.length < 20 || /[\u0000-\u001f]/u.test(reason) || /^<[^>]+>$/u.test(reason))
            throw new Error('Explain why this stack has no separate compile phase with --compile-not-applicable-reason.');
        return { kind: 'not_applicable', reason };
    }
    if (!declared) return null;
    validateCompileGateCommand(declared, 'task-local compile declaration');
    return { kind: 'command', command: declared };
}

/** A task declaration extends the shared compile command when one is configured. */
export function taskCompileCommands(configuredCommand: string | null, declaration: TaskCompileDeclaration | null): string[] {
    if (declaration?.kind === 'not_applicable') return [];
    const configured = configuredCommand === UNCONFIGURED_COMPILE_GATE_COMMAND ? null : configuredCommand;
    return [...new Set([configured, declaration?.command].filter((command): command is string => !!command))];
}

/** Coherent recovery must authenticate the complete mandatory and task-local command list. */
export function hasConfiguredCompileAuthority(details: Record<string, unknown>, configuredCommand: string | null): boolean {
    if (!configuredCommand || configuredCommand === UNCONFIGURED_COMPILE_GATE_COMMAND || !Array.isArray(details.compile_commands)) return false;
    const declaration = details.compile_declaration;
    if (details.compile_command_source === 'workflow_config')
        return declaration == null && details.compile_commands.length === 1 && details.compile_commands[0] === configuredCommand;
    if (details.compile_command_source !== 'task_local' || !isPlainRecord(declaration)
        || declaration.kind !== 'command' || typeof declaration.command !== 'string') return false;
    try {
        const expected = taskCompileCommands(configuredCommand, taskCompileDeclaration(declaration.command, undefined, configuredCommand));
        return expected.length === details.compile_commands.length && expected.every((command, index) => command === (details.compile_commands as unknown[])[index]);
    } catch { return false; }
}

/** Reuse only the declaration from authenticated native history, then execute it again.
 * A coherent refresh keeps task intent; a reset/discard ends this authority. */
export function retainedTaskCompileDeclaration(events: readonly Readonly<Record<string, unknown>>[],
    configuredCommand: string | null = null): TaskCompileDeclaration | null {
    for (let index = events.length - 1; index >= 0; index--) {
        const event = events[index];
        if (event.actor !== 'gate') continue;
        if (event.event_type === 'TASK_RESET' || event.event_type === 'TASK_DISCARDED') return null;
        if (event.event_type !== 'COMPILE_GATE_PASSED' && event.event_type !== 'COMPILE_GATE_FAILED') continue;
        if (!isPlainRecord(event.integrity) || !Number.isSafeInteger(event.integrity.task_sequence)
            || Number(event.integrity.task_sequence) < 1) return null;
        const details = isPlainRecord(event.details) ? event.details : {};
        const declaration = isPlainRecord(details.compile_declaration) ? details.compile_declaration : {};
        if (details.compile_command_source !== 'task_local') return null;
        if (declaration.kind === 'command' && typeof declaration.command === 'string')
            return taskCompileDeclaration(declaration.command, undefined, configuredCommand);
        if (declaration.kind === 'not_applicable' && typeof declaration.reason === 'string'
            && (!configuredCommand || configuredCommand === UNCONFIGURED_COMPILE_GATE_COMMAND))
            return taskCompileDeclaration(undefined, declaration.reason, configuredCommand);
        return null;
    }
    return null;
}
