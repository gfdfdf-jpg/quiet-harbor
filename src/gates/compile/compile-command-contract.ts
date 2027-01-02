import * as fs from 'node:fs';
import * as path from 'node:path';
import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';
import { parseCommandChain, splitCommandLine } from '../../core/command-line';
import {
    PACKAGE_MANAGER_EXECUTABLES, PACKAGE_MANAGER_VALUE_OPTIONS, NPM_VALUE_OPTIONS, PNPM_EXEC_VALUE_OPTIONS,
    skipValidationCommandOptions as skipCompileCommandOptions,
    parseValidationRunnerCommandText as parsePackageRunnerCommand,
    resolveValidationCommandDispatch as compileCommandParts
} from '../../core/validation-command-dispatch';
import { inspectValidationCommand, type ValidationCommandPurpose } from '../../core/validation-command-contract';

/**
 * Detect the compile command profile (kind/strategy/label/failure/success profiles).
 * Matches Python get_compile_command_profile exactly.
 */
export function getCompileCommandProfile(command: string) {
    const normalized = (command || '').trim().toLowerCase();
    let kind = 'compile';
    let strategy = 'generic';
    let label = 'compile';

    const testPatterns = [
        /(^|\s)(pytest|nosetests|tox)(\s|$)/,
        /(^|\s)(jest|vitest|ava|mocha)(\s|$)/,
        /(^|\s)(playwright\s+test|cypress\s+run)(\s|$)/,
        /(^|\s)(go\s+test|cargo\s+test|dotnet\s+test)(\s|$)/,
        /(^|\s)(?:\.\/|\.\\)?mvnw(\.cmd)?(\s+.*)?\s+test(\s|$)/,
        /(^|\s)mvn(\s+.*)?\s+test(\s|$)/,
        /(^|\s)(?:\.\/|\.\\)?gradlew(\.bat)?(\s+.*)?\s+test(\s|$)/,
        /(^|\s)gradle(\s+.*)?\s+test(\s|$)/,
        /(^|\s)(npm|pnpm|yarn|bun)(\s+run)?\s+(test(?::[\w:-]+)?|e2e|coverage)(\s|$)/
    ];
    const lintPatterns = [
        /(^|\s)(eslint|stylelint|ruff(\s+check)?|flake8|mypy|pyright|shellcheck|hadolint|ktlint|golangci-lint|phpstan|psalm)(\s|$)/,
        /(^|\s)(npm|pnpm|yarn|bun)(\s+run)?\s+(lint|typecheck|check)(\s|$)/,
        /(^|\s)(cargo\s+clippy|dotnet\s+format|tsc(\s|$).*(--noemit|--no-emit))/
    ];

    if (testPatterns.some(p => p.test(normalized))) {
        kind = 'test'; strategy = 'test'; label = 'test';
    } else if (lintPatterns.some(p => p.test(normalized))) {
        kind = 'lint'; strategy = 'lint'; label = 'lint';
    } else if (/(^|\s)(?:\.\/|\.\\)?mvnw(\.cmd)?(\s|$)/.test(normalized) || /(^|\s)mvn(\s|$)/.test(normalized)) {
        strategy = 'maven'; label = 'maven';
    } else if (/(^|\s)(?:\.\/|\.\\)?gradlew(\.bat)?(\s|$)/.test(normalized) || /(^|\s)gradle(\s|$)/.test(normalized)) {
        strategy = 'gradle'; label = 'gradle';
    } else if (/(^|\s)(npm|pnpm|yarn|bun|npx|vite|webpack|turbo|nx)(\s|$)/.test(normalized)) {
        strategy = 'node'; label = 'node-build';
    } else if (/(^|\s)cargo(\s|$)/.test(normalized)) {
        strategy = 'cargo'; label = 'cargo';
    } else if (/(^|\s)dotnet(\s|$)/.test(normalized)) {
        strategy = 'dotnet'; label = 'dotnet';
    } else if (/(^|\s)go(\s|$)/.test(normalized)) {
        strategy = 'go'; label = 'go';
    }

    let failureProfile, successProfile;
    if (kind === 'test') {
        failureProfile = 'test_failure_console';
        successProfile = 'test_success_console';
    } else if (kind === 'lint') {
        failureProfile = 'lint_failure_console';
        successProfile = 'lint_success_console';
    } else {
        failureProfile = `compile_failure_console_${strategy}`;
        successProfile = 'compile_success_console';
    }

    return { kind, strategy, label, failure_profile: failureProfile, success_profile: successProfile };
}

