import * as path from 'node:path';
import * as fs from 'node:fs';
import { parseCommandChain } from '../../../../core/command-line';
import { inspectValidationCommand } from '../../../../core/validation-command-contract';
import { selectionMatchesCase, type IntermediateSelection } from '../../../../core/intermediate-selected-cases';
import { declaredValidationCommandTargets } from '../../../../core/task-validation-plan';
import { parseValidationTap } from '../../../../core/project-validation-results';
import { validationDigest } from '../../../../core/project-validation-identity';
import { readValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import type { IntermediateExecutionPreflightObservation, IntermediatePreflightLineageEntry
} from '../../../../core/intermediate-execution-preflight-identity';
import { getChangedTestPathsTargetedByCommandTokens } from '../../../../gates/shared/focused-intermediate-command-grammar';
import { createTaskTestScopeMatcher } from '../../../../core/file-role-bindings';
import { resolveReviewReuseClassificationConfig } from '../../../../gates/review-reuse/review-reuse';

const MAXIMUM_REPORTED_CASES = 1024;
type ReportedCase = ReturnType<typeof parseValidationTap>[number];
interface CaseNode { item: ReportedCase; children: CaseNode[] }
interface ReportGroup {
    indent: number; lines: string[]; children: Map<number, CaseNode[]>; pending: CaseNode[] | null;
}

function finishReportGroup(group: ReportGroup): CaseNode[] {
    if (group.pending) throw new Error('Nested TAP requires its parent result.');
    return parseValidationTap(group.lines.join('\n')).map((item, index) => ({
        item, children: group.children.get(index + 1) || []
    }));
}

export function isLiteralIntermediateInvocation(command: string): boolean {
    return command.trim().length > 0 && inspectValidationCommand(command, 'validation').supported;
}

/** Name selectors (`cargo test --test calc`) may bind only changed task tests, never production files with the same stem. */
export function changedTaskTestCandidates(repoRoot: string, preflight: Record<string, unknown>, changedFiles: readonly string[]): string[] {
    const classification = resolveReviewReuseClassificationConfig(preflight, repoRoot);
    const isTaskTest = createTaskTestScopeMatcher(classification.test_trigger_regexes, classification.file_roles,
        Array.isArray(preflight.declared_test_paths) ? preflight.declared_test_paths.filter((file): file is string => typeof file === 'string') : []);
    return changedFiles.filter(isTaskTest);
}

/** Target association is input metadata, not permission or proof of test execution. */
export function getCurrentIntermediateTestTargets(repoRoot: string, command: string, changedFiles: readonly string[],
    selection?: IntermediateSelection): string[] {
    if (!isLiteralIntermediateInvocation(command)) return [];
    if (selection) {
        const observed = changedFiles.filter(file => selectionMatchesCase(selection, file));
        return selection.cases.length ? observed : declaredValidationCommandTargets(command, observed);
    }
    const tokens = parseCommandChain(command)[0];
    const literalPaths = new Set(tokens.slice(1).map(token => path.resolve(repoRoot, token)));
    const suggestedPaths = new Set(getChangedTestPathsTargetedByCommandTokens(tokens, [...changedFiles]));
    return changedFiles.filter(file => literalPaths.has(path.resolve(repoRoot, file)) || suggestedPaths.has(file));
}

export function readReportedTestCases(output: string): ReturnType<typeof parseValidationTap> | null {
    const lines = output.split(/\r?\n/u);
    const start = lines.findIndex(line => /^TAP version 1[34]$/u.test(line));
    if (start < 0) return null;
    try {
        const frame = (indent: number): ReportGroup => ({ indent, lines: [], children: new Map(), pending: null });
        const groups = [frame(0)];
        let diagnosticIndent: number | null = null, count = 0;
        for (const line of lines.slice(start)) {
            if (diagnosticIndent !== null) {
                if (line.trim() === '...' && line.search(/\S/u) === diagnosticIndent) diagnosticIndent = null;
                else if (line.trim() && line.search(/\S/u) < diagnosticIndent) return null;
                continue;
            }
            const diagnostic = /^( +)---\s*$/u.exec(line);
            if (diagnostic) {
                if (diagnostic[1].length <= groups.at(-1)!.indent || !/^(?:not )?ok\b/iu.test(groups.at(-1)!.lines.at(-1) || '')) return null;
                diagnosticIndent = diagnostic[1].length; continue;
            }
            // Preserve controls at every nesting level; stderr diagnostics are not TAP cases.
            const control = /^( *)(TAP version\b.*|1\.\..*|(?:not )?ok\b.*|Bail out!.*)$/iu.exec(line);
            if (!control) continue;
            const indent = control[1].length, text = control[2];
            while (groups.length > 1 && groups.at(-1)!.indent > indent) {
                const children = finishReportGroup(groups.pop()!);
                if (groups.at(-1)!.indent < indent) groups.push(frame(indent));
                if (groups.at(-1)!.pending) return null;
                groups.at(-1)!.pending = children;
            }
            if (groups.at(-1)!.indent < indent) groups.push(frame(indent));
            if (groups.length > MAXIMUM_REPORTED_CASES) return null;
            const group = groups.at(-1)!, result = /^(?:not )?ok\s+(\d+)\s+-/iu.exec(text);
            if (result && ++count > MAXIMUM_REPORTED_CASES) return null;
            if (group.pending) {
                if (!result) return null;
                group.children.set(Number(result[1]), group.pending); group.pending = null;
            }
            group.lines.push(text);
        }
        if (diagnosticIndent !== null || groups.length !== 1) return null;
        const pending = finishReportGroup(groups[0]).map(node => ({ node, parent: 'tap-root' }));
        const cases: ReportedCase[] = [];
        while (pending.length) {
            const { node, parent } = pending.pop()!;
            const id = validationDigest([parent, node.item.id]);
            cases.push({ ...node.item, id });
            for (const child of node.children) pending.push({ node: child, parent: id });
        }
        return cases;
    } catch { return null; }
}

export function hasReportedFailedTestCase(output: string): boolean {
    const cases = readReportedTestCases(output);
    return !!cases && cases.some(item => item.outcome === 'failed') && !cases.some(item => item.outcome === 'skipped');
}

export function observeNativeIntermediateScope(repoRoot: string, taskId: string, preflightPath?: string): {
    preflight_sha256: string | null; scope_content_sha256: string | null; error: string | null;
    changed_files: string[];
    execution_preflight: IntermediateExecutionPreflightObservation | null;
    execution_preflight_lineage: IntermediatePreflightLineageEntry[];
} {
    try {
        if (!preflightPath) throw new Error('Native command observation requires the current preflight path.');
        // One authenticated observation owns timeline, preflight and staged/worktree parity together.
        const snapshot = readValidationEventSnapshot(repoRoot, taskId);
        if (path.resolve(preflightPath) !== path.resolve(snapshot.preflight_path))
            throw new Error('Preflight path must match the latest native classification for this task.');
        return { preflight_sha256: snapshot.preflight_sha256, scope_content_sha256: snapshot.scope_content_sha256,
            changed_files: snapshot.changed_files, error: null,
            execution_preflight: snapshot.execution_preflight_identity ? { identity: snapshot.execution_preflight_identity,
                preflight_sha256: snapshot.preflight_sha256, preflight_sequence: snapshot.preflight_sequence } : null,
            execution_preflight_lineage: snapshot.execution_preflight_lineage };
    } catch (error) {
        let message = error instanceof Error ? error.message.split('\n')[0].slice(0, 240) : 'Native command scope unavailable.';
        // Observation has already failed. This probe only explains that rejection;
        // it cannot supply authority or turn a failed scope into an accepted one.
        if (preflightPath) {
            try {
                if (!fs.lstatSync(preflightPath).isFile()) message = 'Supplied preflight is not a regular file. ' + message;
            } catch (pathError) {
                const code = (pathError as NodeJS.ErrnoException).code;
                if (code === 'ENOENT' || code === 'ENOTDIR') message = `Supplied preflight is missing (${code}). ` + message;
                else if (code === 'EACCES' || code === 'EPERM') message = `Supplied preflight is unreadable (${code}). ` + message;
            }
        }
        return { preflight_sha256: null, scope_content_sha256: null, changed_files: [],
            execution_preflight: null, execution_preflight_lineage: [], error: message };
    }
}
