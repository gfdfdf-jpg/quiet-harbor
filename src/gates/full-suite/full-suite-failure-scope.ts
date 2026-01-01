import * as fs from 'node:fs';
import * as path from 'node:path';
import { MAX_BOUNDARY_SOURCE_REFERENCES } from '../../core/trust-boundary-source-evidence';
import { resolveNodeFoundationFailureSource } from '../../core/validation/node-foundation-source-attribution';
import { normalizePath } from '../shared/helpers';
import { collectFailureFileRefs, collectFailureReferences } from './full-suite-failure-references';

export interface FailureScope {
    outside: boolean;
    inside: boolean;
    unresolved: boolean;
    outsideRefs: string[];
    outsideTests: Array<{ file: string; name: string }>;
}

function failurePathKey(file: string): string {
    const normalized = normalizePath(file).replace(/^\.\//u, '');
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Whether the failures of a run belong to the task's changed files, to other repository files, or to no known file. */
export function inspectFailureScope(outputLines: string[], taskChangedFiles: string[], repoRoot?: string): FailureScope {
    const result: FailureScope = { outside: false, inside: false, unresolved: false, outsideRefs: [], outsideTests: [] };
    if (!taskChangedFiles.length) return result;
    const changed = new Set(taskChangedFiles.map(failurePathKey));
    const failures = collectFailureReferences(outputLines, repoRoot);
    const attributed = new Set(failures.references);
    const references = [...new Set([...failures.references, ...failures.diagnosticRefs])];
    result.unresolved = failures.unresolved || references.length > MAX_BOUNDARY_SOURCE_REFERENCES;
    for (const ref of references.slice(0, MAX_BOUNDARY_SOURCE_REFERENCES)) {
        // A bare filename may identify a nested task test or several repository files.
        // Without a path, only an exact task-file match is known; never infer an outside failure.
        const goPackage = failures.goPackageDirs.has(ref);
        if (!goPackage && !ref.includes('/') && !changed.has(failurePathKey(ref))) {
            if (attributed.has(ref)) result.unresolved = true;
            continue;
        }
        const source = repoRoot ? resolveFailureSource(repoRoot, ref) : ref;
        if (source === null) { result.unresolved = true; continue; }
        const key = failurePathKey(source);
        // A changed file anywhere below a failed Go package directory (including `testdata/`) keeps it the task's own.
        if (changed.has(key) || goPackage && [...changed].some(file => file.startsWith(key + '/'))) result.inside = true;
        else if (attributed.has(ref)) {
            // Only an existing repository file or directory is outside evidence. A package or module path
            // (e.g. `FAIL\texample.org/orders/orders`) names no file, so the failure stays the task's own and the
            // scope is unresolved. Absolute and `../` paths (e.g. stdlib frames) lie outside the repository: skip them.
            if (repoRoot && !isRepositoryEntry(repoRoot, source)) {
                if (!isOutsideRepositoryPath(source)) result.unresolved = true;
                continue;
            }
            recordOutsideFailure(result, source, failures.testNames.get(ref));
        }
    }
    return result;
}

/** The repository path of a reference; null when emitted test code cannot be traced to its source. */
function resolveFailureSource(repoRoot: string, ref: string): string | null {
    const source = normalizePath(path.relative(path.resolve(repoRoot), path.resolve(repoRoot, ref)));
    return source.startsWith('.node-build/') ? resolveNodeFoundationFailureSource(repoRoot, source) || null : source;
}

function recordOutsideFailure(result: FailureScope, source: string, names?: ReadonlySet<string>): void {
    result.outside = true;
    if (!result.outsideRefs.includes(source)) result.outsideRefs.push(source);
    for (const name of names ?? []) {
        if (result.outsideTests.length >= MAX_BOUNDARY_SOURCE_REFERENCES) break;
        if (!result.outsideTests.some(test => test.file === source && test.name === name)) {
            result.outsideTests.push({ file: source, name });
        }
    }
}

function isOutsideRepositoryPath(relativePath: string): boolean {
    return path.isAbsolute(relativePath) || relativePath === '..' || relativePath.startsWith('../');
}

function isRepositoryEntry(repoRoot: string, relativePath: string): boolean {
    if (!relativePath || isOutsideRepositoryPath(relativePath)) return false;
    return fs.existsSync(path.join(path.resolve(repoRoot), relativePath));
}

export function detectOutOfScopeFailures(outputLines: string[], taskChangedFiles: string[], repoRoot?: string): boolean {
    return inspectFailureScope(outputLines, taskChangedFiles, repoRoot).outside;
}

export function detectHarnessTimeoutFailure(
    outputLines: string[],
    taskChangedFiles: string[],
    timedOut: boolean,
    scope: Pick<FailureScope, 'inside' | 'outside' | 'unresolved'>
): { detected: boolean; reason: string | null; } {
    if (!timedOut || taskChangedFiles.length === 0) {
        return { detected: false, reason: null };
    }

    const joinedOutput = outputLines.join('\n');
    const hasHarnessSignal =
        /Process timed out after \d+ ms\./i.test(joinedOutput)
        && (
            /Timed out acquiring file lock:/i.test(joinedOutput)
            || /task-event append failed/i.test(joinedOutput)
            || /\.scripts-build\.lock|\.node-build\.lock|dist\.lock/i.test(joinedOutput)
            || /cli[\\/]+commands[\\/]+gates/i.test(joinedOutput)
        );
    if (!hasHarnessSignal) {
        return { detected: false, reason: null };
    }

    const failureFileRefs = collectFailureFileRefs(outputLines);
    if (failureFileRefs.length === 0) {
        return { detected: false, reason: null };
    }

    if (scope.inside || scope.unresolved || !scope.outside) {
        return { detected: false, reason: null };
    }

    return {
        detected: true,
        reason: 'timeout_with_out_of_scope_lock_or_cli_gates_harness_failures'
    };
}
