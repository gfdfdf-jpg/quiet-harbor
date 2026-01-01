import { createTaskTestScopeMatcher, normalizeFileRoleBindings } from '../../core/file-role-bindings';
import { isPlainRecord } from '../../core/records';
import { taskValidationRequiresSemanticReview, type TaskValidationPlan } from '../../core/task-validation-plan';

/** Explains why the current preflight must be reclassified to honor the task's declared test roles; null when it already does. */
export function resolveDeclaredTestRoleRefreshReason({ preflight, taskMode, selection, fullSuiteValidation, fullSuiteProcessViolations }: {
    preflight: Record<string, unknown> | null;
    taskMode: Record<string, unknown> | null;
    selection: { status: 'missing' | 'current' | 'stale'; plan?: TaskValidationPlan };
    fullSuiteValidation: Record<string, unknown> | null;
    fullSuiteProcessViolations: readonly string[];
}): string | null {
    if (!preflight || (fullSuiteValidation && fullSuiteProcessViolations.length)
        || selection.status !== 'current' || !selection.plan) return null;
    const preflightSnapshot = isPlainRecord(preflight.profile_policy_snapshot) ? preflight.profile_policy_snapshot : {};
    const snapshot = isPlainRecord(preflightSnapshot.review_trigger_policy) ? preflightSnapshot
        : isPlainRecord(taskMode?.profile_policy_snapshot) ? taskMode.profile_policy_snapshot : {};
    if (!isPlainRecord(snapshot.review_trigger_policy)) return null;
    const policy = snapshot.review_trigger_policy;
    const patterns = Array.isArray(policy.test_path_regexes) ? policy.test_path_regexes.map(String) : [];
    const declared = Array.isArray(preflight.declared_test_paths) ? preflight.declared_test_paths.map(String) : [];
    const isClassifiedTest = createTaskTestScopeMatcher(patterns, normalizeFileRoleBindings(policy.file_roles), declared);
    const changed = new Set(Array.isArray(preflight.changed_files) ? preflight.changed_files.map(String) : []);
    if (taskValidationRequiresSemanticReview(selection.plan, [...changed], patterns, snapshot)
        && !(isPlainRecord(preflight.required_reviews) && preflight.required_reviews.test === true))
        return 'The task validation mapping requires mandatory test review. Refresh classification to include the test lane.';
    return selection.plan.targets.some(target => changed.has(target.path) && !isClassifiedTest(target.path))
        ? 'The task declares test sources that the current preflight has not classified as tests. Refresh classification so review lanes and source domains use these task-local roles.' : null;
}
