import { countNextStepWork } from '../../core/next-step-measurement';
import { assessQualityChecklistAnswersTemplateFile, buildQualityChecklistArtifact } from '../quality-checklist';
import { formatNextStepInlineValue } from './next-step-command-formatters';
import {
    materializePendingQualityChecklistAnswers,
    type QualityChecklistTarget,
    type QualityChecklistTemplateMaterialization
} from './next-step-quality-checklist-answers';
import { tryWriteActiveQuestionReference } from './next-step-quality-checklist-question-reference';
import { formatQualityChecklistActions, type QualityChecklistDecision } from './next-step-quality-checklist-result';
import type { QualityChecklistScope } from './next-step-quality-checklist-scope';

type ActiveRules = QualityChecklistScope['activeRules'];

/** Checklist evidence that cannot stand for the current cycle, and why. */
export interface RejectedChecklist {
    artifactPath: string;
    artifact: Record<string, unknown> | null;
    status: string | null;
    reason: string;
}

function combineMaterializationErrors(
    first: string | null,
    second: string | null
): string | null {
    return [first, second].filter((value): value is string => (countNextStepWork('visit:next-step-quality-checklist-readiness:438'), !!value)).join(' ') || null;
}

function materializeRequiredChecklistInputs(
    target: QualityChecklistTarget,
    activeRules: ActiveRules
): QualityChecklistTemplateMaterialization {
    const questionReference = tryWriteActiveQuestionReference({ ...target, rules: activeRules });
    const templateMaterialization = materializePendingQualityChecklistAnswers(target);
    return {
        error: combineMaterializationErrors(
            templateMaterialization.error,
            questionReference.error
                ? `Active-question reference was not materialized: ${questionReference.error}`
                : null
        ),
        answersPath: templateMaterialization.answersPath
    };
}

/** The validation errors of answers the agent has already completed; null while the answers are open or valid. */
function rejectInvalidCompletedAnswers(
    target: QualityChecklistTarget,
    templateMaterialization: QualityChecklistTemplateMaterialization,
    artifactPath: string
): QualityChecklistDecision | null {
    if (!templateMaterialization.answersPath || templateMaterialization.error) {
        return null;
    }
    try {
        const assessment = assessQualityChecklistAnswersTemplateFile({
            repoRoot: target.repoRoot,
            taskId: target.taskId,
            preflightPath: target.preflightPath,
            answersPath: templateMaterialization.answersPath
        });
        const completedTemplate = assessment.status === 'current' && assessment.template
            && assessment.template.answers.every((answer) => (countNextStepWork('visit:next-step-quality-checklist-readiness:913'), (
                String(answer.status || '').trim().length > 0
                && String(answer.answer || '').trim().length > 0
            )));
        if (!completedTemplate || !assessment.template) {
            return null;
        }
        const candidate = buildQualityChecklistArtifact({
            repoRoot: target.repoRoot,
            taskId: target.taskId,
            preflightPath: target.preflightPath,
            answers: assessment.template
        }) as unknown as Record<string, unknown>;
        const candidateStatus = String(candidate.status || '').trim().toUpperCase();
        if (candidateStatus !== 'CONFIG_ERROR') {
            return null;
        }
        return {
            ready: false,
            status: candidateStatus,
            evidenceStatus: 'invalid',
            effect: 'invalid',
            reason:
                'Completed quality checklist answers failed validation. ' +
                `Violations: ${formatQualityChecklistActions(candidate.violations) || 'unknown validation error'}. ` +
                'Correct the answers template and rerun next-step.',
            artifactPath,
            artifact: candidate,
            answersTemplatePath: templateMaterialization.answersPath
        };
    } catch {
        return null;
    }
}

/** The questions that still need an answer; every active one while the answers cannot be read. */
function selectOpenQuestions(
    target: QualityChecklistTarget,
    activeRules: ActiveRules,
    answersPath: string | null
): ActiveRules {
    const template = answersPath ? assessQualityChecklistAnswersTemplateFile({
        repoRoot: target.repoRoot,
        taskId: target.taskId,
        preflightPath: target.preflightPath,
        answersPath
    }) : null;
    if (template?.status !== 'current' || !template.template) return activeRules;
    const answeredIds = new Set(template.template.answers
        .filter((answer) => answer.status.trim() && answer.answer.trim())
        .map((answer) => answer.rule_id));
    const openRules = activeRules.filter((rule) => !answeredIds.has(rule.id));
    return openRules.length > 0 ? openRules : activeRules;
}

export function requireFirstChecklistAnswers(
    target: QualityChecklistTarget,
    { activeRules, scopeCategory, activeRuleCount, skippedByScopeRuleCount }: QualityChecklistScope,
    artifactPath: string,
    ruleSetDiagnostic: string | null
): QualityChecklistDecision {
    const templateMaterialization = materializeRequiredChecklistInputs(target, activeRules);
    return rejectInvalidCompletedAnswers(target, templateMaterialization, artifactPath) ?? {
        ready: false,
        evidenceStatus: 'missing',
        effect: 'missing',
        reason:
            'Optional quality checks are enabled and the current changed-file preflight has no quality checklist evidence yet. ' +
            `Active rules for scope ${formatNextStepInlineValue(scopeCategory || 'unknown')}: ${activeRuleCount}; ` +
            `skipped_by_scope=${skippedByScopeRuleCount}. ` +
            `Read-only active questions: ${selectOpenQuestions(target, activeRules, templateMaterialization.answersPath)
                .slice(0, 12)
                .map((rule) => (countNextStepWork('visit:next-step-quality-checklist-readiness:998'), `${rule.id}: ${String(rule.prompt || '').trim().slice(0, 160)}`))
                .join(' | ')}.` +
            (ruleSetDiagnostic ? ` ${ruleSetDiagnostic}` : ''),
        artifactPath,
        templateMaterializationError: templateMaterialization.error,
        answersTemplatePath: templateMaterialization.answersPath
    };
}

/** Evidence of an earlier cycle: answers already completed for this one are validated before new ones are asked for. */
export function requireFreshChecklistAnswers(
    target: QualityChecklistTarget,
    activeRules: ActiveRules,
    stale: RejectedChecklist
): QualityChecklistDecision {
    const templateMaterialization = materializeRequiredChecklistInputs(target, activeRules);
    return rejectInvalidCompletedAnswers(target, templateMaterialization, stale.artifactPath) ?? {
        ...stale,
        ready: false,
        evidenceStatus: 'stale',
        effect: 'stale',
        templateMaterializationError: templateMaterialization.error,
        answersTemplatePath: templateMaterialization.answersPath
    };
}

export function replaceUnusableChecklist(
    target: QualityChecklistTarget,
    activeRules: ActiveRules,
    unusable: RejectedChecklist
): QualityChecklistDecision {
    const templateMaterialization = materializeRequiredChecklistInputs(target, activeRules);
    return {
        ...unusable,
        ready: false,
        evidenceStatus: 'invalid',
        effect: 'invalid',
        templateMaterializationError: templateMaterialization.error,
        answersTemplatePath: templateMaterialization.answersPath
    };
}
