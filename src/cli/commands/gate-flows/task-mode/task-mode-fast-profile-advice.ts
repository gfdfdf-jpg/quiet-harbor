import { classifyChange } from '../../../../gates/preflight/classify-change';
import { FAST_PROFILE_SUGGESTION_PREFIX, hasLowRiskClassifiedScope } from '../../../../gates/preflight/classify-change-advice';
import { getClassificationConfig } from '../../../../gates/preflight/classify-change-config';
import { isSafeOrdinaryDocumentationPath } from '../../../../gates/preflight/classify-change-doc-safety';
import { hasApiReviewIntent, hasPerformanceReviewIntent, hasSecurityReviewIntent } from '../../../../gates/preflight/classify-change-intent';
import { readOperatorTaskIntent } from '../../../../gates/review-context/review-context-task-intent';
import { isOrchestratorSourceCheckout } from '../../../../gates/shared/helpers';
import {
    resolveTaskProfileReviewTriggerPolicy,
    type TaskProfilePolicySnapshot
} from '../../../../policy/task-profile-policy-snapshot';
import { resolveTaskProfileSelection } from '../../../../policy/task-profile-selection';
import { buildDomainReviewSurface } from '../compile/compile-flow-shared-evidence';

export function formatFastProfileSuggestion(
    repoRoot: string,
    orchestratorRoot: string,
    taskId: string,
    snapshot: TaskProfilePolicySnapshot,
    files: string[],
    taskText: string
): string[] {
    // At entry, use the planned file count and copy-edit intent to bound the advice.
    if (files.length !== 1 || !/\b(?:typo|spelling|punctuation|wording)\b/iu.test(taskText)) return [];
    try {
        const operatorIntent = readOperatorTaskIntent(repoRoot, taskId)?.task_intent;
        const taskIntent = operatorIntent ? `${taskText}\n${operatorIntent}` : taskText;
        if (hasSecurityReviewIntent(taskIntent) || hasApiReviewIntent(taskIntent) || hasPerformanceReviewIntent(taskIntent)
            || /\b(?:sql|database|migrations?|dependencies|dependency|lockfiles?|infra(?:structure)?|ci)\b/iu.test(taskIntent)) {
            return [];
        }
        const classificationConfig = getClassificationConfig(repoRoot, {
            reviewTriggerPolicy: resolveTaskProfileReviewTriggerPolicy(snapshot)
        });
        if (!isSafeOrdinaryDocumentationPath(files[0], classificationConfig)) return [];
        const scope = classifyChange({ normalizedFiles: files, taskIntent, classificationConfig, isSourceCheckout: isOrchestratorSourceCheckout(repoRoot) });
        if (scope.scope_category !== 'docs-only' || !hasLowRiskClassifiedScope(scope.triggers)) return [];
        const scopeOptions = { domainSurface: buildDomainReviewSurface(scope) };
        const current = resolveTaskProfileSelection(orchestratorRoot, snapshot.source.effective_profile, scope.scope_category, scopeOptions);
        const fast = resolveTaskProfileSelection(orchestratorRoot, 'fast', scope.scope_category, scopeOptions);
        if (Object.entries(current.effective_policy.review_policy).some(([lane, value]) =>
            value === true && fast.effective_policy.review_policy[lane] !== true)
            || current.effective_policy.review_catalog_policy?.lanes.some(lane => !lane.built_in && lane.active)) return [];
        return [`${FAST_PROFILE_SUGGESTION_PREFIX} may suit this one-file documentation edit. Profile selection is explicit.`];
    } catch {
        // Advice is optional when the classification or alternative profile cannot be resolved.
        return [];
    }
}
