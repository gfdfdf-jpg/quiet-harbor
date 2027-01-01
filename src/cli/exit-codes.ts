// Stable CLI exit codes. Automation depends on these numeric values staying fixed.

export const EXIT_SUCCESS = 0;
export const EXIT_GENERAL_FAILURE = 1;
export const EXIT_USAGE_ERROR = 2;
export const EXIT_GATE_FAILURE = 3;
export const EXIT_VALIDATION_FAILURE = 4;
export const EXIT_LOCK_CONTENTION = 5;
export const EXIT_PRECONDITION_FAILURE = 6;
export const EXIT_OFFLINE_BLOCKED = 7;
export const EXIT_SIGNAL_INTERRUPT = 130;

const USAGE_PATTERNS: ReadonlyArray<string | RegExp> = [
    'Unsupported command:',
    'Unknown gate:',
    /must be one of:/i,
    /is required(?! but was not found)/i,
    /is invalid\b/i,
    /Expected one of\b/i,
    'Provide git commit arguments',
    'must not be empty',
    /unknown option/i,
    /Unrecognised option/i,
    'Stage must be one of:',
    /^Usage:/
];

const LOCK_CONTENTION_PATTERNS: ReadonlyArray<string | RegExp> = [
    'Another lifecycle operation is already running',
    'Timed out acquiring file lock:'
];

const PRECONDITION_PATTERNS: ReadonlyArray<string | RegExp> = [
    'No write permission for this folder:',
    'Deployed bundle not found:',
    'Garda runtime build output not found',
    'Source Parity Violation:',
    /not found in PATH\b/
];

const OFFLINE_BLOCKED_PATTERNS: ReadonlyArray<string | RegExp> = [
    'offline mode is active'
];

const VALIDATION_PATTERNS: ReadonlyArray<string | RegExp> = [
    'Workspace doctor detected validation failures',
    /manifest.*DRIFT/i,
    /manifest.*INVALID/i
];

function matchesAny(message: string, patterns: ReadonlyArray<string | RegExp>): boolean {
    for (const pattern of patterns) {
        if (typeof pattern === 'string') {
            if (message.includes(pattern)) {
                return true;
            }
        } else {
            if (pattern.test(message)) {
                return true;
            }
        }
    }

    return false;
}

export function classifyErrorExitCode(error: unknown): number {
    if (error instanceof Error && error.name === 'GateFailureError') {
        return EXIT_GATE_FAILURE;
    }
    const message = error instanceof Error ? error.message : String(error ?? '');

    if (matchesAny(message, LOCK_CONTENTION_PATTERNS)) return EXIT_LOCK_CONTENTION;
    if (matchesAny(message, OFFLINE_BLOCKED_PATTERNS))  return EXIT_OFFLINE_BLOCKED;
    if (matchesAny(message, PRECONDITION_PATTERNS))     return EXIT_PRECONDITION_FAILURE;
    if (matchesAny(message, USAGE_PATTERNS))            return EXIT_USAGE_ERROR;
    if (matchesAny(message, VALIDATION_PATTERNS))       return EXIT_VALIDATION_FAILURE;

    return EXIT_GENERAL_FAILURE;
}
