import { captureWorkspacePlannedFiles, assertWorkspacePlannedFilesCurrent } from '../../core/workspace-planned-files';
import { filterBuildOutputScopePaths } from '../../core/build-output-paths';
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
import { isPlainRecord } from '../../core/records';
import { parseJsonText } from '../../core/json';
import { invocationFileExists } from '../../core/invocation-file-observation';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPathRealpathInsideRoot } from '../../core/paths';
import { STACK_SIGNALS } from '../../materialization/project-discovery';
import { countFileLines, stringSha256, normalizePath, joinOrchestratorPath } from '../shared/helpers';
import { canonicalPathList, pathListSha256 } from '../shared/canonical-path-list';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { parseNumstatZ, type GitNumstatEntry } from '../../core/git-path-output';
import {
    readStagedBlobFingerprints,
    type StagedBlobFingerprints
} from '../../core/staged-index-fingerprints';
import {
    buildGitChangeClassificationEvidence,
    classifyGitChanges,
    collectGitChangeClassificationSnapshot,
    deriveGitChangeClassification,
    normalizeGitRepoRelativePath,
    selectGitChangeClassificationLayers,
    type GitChangeClassificationEvidence,
    type GitChangeClassificationResult,
    type GitChangeClassificationSnapshot,
    type GitChangeLayer
} from '../../core/git-change-classification';
import { isGeneratedOrchestratorLockPath } from '../locks/generated-lock-paths';
import { splitGeneratedRuntimeControlPlaneArtifacts } from '../shared/generated-runtime-artifacts';
import { isOrchestratorSourceCheckout } from '../protected-control-plane/protected-control-plane';
import { getSafeWorktreePathState } from '../workspace/worktree-path-state';
import {
    getSplitCheckpointWorkspaceSnapshot,
    parseSplitCheckpointDetectionSource,
    resolveAuthenticatedSplitCheckpointPreflightScope
} from '../split-required/split-checkpoint-scope';

const ADVISORY_MANIFEST_MAX_BYTES = 1024 * 1024;

// Project current, successful gate evidence into advisory commands; this does not authorize any gate.
export function currentTaskBuildCoverageCommands(options: {
    preflightSha256: string | null;
    compileCurrent: boolean;
    compileDetails?: Record<string, unknown> | null;
    testCurrent: boolean;
    testStatus: unknown;
    testCommand: unknown;
}): string[] {
    const compile = options.compileDetails;
    const commands = options.compileCurrent && options.preflightSha256
        && compile?.preflight_hash_sha256 === options.preflightSha256
        && compile.compile_command_source === 'task_local' && compile.status === 'PASSED' && compile.exit_code === 0
        && Array.isArray(compile.compile_commands)
        && compile.compile_commands.every(command => typeof command === 'string')
        ? [...compile.compile_commands] : [];
    if (options.testCurrent && options.testStatus === 'PASSED' && typeof options.testCommand === 'string')
        commands.push(options.testCommand);
    return commands;
}

