import { parseMavenFocusedCommand } from './review-focused-command-maven';
import { parseFocusedCommandSyntax } from './review-focused-command-tokenizer';

const REVIEWER_FOCUSED_EXECUTION_SIGNAL_PATTERN =
    /(?:^|[\s/\\._:-])(?:test|spec|check|lint|validat|verif|audit|bench)[a-z0-9]*(?=$|[\s/\\._:=#-])|(?:^|[\s/\\._:-])(?:vitest|jest|mocha|ava|tap|pytest|rspec|phpunit|pest|bats|prove|busted|playwright|cypress|spectral|ajv|eslint|tsc|hyperfine)(?=$|[\s/\\._:=#-])/iu;
const REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN =
    /^(?:pytest|spectral|ajv|eslint|tsc|vitest|jest|mocha|ava|tap|rspec|phpunit|pest|bats|prove|busted|playwright|cypress|hyperfine)$/iu;
const REVIEWER_DIRECT_VALIDATION_RUNNER_SUBCOMMANDS: Readonly<Record<string, readonly string[]>> = {
    ajv: ['validate'],
    cypress: ['run'],
    playwright: ['test'],
    spectral: ['lint'],
    vitest: ['run']
};
export const REVIEWER_GENERIC_RUNTIME_PATTERN =
    /^(?:node(?:\.exe)?|deno|python(?:3)?|ruby|perl|php|tsx|ts-node|java|powershell|pwsh|bash|sh|zsh)$/iu;
export const REVIEWER_PACKAGE_MANAGER_PATTERN = /^(?:npm(?:\.cmd|\.exe)?|pnpm|yarn|bun|bundle|poetry|pipenv)$/iu;
export const REVIEWER_PACKAGE_EXEC_WRAPPER_PATTERN = /^(?:npx|bunx)$/iu;
const REVIEWER_BUILD_OR_VALIDATION_TOOL_PATTERN = /^(?:mvnw?|gradlew?|dotnet|go|cargo|make|just|mix|swift|dart|flutter|zig|lein|stack|cabal|rebar3|openssl)$/iu;
const REVIEWER_NODE_FOUNDATION_TEST_WRAPPER_PATTERN = /^scripts\/node-foundation\/build-scripts\.cjs$/iu;
export const REVIEWER_DIRECT_TEST_TARGET_PATTERN =
    /^(?:tests?\/.*|(?:.*\/)?[^/]+\.(?:test|spec)\.(?:c|m)?[jt]sx?)$/iu;
const REVIEWER_FOCUSED_OPTION_WITH_VALUE_PATTERN =
    /^(?:-k|-m|-t|-g|--grep|--filter|--test-name-pattern|--testnamepattern|--config|--project|--selectprojects|--testpathignorepatterns|--testpathpattern|--include|--exclude|--match|--pattern)$/iu;
const REVIEWER_FOCUSED_LITERAL_SELECTOR_OPTION_PATTERN =
    /^(?:-k|-t|-g|--grep|--filter|--test-name-pattern|--testnamepattern|--testpathignorepatterns|--testpathpattern|--match|--pattern)$/iu;
const REVIEWER_FOCUSED_OPTION_WITH_SCALAR_VALUE_PATTERN =
    /^(?:--bail|--color|--maxworkers|--pretty|--threads|--verbose)$/iu;
const REVIEWER_FOCUSED_SCALAR_OPTION_VALUE_PATTERN = /^(?:false|true|\d+)$/iu;
const REVIEWER_NODE_LOADER_OPTION_NAMES = new Set([
    '--import', '--require', '-r', '--loader', '--experimental-loader'
]);
export const REVIEWER_NODE_LOADER_MODULE_PATTERN = /^(?:[a-z0-9_.-][a-z0-9_./ -]*|@[a-z0-9_.-]+\/[a-z0-9_./ -]+)$/iu;

export function normalizeFocusedTargetPath(value: string): string {
    return value.replace(/\\/gu, '/').replace(/^(?:\.\/)+/u, '');
}

export function getFocusedCommandTokens(command: string): string[] {
    return parseFocusedCommandSyntax(command).tokens;
}

export function normalizeFocusedOptionName(token: string): string {
    return token.toLowerCase().split('=', 1)[0];
}

export interface FocusedNodeLoaderOperand {
    optionIndex: number;
    valueIndex: number | null;
    value: string;
}

export function getFocusedNodeLoaderOperands(tokens: readonly string[]): FocusedNodeLoaderOperand[] {
    if (!/^node(?:\.exe)?$/iu.test(tokens[0] || '')) return [];
    const operands: FocusedNodeLoaderOperand[] = [];
    for (let index = 1; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === '--' || !token.startsWith('-')) break;
        if (REVIEWER_NODE_LOADER_OPTION_NAMES.has(normalizeFocusedOptionName(token))) {
            const equalsIndex = token.indexOf('=');
            const valueIndex = equalsIndex < 0 && tokens[index + 1] && !tokens[index + 1].startsWith('-')
                ? index + 1 : null;
            operands.push({
                optionIndex: index,
                valueIndex,
                value: normalizeFocusedTargetPath(equalsIndex >= 0 ? token.slice(equalsIndex + 1) : valueIndex == null ? '' : tokens[valueIndex])
            });
            if (valueIndex != null) index = valueIndex;
        } else if (!token.includes('=') && (
            REVIEWER_FOCUSED_OPTION_WITH_VALUE_PATTERN.test(token)
            || REVIEWER_FOCUSED_OPTION_WITH_SCALAR_VALUE_PATTERN.test(token)
                && REVIEWER_FOCUSED_SCALAR_OPTION_VALUE_PATTERN.test(tokens[index + 1] || '')
        )) {
            index += 1;
        }
    }
    return operands;
}

export function findNextFocusedCommandToken(tokens: readonly string[], startIndex: number): number {
    for (let index = startIndex; index < tokens.length; index += 1) {
        if (tokens[index] !== '--' && !tokens[index].startsWith('-')) {
            return index;
        }
    }
    return -1;
}

function isFocusedExecutionSignalToken(token: string): boolean {
    return REVIEWER_FOCUSED_EXECUTION_SIGNAL_PATTERN.test(token);
}

function isFocusedNodeValidationOption(firstToken: string, token: string): boolean {
    return /^node(?:\.exe)?$/iu.test(firstToken) && (token === '--test' || token === '--check');
}

interface FocusedRuntimeInvocation {
    hasValidationRunner: boolean;
    nodeValidationMode: boolean;
    runnerTokenIndexes: readonly number[];
}

export function getFocusedRuntimeInvocation(tokens: readonly string[]): FocusedRuntimeInvocation {
    const firstToken = tokens[0] || '';
    const options = parseFocusedCommandOptions(tokens);
    const programIndex = options.programIndex;
    const optionEnd = Math.min(
        options.terminatorIndex >= 0 ? options.terminatorIndex : tokens.length,
        programIndex >= 0 ? programIndex : tokens.length
    );
    const prefixOptions = [...options.optionIndexes].filter((index) => index > 0 && index < optionEnd);
    const moduleFlagIndex = prefixOptions.find((index) => tokens[index] === '-m');
    if (moduleFlagIndex !== undefined) {
        return {
            hasValidationRunner: /^python(?:3)?$/iu.test(firstToken)
                && REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN.test(tokens[moduleFlagIndex + 1] || ''),
            nodeValidationMode: false,
            runnerTokenIndexes: [0, moduleFlagIndex, moduleFlagIndex + 1]
        };
    }
    if (prefixOptions.some((index) => isFocusedNodeValidationOption(firstToken, tokens[index]))) {
        return { hasValidationRunner: true, nodeValidationMode: true, runnerTokenIndexes: [0] };
    }
    if (programIndex < 0) {
        return { hasValidationRunner: false, nodeValidationMode: false, runnerTokenIndexes: [0] };
    }
    const program = normalizeFocusedTargetPath(tokens[programIndex]);
    const runnerTokenIndexes = [0];
    if (!REVIEWER_DIRECT_TEST_TARGET_PATTERN.test(program)) {
        runnerTokenIndexes.push(programIndex);
    }
    if (REVIEWER_NODE_FOUNDATION_TEST_WRAPPER_PATTERN.test(program)) {
        const commandIndex = programIndex + 1;
        if (commandIndex < tokens.length) runnerTokenIndexes.push(commandIndex);
        return {
            hasValidationRunner: commandIndex < tokens.length
                && !tokens[commandIndex].startsWith('-') && isFocusedExecutionSignalToken(tokens[commandIndex]),
            nodeValidationMode: false,
            runnerTokenIndexes
        };
    }
    return {
        hasValidationRunner: !program.startsWith('-')
            && !REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN.test(program)
            && isFocusedExecutionSignalToken(program),
        nodeValidationMode: false,
        runnerTokenIndexes
    };
}

export function focusedCommandHasValidationRunner(command: string): boolean {
    const tokens = getFocusedCommandTokens(command);
    const mavenCommand = parseMavenFocusedCommand(tokens);
    if (mavenCommand) return !mavenCommand.unsafeReason;
    const firstToken = tokens[0] || '';
    if (REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN.test(firstToken)) {
        return true;
    }
    if (REVIEWER_GENERIC_RUNTIME_PATTERN.test(firstToken)) {
        return getFocusedRuntimeInvocation(tokens).hasValidationRunner;
    }
    if (REVIEWER_PACKAGE_MANAGER_PATTERN.test(firstToken) || REVIEWER_PACKAGE_EXEC_WRAPPER_PATTERN.test(firstToken)) {
        let runnerIndex = findNextFocusedCommandToken(tokens, 1);
        if (runnerIndex < 0) {
            return false;
        }
        if (/^(?:run|exec|dlx|x)$/iu.test(tokens[runnerIndex])) {
            runnerIndex = findNextFocusedCommandToken(tokens, runnerIndex + 1);
        }
        return runnerIndex >= 0 && (
            REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN.test(tokens[runnerIndex])
            || isFocusedExecutionSignalToken(tokens[runnerIndex])
        );
    }
    if (REVIEWER_BUILD_OR_VALIDATION_TOOL_PATTERN.test(firstToken)) {
        const runnerIndex = findNextFocusedCommandToken(tokens, 1);
        return runnerIndex >= 0 && isFocusedExecutionSignalToken(tokens[runnerIndex]);
    }
    const localProgramPath = firstToken.replace(/\\/gu, '/');
    return /(?:^|\/)\.?[^/]*[a-z0-9][^/]*$/iu.test(localProgramPath)
        && localProgramPath.includes('/')
        && isFocusedExecutionSignalToken(localProgramPath);
}

function isDirectValidationRunnerSubcommand(runner: string, token: string): boolean {
    return (REVIEWER_DIRECT_VALIDATION_RUNNER_SUBCOMMANDS[runner.toLowerCase()] || [])
        .includes(token.toLowerCase());
}

function consumeGenericRuntimeTokens(tokens: readonly string[], consumedIndexes: Set<number>): void {
    for (const index of getFocusedRuntimeInvocation(tokens).runnerTokenIndexes) consumedIndexes.add(index);
}

function consumePackageManagerTokens(tokens: readonly string[], consumedIndexes: Set<number>): void {
    consumedIndexes.add(0);
    let runnerIndex = findNextFocusedCommandToken(tokens, 1);
    if (runnerIndex >= 0 && /^(?:run|exec|dlx|x)$/iu.test(tokens[runnerIndex])) {
        consumedIndexes.add(runnerIndex);
        runnerIndex = findNextFocusedCommandToken(tokens, runnerIndex + 1);
    }
    if (runnerIndex >= 0) {
        consumedIndexes.add(runnerIndex);
    }
}

export function getFocusedRunnerTokenIndexes(tokens: readonly string[]): Set<number> {
    const consumedIndexes = new Set<number>();
    const firstToken = tokens[0] || '';
    if (REVIEWER_DIRECT_VALIDATION_RUNNER_PATTERN.test(firstToken)) {
        consumedIndexes.add(0);
        if (isDirectValidationRunnerSubcommand(firstToken, tokens[1] || '')) {
            consumedIndexes.add(1);
        }
    } else if (REVIEWER_GENERIC_RUNTIME_PATTERN.test(firstToken)) {
        consumeGenericRuntimeTokens(tokens, consumedIndexes);
    } else if (REVIEWER_PACKAGE_MANAGER_PATTERN.test(firstToken) || REVIEWER_PACKAGE_EXEC_WRAPPER_PATTERN.test(firstToken)) {
        consumePackageManagerTokens(tokens, consumedIndexes);
    } else if (REVIEWER_BUILD_OR_VALIDATION_TOOL_PATTERN.test(firstToken)) {
        consumedIndexes.add(0);
        const runnerIndex = findNextFocusedCommandToken(tokens, 1);
        if (runnerIndex >= 0) {
            consumedIndexes.add(runnerIndex);
        }
    } else if (!REVIEWER_DIRECT_TEST_TARGET_PATTERN.test(firstToken)) {
        consumedIndexes.add(0);
    }
    return consumedIndexes;
}

export interface FocusedCommandOptionParseResult {
    consumedIndexes: ReadonlySet<number>;
    literalSelectorValueIndexes: ReadonlySet<number>;
    optionIndexes: ReadonlySet<number>;
    terminatorIndex: number;
    programIndex: number;
    positionalBoundaryIndex: number;
}

export function parseFocusedCommandOptions(tokens: readonly string[]): FocusedCommandOptionParseResult {
    const consumedIndexes = new Set<number>();
    const literalSelectorValueIndexes = new Set<number>();
    const optionIndexes = new Set<number>();
    const firstToken = tokens[0] || '';
    const loaderOperands = getFocusedNodeLoaderOperands(tokens);
    let forwardingDelimiterAvailable = REVIEWER_PACKAGE_MANAGER_PATTERN.test(firstToken);
    let nodeValidationOptionPresent = false;
    let programIndex = -1;
    let terminatorIndex = -1;
    let positionalBoundaryIndex = -1;
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token === '--') {
            if (!forwardingDelimiterAvailable) {
                terminatorIndex = index;
                positionalBoundaryIndex = index;
                if (programIndex < 0 && index + 1 < tokens.length) programIndex = index + 1;
                break;
            }
            forwardingDelimiterAvailable = false;
            continue;
        }
        if (index > 0 && programIndex < 0) {
            if (!token.startsWith('-')) {
                programIndex = index;
                if (nodeValidationOptionPresent) {
                    positionalBoundaryIndex = index;
                    break;
                }
            } else if (isFocusedNodeValidationOption(firstToken, token)) {
                nodeValidationOptionPresent = true;
            }
        }
        if (token.startsWith('-')) optionIndexes.add(index);
        const loader = loaderOperands.find((operand) => operand.optionIndex === index);
        if (loader) {
            consumedIndexes.add(index);
            if (loader.valueIndex != null) {
                consumedIndexes.add(loader.valueIndex);
                index = loader.valueIndex;
            }
            continue;
        }
        if (token.includes('=')
            && REVIEWER_FOCUSED_LITERAL_SELECTOR_OPTION_PATTERN.test(normalizeFocusedOptionName(token))) {
            literalSelectorValueIndexes.add(index);
        }
        if (
            REVIEWER_FOCUSED_OPTION_WITH_VALUE_PATTERN.test(token)
            && !token.includes('=')
            && index + 1 < tokens.length
        ) {
            consumedIndexes.add(index);
            consumedIndexes.add(index + 1);
            if (REVIEWER_FOCUSED_LITERAL_SELECTOR_OPTION_PATTERN.test(token)) {
                literalSelectorValueIndexes.add(index + 1);
            }
            index += 1;
            continue;
        }
        if (
            REVIEWER_FOCUSED_OPTION_WITH_SCALAR_VALUE_PATTERN.test(token)
            && !token.includes('=')
            && REVIEWER_FOCUSED_SCALAR_OPTION_VALUE_PATTERN.test(tokens[index + 1] || '')
        ) {
            consumedIndexes.add(index);
            consumedIndexes.add(index + 1);
            index += 1;
        }
    }
    return { consumedIndexes, literalSelectorValueIndexes, optionIndexes, terminatorIndex, programIndex, positionalBoundaryIndex };
}
