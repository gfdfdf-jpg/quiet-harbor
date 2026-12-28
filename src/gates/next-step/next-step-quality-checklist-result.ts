import { countNextStepWork } from '../../core/next-step-measurement';
import type { ValidationRecipeRuns } from '../project-validation/recipe-runs';
import type { QualityValidationPhases } from '../quality-checklist/quality-checklist-validation-phases';
import type { FocusedCommandHint } from '../test-first/expected-red-evidence';
import type { QualityChecklistTarget } from './next-step-quality-checklist-answers';
import { formatActiveQuestionReferencePath } from './next-step-quality-checklist-question-reference';
import type { QualityChecklistScope } from './next-step-quality-checklist-scope';
import type { NextStepValidationRejectionFacts } from './next-step-validation-inspection-failure';

export type NextStepQualityChecklistEvidenceStatus = 'disabled' | 'not_required' | 'missing' | 'invalid' | 'stale' | 'current';
export type NextStepQualityChecklistEffect = 'disabled' | 'not_required' | 'missing' | 'invalid' | 'stale' | 'passed' | 'helped' | 'warned' | 'required_rework' | 'skipped_cadence' | 'validation_pending';

export interface NextStepQualityChecklistReadiness {
    validationPhases?: QualityValidationPhases;
    validationRejection?: string;
    validationRejectionFacts?: NextStepValidationRejectionFacts;
    validationRecovery?: { kind: 'groups'; hints: FocusedCommandHint[]; preflightPath: string }
        | { kind: 'native'; hint: FocusedCommandHint; preflightPath: string }
        | { kind: 'recipe'; recipeId: string };
    validationRecipeRuns?: ValidationRecipeRuns;
    enabled: boolean;
    required: boolean;
    ready: boolean;
    status: string | null;
    evidenceStatus: NextStepQualityChecklistEvidenceStatus;
    effect: NextStepQualityChecklistEffect;
    reason: string;
    actionRequiredSummary: string | null;
    actionTakenSummary: string | null;
    actionsRequiredCount: number;
    actionsTakenCount: number;
    answerCount: number;
    changedFilesCount: number | null;
    scopeCategory: string | null;
    enabledRuleCount: number;
    activeRuleCount: number;
    skippedByScopeRuleCount: number;
    reviewFailureCadenceInterval: number;
    artifactPath: string | null;
    answersTemplatePath: string | null;
}

export interface NextStepQualityChecklistSummary {
    enabled: boolean;
    required: boolean;
    ready: boolean;
    status: string | null;
    evidence_status: NextStepQualityChecklistEvidenceStatus;
    effect: NextStepQualityChecklistEffect;
    artifact_path: string | null;
    action_required_summary: string | null;
    action_taken_summary: string | null;
    actions_required_count: number;
    actions_taken_count: number;
    answer_count: number;
    changed_files_count: number | null;
    scope_category: string | null;
    enabled_rule_count: number;
    active_rule_count: number;
    skipped_by_scope_rule_count: number;
    review_failure_cadence_interval: number;
    answers_template_path: string | null;
    visible_summary_line: string;
}

/** What the inspection of the checklist evidence decided. Fields named like the scope's replace them. */
export interface QualityChecklistDecision {
    required?: boolean;
    ready: boolean;
    status?: string | null;
    evidenceStatus: NextStepQualityChecklistEvidenceStatus;
    effect: NextStepQualityChecklistEffect;
    reason: string;
    artifactPath?: string;
    artifact?: Record<string, unknown> | null;
    enabledRuleCount?: number;
    activeRuleCount?: number;
    skippedByScopeRuleCount?: number;
    templateMaterializationError?: string | null;
    answersTemplatePath?: string | null;
}

export function formatQualityChecklistActions(actions: unknown): string | null {
    if (!Array.isArray(actions)) {
        return null;
    }
    const normalizedActions = actions
        .map((entry) => (countNextStepWork('visit:next-step-quality-checklist-readiness:313'), String(entry || '').trim()))
        .filter(Boolean);
    if (normalizedActions.length === 0) {
        return null;
    }
    const preview = normalizedActions.slice(0, 3).join('; ');
    const remainder = normalizedActions.length > 3
        ? `; +${normalizedActions.length - 3} more`
        : '';
    return `${preview}${remainder}`;
}

export function countArray(value: unknown): number {
    return Array.isArray(value) ? value.length : 0;
}

