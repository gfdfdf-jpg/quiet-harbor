import * as path from 'node:path';
import { parseCommandChain } from '../../core/command-line';
import { parseValidationRunnerCommandText as parsePackageRunnerCommand } from '../../core/validation-command-dispatch';
import { isPlainRecord } from '../../core/records';
import { parseJsonText } from '../../core/json';
import { invocationFileExists } from '../../core/invocation-file-observation';
import { readValidationFile } from '../../core/project-validation-identity';
import { isPathRealpathInsideRoot } from '../../core/paths';
import {
    normalizeGitRepoRelativePath,
    type GitChangeClassificationEvidence
} from '../../core/git-change-classification';
import { STACK_SIGNALS } from '../../materialization/project-discovery';
import { UNCONFIGURED_COMPILE_GATE_COMMAND } from '../../core/constants';

const ADVISORY_MANIFEST_MAX_BYTES = 1024 * 1024;
/** Start of the advisory, also where a composite command picks it from the compile output. */
export const BUILD_COVERAGE_WARNING_PREFIX = 'Configured build coverage is unconfirmed for ';
const BUILD_SCRIPT = /^(?:build|compile|typecheck)(?::.*)?$/u;

type GitFileChange = Pick<GitChangeClassificationEvidence['file_classifications'][number], 'path' | 'change_kind'>;

interface CompileApplication {
    manifest: string;
    marker: string;
    root: string;
    stack: string;
    cargoCoverageUnconfirmed: boolean;
}

function manifestText(repoRoot: string, root: string, marker: string): string {
    return readValidationFile(repoRoot, path.posix.join(root, marker), ADVISORY_MANIFEST_MAX_BYTES).bytes.toString('utf8');
}

function manifestAt(repoRoot: string, root: string, marker = 'package.json'): Record<string, unknown> | null {
    try {
        const value = parseJsonText(manifestText(repoRoot, root, marker));
        return isPlainRecord(value) ? value : null;
    } catch { return null; }
}

function localProjectFile(repoRoot: string, root: string, file: string): boolean {
    const project = path.join(repoRoot, root);
    const candidate = path.join(project, file);
    return isPathRealpathInsideRoot(repoRoot, candidate) && isPathRealpathInsideRoot(project, candidate)
        && invocationFileExists(candidate);
}

// Script names alone do not identify an application.
function isPackageApplication(repoRoot: string, root: string, pkg: Record<string, unknown>): boolean {
    const hasEntry = ['bin', 'main', 'exports'].some(key => {
        const value = pkg[key];
        return (typeof value === 'string' && !!value.trim())
            || (isPlainRecord(value) && Object.keys(value).length > 0)
            || (key === 'exports' && Array.isArray(value) && value.some(item =>
                typeof item === 'string' && !!item.trim()));
    });
    if (hasEntry || ['index.js', 'index.html', 'server.js'].some(entry => localProjectFile(repoRoot, root, entry))) return true;
    const scripts = pkg.scripts;
    return isPlainRecord(scripts) && [scripts.start, scripts.dev].some(script => {
        if (typeof script !== 'string') return false;
        try {
            const steps = parsePackageRunnerCommand(script);
            if (steps.length !== 1 || steps[0].length < 2 || steps[0][0] !== 'node'
                || steps[0][1].startsWith('-')) return false;
            const entry = normalizeGitRepoRelativePath(steps[0][1]);
            return entry !== null && localProjectFile(repoRoot, root, entry);
        } catch { return false; }
    });
}

/** Whether coverage of this Cargo package stays unconfirmed; null when the manifest declares no package at all. */
function cargoCoverageUnconfirmed(repoRoot: string, root: string, marker: string): boolean | null {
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
            manifestText(repoRoot, root, marker).matchAll(new RegExp(tokens, 'gmu'))) {
            if (token === '"""' || token === "'''") { opaque = true; break; }
            const table = token.trimStart().startsWith('[');
            explicitPackage ||= Boolean(packageHeader);
            packageKeySeen ||= topLevel && Boolean(packageKey);
            workspace ||= Boolean(workspaceHeader) || (topLevel && Boolean(workspaceKey));
            opaque ||= (topLevel || table) && quotedKey?.includes('\\') === true;
            if (table) topLevel = false;
        }
        if (!explicitPackage && !packageKeySeen && !opaque) return null;
        return !explicitPackage || workspace || opaque;
    } catch { return true; }
}

