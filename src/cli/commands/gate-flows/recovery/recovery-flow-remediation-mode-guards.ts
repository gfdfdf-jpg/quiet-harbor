import { classifyChange, getClassificationConfig } from '../../../../gates/preflight/classify-change';
import type { ResolvedClassificationConfig } from '../../../../gates/preflight/classify-change';
import { isSafeOrdinaryDocumentationPath } from '../../../../gates/preflight/classify-change-doc-safety';
import { resolveTaskProfileReviewTriggerPolicy } from '../../../../policy/task-profile-policy-snapshot';
import {
    hasReviewRemediationPolicySourceChange,
    type ReviewRemediationProtectedBoundarySignal
} from '../../../../policy/review-remediation-mode-policy';
import type { ReviewRemediationFileDelta } from '../../../../gates/review-remediation/review-remediation-delta';
import { collectReviewRemediationDeltaBoundarySignals } from '../../../../gates/review-remediation/review-remediation-scope-boundary';
import { collectReviewRemediationScopeReviewTypes } from '../../../../gates/review-remediation/review-remediation-scope-review-types';
import * as gateHelpers from '../../../../gates/shared/helpers';

export interface RuntimeReviewRemediationModeGuards {
    protectedBoundarySignals: ReviewRemediationProtectedBoundarySignal[];
    scopeReviewTypes: string[] | null;
    taskCriteriaChanged: boolean;
    policyChanged: boolean;
    uncertainCrossFileImpact: boolean;
}

type TaskProfilePolicySnapshot = Parameters<typeof resolveTaskProfileReviewTriggerPolicy>[0];

/** The trigger policy frozen with the task profile; undefined when the snapshot records none. */
export function readFrozenReviewTriggerPolicy(
    profilePolicySnapshot: unknown
): ReturnType<typeof resolveTaskProfileReviewTriggerPolicy> | undefined {
    const snapshot = profilePolicySnapshot as { review_trigger_policy?: unknown } | null | undefined;
    return snapshot && typeof snapshot === 'object' && snapshot.review_trigger_policy !== undefined
        ? resolveTaskProfileReviewTriggerPolicy(snapshot as TaskProfilePolicySnapshot)
        : undefined;
}

/**
 * Review-domain triggers raised by the remediation delta files alone, using the
 * same classifier and frozen trigger policy as preflight. Task-wide triggers and
 * required review lanes describe the whole task, not what changed after the
 * authenticated review baseline. If the delta cannot be classified, the task-wide
 * preflight triggers are kept and the result is marked unclassified, which forces
 * FULL even when the preflight raised no protected signal.
 */
export function resolveRemediationDeltaReviewTriggers(options: {
    repoRoot: string;
    remediationDeltaFiles: readonly string[];
    profilePolicySnapshot?: unknown;
    preflightPayload?: unknown;
    classificationConfig?: ResolvedClassificationConfig;
}): { triggersPayload: unknown; classified: boolean } {
    if (options.remediationDeltaFiles.length === 0) {
        return { triggersPayload: {}, classified: true };
    }
    try {
        // With a frozen trigger policy the classifier tolerates an unreadable paths.json and drops the
        // project's domain triggers; load it once without the policy so a broken file fails closed.
        assertProtectedTriggerRegexesCompile(getClassificationConfig(options.repoRoot));
        const reviewTriggerPolicy = readFrozenReviewTriggerPolicy(options.profilePolicySnapshot);
        const classification = classifyChange({
            normalizedFiles: [...options.remediationDeltaFiles],
            repoRoot: options.repoRoot,
            isSourceCheckout: gateHelpers.isOrchestratorSourceCheckout(options.repoRoot),
            classificationConfig: options.classificationConfig
                ?? getClassificationConfig(options.repoRoot, reviewTriggerPolicy ? { reviewTriggerPolicy } : {})
        });
        return { triggersPayload: { triggers: classification.triggers, scope_category: classification.scope_category }, classified: true };
    } catch {
        return { triggersPayload: options.preflightPayload, classified: false };
    }
}