export interface CompileCommandContractOptions {
    purpose?: ValidationCommandPurpose;
    fullSuiteCommand?: string | null;
    allowFullTestCompileCommand?: boolean;
    allowFullTestCompileCommandReason?: string | null;
    allowUnconfiguredSentinel?: boolean;
}

export function getCompileInvocationProfile(tokens: readonly string[]) {
    return getCompileCommandProfile(compileProfileCommand(tokens.map(token => token.replace(/\\/gu, '/').toLowerCase()), tokens));
}

function literalInvocationIdentity(tokens: readonly string[]): string {
    return JSON.stringify(tokens.map((token, index) => index === 0 && process.platform === 'win32'
        ? path.win32.normalize(token).toLowerCase() : token));
}

function isMavenExecutableToken(token: string): boolean {
    const normalized = path.posix.basename(token);
    return ['mvn', 'mvn.cmd', 'mvnw', 'mvnw.cmd'].includes(normalized);
}

function isGradleExecutableToken(token: string): boolean {
    const normalized = path.posix.basename(token);
    return ['gradle', 'gradle.bat', 'gradlew', 'gradlew.bat'].includes(normalized);
}

const MAVEN_VALUE_OPTIONS = new Set([
    '-f', '--file', '-s', '--settings', '-gs', '--global-settings', '-t', '--toolchains',
    '-gt', '--global-toolchains', '-l', '--log-file', '-P', '--activate-profiles', '-pl', '--projects',
    '-rf', '--resume-from', '-b', '--builder', '-T', '--threads', '--color', '--metadata-update-policy'
]);
const GRADLE_VALUE_OPTIONS = new Set([
    '-p', '--project-dir', '-g', '--gradle-user-home', '-I', '--init-script', '--project-cache-dir',
    '--include-build', '-b', '--build-file', '-c', '--settings-file', '-D', '--system-prop',
    '-P', '--project-prop', '--console', '--warning-mode', '--max-workers', '--priority', '--update-locks',
    '--configuration-cache-problems', '--configuration-cache-max-problems',
    '-F', '--dependency-verification', '-M', '--write-verification-metadata'
]);
const TEST_SUBCOMMAND_EXECUTABLES = new Set(['playwright', 'cypress', 'go', 'cargo', 'dotnet']);
function findCompileToolExecutableIndex(
    tokens: readonly string[], matches: (token: string) => boolean, rawTokens: readonly string[] = tokens
): number {
    const { executableIndex } = compileCommandParts(tokens, rawTokens);
    return executableIndex < tokens.length && matches(tokens[executableIndex]) ? executableIndex : -1;
}

function hasMavenSkipTestsFlag(tokens: readonly string[]): boolean {
    let skipTests = false;
    let skipAllTests = false;
    for (const token of tokens) {
        const property = /^-D(skipTests|maven\.test\.skip)(?:=(.*))?$/u.exec(token);
        if (!property) continue;
        const enabled = property[2] === undefined || property[2].toLowerCase() === 'true';
        if (property[1] === 'skipTests') skipTests = enabled;
        else skipAllTests = enabled;
    }
    return skipTests || skipAllTests;
}

function getMavenLifecycleViolation(tokens: readonly string[], rawTokens: readonly string[]): string | null {
    const executableIndex = findCompileToolExecutableIndex(tokens, isMavenExecutableToken, rawTokens);
    if (executableIndex < 0) {
        return null;
    }
    const testBoundPhases = new Set(['test', 'package', 'verify', 'install', 'deploy']);
    const contractTokens: string[] = [];
    for (let index = executableIndex + 1; index < tokens.length; index += 1) {
        const token = rawTokens[index];
        if (token === '-D' || token === '--define') contractTokens.push('-D' + (rawTokens[++index] || ''));
        else if (MAVEN_VALUE_OPTIONS.has(token)) index += 1;
        else contractTokens.push(token.startsWith('--define=') ? '-D' + token.slice('--define='.length) : token);
    }
    const skipTests = hasMavenSkipTestsFlag(contractTokens);
    const violatingGoal = contractTokens.find((goal) => testBoundPhases.has(goal.toLowerCase()) && (goal.toLowerCase() === 'test' || !skipTests));
    if (!violatingGoal) {
        return null;
    }
    return `Maven phase '${violatingGoal}' is test-bound; use 'compile' or 'test-compile' for compile-gate, or move this command to task-test validation.`;
}

