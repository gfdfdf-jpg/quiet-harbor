import { isPlainRecord } from '../../core/records';
import { buildTrustBoundaryMatrixScaffold, TRUST_BOUNDARY_ANALYSIS_RULE_ID } from '../../core/trust-boundary-analysis';
import {
    buildQualityChecklistArtifact,
    nonAnswerTemplateViolations,
    type BuildQualityChecklistOptions,
    type QualityChecklistRuleArtifact
} from './quality-checklist-artifact';
import {
    buildQualityChecklistEffectivePolicyEntriesFromArtifact,
    computeQualityChecklistAnswersTemplateRuleSha256
} from './quality-checklist-policy';
import {
    QUALITY_CHECKLIST_ANSWERS_TEMPLATE_EVENT_SOURCE,
    QUALITY_CHECKLIST_ID,
    activeRuleFingerprintsMatch,
    templateRuleIds,
    type MaterializeQualityChecklistAnswersTemplateResult,
    type QualityChecklistAnswersTemplate,
    type QualityChecklistAnswersTemplateAssessment
} from './quality-checklist-template-contract';
import {
    assessStoredQualityChecklistAnswersTemplateFile,
    materializeStoredQualityChecklistAnswersTemplate
} from './quality-checklist-template-persistence';
import {
    hasEditableAnswerFields,
    mergeReusableAnswersIntoTemplate,
    normalizeReusableTemplateAnswer
} from './quality-checklist-template-reuse';

function buildActiveRuleFingerprints(rules: readonly QualityChecklistRuleArtifact[]): Record<string, string> {
    const fingerprints: Record<string, string> = {};
    for (const entry of buildQualityChecklistEffectivePolicyEntriesFromArtifact(rules)) {
        if (entry.scope_applicability !== 'active') {
            continue;
        }
        fingerprints[entry.id] = computeQualityChecklistAnswersTemplateRuleSha256(entry);
    }
    return fingerprints;
}

export function buildQualityChecklistAnswersTemplate(
    options: Omit<BuildQualityChecklistOptions, 'answers' | 'actionsTaken' | 'actionsRequired'>
): QualityChecklistAnswersTemplate {
    const artifact = buildQualityChecklistArtifact({ ...options, answers: [] });
    const blockingViolations = nonAnswerTemplateViolations(artifact);
    if (blockingViolations.length > 0) {
        throw new Error(`Cannot prepare quality checklist answers template: ${blockingViolations.join(' ')}`);
    }
    if (!artifact.preflight_sha256) {
        throw new Error('Cannot prepare quality checklist answers template without current preflight evidence.');
    }
    return {
        schema_version: 1,
        timestamp_utc: new Date().toISOString(),
        event_source: QUALITY_CHECKLIST_ANSWERS_TEMPLATE_EVENT_SOURCE,
        task_id: artifact.task_id,
        checklist_id: QUALITY_CHECKLIST_ID,
        preflight_path: artifact.preflight_path,
        preflight_sha256: artifact.preflight_sha256,
        workflow_config_path: artifact.workflow_config_path,
        workflow_config_sha256: artifact.workflow_config_sha256,
        effective_policy_sha256: artifact.effective_policy_sha256,
        active_rule_ids: artifact.rules
            .filter((rule) => rule.scope_applicability === 'active')
            .map((rule) => rule.id),
        active_rule_fingerprints: buildActiveRuleFingerprints(artifact.rules),
        answers: artifact.rules
            .filter((rule) => rule.scope_applicability === 'active')
            .map((rule) => ({
                rule_id: rule.id,
                status: '',
                answer: '',
                ...(rule.id === TRUST_BOUNDARY_ANALYSIS_RULE_ID
                    ? { trust_boundary_matrix: buildTrustBoundaryMatrixScaffold() }
                    : {})
            }))
    };
}

function invalidAnswersTemplate(reason: string): QualityChecklistAnswersTemplateAssessment {
    return { status: 'invalid', reason, template: null };
}

function staleAnswersTemplate(
    reason: string,
    template: QualityChecklistAnswersTemplate
): QualityChecklistAnswersTemplateAssessment {
    return { status: 'stale', reason, template };
}