export function buildQualityChecklistReadiness(
    scope: QualityChecklistScope,
    decision: QualityChecklistDecision,
    reviewFailureCadenceInterval: number,
    { repoRoot, taskId }: Pick<QualityChecklistTarget, 'repoRoot' | 'taskId'>
): NextStepQualityChecklistReadiness {
    const required = decision.required ?? scope.required;
    const artifact = decision.artifact || null;
    const templateMaterializationError = String(decision.templateMaterializationError || '').trim();
    const artifactPath = String(decision.artifactPath || '').trim();
    const questionReferenceSuffix = required && !decision.ready && artifactPath
        ? ` Complete active-question reference: ${formatActiveQuestionReferencePath(repoRoot, taskId)}.`
        : '';
    return {
        enabled: scope.enabled,
        required,
        ready: decision.ready,
        status: decision.status || null,
        evidenceStatus: decision.evidenceStatus,
        effect: decision.effect,
        reason: `${decision.reason}${questionReferenceSuffix}${templateMaterializationError
            ? ` Answers template was not materialized: ${templateMaterializationError}`
            : ''}`,
        actionRequiredSummary: formatQualityChecklistActions(artifact?.actions_required),
        actionTakenSummary: formatQualityChecklistActions(artifact?.actions_taken),
        actionsRequiredCount: countArray(artifact?.actions_required),
        actionsTakenCount: countArray(artifact?.actions_taken),
        answerCount: countArray(artifact?.answers),
        changedFilesCount: scope.changedFilesCount,
        scopeCategory: scope.scopeCategory,
        enabledRuleCount: decision.enabledRuleCount ?? scope.enabledRuleCount,
        activeRuleCount: decision.activeRuleCount ?? scope.activeRuleCount,
        skippedByScopeRuleCount: decision.skippedByScopeRuleCount ?? scope.skippedByScopeRuleCount,
        reviewFailureCadenceInterval,
        artifactPath: decision.artifactPath || null,
        answersTemplatePath: decision.answersTemplatePath || null
    };
}

export function buildNextStepQualityChecklistSummary(
    readiness: NextStepQualityChecklistReadiness
): NextStepQualityChecklistSummary {
    return {
        enabled: readiness.enabled,
        required: readiness.required,
        ready: readiness.ready,
        status: readiness.status,
        evidence_status: readiness.evidenceStatus,
        effect: readiness.effect,
        artifact_path: readiness.artifactPath,
        action_required_summary: readiness.actionRequiredSummary,
        action_taken_summary: readiness.actionTakenSummary,
        actions_required_count: readiness.actionsRequiredCount,
        actions_taken_count: readiness.actionsTakenCount,
        answer_count: readiness.answerCount,
        changed_files_count: readiness.changedFilesCount,
        scope_category: readiness.scopeCategory,
        enabled_rule_count: readiness.enabledRuleCount,
        active_rule_count: readiness.activeRuleCount,
        skipped_by_scope_rule_count: readiness.skippedByScopeRuleCount,
        review_failure_cadence_interval: readiness.reviewFailureCadenceInterval,
        answers_template_path: readiness.answersTemplatePath,
        visible_summary_line:
            `QualityChecklist: enabled=${readiness.enabled}; required=${readiness.required}; ready=${readiness.ready}; ` +
            `evidence=${readiness.evidenceStatus}; status=${readiness.status || 'none'}; effect=${readiness.effect}; ` +
            `scope_category=${readiness.scopeCategory || 'unknown'}; enabled_rules=${readiness.enabledRuleCount}; ` +
            `active_rules=${readiness.activeRuleCount}; skipped_by_scope=${readiness.skippedByScopeRuleCount}; ` +
            `review_failure_cadence_interval=${readiness.reviewFailureCadenceInterval}; ` +
            `answers=${readiness.answerCount}; actions_taken=${readiness.actionsTakenCount}; ` +
            `actions_required=${readiness.actionsRequiredCount}; changed_files=${readiness.changedFilesCount ?? 'unknown'}`
    };
}

export function markQualityChecklistReadinessStaleForWorkspace(
    readiness: NextStepQualityChecklistReadiness,
    reason: string
): NextStepQualityChecklistReadiness {
    if (readiness.evidenceStatus !== 'current') {
        return readiness;
    }
    return {
        ...readiness,
        ready: false,
        evidenceStatus: 'stale',
        effect: 'stale',
        reason:
            'Quality checklist evidence is stale because the current preflight/workspace freshness guard is not satisfied. ' +
            reason
    };
}