function hasGradleExcludedTestTask(tokens: readonly string[]): boolean {
    return getGradleExcludedTestTasks(tokens).length > 0;
}

function getGradleTaskName(token: string): string {
    return token.split(':').filter(Boolean).pop() || token;
}

function getGradleProjectPath(token: string): string {
    const normalized = String(token || '').trim();
    if (!normalized.includes(':')) {
        return '';
    }
    const lastColonIndex = normalized.lastIndexOf(':');
    return lastColonIndex > 0 ? normalized.slice(0, lastColonIndex) : '';
}

function getGradleExcludedTestTasks(tokens: readonly string[]): string[] {
    const excludedTasks: string[] = [];
    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (GRADLE_VALUE_OPTIONS.has(token)) {
            index += 1;
            continue;
        }
        let excludedTask: string | null = null;
        if (token === '-x' || token === '--exclude-task') {
            excludedTask = tokens[++index] || null;
        } else if (token.startsWith('--exclude-task=')) {
            excludedTask = token.slice('--exclude-task='.length);
        }
        excludedTask = excludedTask?.replace(/\\/g, '/').toLowerCase() || null;
        if (excludedTask && getGradleTaskName(excludedTask) === 'test') {
            excludedTasks.push(excludedTask);
        }
    }
    return excludedTasks;
}

function isGradleBuildTaskTestExcluded(buildTask: string, excludedTestTasks: readonly string[]): boolean {
    if (excludedTestTasks.includes('test')) {
        return true;
    }
    const projectPath = getGradleProjectPath(buildTask);
    return projectPath !== '' && excludedTestTasks.some((excludedTask) => (
        getGradleTaskName(excludedTask) === 'test'
        && getGradleProjectPath(excludedTask) === projectPath
    ));
}

function getGradleTaskTokensForContract(tokens: readonly string[], executableIndex: number): string[] {
    const tasks: string[] = [];
    const rawTokens = tokens.slice(executableIndex + 1);
    for (let index = 0; index < rawTokens.length; index += 1) {
        const token = rawTokens[index];
        if (GRADLE_VALUE_OPTIONS.has(token) || token === '-x' || token === '--exclude-task') {
            index += 1;
            continue;
        }
        if (token.startsWith('--exclude-task=')) {
            continue;
        }
        if (token.startsWith('-')) {
            continue;
        }
        tasks.push(token.replace(/\\/g, '/').toLowerCase());
    }
    return tasks;
}

function isGradleTestTokenOnlyExcluded(tokens: readonly string[], rawTokens: readonly string[]): boolean {
    const executableIndex = findCompileToolExecutableIndex(tokens, isGradleExecutableToken, rawTokens);
    if (executableIndex < 0 || !hasGradleExcludedTestTask(rawTokens.slice(executableIndex + 1))) {
        return false;
    }
    return !getGradleTaskTokensForContract(rawTokens, executableIndex)
        .map(getGradleTaskName)
        .includes('test');
}

function getGradleLifecycleViolation(tokens: readonly string[], rawTokens: readonly string[]): string | null {
    const executableIndex = findCompileToolExecutableIndex(tokens, isGradleExecutableToken, rawTokens);
    if (executableIndex < 0) {
        return null;
    }
    const taskTokens = getGradleTaskTokensForContract(rawTokens, executableIndex);
    const taskNames = taskTokens.map(getGradleTaskName);
    if (taskNames.includes('test')) {
        return "Gradle task 'test' runs tests; use 'assemble', 'classes', or 'testClasses' for compile-gate, or move this command to task-test validation.";
    }
    if (taskNames.includes('check')) {
        return "Gradle task 'check' is a verification lifecycle task; use 'assemble', 'classes', or 'testClasses' for compile-gate, or move this command to task-test validation.";
    }
    const excludedTestTasks = getGradleExcludedTestTasks(rawTokens.slice(executableIndex + 1));
    const buildTasks = taskTokens.filter((task) => getGradleTaskName(task) === 'build');
    const hasUnexcludedBuildTask = buildTasks.some((task) => !isGradleBuildTaskTestExcluded(task, excludedTestTasks));
    if (hasUnexcludedBuildTask) {
        return "Gradle task 'build' normally depends on test/check tasks; use 'assemble', 'classes', or 'build -x test' for compile-gate, or move this command to task-test validation.";
    }
    return null;
}