// Advisory only: project manifests identify independent roots; a source file's extension alone does not.
export function uncoveredCompileRoots(command: string | null, files: readonly string[], repoRoot: string,
    gitChanges: readonly Pick<GitChangeClassificationEvidence['file_classifications'][number], 'path' | 'change_kind'>[] = [],
    passedTaskCommands: readonly string[] = []): string | null {
    const updated = new Map<string, boolean>();
    for (const change of gitChanges) {
        const added = ['added', 'untracked', 'copied', 'renamed'].includes(change.change_kind);
        updated.set(change.path, updated.get(change.path) === true || added);
    }
    const manifestText = (root: string, marker: string): string =>
        readValidationFile(repoRoot, path.posix.join(root, marker), ADVISORY_MANIFEST_MAX_BYTES).bytes.toString('utf8');
    const manifestAt = (root: string, marker = 'package.json'): Record<string, unknown> | null => {
        try {
            const value = parseJsonText(manifestText(root, marker));
            return isPlainRecord(value) ? value : null;
        } catch { return null; }
    };
    const localProjectFile = (root: string, file: string): boolean => {
        const project = path.join(repoRoot, root);
        const candidate = path.join(project, file);
        return isPathRealpathInsideRoot(repoRoot, candidate) && isPathRealpathInsideRoot(project, candidate)
            && invocationFileExists(candidate);
    };
    const buildScript = /^(?:build|compile|typecheck)(?::.*)?$/u;
    const applications = files.flatMap(file => {
        const manifest = normalizeGitRepoRelativePath(file);
        if (!manifest || updated.get(manifest) === false) return [];
        const stack = STACK_SIGNALS.find(signal => signal.pattern.test(manifest));
        if (!stack || ['Containerization', 'TypeScript'].includes(stack.name)
            || /(?:^|\/)(?:requirements[^/]*\.txt|settings\.gradle(?:\.kts)?)$/u.test(manifest)) return [];
        const root = path.posix.dirname(manifest);
        const marker = path.posix.basename(manifest);
        if (marker === 'package.json') {
            const pkg = manifestAt(root);
            // An uninspectable manifest stays unconfirmed. Script names alone do not identify an application.
            if (pkg) {
                const hasEntry = ['bin', 'main', 'exports'].some(key => {
                    const value = pkg[key];
                    return (typeof value === 'string' && !!value.trim())
                        || (isPlainRecord(value) && Object.keys(value).length > 0)
                        || (key === 'exports' && Array.isArray(value) && value.some(item =>
                            typeof item === 'string' && !!item.trim()));
                });
                if (!hasEntry && !['index.js', 'index.html', 'server.js'].some(entry => localProjectFile(root, entry))) {
                    const scripts = pkg.scripts;
                    const namesLocalEntry = isPlainRecord(scripts) && [scripts.start, scripts.dev].some(script => {
                        if (typeof script !== 'string') return false;
                        try {
                            const steps = parsePackageRunnerCommand(script);
                            if (steps.length !== 1 || steps[0].length < 2 || steps[0][0] !== 'node'
                                || steps[0][1].startsWith('-')) return false;
                            const entry = normalizeGitRepoRelativePath(steps[0][1]);
                            return entry !== null && localProjectFile(root, entry);
                        } catch { return false; }
                    });
                    if (!namesLocalEntry) return [];
                }
            }
        }
        let cargoCoverageUnconfirmed = false;
        if (marker === 'Cargo.toml') {
            try {
                // Read only literal labels. An escaped key needs TOML semantics, not an affirmative inference.
                const tokens = [
                    /^[\t ]*\[[\t ]*(?:(package|"package"|'package')[\t ]*\]|(workspace|"workspace"|'workspace')[\t ]*(?:\]|[.][^\r\n]*\]))[\t ]*(?:#.*)?$/u,
                    /^[\t ]*(?:(package|"package"|'package')|(workspace|"workspace"|'workspace'))[\t ]*(?:\.|=[\t ]*\{)/u,
                    /^[\t ]*(?:\[[\t ]*)?("(?:\\[^\r\n]|[^"\\\r\n])*")[\t ]*(?=[.\]=])/u,
                    /^[\t ]*\[[^\r\n]*\][\t ]*(?:#.*)?$/u,
                    /"""(?:\\[\s\S]|[^"\\]|"{1,2}(?!"))*"{3,5}|'''[\s\S]*?'{3,5}/u,
                    /"""|'''|"(?:\\[^\r\n]|[^"\\\r\n])*"|'[^'\r\n]*'|#[^\r\n]*/u
                ].map(pattern => pattern.source).join('|');
                let explicitPackage = false;
                let packageKeySeen = false;
                let workspace = false;
                let opaque = false;
                let topLevel = true;
                for (const [token, packageHeader, workspaceHeader, packageKey, workspaceKey, quotedKey] of
                    manifestText(root, marker).matchAll(new RegExp(tokens, 'gmu'))) {
                    if (token === '"""' || token === "'''") { opaque = true; break; }
                    const table = token.trimStart().startsWith('[');
                    explicitPackage ||= Boolean(packageHeader);
                    packageKeySeen ||= topLevel && Boolean(packageKey);
                    workspace ||= Boolean(workspaceHeader) || (topLevel && Boolean(workspaceKey));
                    opaque ||= (topLevel || table) && quotedKey?.includes('\\') === true;
                    if (table) topLevel = false;
                }
                if (!explicitPackage && !packageKeySeen && !opaque) return [];
                cargoCoverageUnconfirmed = !explicitPackage || workspace || opaque;
            } catch { cargoCoverageUnconfirmed = true; }
        }
        return [{ manifest, marker, root, stack: stack.name, cargoCoverageUnconfirmed }];
    });
    if (!applications.length) return null;
    const rootManifest = manifestAt('.') ?? {};
    // A package script name is not proof: confirm only a literal local compiler/build invocation.
    const localPackageCompile = (script: unknown, root: string): boolean => {
        try {
            const first = Array.isArray(script) ? script
                : typeof script === 'string' ? parsePackageRunnerCommand(script)[0] : undefined;
            if (first?.[0] !== 'tsc' || !first.slice(1).every(arg => arg === '--noEmit')) return false;
            const config = manifestAt(root, 'tsconfig.json');
            if (!config || config.extends !== undefined || config.references !== undefined
                || (isPlainRecord(config.compilerOptions) && config.compilerOptions.noCheck === true)) return false;
            // Explicit files are not changed by include/exclude globs; require the declared entry itself.
            const main = manifestAt(root)?.main;
            const entry = typeof main === 'string' ? main.replace(/^\.\//u, '') : '';
            return /\.(?:tsx?|mts|cts)$/u.test(entry) && !/\.d\.(?:ts|mts|cts)$/u.test(entry)
                && normalizeGitRepoRelativePath(entry) === entry && localProjectFile(root, entry)
                && Array.isArray(config.files) && config.files.every(input =>
                    typeof input === 'string' && normalizeGitRepoRelativePath(input) !== null)
                && config.files.some(input => input.replace(/^\.\//u, '') === entry);
        } catch { return false; }
    };
    const covers = (text: string, app: typeof applications[number], expandRootScript = true): boolean => {
        const { manifest, marker, root } = app;
        let steps: string[][];
        try { steps = expandRootScript ? parseCommandChain(text) : parsePackageRunnerCommand(text); } catch { return false; }
        return (expandRootScript ? steps : steps.slice(0, 1)).some(step => {
            const [executable, ...args] = step;
            const runner = executable.replace(/\.(?:cmd|exe)$/u, '');
            const exact = (...expected: string[]) => args.length === expected.length
                && expected.every((argument, index) => args[index] === argument);
            if (runner === 'tsc' && root === '.' && marker === 'package.json')
                return localPackageCompile(step, root);
            if (runner === 'npm') {
                // Consume only the documented shapes; extra flags or script operands remain unconfirmed.
                const operands: string[] = [];
                const dirs: string[] = [];
                let all = false;
                let pretest = false;
                for (let index = 0; index < args.length; index += 1) {
                    const arg = args[index];
                    if (arg === '--prefix') {
                        const value = args[++index];
                        if (!value || value.startsWith('-') || operands.length) return false;
                        dirs.push(value);
                    } else if (arg === '--workspaces') all = true;
                    else if (arg === '--ignore-scripts=false' && !operands.length) pretest = true;
                    else if (arg === '--ignore-scripts' || arg === '--ignore-scripts=true') pretest = false;
                    else if (arg.startsWith('-')) return false;
                    else operands.push(arg);
                }
                const script = operands.length === 2 && operands[0] === 'run' ? operands[1]
                    : operands.length === 1 && operands[0] === 'test' ? 'test' : '';
                if (!script) return false;
                const child = marker === 'package.json' ? manifestAt(root) ?? {} : {};
                const scriptText = isPlainRecord(child.scripts) ? child.scripts[script] : undefined;
                const hasBuild = buildScript.test(script) && typeof scriptText === 'string' && localPackageCompile(scriptText, root);
                if (dirs.length) return !all && hasBuild && dirs.every(dir => dir === root || dir === root + '/');
                if (all) {
                    const patterns = isPlainRecord(rootManifest.workspaces) ? rootManifest.workspaces.packages : rootManifest.workspaces;
                    try {
                        return hasBuild && Array.isArray(patterns)
                            && patterns.every(pattern => typeof pattern === 'string' && !pattern.startsWith('!'))
                            && patterns.some(pattern => path.posix.matchesGlob(root, pattern.replace(/^\.\//u, '')));
                    } catch { return false; }
                }
                if (root === '.' && hasBuild) return true;
                const scripts = rootManifest.scripts;
                return expandRootScript && isPlainRecord(scripts)
                    && typeof scripts[script] === 'string' && !!scripts[script].trim()
                    && [scripts[script], ...(pretest && script === 'test' ? [scripts.pretest] : [])]
                        .some(value => typeof value === 'string' && covers(value, app, false));
            }
            // Native tools are recognized only in transparent, exact forms.
            if (runner === 'swift' && marker === 'Package.swift')
                return (root === '.' && exact('build')) || exact('build', '--package-path', root);
            if (runner === 'cargo' && marker === 'Cargo.toml')
                return root !== '.' && !app.cargoCoverageUnconfirmed
                    && ['build', 'check'].some(goal => exact(goal, '--manifest-path', manifest));
            if (/^mvnw?$/u.test(runner) && marker === 'pom.xml')
                return ['compile', 'test-compile', 'test'].some(goal =>
                    (root === '.' && exact(goal)) || exact('-f', manifest, goal));
            if (/^gradlew?(?:\.bat)?$/u.test(runner) && /^build\.gradle(?:\.kts)?$/u.test(marker))
                return ['build', 'assemble', 'classes'].some(goal =>
                    (root === '.' && exact(goal)) || exact('-p', root, goal));
            return runner === 'dotnet' && /\.(?:slnx?|csproj|fsproj|vbproj)$/u.test(marker) && exact('build', manifest);
        });
    };
    const missing = applications.filter(app => !covers(command ?? '', app));
    if (!missing.length) return null;
    const names = (roots: typeof applications): string => [...new Set(roots.map(({ root, stack }) => stack + ' (' + root.replace(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => '\\u{' + character.codePointAt(0)!.toString(16) + '}') + ')'))].join(', ');
    const taskOnly = missing.filter(app => passedTaskCommands.some(passed => covers(passed, app)));
    return 'Configured build coverage is unconfirmed for ' + names(missing) + '. '
        + (taskOnly.length ? 'Successful build coverage for this task only: ' + names(taskOnly) + '. ' : '')
        + 'Check workspace scripts and builds run before tests; do not repeat an already completed build. '
        + (passedTaskCommands.length === 0
            ? 'Only if coverage is missing, use compile-gate --compile-command "<additional-build-command>". This also runs the configured build again. '
            : taskOnly.length < missing.length
                ? 'Check the successful task commands for ' + names(missing.filter(app => !taskOnly.includes(app))) + '. Build only modules still missing. '
                : '')
        + 'If needed, update with garda workflow set --target-root "." --compile-gate-command "<command>".';
}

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

/** @deprecated Legacy diagnostic name; these hints never authorize or reject execution. */
export const getCompileCommandContractViolations = getCompileCommandContractHints;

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

/**
 * Get output stats (warning and error line counts).
 */
export function getOutputStats(lines: string[]) {
    let warningLines = 0;
    let errorLines = 0;
    for (const line of lines) {
        if (/\bwarning\b/i.test(line)) warningLines++;
        if (/\berror\b/i.test(line)) errorLines++;
    }
    return { warningLines, errorLines };
}

/**
 * Extract the "new" file path from a numstat path-spec column.
 * Handles rename syntax: "old => new" and "{old => new}/suffix".
 */
export function extractNewPathFromNumstat(pathSpec: string): string {
    if (!pathSpec.includes(' => ')) return pathSpec;

    // Brace-style: "prefix/{old => new}/suffix" or "{old => new}"
    const braceMatch = pathSpec.match(/^(.*?)\{[^}]* => ([^}]*)\}(.*)$/);
    if (braceMatch) {
        return braceMatch[1] + braceMatch[2] + braceMatch[3];
    }

    // Simple style: "old => new"
    const arrowIndex = pathSpec.indexOf(' => ');
    return pathSpec.substring(arrowIndex + 4);
}

function getWorktreeContentFingerprint(repoRoot: string, relativePath: string): string {
    const normalized = normalizePath(relativePath);
    if (!normalized) {
        return 'missing';
    }
    const state = getSafeWorktreePathState(repoRoot, normalized);
    switch (state.status) {
        case 'file':
            return `worktree:file:${state.size ?? 0}:${state.sha256 || 'UNHASHABLE'}`;
        case 'directory':
            return 'worktree:dir';
        case 'symbolic_link':
            return [
                'worktree:symlink',
                state.size ?? 0,
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0,
                state.target_sha256 || 'UNHASHABLE'
            ].join(':');
        case 'unreviewable_symlink':
            return [
                'worktree:unreviewable_symlink',
                state.size ?? 0,
                state.link_sha256 || 'UNHASHABLE',
                state.target_status || 'unknown',
                state.target_path || '',
                state.target_mode ?? 0,
                state.target_size ?? 0
            ].join(':');
        case 'outside_repo':
            return 'outside_repo';
        case 'special':
            return 'worktree:other';
        case 'missing':
        default:
            return 'missing';
    }
}

export function buildScopeContentFingerprint(
    repoRoot: string,
    source: string,
    changedFiles: string[],
    stagedBlobFingerprints?: StagedBlobFingerprints
): string | null {
    if (parseSplitCheckpointDetectionSource(source)) {
        if (changedFiles.length === 0) {
            return stringSha256('');
        }
        return getSplitCheckpointWorkspaceSnapshot(repoRoot, source, changedFiles).scope_content_sha256;
    }
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(source);
    const normalizedChangedFiles = canonicalPathList(changedFiles.map((entry) => normalizePath(entry)).filter(Boolean));
    const resolvedStagedBlobFingerprints = useStaged
        ? stagedBlobFingerprints || readStagedBlobFingerprints(repoRoot, normalizedChangedFiles)
        : undefined;
    const fingerprintEntries = normalizedChangedFiles
        .map((relativePath) => {
            const stagedFingerprint = useStaged
                ? resolvedStagedBlobFingerprints?.get(relativePath) || null
                : null;
            return `${relativePath}:${stagedFingerprint || getWorktreeContentFingerprint(repoRoot, relativePath)}`;
        });
    return stringSha256(fingerprintEntries.join('\n'));
}

export interface WorkspaceSnapshotGitGeneration {
    readonly repo_root: string;
    readPlannedScope(): void;
    readClassification(explicitUntrackedPaths: readonly string[]): GitChangeClassificationResult;
    readNumstat(useStaged: boolean): readonly GitNumstatEntry[];
    readStagedBlobFingerprints(relativePaths: readonly string[]): StagedBlobFingerprints;
}

const workspaceSnapshotGitGenerations = new WeakSet<WorkspaceSnapshotGitGeneration>();

function runWorkspaceSnapshotGitNumstat(repoRoot: string, args: string[], failMsg: string): GitNumstatEntry[] {
    const result = spawnSyncWithTimeout('git', ['-C', String(repoRoot), ...args], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 50 * 1024 * 1024
    });
    if (result.timedOut) {
        throw new Error(`${failMsg} git timed out after ${DEFAULT_GIT_TIMEOUT_MS} ms.`);
    }
    if (result.error) {
        throw new Error(`${failMsg} ${result.error.message || result.error}`);
    }
    if (result.status !== 0 || result.signal || typeof result.stdout !== 'string') {
        const errText = String(result.stderr || '').trim();
        throw new Error(`${failMsg} git exited with code ${result.status}. ${errText}`);
    }
    return parseNumstatZ(String(result.stdout || ''));
}

function normalizeGenerationPaths(relativePaths: readonly string[]): string[] {
    return [...new Set(
        relativePaths
            .map((filePath) => normalizeGitRepoRelativePath(filePath))
            .filter((filePath): filePath is string => filePath !== null)
    )].sort();
}

export function createWorkspaceSnapshotGitGeneration(repoRoot: string): WorkspaceSnapshotGitGeneration {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const plannedFiles = captureWorkspacePlannedFiles(resolvedRepoRoot);
    const assertCurrent = () => assertWorkspacePlannedFilesCurrent(resolvedRepoRoot, plannedFiles);
    let classificationSnapshot: GitChangeClassificationSnapshot | null = null;
    const classifications = new Map<string, GitChangeClassificationResult>();
    const numstatByTarget = new Map<boolean, readonly GitNumstatEntry[]>();

    function readClassificationSnapshot(): GitChangeClassificationSnapshot {
        assertCurrent();
        classificationSnapshot ??= collectGitChangeClassificationSnapshot(resolvedRepoRoot, {
            plannedFiles, timeoutMs: DEFAULT_GIT_TIMEOUT_MS
        });
        return classificationSnapshot;
    }

    const generation = Object.freeze({
        repo_root: normalizePath(resolvedRepoRoot),
        readPlannedScope: assertCurrent,
        readClassification(explicitUntrackedPaths: readonly string[]): GitChangeClassificationResult {
            assertCurrent();
            const normalizedPaths = normalizeGenerationPaths(explicitUntrackedPaths);
            const key = normalizedPaths.join('\0');
            const cached = classifications.get(key);
            if (cached) return cached;
            const classification = deriveGitChangeClassification(
                resolvedRepoRoot,
                readClassificationSnapshot(),
                normalizedPaths, plannedFiles
            );
            classifications.set(key, classification);
            return classification;
        },
        readNumstat(useStaged: boolean): readonly GitNumstatEntry[] {
            assertCurrent();
            const cached = numstatByTarget.get(useStaged);
            if (cached) return cached;
            if (readClassificationSnapshot().classification.changes.length === 0) {
                const empty = Object.freeze([] as GitNumstatEntry[]);
                numstatByTarget.set(useStaged, empty);
                return empty;
            }
            const args = ['diff', '--numstat', '-z', '--diff-filter=ACDMRTUXB', useStaged ? '--cached' : 'HEAD'];
            const rows = Object.freeze(runWorkspaceSnapshotGitNumstat(
                resolvedRepoRoot,
                args,
                'Failed to collect changed files snapshot.'
            ).map((entry) => Object.freeze(entry)));
            numstatByTarget.set(useStaged, rows);
            return rows;
        },
        readStagedBlobFingerprints(relativePaths: readonly string[]): StagedBlobFingerprints {
            const snapshot = readClassificationSnapshot();
            const fingerprints = new Map<string, string>();
            for (const relativePath of normalizeGenerationPaths(relativePaths)) {
                const fingerprint = snapshot.stagedBlobFingerprints.get(relativePath);
                if (fingerprint) fingerprints.set(relativePath, fingerprint);
            }
            return fingerprints;
        }
    });
    workspaceSnapshotGitGenerations.add(generation);
    return generation;
}

function authenticateWorkspaceSnapshotGitGeneration(
    repoRoot: string,
    generation?: WorkspaceSnapshotGitGeneration
): WorkspaceSnapshotGitGeneration | null {
    if (!generation) return null;
    if (
        !workspaceSnapshotGitGenerations.has(generation)
        || path.resolve(generation.repo_root) !== path.resolve(repoRoot)
    ) {
        throw new Error('Workspace Git generation is not factory-authenticated for the requested repository root.');
    }
    generation.readPlannedScope();
    return generation;
}

/**
 * Get workspace snapshot for scope validation.
 * Matches Python get_workspace_snapshot.
 */
export function getWorkspaceSnapshot(
    repoRoot: string,
    detectionSource: string,
    includeUntracked: boolean,
    explicitChangedFiles: string[],
    gitGeneration?: WorkspaceSnapshotGitGeneration
) {
    const authenticatedGitGeneration = authenticateWorkspaceSnapshotGitGeneration(repoRoot, gitGeneration);
    const source = (detectionSource || 'git_auto').trim().toLowerCase();
    if (parseSplitCheckpointDetectionSource(source)) {
        const snapshot = getSplitCheckpointWorkspaceSnapshot(repoRoot, source, explicitChangedFiles);
        return {
            ...snapshot,
            git_change_classification: null,
            authorized_files: snapshot.changed_files,
            authorized_files_count: snapshot.changed_files_count,
            ignored_build_output_files: [] as string[],
            ignored_build_output_files_count: 0,
            authorized_files_sha256: snapshot.changed_files_sha256
        };
    }
    const useStaged = ['git_staged_only', 'git_staged_plus_untracked'].includes(source);
    if (source === 'git_staged_only') includeUntracked = false;
    const snapshotCacheRelativePath = normalizePath(
        path.relative(repoRoot, joinOrchestratorPath(repoRoot, path.join('runtime', 'cache', 'workspace-snapshot.json')))
    );
    function isInternalSnapshotCachePath(relativePath: string): boolean {
        const normalized = normalizePath(relativePath);
        return !!normalized && normalized === snapshotCacheRelativePath;
    }
    function isIgnoredWorkspaceSnapshotPath(relativePath: string): boolean {
        return isInternalSnapshotCachePath(relativePath) || isGeneratedOrchestratorLockPath(relativePath);
    }
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const generatedRuntimeSplitOptions = { isSourceCheckout };

    const rawExplicitSplit = splitGeneratedRuntimeControlPlaneArtifacts(
        (explicitChangedFiles || []).map((filePath) => {
            const normalizedPath = normalizePath(filePath);
            return normalizedPath ? path.posix.normalize(normalizedPath) : '';
        }),
        generatedRuntimeSplitOptions
    );
    const allNormalizedExplicit = [...new Set(
        rawExplicitSplit.reviewableFiles
            .map((f: string) => normalizeGitRepoRelativePath(f))
            .filter((f): f is string => f !== null)
    )]
        .filter((item: string) => !isIgnoredWorkspaceSnapshotPath(item))
        .sort();
    const explicitSplit = splitGeneratedRuntimeControlPlaneArtifacts(allNormalizedExplicit, generatedRuntimeSplitOptions);
    const normalizedExplicit = filterBuildOutputScopePaths(repoRoot, explicitSplit.reviewableFiles);
    const includedExplicitFiles = new Set(normalizedExplicit);
    const ignoredBuildOutputFiles = source === 'explicit_changed_files'
        ? explicitSplit.reviewableFiles.filter(file => !includedExplicitFiles.has(file)).sort()
        : [];

    const ignoredGeneratedRuntimeFiles = [
        ...rawExplicitSplit.ignoredGeneratedRuntimeFiles,
        ...explicitSplit.ignoredGeneratedRuntimeFiles
    ];
    const changedFileStats: Record<string, { additions: number; deletions: number; changed_lines: number }> = {};

    if (source === 'explicit_changed_files') {
        const selectedGitLayers: GitChangeLayer[] = [
            'staged',
            'unstaged',
            ...(includeUntracked ? ['untracked' as const] : [])
        ];
        const explicitUntrackedPaths = includeUntracked ? normalizedExplicit : [];
        const completeGitClassification = authenticatedGitGeneration
            ? authenticatedGitGeneration.readClassification(explicitUntrackedPaths)
            : classifyGitChanges(repoRoot, {
                timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
                explicitUntrackedPaths
            });
        const explicitLayerClassification = selectGitChangeClassificationLayers(completeGitClassification, {
            layers: selectedGitLayers,
            paths: normalizedExplicit,
            context: `workspace snapshot detection_source=${source}`
        });
        const canonicalSplit = splitGeneratedRuntimeControlPlaneArtifacts(
            explicitLayerClassification.effectiveChangedFiles
                .filter((item) => !isIgnoredWorkspaceSnapshotPath(item)),
            generatedRuntimeSplitOptions
        );
        ignoredGeneratedRuntimeFiles.push(...canonicalSplit.ignoredGeneratedRuntimeFiles);
        const normalizedChanged = canonicalPathList(canonicalSplit.reviewableFiles);
        const normalizedChangedSet = new Set(normalizedChanged);
        const gitChangeClassification = selectGitChangeClassificationLayers(completeGitClassification, {
            layers: selectedGitLayers,
            paths: normalizedChanged,
            context: `workspace snapshot detection_source=${source}`
        });

        let additionsTotal = 0, deletionsTotal = 0;
        if (normalizedExplicit.length > 0) {
            const numstatEntries = authenticatedGitGeneration
                ? authenticatedGitGeneration.readNumstat(false)
                : runWorkspaceSnapshotGitNumstat(
                    repoRoot,
                    // The loop below keeps only scope paths, so a long list never reaches the command line.
                    ['diff', '--numstat', '-z', '--diff-filter=ACDMRTUXB', 'HEAD'],
                    'Failed numstat'
                );
            for (const entry of numstatEntries) {
                const changedPath = normalizePath(entry.path);
                if (!changedPath || isIgnoredWorkspaceSnapshotPath(changedPath)) continue;
                if (!normalizedChangedSet.has(changedPath)) continue;
                const additions = entry.additions ?? 0;
                const deletions = entry.deletions ?? 0;
                additionsTotal += additions;
                deletionsTotal += deletions;
                changedFileStats[changedPath] = {
                    additions,
                    deletions,
                    changed_lines: additions + deletions
                };
            }
        }

        if (includeUntracked) {
            for (const item of gitChangeClassification.untrackedFiles) {
                const additions = countWorktreeFileLines(repoRoot, item);
                additionsTotal += additions;
                changedFileStats[item] = {
                    additions,
                    deletions: 0,
                    changed_lines: additions
                };
            }
        }
        for (const item of normalizedChanged) {
            changedFileStats[item] ??= { additions: 0, deletions: 0, changed_lines: 0 };
        }

        const changedLinesTotal = additionsTotal + deletionsTotal;
        const filesFingerprint = pathListSha256(normalizedChanged);
        const authorizedFilesFingerprint = stringSha256(normalizedExplicit.join('\n'));
        const contentFingerprint = buildScopeContentFingerprint(repoRoot, source, normalizedChanged);
        const scopeFingerprint = stringSha256(
            `${source}|false|${includeUntracked}|${normalizedExplicit.length}|${authorizedFilesFingerprint}|` +
            `${normalizedChanged.length}|${changedLinesTotal}|${filesFingerprint}|${contentFingerprint}`
        );

        return {
            detection_source: source, use_staged: false, include_untracked: !!includeUntracked,
            git_change_classification: buildGitChangeClassificationEvidence(gitChangeClassification),
            authorized_files: normalizedExplicit,
            authorized_files_count: normalizedExplicit.length,
            authorized_files_sha256: authorizedFilesFingerprint,
            changed_files: normalizedChanged, changed_files_count: normalizedChanged.length,
            ignored_build_output_files: ignoredBuildOutputFiles,
            ignored_build_output_files_count: ignoredBuildOutputFiles.length,
            ignored_generated_runtime_files: [...new Set(ignoredGeneratedRuntimeFiles)].sort(),
            ignored_generated_runtime_files_count: new Set(ignoredGeneratedRuntimeFiles).size,
            additions_total: additionsTotal, deletions_total: deletionsTotal,
            changed_lines_total: changedLinesTotal,
            changed_file_stats: changedFileStats,
            changed_files_sha256: filesFingerprint,
            scope_content_sha256: contentFingerprint,
            scope_sha256: scopeFingerprint
        };
    }

    const selectedGitLayers: GitChangeLayer[] = useStaged
        ? ['staged', ...(includeUntracked ? ['untracked' as const] : [])]
        : ['staged', 'unstaged', ...(includeUntracked ? ['untracked' as const] : [])];
    const completeGitClassification = authenticatedGitGeneration
        ? authenticatedGitGeneration.readClassification([])
        : classifyGitChanges(repoRoot, {
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS
        });
    const layerClassification = selectGitChangeClassificationLayers(completeGitClassification, {
        layers: selectedGitLayers,
        context: `workspace snapshot detection_source=${source}`
    });
    const canonicalCandidates = layerClassification.effectiveChangedFiles
        .filter((item) => !isIgnoredWorkspaceSnapshotPath(item));
    const canonicalSplit = splitGeneratedRuntimeControlPlaneArtifacts(
        canonicalCandidates,
        generatedRuntimeSplitOptions
    );
    ignoredGeneratedRuntimeFiles.push(...canonicalSplit.ignoredGeneratedRuntimeFiles);
    const normalizedChanged = canonicalPathList(canonicalSplit.reviewableFiles);
    const normalizedChangedSet = new Set(normalizedChanged);
    const gitChangeClassification = selectGitChangeClassificationLayers(completeGitClassification, {
        layers: selectedGitLayers,
        paths: normalizedChanged,
        context: `workspace snapshot detection_source=${source}`
    });

    const diffArgs = ['diff', '--numstat', '-z', '--diff-filter=ACDMRTUXB'];
    diffArgs.push(useStaged ? '--cached' : 'HEAD');
    const numstatOutput = authenticatedGitGeneration
        ? authenticatedGitGeneration.readNumstat(useStaged)
        : runWorkspaceSnapshotGitNumstat(repoRoot, diffArgs, 'Failed to collect changed files snapshot.');

    // Extract both file names and line counts from the single numstat call
    const diffFileStats: Record<string, { additions: number; deletions: number; changed_lines: number }> = {};
    let additionsTotal = 0, deletionsTotal = 0;
    for (const entry of numstatOutput) {
        const normalizedFilePath = normalizePath(entry.path);
        if (!normalizedFilePath || isIgnoredWorkspaceSnapshotPath(normalizedFilePath)) continue;
        if (!normalizedChangedSet.has(normalizedFilePath)) continue;
        const additions = entry.additions ?? 0;
        const deletions = entry.deletions ?? 0;
        additionsTotal += additions;
        deletionsTotal += deletions;
        diffFileStats[normalizedFilePath] = {
            additions,
            deletions,
            changed_lines: additions + deletions
        };
    }

    if (includeUntracked) {
        for (const item of gitChangeClassification.untrackedFiles) {
            const additions = countWorktreeFileLines(repoRoot, item);
            additionsTotal += additions;
            diffFileStats[item] = {
                additions,
                deletions: 0,
                changed_lines: additions
            };
        }
    }
    for (const item of normalizedChanged) {
        diffFileStats[item] ??= { additions: 0, deletions: 0, changed_lines: 0 };
    }

    const changedLinesTotal = additionsTotal + deletionsTotal;
    const filesFingerprint = pathListSha256(normalizedChanged);
    const contentFingerprint = buildScopeContentFingerprint(
        repoRoot,
        source,
        normalizedChanged,
        useStaged
            ? authenticatedGitGeneration?.readStagedBlobFingerprints(normalizedChanged)
            : undefined
    );
    const scopeFingerprint = stringSha256(
        `${source}|${useStaged}|${includeUntracked}|${normalizedChanged.length}|${changedLinesTotal}|${filesFingerprint}|${contentFingerprint}`
    );

    return {
        detection_source: source, use_staged: useStaged, include_untracked: !!includeUntracked,
        git_change_classification: buildGitChangeClassificationEvidence(gitChangeClassification),
        authorized_files: normalizedChanged,
        authorized_files_count: normalizedChanged.length,
        authorized_files_sha256: filesFingerprint,
        changed_files: normalizedChanged, changed_files_count: normalizedChanged.length,
        ignored_build_output_files: ignoredBuildOutputFiles,
        ignored_build_output_files_count: ignoredBuildOutputFiles.length,
        ignored_generated_runtime_files: [...new Set(ignoredGeneratedRuntimeFiles)].sort(),
        ignored_generated_runtime_files_count: new Set(ignoredGeneratedRuntimeFiles).size,
        additions_total: additionsTotal, deletions_total: deletionsTotal,
        changed_lines_total: changedLinesTotal,
        changed_file_stats: diffFileStats,
        changed_files_sha256: filesFingerprint,
        scope_content_sha256: contentFingerprint,
        scope_sha256: scopeFingerprint
    };
}

function countWorktreeFileLines(repoRoot: string, relativePath: string): number {
    const normalized = normalizePath(relativePath);
    if (!normalized || getSafeWorktreePathState(repoRoot, normalized).status !== 'file') {
        return 0;
    }
    return countFileLines(path.join(repoRoot, normalized));
}

function resolvePreflightContainingGitRoot(preflightPath: string): string {
    let candidate = path.dirname(path.resolve(preflightPath));
    while (true) {
        if (fs.existsSync(path.join(candidate, '.git'))) {
            return candidate;
        }
        const parent = path.dirname(candidate);
        if (parent === candidate) {
            throw new Error('Unable to resolve a git root containing preflight artifact ' + preflightPath + '.');
        }
        candidate = parent;
    }
}

/**
 * Get preflight context for scope validation.
 */
export function getPreflightContext(preflightPath: string, taskId: string) {
    if (!preflightPath || !fs.existsSync(preflightPath)) {
        throw new Error(`Preflight artifact not found: ${preflightPath}`);
    }
    let preflightObject;
    try {
        preflightObject = JSON.parse(fs.readFileSync(preflightPath, 'utf8'));
    } catch {
        throw new Error(`Preflight artifact is not valid JSON: ${preflightPath}`);
    }

    const preflightTaskId = String(preflightObject.task_id || '').trim();
    if (preflightTaskId && preflightTaskId !== taskId) {
        throw new Error(`TaskId '${taskId}' does not match preflight.task_id '${preflightTaskId}'.`);
    }
    if (!('changed_files' in preflightObject)) throw new Error('Preflight field `changed_files` is required.');
    if (!preflightObject.metrics || typeof preflightObject.metrics !== 'object') {
        throw new Error('Preflight field `metrics` is required.');
    }
    const metrics = preflightObject.metrics as Record<string, unknown>;
    if (!preflightObject.required_reviews || typeof preflightObject.required_reviews !== 'object') {
        throw new Error('Preflight field `required_reviews` is required.');
    }

    const preflightChangedFiles: string[] = [...new Set<string>(
        (preflightObject.changed_files || []).map((f: string) => normalizePath(String(f).replace(/\\/g, '/'))).filter(Boolean)
    )].sort();
    const preflightAuthorizedFiles: string[] = [...new Set<string>(
        (Array.isArray(preflightObject.authorized_files)
            ? preflightObject.authorized_files
            : preflightObject.changed_files || [])
            .map((f: string) => normalizePath(String(f).replace(/\\/g, '/')))
            .filter(Boolean)
    )].sort();

    const changedLinesTotal = metrics.changed_lines_total;
    if (typeof changedLinesTotal !== 'number' || changedLinesTotal < 0) {
        throw new Error('Preflight field `metrics.changed_lines_total` is required and must be non-negative.');
    }

    const detectionSource = String(preflightObject.detection_source || 'git_auto').trim() || 'git_auto';
    if (parseSplitCheckpointDetectionSource(detectionSource)) {
        resolveAuthenticatedSplitCheckpointPreflightScope(
            resolvePreflightContainingGitRoot(preflightPath),
            taskId,
            detectionSource,
            preflightChangedFiles
        );
    }
    const includeUntracked = parseSplitCheckpointDetectionSource(detectionSource)
        ? false
        : detectionSource.toLowerCase() !== 'git_staged_only';
    const scopeSha256 = typeof metrics.scope_sha256 === 'string'
        ? metrics.scope_sha256.trim().toLowerCase()
        : null;
    const scopeContentSha256 = typeof metrics.scope_content_sha256 === 'string'
        ? metrics.scope_content_sha256.trim().toLowerCase()
        : null;
    const actualChangedFilesSha256 = typeof metrics.actual_changed_files_sha256 === 'string'
        ? metrics.actual_changed_files_sha256.trim().toLowerCase()
        : null;

    return {
        preflight: preflightObject,
        task_id: taskId,
        detection_source: detectionSource,
        include_untracked: includeUntracked,
        authorized_files: preflightAuthorizedFiles,
        authorized_files_count: preflightAuthorizedFiles.length,
        changed_files: preflightChangedFiles,
        changed_files_count: preflightChangedFiles.length,
        changed_lines_total: changedLinesTotal,
        changed_files_sha256: actualChangedFilesSha256 || pathListSha256(preflightChangedFiles),
        scope_sha256: scopeSha256 || null,
        scope_content_sha256: scopeContentSha256 || null,
        budget_forecast: preflightObject.budget_forecast ?? null
    };
}
