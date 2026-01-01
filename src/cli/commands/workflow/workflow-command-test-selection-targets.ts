import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseCommandChain } from '../../../core/command-line';
import { invocationFileExists } from '../../../core/invocation-file-observation';
import { isInvocationReadObservationActive } from '../../../core/invocation-read-observation';
import { normalizePath } from '../../../core/orchestrator-paths';
import { readValidationFile } from '../../../core/project-validation-identity';
import type { TaskValidationPlan } from '../../../core/task-validation-plan';
import { resolveValidationCommandDispatch } from '../../../core/validation-command-dispatch';

/** Options with which a recognized runner names the report file it writes. */
const REPORT_DESTINATION_OPTIONS = new Map<string, readonly string[]>([
    ['node', ['--test-reporter-destination']], ['pytest', ['--junitxml']], ['ctest', ['--output-junit']],
    ['jest', ['--outputFile', '--output-file']], ['vitest', ['--outputFile', '--output-file']]
]);
const NODE_VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions',
    '--test-reporter', '--test-name-pattern', '--test-skip-pattern', '--test-concurrency']);

/** The same option given to a user's script, an unknown runner or an unclear position may name an input. */
function reportDestinationIndexes(tokens: readonly string[]): ReadonlySet<number> {
    const found = new Set<number>();
    let dispatch: ReturnType<typeof resolveValidationCommandDispatch>;
    try {
        dispatch = resolveValidationCommandDispatch(tokens.map(token => token.replace(/\\/gu, '/').toLowerCase()), tokens);
    } catch { return found; }
    const { executable, executableIndex, rawArgs } = dispatch;
    const pytestModule = /^python[\d.]*$/u.test(executable) && rawArgs[0] === '-m' && rawArgs[1] === 'pytest';
    const options = REPORT_DESTINATION_OPTIONS.get(pytestModule ? 'pytest' : executable);
    if (!options) return found;
    for (let index = executableIndex + (pytestModule ? 3 : 1); index < tokens.length; index += 1) {
        const token = tokens[index];
        // Later arguments belong to another program.
        if (token === '-' || token === '--' || token === '--test-command') break;
        if (options.includes(token.split('=', 1)[0])) {
            if (token.includes('=')) found.add(index);
            else if (tokens[index + 1] && !tokens[index + 1].startsWith('-')) found.add(++index);
        } else if (executable === 'node') {
            if (NODE_VALUE_OPTIONS.has(token)) index += 1;
            else if (!token.startsWith('-')) break;
        }
    }
    return found;
}

export function fail(reason: string): never {
    throw new Error(`Task-scoped test selection rejected: ${reason}`);
}

// A workspace name or filter expression is not necessarily a directory.
function literalRunnerDirectory(root: string, executable: string, argv: readonly string[]): string | null {
    const tool = path.basename(executable).toLowerCase().replace(/\.(?:cmd|exe)$/u, '');
    if (tool === 'node') return root;
    let cwd = root;
    for (const [index, arg] of argv.entries()) {
        if (arg === '--') break;
        if (tool === 'yarn' && arg === 'workspace') return null;
        const [option, inline] = arg.split('=', 2);
        const workspace = (tool === 'npm' && ['--workspace', '-w'].includes(option))
            || (tool === 'pnpm' && ['--filter', '-F'].includes(option));
        if (!workspace && !['--cwd', '--prefix', '--dir', '--chdir', '-C', '--root'].includes(option)) continue;
        const dir = inline ?? argv[index + 1];
        if (!dir || (workspace && (!dir.includes('/') || /[*?!{}]/u.test(dir)))) return null;
        const resolved = path.resolve(root, dir);
        const relative = path.relative(root, resolved);
        if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) return null;
        cwd = resolved;
    }
    return cwd;
}