// Classification skips an invalid pattern with a warning, which would silently drop a protected signal.
export function assertProtectedTriggerRegexesCompile(config: ReturnType<typeof getClassificationConfig>): void {
    for (const patterns of [config.db_trigger_regexes, config.security_trigger_regexes, config.api_trigger_regexes,
        config.dependency_trigger_regexes, config.infra_trigger_regexes]) {
        patterns.forEach((pattern) => new RegExp(pattern, 'i'));
    }
}

/** Documents never reach a review; without a readable config or policy no file counts as an ordinary document. */
export function resolveOrdinaryDocumentTest(repoRoot: string, profilePolicySnapshot: unknown): (filePath: string) => boolean {
    try {
        assertProtectedTriggerRegexesCompile(getClassificationConfig(repoRoot));
        const reviewTriggerPolicy = resolveTaskProfileReviewTriggerPolicy(profilePolicySnapshot as TaskProfilePolicySnapshot);
        const config = getClassificationConfig(repoRoot, { reviewTriggerPolicy });
        return (filePath) => isSafeOrdinaryDocumentationPath(filePath, config);
    } catch {
        return () => false;
    }
}

/**
 * FULL/DELTA guards for a remediation review. Every input is scoped to the files
 * changed after the authenticated review baseline: an unchanged protected file
 * elsewhere in the task scope, or a lane merely being required, does not force FULL.
 */
export function resolveRuntimeReviewRemediationModeGuards(options: {
    remediationDeltaFiles: readonly string[];
    remediationDeltaTriggers?: unknown;
    remediationDeltaClassified?: boolean;
    remediationDeltaSecurityWord?: boolean;
    remediationDeltaSecretChanged?: boolean;
    remediationFileDeltas?: readonly ReviewRemediationFileDelta[];
    repoRoot?: string;
    remediationProductionChanged?: boolean;
    authenticatedTaskCriteria?: string | null;
    currentTaskCriteria?: string | null;
    /** Task criteria changed: the shared binding rule, or the older card comparison when no binding was recorded. */
    linkedTaskCardChanged?: boolean;
    /** The failed review's context recorded a criteria binding, which already compared the task intent. */
    taskCriteriaBindingRecorded?: boolean;
}): RuntimeReviewRemediationModeGuards {
    const protectedBoundarySignals = collectReviewRemediationDeltaBoundarySignals({
        changedFiles: options.remediationDeltaFiles,
        preflight: options.remediationDeltaTriggers,
        securityWord: options.remediationDeltaSecurityWord,
        fileDeltas: options.remediationDeltaClassified === true ? options.remediationFileDeltas ?? [] : []
    });
    if (options.remediationDeltaSecretChanged && !protectedBoundarySignals.includes('secret')) {
        protectedBoundarySignals.push('secret');
        protectedBoundarySignals.sort();
    }
    // The older summary comparison stays only for a failed review whose context records no criteria binding.
    const criteriaComparisonRequested = options.taskCriteriaBindingRecorded !== true
        && (options.authenticatedTaskCriteria !== undefined || options.currentTaskCriteria !== undefined);
    const authenticatedTaskCriteria = String(options.authenticatedTaskCriteria || '').trim();
    const currentTaskCriteria = String(options.currentTaskCriteria || '').trim();
    const criteriaBindingChanged = criteriaComparisonRequested
        && (
            !authenticatedTaskCriteria
            || !currentTaskCriteria
            || authenticatedTaskCriteria !== currentTaskCriteria
        );
    return {
        protectedBoundarySignals,
        scopeReviewTypes: options.remediationDeltaClassified === false
            ? null
            : collectReviewRemediationScopeReviewTypes({ repoRoot: options.repoRoot,
                triggers: (options.remediationDeltaTriggers as { triggers?: Record<string, unknown> })?.triggers ?? {},
                fileDeltas: options.remediationFileDeltas ?? [], securityWord: options.remediationDeltaSecurityWord === true,
                productionChanged: options.remediationProductionChanged,
                scopeCategory: (options.remediationDeltaTriggers as { scope_category?: string })?.scope_category }),
        taskCriteriaChanged:
            protectedBoundarySignals.includes('task_criteria_or_policy') || criteriaBindingChanged || options.linkedTaskCardChanged === true,
        policyChanged: hasReviewRemediationPolicySourceChange(options.remediationDeltaFiles, options.repoRoot),
        uncertainCrossFileImpact: options.remediationDeltaClassified === false
    };
}
