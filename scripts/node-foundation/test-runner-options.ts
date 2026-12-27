const GARDA_SHARDS_OPTION = '--garda-shards';
const GARDA_SHARD_CONCURRENCY_OPTION = '--garda-shard-concurrency';
const GARDA_SHARD_LOG_DIR_OPTION = '--garda-shard-log-dir';
const GARDA_DURATION_FILE_OPTION = '--garda-duration-file';
// A suite's own watchdog, for example the slow packaging suite; the environment override still wins.
const GARDA_SHARD_TIMEOUT_MS_OPTION = '--garda-shard-timeout-ms';
const GARDA_OPTIONS = [
    GARDA_SHARDS_OPTION,
    GARDA_SHARD_CONCURRENCY_OPTION,
    GARDA_SHARD_LOG_DIR_OPTION,
    GARDA_SHARD_TIMEOUT_MS_OPTION,
    GARDA_DURATION_FILE_OPTION
] as const;

const NODE_TEST_OPTIONS_WITH_VALUE = new Set<string>([
    '--test-name-pattern',
    '--test-skip-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--test-concurrency',
    '--test-timeout',
    '--test-shard',
    '--watch-path'
]);
const NODE_TEST_PARTIAL_SELECTION_OPTIONS = [
    '--test-name-pattern',
    '--test-skip-pattern',
    '--test-only',
    '--test-shard'
] as const;

export interface ForwardedTestArgs {
    optionArgs: string[];
    fileTargets: string[];
    requestedShardCount: number | null;
    requestedShardConcurrency: number | null;
    requestedShardLogDir: string | null;
    requestedDurationFile: string | null;
    requestedShardTimeoutMs: number | null;
}

function matchesOption(arg: string, optionName: string): boolean {
    return arg === optionName || arg.startsWith(`${optionName}=`);
}

export function hasExplicitNodeTestOption(optionArgs: string[], optionName: string): boolean {
    return optionArgs.some((arg) => matchesOption(arg, optionName));
}

function readOptionValue(args: string[], index: number, optionName: string): { value: string; consumedNext: boolean; } {
    const arg = args[index];
    if (arg.startsWith(`${optionName}=`)) {
        return { value: arg.slice(optionName.length + 1), consumedNext: false };
    }
    const value = args[index + 1];
    if (!value) {
        throw new Error(`Missing value for ${optionName}.`);
    }
    return { value, consumedNext: true };
}

export function parsePositiveInteger(value: string, label: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`${label} must be a positive integer.`);
    }
    return parsed;
}

export function parseNonNegativeInteger(value: string, label: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`${label} must be a non-negative integer.`);
    }
    return parsed;
}

function applyGardaOption(args: ForwardedTestArgs, optionName: typeof GARDA_OPTIONS[number], value: string): void {
    switch (optionName) {
        case GARDA_SHARDS_OPTION:
            args.requestedShardCount = parsePositiveInteger(value, optionName);
            break;
        case GARDA_SHARD_CONCURRENCY_OPTION:
            args.requestedShardConcurrency = parsePositiveInteger(value, optionName);
            break;
        case GARDA_SHARD_LOG_DIR_OPTION:
            args.requestedShardLogDir = value;
            break;
        case GARDA_SHARD_TIMEOUT_MS_OPTION:
            args.requestedShardTimeoutMs = parsePositiveInteger(value, optionName);
            break;
        case GARDA_DURATION_FILE_OPTION:
            args.requestedDurationFile = value;
            break;
    }
}

export function splitForwardedTestArgs(forwardedArgs: string[]): ForwardedTestArgs {
    const result: ForwardedTestArgs = {
        optionArgs: [],
        fileTargets: [],
        requestedShardCount: null,
        requestedShardConcurrency: null,
        requestedShardLogDir: null,
        requestedDurationFile: null,
        requestedShardTimeoutMs: null
    };
    const { optionArgs, fileTargets } = result;
    let expectsOptionValue = false;
    let positionalOnly = false;

    for (let index = 0; index < forwardedArgs.length; index += 1) {
        const arg = forwardedArgs[index];
        if (expectsOptionValue) {
            optionArgs.push(arg);
            expectsOptionValue = false;
            continue;
        }

        if (positionalOnly) {
            fileTargets.push(arg);
            continue;
        }

        if (arg === '--') {
            optionArgs.push(arg);
            positionalOnly = true;
            continue;
        }

        const gardaOption = GARDA_OPTIONS.find((optionName) => matchesOption(arg, optionName));
        if (gardaOption) {
            const { value, consumedNext } = readOptionValue(forwardedArgs, index, gardaOption);
            applyGardaOption(result, gardaOption, value);
            if (consumedNext) {
                index += 1;
            }
            continue;
        }

        if (arg.startsWith('--')) {
            optionArgs.push(arg);
            if (!arg.includes('=') && NODE_TEST_OPTIONS_WITH_VALUE.has(arg)) {
                expectsOptionValue = true;
            }
            continue;
        }

        if (arg.startsWith('-') && arg !== '-') {
            optionArgs.push(arg);
            continue;
        }

        fileTargets.push(arg);
    }

    if (expectsOptionValue) {
        throw new Error(`Missing value for Node test option '${optionArgs[optionArgs.length - 1]}'.`);
    }

    return result;
}

export function findPartialTestSelectionOption(optionArgs: readonly string[]): string | null {
    for (const arg of optionArgs) {
        const matchedOption = NODE_TEST_PARTIAL_SELECTION_OPTIONS.find((option) => matchesOption(arg, option));
        if (matchedOption) {
            return matchedOption;
        }
    }
    return null;
}
