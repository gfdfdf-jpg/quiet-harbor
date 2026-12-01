export const TASK_ID_POSITIONAL_RE = /^T-[A-Z0-9-]+$/i;
const BOOLEAN_GATE_OPTIONS = new Set([
    '--allow-plan-drift',
    '--as-json',
    '--answers-stdin',
    '--behavior-changed',
    '--changelog-updated',
    '--clear-dead-marker',
    '--compact',
    '--confirm',
    '--confirm-updated',
    '--discard',
    '--dry-run',
    '--emit-metrics',
    '--hunk-level',
    '--include-details',
    '--include-untracked',
    '--orchestrator-work',
    '--reopen',
    '--review-output-stdin',
    '--sensitive-reviewed',
    '--sensitive-scope-reviewed',
    '--use-staged',
    '--workflow-config-work'
]);
const HELP_PREFERRED_VALUE_OPTIONS = new Set([
    '--task-id'
]);

function isHelpFlag(argument: string): boolean {
    return argument === '-h' || argument === '--help';
}

function isVersionFlag(argument: string): boolean {
    return argument === '-v' || argument === '--version';
}

function canFlagConsumeNextValue(argument: string): boolean {
    return !argument.includes('=')
        && !BOOLEAN_GATE_OPTIONS.has(argument)
        && !isHelpFlag(argument)
        && !isVersionFlag(argument);
}

function buildTaskIdSyntaxMistake(
    kind: 'flag' | 'positional',
    taskId: string | null
): { kind: 'flag' | 'positional'; taskId: string | null } {
    return {
        kind,
        taskId
    };
}

function extractTaskIdFromLegacyFlag(argument: string, nextValue: string | null): string | null {
    if (argument === '--task') {
        return nextValue && TASK_ID_POSITIONAL_RE.test(nextValue) ? nextValue : null;
    }
    if (argument.startsWith('--task=')) {
        const rawValue = argument.slice('--task='.length).trim();
        return rawValue && TASK_ID_POSITIONAL_RE.test(rawValue) ? rawValue : null;
    }
    return null;
}

function isPositionalTaskId(argument: string): boolean {
    return !argument.startsWith('-') && TASK_ID_POSITIONAL_RE.test(argument);
}

export function getTaskIdSyntaxMistake(
    argv: readonly string[]
): { kind: 'flag' | 'positional'; taskId: string | null } | null {
    for (let index = 0; index < argv.length;) {
        const argument = String(argv[index] || '').trim();
        if (!argument) {
            index += 1;
            continue;
        }

        const nextValue = index + 1 < argv.length && !String(argv[index + 1] || '').startsWith('-')
            ? String(argv[index + 1] || '').trim()
            : null;
        const legacyTaskId = extractTaskIdFromLegacyFlag(argument, nextValue);
        if (legacyTaskId !== null || argument === '--task' || argument.startsWith('--task=')) {
            return buildTaskIdSyntaxMistake('flag', legacyTaskId);
        }

        if (argument.startsWith('-')) {
            index += canFlagConsumeNextValue(argument) && nextValue ? 2 : 1;
            continue;
        }

        if (isPositionalTaskId(argument)) {
            return buildTaskIdSyntaxMistake('positional', argument);
        }
        index += 1;
    }

    return null;
}

export function hasStandaloneGateHelpFlag(argv: readonly string[]): boolean {
    for (let index = 0; index < argv.length; index += 1) {
        const argument = String(argv[index] || '').trim();
        if (!isHelpFlag(argument)) {
            continue;
        }
        const previous = String(argv[index - 1] || '').trim();
        if (previous.startsWith('-') && canFlagConsumeNextValue(previous)) {
            if (
                HELP_PREFERRED_VALUE_OPTIONS.has(previous)
                && index === argv.length - 1
            ) {
                return true;
            }
            continue;
        }
        return true;
    }
    return false;
}
