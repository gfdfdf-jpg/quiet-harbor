import * as path from 'node:path';
import * as fs from 'node:fs';
import { parseCommandChain } from '../../../../core/command-line';
import { inspectValidationCommand } from '../../../../core/validation-command-contract';
import { selectionMatchesCase, type IntermediateSelection } from '../../../../core/intermediate-selected-cases';
import { declaredValidationCommandTargets } from '../../../../core/task-validation-plan';
import { readValidationEventSnapshot } from '../../../../gates/project-validation/attempt-evidence';
import type { IntermediateExecutionPreflightObservation, IntermediatePreflightLineageEntry
} from '../../../../core/intermediate-execution-preflight-identity';
import { getChangedTestPathsTargetedByCommandTokens } from '../../../../gates/shared/focused-intermediate-command-grammar';
import { createTaskTestScopeMatcher } from '../../../../core/file-role-bindings';
import { resolveReviewReuseClassificationConfig } from '../../../../gates/review-reuse/review-reuse';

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