/** A literal basename must not bind a nested test when the command names another file at its working directory. */
export function testBasenameConflict(root: string, plan: TaskValidationPlan, recheck = false): string | undefined {
    for (const target of plan.targets) {
        if (target.association !== 'literal' || !target.path.includes('/')) continue;
        const name = path.posix.basename(target.path);
        const selector = target.selector.replace(/\\/gu, '/').replace(/^\.\//u, '').split(/#|::/u)[0].replace(/(?::\d+)+$/u, '');
        if (selector !== name) continue;
        const { argv, executable } = plan.descriptor.invocations[target.invocation];
        const cwd = literalRunnerDirectory(root, executable, argv);
        if (!cwd) continue;
        const named = path.resolve(cwd, name);
        if (named === path.resolve(root, target.path) || !invocationFileExists(named)) continue;
        const problem = `'${name}' names another file at '${normalizePath(path.relative(root, named))}'.`;
        return recheck
            ? `${problem} Restore the original working directory layout before retrying the recorded command. Preserve unrelated files.`
            : `${problem} Use the full repository-relative path '${target.path}' from the project root.`;
    }
    return undefined;
}

export function canonicalTarget(value: string, bracketedTargets?: Set<string>): string {
    const normalized = normalizePath(value);
    const bracketed = normalized.includes('[') || normalized.includes(']');
    if (!normalized || path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized)
        || normalized.split('/').some(part => part === '..' || part === '.')
        || /[\u0000-\u001f*?{}]/u.test(normalized)
        || (bracketed && !bracketedTargets)) {
        fail('test targets must be explicit repository-relative files without traversal or globs.');
    }
    if (bracketed) bracketedTargets?.add(normalized);
    return normalized;
}

// Changed paths come from the authenticated preflight, not from selection input. They name real files,
// so literal brackets in a route are allowed.
export function changedPath(value: string): string {
    const normalized = normalizePath(value);
    if (!normalized || path.posix.isAbsolute(normalized) || path.win32.isAbsolute(normalized)
        || normalized.split('/').some(part => part === '..' || part === '.') || /[\u0000-\u001f]/u.test(normalized)) {
        fail(`changed path '${value}' must be repository-relative without traversal.`);
    }
    return normalized;
}

export function readTarget(root: string, target: string): { path: string; sha256: string } {
    // The contained-file reader already enforces links, identity and content, with
    // dependency revalidation at invocation exit. Reuse those observations.
    if (isInvocationReadObservationActive()) {
        try { return { path: target, sha256: readValidationFile(root, target).identity.sha256 }; }
        catch { return fail(`test target '${target}' must be an ordinary contained file without links.`); }
    }
    const absolute = path.join(root, target);
    let ordinary = false;
    try {
        const stat = fs.lstatSync(absolute);
        ordinary = stat.isFile() && stat.nlink === 1
            && path.relative(root, fs.realpathSync.native(absolute)) === path.normalize(target);
    } catch { /* Missing or inaccessible targets cannot authorize a selection. */ }
    if (!ordinary) {
        fail(`test target '${target}' must be an ordinary contained file without links.`);
    }
    const file = readValidationFile(root, target);
    return { path: target, sha256: file.identity.sha256 };
}

/**
 * Capture command files once, including opaque wrappers and configuration operands.
 * Re-reading a stored selection compares these bytes and never walks a manifest.
 */
export function readCommandInputs(root: string, command: string): Array<{ path: string; sha256: string }> {
    const inputs: Array<{ path: string; sha256: string }> = [];
    for (const tokens of parseCommandChain(command)) {
        const reportDestinations = reportDestinationIndexes(tokens);
        for (const [index, token] of tokens.entries()) {
            // The run writes its report destination, so an older report there is not an input.
            if (reportDestinations.has(index)) continue;
            for (const operand of [token, ...(token.includes('=') ? [token.slice(token.indexOf('=') + 1)] : [])]) {
                if (!operand || operand.startsWith('-')) continue;
                try {
                    inputs.push(readTarget(root, canonicalTarget(operand.replace(/^\.\//u, ''))));
                } catch { /* Literal non-file selectors are not input paths. */ }
            }
        }
    }
    return inputs;
}