export function assessQualityChecklistAnswersTemplate(options: {
    repoRoot: string;
    taskId: string;
    preflightPath?: unknown;
    template: unknown;
}): QualityChecklistAnswersTemplateAssessment {
    if (!isPlainRecord(options.template)) {
        return invalidAnswersTemplate('Quality checklist answers template must be a JSON object.');
    }
    const template = options.template as unknown as QualityChecklistAnswersTemplate;
    if (template.schema_version !== 1 || template.event_source !== QUALITY_CHECKLIST_ANSWERS_TEMPLATE_EVENT_SOURCE) {
        return invalidAnswersTemplate('Quality checklist answers template has an unsupported schema or event_source.');
    }
    const expected = buildQualityChecklistAnswersTemplate(options);
    if (template.task_id !== expected.task_id || template.checklist_id !== expected.checklist_id) {
        return invalidAnswersTemplate('Quality checklist answers template belongs to a different task or checklist.');
    }
    if (template.preflight_path !== expected.preflight_path || template.preflight_sha256 !== expected.preflight_sha256) {
        return staleAnswersTemplate('Quality checklist answers template is stale for the current preflight.', template);
    }
    if (
        template.workflow_config_path !== expected.workflow_config_path
        || template.workflow_config_sha256 !== expected.workflow_config_sha256
        || template.effective_policy_sha256 !== expected.effective_policy_sha256
    ) {
        return staleAnswersTemplate('Quality checklist answers template is stale for the current quality policy.', template);
    }
    const actualRuleIds = templateRuleIds(template.answers);
    const expectedRuleIds = expected.answers.map((answer) => answer.rule_id);
    if (!Array.isArray(template.active_rule_ids)
        || template.active_rule_ids.length !== expectedRuleIds.length
        || template.active_rule_ids.some((ruleId, index) => ruleId !== expectedRuleIds[index])) {
        return invalidAnswersTemplate('Quality checklist answers template active rule order does not match the current policy.');
    }
    if (!activeRuleFingerprintsMatch(template.active_rule_fingerprints, expected.active_rule_fingerprints, expectedRuleIds)) {
        return invalidAnswersTemplate('Quality checklist answers template active rule fingerprints do not match the current policy.');
    }
    if (!actualRuleIds || actualRuleIds.length !== expectedRuleIds.length
        || actualRuleIds.some((ruleId, index) => ruleId !== expectedRuleIds[index])) {
        return invalidAnswersTemplate('Quality checklist answers template rule ids do not match the active rules.');
    }
    const scaffoldIsValid = template.answers.every((answer: unknown) => hasEditableAnswerFields(answer)
        && (answer.trust_boundary_matrix === undefined || Array.isArray(answer.trust_boundary_matrix)));
    if (!scaffoldIsValid) {
        return invalidAnswersTemplate(
            'Quality checklist answers template editable fields do not match the slim active-rule scaffold.'
        );
    }
    return { status: 'current', reason: 'Quality checklist answers template is current.', template };
}

export function assessQualityChecklistAnswersTemplateFile(options: {
    repoRoot: string;
    taskId: string;
    preflightPath?: unknown;
    answersPath: string;
}): QualityChecklistAnswersTemplateAssessment {
    return assessStoredQualityChecklistAnswersTemplateFile(options, assessQualityChecklistAnswersTemplate);
}

export function materializeQualityChecklistAnswersTemplate(options: {
    repoRoot: string;
    taskId: string;
    preflightPath?: unknown;
    answersPath?: string;
    refreshIfOlderThanUtc?: string | null;
}): MaterializeQualityChecklistAnswersTemplateResult {
    return materializeStoredQualityChecklistAnswersTemplate(options, {
        buildTemplate: buildQualityChecklistAnswersTemplate,
        assessTemplate: assessQualityChecklistAnswersTemplate,
        normalizeReusableAnswer: normalizeReusableTemplateAnswer,
        mergeReusableAnswers: (current, previous, binding) => mergeReusableAnswersIntoTemplate(options.repoRoot, current, previous, binding)
    });
}
