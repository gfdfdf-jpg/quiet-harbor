import { taskValidationSemanticReviewViolations } from '../../core/task-validation-plan';
import {
    resolveReviewExecutionPolicyModeFromPreflight,
    type EffectiveReviewExecutionPolicyMode
} from '../../core/review-execution-policy';
import {
    bindFullSuiteValidationBarrier,
    resolveCompiledReviewDependencyGraphFromPreflight,
    type CompiledReviewDependencyGraph
} from '../../core/review-dependency-graph';
import {
    assertEffectiveReviewSnapshotExecutionPolicyBinding,
    hasCurrentReviewDependencyGraphContract,
    type EffectiveReviewSnapshot,
    type FrozenReviewExecutionPolicyBinding
} from '../../policy/effective-review-snapshot';
import {
    isFullSuiteNotRequiredForDocsOnlyScope,
    isFullSuiteNotRequiredForZeroDiffNoReviewableScope
} from '../full-suite';
import { loadTaskFullSuiteConfig } from '../full-suite/task-full-suite-config';
import { resolveReviewReuseClassificationConfig } from '../review-reuse/review-reuse';
import { toPlainRecord } from '../shared';

export interface CompletionReviewPolicy {
    mode: EffectiveReviewExecutionPolicyMode;
    dependencyGraph: CompiledReviewDependencyGraph | null;
}

/** The review order this cycle was classified with, checked against the policy frozen at task entry. */
export function resolveCompletionReviewPolicy(
    preflight: Record<string, unknown>,
    frozenReviewPolicy: FrozenReviewExecutionPolicyBinding | undefined
): CompletionReviewPolicy {
    const mode = resolveReviewExecutionPolicyModeFromPreflight(preflight);
    const frozenGraphContractRequired = !!frozenReviewPolicy
        && hasCurrentReviewDependencyGraphContract(frozenReviewPolicy);
    const frozenReviewDependencyGraph = frozenGraphContractRequired && preflight.effective_review_snapshot
        ? assertEffectiveReviewSnapshotExecutionPolicyBinding(
            preflight.effective_review_snapshot as EffectiveReviewSnapshot,
            frozenReviewPolicy
        )
        : null;
    const dependencyGraph = resolveCompiledReviewDependencyGraphFromPreflight(
        preflight,
        mode,
        frozenReviewDependencyGraph,
        frozenGraphContractRequired
    );
    return { mode, dependencyGraph };
}

/** Which task test this scope requires, and whether the selected tests agree with the reviewed scope. */
export function resolveCompletionTaskTestPolicy(
    repoRoot: string,
    taskId: string | null,
    preflight: Record<string, unknown>,
    reviewDependencyGraph: CompiledReviewDependencyGraph | null
) {
    const { config, selection } = loadTaskFullSuiteConfig(repoRoot, taskId);
    const validationPlan = selection.plan ?? selection.reviewedPreflight?.plan;
    const violations = validationPlan ? taskValidationSemanticReviewViolations(validationPlan,
        Array.isArray(preflight.changed_files) ? preflight.changed_files.map(String) : [],
        resolveReviewReuseClassificationConfig(preflight, repoRoot).test_trigger_regexes,
        toPlainRecord(preflight.required_reviews) || {}, preflight.profile_policy_snapshot) : [];
    const { enabled, command } = bindFullSuiteValidationBarrier(config, reviewDependencyGraph);
    const notRequiredForDocsOnly = isFullSuiteNotRequiredForDocsOnlyScope(preflight);
    const zeroDiffWithoutReviewableScope = isFullSuiteNotRequiredForZeroDiffNoReviewableScope(preflight);
    return {
        enabled,
        command,
        selection,
        required: enabled && !notRequiredForDocsOnly && !zeroDiffWithoutReviewableScope,
        notRequiredForDocsOnly,
        zeroDiffWithoutReviewableScope,
        violations
    };
}
