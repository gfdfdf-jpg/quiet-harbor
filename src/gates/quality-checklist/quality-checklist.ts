import type { QualityChecklistArtifact } from './quality-checklist-artifact';
import { describeQualityValidationPhases } from './quality-checklist-validation-phases';

export {
    QUALITY_CHECKLIST_ANSWER_STATUSES,
    normalizeQualityChecklistAnswerInput,
    type QualityChecklistAnswer,
    type QualityChecklistAnswerInput,
    type QualityChecklistAnswerStatus
} from './quality-checklist-answers';
export {
    QUALITY_CHECKLIST_STATUSES,
    buildQualityChecklistArtifact,
    buildQualityChecklistCadenceSkipArtifact,
    resolveDefaultQualityChecklistArtifactPath,
    type BuildQualityChecklistOptions,
    type QualityChecklistArtifact,
    type QualityChecklistRuleArtifact,
    type QualityChecklistStatus
} from './quality-checklist-artifact';
export type { QualityChecklistChangedFileEvidence } from './quality-checklist-inputs';
export {
    assessQualityChecklistAnswersTemplate,
    assessQualityChecklistAnswersTemplateFile,
    buildQualityChecklistAnswersTemplate,
    materializeQualityChecklistAnswersTemplate
} from './quality-checklist-template';
export {
    QUALITY_CHECKLIST_ANSWERS_TEMPLATE_EVENT_SOURCE,
    QUALITY_CHECKLIST_ID,
    type MaterializeQualityChecklistAnswersTemplateResult,
    type QualityChecklistAnswersTemplate,
    type QualityChecklistAnswersTemplateAnswer,
    type QualityChecklistAnswersTemplateAssessment
} from './quality-checklist-template-contract';
export {
    assertQualityChecklistAnswersPathHasNoSymlinks,
    resolveDefaultQualityChecklistAnswersTemplatePath
} from './quality-checklist-template-persistence';

export function formatQualityChecklistResult(artifact: QualityChecklistArtifact): string[] {
    const headline = {
        PENDING_VALIDATION: 'QUALITY_CHECKLIST_STRUCTURAL_READY_VALIDATION_PENDING',
        PASS: 'QUALITY_CHECKLIST_PASSED',
        WARN: 'QUALITY_CHECKLIST_WARNED',
        ACTION_REQUIRED: 'QUALITY_CHECKLIST_ACTION_REQUIRED',
        SKIPPED_DISABLED: 'QUALITY_CHECKLIST_SKIPPED_DISABLED',
        SKIPPED_CADENCE: 'QUALITY_CHECKLIST_SKIPPED_CADENCE',
        CONFIG_ERROR: 'QUALITY_CHECKLIST_CONFIG_ERROR'
    }[artifact.status];
    const lines = [
        headline,
        `TaskId: ${artifact.task_id}`,
        `Status: ${artifact.status}`,
        `Outcome: ${artifact.outcome}`,
        `ChecklistId: ${artifact.checklist_id}`,
        `ScopeCategory: ${artifact.scope_category || 'unknown'}`,
        `EnabledRuleCount: ${artifact.enabled_rule_count}`,
        `ActiveRuleCount: ${artifact.active_rule_count}`,
        `SkippedByScopeRuleCount: ${artifact.skipped_by_scope_rule_count}`,
        `AnswersRecorded: ${artifact.answers.length}`,
        `ChangedFilesCount: ${artifact.changed_file_evidence.changed_files_count}`,
        `ActionsRequiredCount: ${artifact.actions_required.length}`
    ];
    if (artifact.status === 'PENDING_VALIDATION' && artifact.validation_phases) lines.push(...describeQualityValidationPhases(artifact.validation_phases));
    if (artifact.actions_required.length > 0) {
        lines.push('ActionsRequired:');
        for (const action of artifact.actions_required) {
            lines.push(`  - ${action}`);
        }
    }
    if (artifact.violations.length > 0) {
        lines.push('Violations:');
        for (const violation of artifact.violations) {
            lines.push(`  - ${violation}`);
        }
    }
    return lines;
}
