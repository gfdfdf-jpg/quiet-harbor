import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { isSafeOrdinaryDocumentationPath } from '../preflight/classify-change-doc-safety';
import type { ResolvedClassificationConfig } from '../preflight/classify-change-config';
import { declaredFileRole, isTestScopePath } from '../../core/file-role-bindings';
import { matchAnyRegex } from '../../gate-runtime/text-utils';
import { isClassifiedTestPath } from '../preflight/classify-change-scope-category';
import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification';
import { readCurrentGitWorkspaceSnapshot } from '../scope/docs-only-delta-readiness';
import { foreignTaskFiles } from '../workspace/task-workspace-scope';
import type { WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';

/** Recovery can refresh before implementation only when every classified and live change is a known test. */
export function hasNonTestCoherentRecoveryChange(preflight: Record<string, unknown>, repoRoot: string,
    workspaceSnapshotRequest?: WorkspaceSnapshotRequest): boolean {
    const workspace = readCurrentGitWorkspaceSnapshot(repoRoot, true, workspaceSnapshotRequest);
    const liveChanges = normalizeGitChangeClassificationEvidence(workspace?.git_change_classification);
    const classifiedChanges = normalizeGitChangeClassificationEvidence(preflight.git_change_classification);
    if (!liveChanges || !Array.isArray(preflight.changed_files)
        || (preflight.git_change_classification != null && !classifiedChanges)) return true;
    const files = new Set<unknown>(preflight.changed_files);
    for (const change of classifiedChanges?.file_classifications ?? []) {
        files.add(change.path);
        if (change.change_kind === 'renamed') files.add(change.previous_path);
    }
    const foreign = foreignTaskFiles(repoRoot, String(preflight.task_id || ''), preflight.changed_files,
        liveChanges.effective_changed_files, liveChanges);
    for (const file of liveChanges.effective_changed_files) if (!foreign.has(file)) files.add(file);
    for (const change of liveChanges.file_classifications) {
        if (!foreign.has(change.path)) {
            files.add(change.path);
            if (change.change_kind === 'renamed') files.add(change.previous_path);
        }
    }
    const config = resolveReviewReuseClassificationConfig(preflight, repoRoot);
    return [...files].some(file => typeof file !== 'string' || !isClassifiedTestPath(file, config));
}

// Conservative coverage only: these names never establish a runner, invocation or assertion result.
const CONVENTIONAL_TEST_SOURCE_NAME = /(?:^|[._-])(?:[Tt]ests?|[Ss]pecs?)(?:[._-]|$)|(?:Test|Tests|Spec|Specs)\.[^/.]+$|^Test[^/]*\.java$/u;

/** Frozen classification identifies support inputs, never a runnable command or case. */
function isTestSupport(file: string, preflight: Record<string, unknown>, config: ResolvedClassificationConfig): boolean {
    if (declaredFileRole(file, config.file_roles) || (Array.isArray(preflight.declared_test_paths)
        && preflight.declared_test_paths.includes(file))) return false;
    const normalized = file.replace(/\\/gu, '/');
    const name = normalized.slice(normalized.lastIndexOf('/') + 1);
    if (!isTestScopePath(normalized, config.test_trigger_regexes, config.file_roles)
        || /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/iu.test(normalized)
        || CONVENTIONAL_TEST_SOURCE_NAME.test(name)) return false;
    return matchAnyRegex(normalized, config.test_refactor_structural_trigger_regexes,
        { skipInvalidRegex: true, caseInsensitive: true });
}

/** Support inputs are covered by their using tests; only classifier-ordinary documentation is otherwise exempt. */
export function requiredExpectedRedFiles(
    preflight: Record<string, unknown>, repoRoot: string,
    config: ResolvedClassificationConfig = resolveReviewReuseClassificationConfig(preflight, repoRoot)
): unknown[] {
    const declaredTests = new Set(Array.isArray(preflight.declared_test_paths) ? preflight.declared_test_paths : []);
    const changed = Array.isArray(preflight.changed_files) ? preflight.changed_files : [];
    return changed.filter(file => typeof file !== 'string' || declaredTests.has(file)
        || !isSafeOrdinaryDocumentationPath(file, config) && !isTestSupport(file, preflight, config));
}