function changedApplications(repoRoot: string, files: readonly string[], gitChanges: readonly GitFileChange[]): CompileApplication[] {
    const updated = new Map<string, boolean>();
    for (const change of gitChanges) {
        const added = ['added', 'untracked', 'copied', 'renamed'].includes(change.change_kind);
        updated.set(change.path, updated.get(change.path) === true || added);
    }
    return files.flatMap(file => {
        const manifest = normalizeGitRepoRelativePath(file);
        if (!manifest || updated.get(manifest) === false) return [];
        const stack = STACK_SIGNALS.find(signal => signal.pattern.test(manifest));
        if (!stack || ['Containerization', 'TypeScript'].includes(stack.name)
            || /(?:^|\/)(?:requirements[^/]*\.txt|settings\.gradle(?:\.kts)?)$/u.test(manifest)) return [];
        const root = path.posix.dirname(manifest);
        const marker = path.posix.basename(manifest);
        if (marker === 'package.json') {
            const pkg = manifestAt(repoRoot, root);
            // An uninspectable manifest stays unconfirmed.
            if (pkg && !isPackageApplication(repoRoot, root, pkg)) return [];
        }
        const cargoUnconfirmed = marker === 'Cargo.toml' ? cargoCoverageUnconfirmed(repoRoot, root, marker) : false;
        if (cargoUnconfirmed === null) return [];
        return [{ manifest, marker, root, stack: stack.name, cargoCoverageUnconfirmed: cargoUnconfirmed }];
    });
}