function assessCompileCommandContract(
    command: string,
    options: CompileCommandContractOptions = {}
): { hints: string[]; matchesConfiguredSuite: boolean } {
    const trimmedCommand = String(command || '').trim();
    if (!trimmedCommand) return { hints: [], matchesConfiguredSuite: false };
    const commands = parseCommandChain(command);
    const violations: string[] = [];
    let matchesConfiguredSuite = false;
    const configuredFullSuiteTokens = splitCommandLine(options.fullSuiteCommand || '');
    const configuredFullSuiteIdentity = literalInvocationIdentity(configuredFullSuiteTokens);
    for (const commandTokens of commands) {
        const tokens = commandTokens.map((token) => token.replace(/\\/g, '/').toLowerCase());
        if (configuredFullSuiteTokens.length && literalInvocationIdentity(commandTokens) === configuredFullSuiteIdentity) {
            matchesConfiguredSuite = true;
            violations.push('matches the configured task-test validation command');
        }
        const { executableIndexes, commandText, delegatedTokens } = compileCommandParts(tokens, commandTokens);
        if (configuredFullSuiteTokens.length && executableIndexes.some((index) => index > 0
            && literalInvocationIdentity(commandTokens.slice(index)) === configuredFullSuiteIdentity)) {
            matchesConfiguredSuite = true;
            violations.push('matches the configured task-test validation command');
        }
        if (delegatedTokens) {
            // WSL --exec delegates argv, not executable shell text; never join or reparse its data.
            commands.push(delegatedTokens);
            continue;
        }
        if (commandText !== undefined) {
            // These operands are executable text; ordinary argv values remain data.
            for (const delegated of parsePackageRunnerCommand(commandText)) commands.push(delegated);
            continue;
        }
        const profile = getCompileCommandProfile(compileProfileCommand(tokens, commandTokens));
        if (profile.kind === 'test' && findCompileToolExecutableIndex(tokens, isMavenExecutableToken, commandTokens) < 0
            && !isGradleTestTokenOnlyExcluded(tokens, commandTokens)) {
            violations.push('is classified as a test command');
        }
        const mavenViolation = getMavenLifecycleViolation(tokens, commandTokens);
        if (mavenViolation) violations.push(mavenViolation);
        const gradleViolation = getGradleLifecycleViolation(tokens, commandTokens);
        if (gradleViolation) violations.push(gradleViolation);
    }
    return { hints: [...new Set(violations)], matchesConfiguredSuite };
}

export function getCompileCommandContractHints(command: string, options: CompileCommandContractOptions = {}): string[] {
    return assessCompileCommandContract(command, options).hints;
}

function compileProfileCommand(tokens: readonly string[], rawTokens: readonly string[]): string {
    const { executable, args, rawArgs } = compileCommandParts(tokens, rawTokens);
    let commandArgs: string[] = [];
    if (PACKAGE_MANAGER_EXECUTABLES.has(executable)) {
        const valueOptions = executable === 'npm' ? NPM_VALUE_OPTIONS
            : executable === 'pnpm' ? PNPM_EXEC_VALUE_OPTIONS : PACKAGE_MANAGER_VALUE_OPTIONS;
        const scriptIndex = skipCompileCommandOptions(rawArgs, 1, valueOptions);
        commandArgs = args[0] === 'run' ? [args[0], args[scriptIndex] || ''] : args.slice(0, 1);
    } else if (TEST_SUBCOMMAND_EXECUTABLES.has(executable)) {
        commandArgs = args.slice(0, 1);
    } else if (/^(?:python(?:\d+(?:\.\d+)*)?|py)$/u.test(executable)) {
        commandArgs = pythonModuleArguments(rawArgs);
    }
    return [executable, ...commandArgs].map(compileProfileArgument).join(' ');
}

function pythonModuleArguments(args: readonly string[]): string[] {
    for (let index = 0; index < args.length; index += 1) {
        const token = args[index];
        if (token === '-' || token === '--' || !token.startsWith('-')) return [];
        if (token === '--check-hash-based-pycs') {
            index += 1;
            continue;
        }
        const argumentOption = /^-[bBdEhiIOPqRsSuvVx]*([cmWX])(.*)$/u.exec(token);
        if (!argumentOption) continue;
        if (argumentOption[1] === 'c') return [];
        if (argumentOption[1] === 'm') return ['-m', argumentOption[2] || args[index + 1] || ''];
        if (!argumentOption[2]) index += 1;
    }
    return [];
}