// A package script name is not proof: confirm only a literal local compiler/build invocation.
function localPackageCompile(repoRoot: string, script: unknown, root: string): boolean {
    try {
        const first = Array.isArray(script) ? script
            : typeof script === 'string' ? parsePackageRunnerCommand(script)[0] : undefined;
        if (first?.[0] !== 'tsc' || !first.slice(1).every(arg => arg === '--noEmit')) return false;
        const config = manifestAt(repoRoot, root, 'tsconfig.json');
        if (!config || config.extends !== undefined || config.references !== undefined
            || (isPlainRecord(config.compilerOptions) && config.compilerOptions.noCheck === true)) return false;
        // Explicit files are not changed by include/exclude globs; require the declared entry itself.
        const main = manifestAt(repoRoot, root)?.main;
        const entry = typeof main === 'string' ? main.replace(/^\.\//u, '') : '';
        return /\.(?:tsx?|mts|cts)$/u.test(entry) && !/\.d\.(?:ts|mts|cts)$/u.test(entry)
            && normalizeGitRepoRelativePath(entry) === entry && localProjectFile(repoRoot, root, entry)
            && Array.isArray(config.files) && config.files.every(input =>
                typeof input === 'string' && normalizeGitRepoRelativePath(input) !== null)
            && config.files.some(input => input.replace(/^\.\//u, '') === entry);
    } catch { return false; }
}

// Consume only the documented shapes; extra flags or script operands remain unconfirmed.
function parseNpmScriptRun(args: readonly string[]): { script: string; dirs: string[]; all: boolean; pretest: boolean } | null {
    const operands: string[] = [];
    const dirs: string[] = [];
    let all = false;
    let pretest = false;
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === '--prefix') {
            const value = args[++index];
            if (!value || value.startsWith('-') || operands.length) return null;
            dirs.push(value);
        } else if (arg === '--workspaces') all = true;
        else if (arg === '--ignore-scripts=false' && !operands.length) pretest = true;
        else if (arg === '--ignore-scripts' || arg === '--ignore-scripts=true') pretest = false;
        else if (arg.startsWith('-')) return null;
        else operands.push(arg);
    }
    const script = operands.length === 2 && operands[0] === 'run' ? operands[1]
        : operands.length === 1 && operands[0] === 'test' ? 'test' : '';
    return script ? { script, dirs, all, pretest } : null;
}

function npmCovers(repoRoot: string, rootManifest: Record<string, unknown>, args: readonly string[],
    app: CompileApplication, expandRootScript: boolean): boolean {
    const run = parseNpmScriptRun(args);
    if (!run) return false;
    const { script, dirs, all, pretest } = run;
    const { marker, root } = app;
    const child = marker === 'package.json' ? manifestAt(repoRoot, root) ?? {} : {};
    const scriptText = isPlainRecord(child.scripts) ? child.scripts[script] : undefined;
    const hasBuild = BUILD_SCRIPT.test(script) && typeof scriptText === 'string' && localPackageCompile(repoRoot, scriptText, root);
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
            .some(value => typeof value === 'string' && covers(repoRoot, rootManifest, value, app, false));
}

// Native tools are recognized only in transparent, exact forms.
function nativeToolCovers(runner: string, args: readonly string[], app: CompileApplication): boolean {
    const { manifest, marker, root } = app;
    const exact = (...expected: string[]) => args.length === expected.length
        && expected.every((argument, index) => args[index] === argument);
    if (runner === 'swift' && marker === 'Package.swift')
        return (root === '.' && exact('build')) || exact('build', '--package-path', root);
    if (runner === 'cargo' && marker === 'Cargo.toml')
        return root !== '.' && !app.cargoCoverageUnconfirmed
            && ['build', 'check'].some(goal => exact(goal, '--manifest-path', manifest));
    if (/^(?:dart|flutter)$/u.test(runner) && marker === 'pubspec.yaml')
        return (root === '.' && exact('analyze')) || exact('analyze', root);
    // Mix always works in the current folder, so a nested project is only built by a script.
    if (runner === 'mix' && marker === 'mix.exs')
        return root === '.' && (exact('compile') || exact('compile', '--warnings-as-errors') || exact('test'));
    if (/^mvnw?$/u.test(runner) && marker === 'pom.xml')
        return ['compile', 'test-compile', 'test'].some(goal =>
            (root === '.' && exact(goal)) || exact('-f', manifest, goal));
    if (/^gradlew?$/u.test(runner) && /^build\.gradle(?:\.kts)?$/u.test(marker))
        return ['build', 'assemble', 'classes'].some(goal =>
            (root === '.' && exact(goal)) || exact('-p', root, goal));
    return runner === 'dotnet' && /\.(?:slnx?|csproj|fsproj|vbproj)$/u.test(marker) && exact('build', manifest);
}

function covers(repoRoot: string, rootManifest: Record<string, unknown>, text: string,
    app: CompileApplication, expandRootScript = true): boolean {
    let steps: string[][];
    try { steps = expandRootScript ? parseCommandChain(text) : parsePackageRunnerCommand(text); } catch { return false; }
    return (expandRootScript ? steps : steps.slice(0, 1)).some(step => {
        const [executable, ...args] = step;
        const runner = executable.replace(/\.(?:bat|cmd|exe)$/u, '');
        if (runner === 'tsc' && app.root === '.' && app.marker === 'package.json')
            return localPackageCompile(repoRoot, step, app.root);
        if (runner === 'npm') return npmCovers(repoRoot, rootManifest, args, app, expandRootScript);
        return nativeToolCovers(runner, args, app);
    });
}

function applicationNames(applications: readonly CompileApplication[]): string {
    return [...new Set(applications.map(({ root, stack }) => stack + ' (' + root.replace(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, character => '\\u{' + character.codePointAt(0)!.toString(16) + '}') + ')'))].join(', ');
}

// Advisory only: project manifests identify independent roots; a source file's extension alone does not.
export function uncoveredCompileRoots(command: string | null, files: readonly string[], repoRoot: string,
    gitChanges: readonly GitFileChange[] = [], passedTaskCommands: readonly string[] = []): string | null {
    const applications = changedApplications(repoRoot, files, gitChanges);
    if (!applications.length) return null;
    const rootManifest = manifestAt(repoRoot, '.') ?? {};
    const missing = applications.filter(app => !covers(repoRoot, rootManifest, command ?? '', app));
    if (!missing.length) return null;
    const taskOnly = missing.filter(app => passedTaskCommands.some(passed => covers(repoRoot, rootManifest, passed, app)));
    const configured = command?.trim() && command.trim() !== UNCONFIGURED_COMPILE_GATE_COMMAND;
    return BUILD_COVERAGE_WARNING_PREFIX + applicationNames(missing) + '. '
        + (taskOnly.length ? 'Successful build coverage for this task only: ' + applicationNames(taskOnly) + '. ' : '')
        + (configured ? 'Automatic matching is inconclusive. Check workspace scripts and builds run before tests'
            : 'No build command is configured. Check task builds')
        + ' and do not repeat an already completed build. '
        + (passedTaskCommands.length === 0
            ? 'Only if coverage is missing, use compile-gate --compile-command "<additional-build-command>". '
                + (configured ? 'This also runs the configured build again. ' : '')
            : taskOnly.length < missing.length
                ? 'Check the successful task commands for ' + applicationNames(missing.filter(app => !taskOnly.includes(app))) + '. Build only modules still missing. '
                : '')
        + 'If needed, update with garda workflow set --target-root "." --compile-gate-command "<command>".';
}