function compileProfileArgument(token: string): string {
    if (!/\s/u.test(token)) return token;
    // Profiling must not treat whitespace inside one argv value as command separators.
    return JSON.stringify(token).replace(/\s/gu, (character) => (
        '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
    ));
}

function validateCompileCommandContract(
    command: string,
    rulePath: string,
    options: CompileCommandContractOptions
): void {
    const assessment = assessCompileCommandContract(command, options);
    const violations: string[] = assessment.matchesConfiguredSuite
        ? ['matches the configured task-test validation command'] : [];
    if (options.purpose && options.purpose !== 'compile') violations.push('declared purpose is not compile');
    if (violations.length === 0) {
        return;
    }
    if (options.allowFullTestCompileCommand === true && String(options.allowFullTestCompileCommandReason || '').trim()) {
        return;
    }
    throw new Error(
        `Compile command must not run the full test suite in ${rulePath}: ${command}. `
        + `Reason: ${violations.join(' ')}. `
        + 'Use a compile/build/type-check command for compile-gate and run selected task tests through task-test-validation. '
        + 'If this repository has no separate compile command, rerun with --allow-full-test-compile-command and --allow-full-test-compile-command-reason after explicit operator approval.'
    );
}

export function validateCompileGateCommand(
    command: string,
    sourceLabel: string,
    options: CompileCommandContractOptions = {}
): void {
    const trimmedCommand = String(command || '').trim();
    if (!trimmedCommand) {
        throw new Error(`Compile command is missing in ${sourceLabel}.`);
    }
    if (trimmedCommand === UNCONFIGURED_COMPILE_GATE_COMMAND) {
        if (options.allowUnconfiguredSentinel) {
            return;
        }
        throw new Error(`Compile command is unconfigured in ${sourceLabel}: ${UNCONFIGURED_COMPILE_GATE_COMMAND}`);
    }
    if (/^\s*<[^>]+>\s*$/.test(trimmedCommand)) {
        throw new Error(`Compile command placeholder is unresolved in ${sourceLabel}: ${trimmedCommand}`);
    }
    const admission = inspectValidationCommand(command, 'compile', { allowConjunction: true });
    if (!admission.supported) throw new Error(`Invalid compile command in ${sourceLabel}: ${admission.violation}`);
    validateCompileCommandContract(trimmedCommand, sourceLabel, options);
}

/**
 * Extract compile commands from a markdown rules file.
 * Matches Python get_compile_commands.
 */
export function getCompileCommands(rulePath: string, options: CompileCommandContractOptions = {}): string[] {
    const content = fs.readFileSync(rulePath, 'utf8');
    const lines = content.split(/\r?\n/);
    if (!lines.length) throw new Error(`Commands file is empty: ${rulePath}`);

    let sectionIndex = -1;
    for (let idx = 0; idx < lines.length; idx++) {
        if (lines[idx].trim() === '### Compile Gate (Mandatory)') {
            sectionIndex = idx;
            break;
        }
    }
    if (sectionIndex < 0) throw new Error(`Section '### Compile Gate (Mandatory)' not found in ${rulePath}`);

    let fenceStart = -1;
    for (let idx = sectionIndex + 1; idx < lines.length; idx++) {
        const stripped = lines[idx].trim();
        if (stripped.startsWith('```')) { fenceStart = idx; break; }
        if (stripped.startsWith('### ')) break;
    }
    if (fenceStart < 0) {
        throw new Error(`Code fence with compile command not found under '### Compile Gate (Mandatory)' in ${rulePath}`);
    }

    const commands = [];
    for (let idx = fenceStart + 1; idx < lines.length; idx++) {
        const stripped = lines[idx].trim();
        if (stripped.startsWith('```')) break;
        if (!stripped || stripped.startsWith('#')) continue;
        commands.push(stripped);
    }

    if (!commands.length) {
        throw new Error(`Compile command is missing under '### Compile Gate (Mandatory)' in ${rulePath}`);
    }

    for (const command of commands) {
        validateCompileGateCommand(command, rulePath, options);
    }

    return commands;
}
