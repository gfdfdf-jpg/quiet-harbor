import * as path from 'node:path';

import { TEST_VERIFICATION_SCOPE_RULE_ID } from '../../core/optional-quality-check-rules';
import { isPlainRecord } from '../../core/records';
import { assessTrustBoundaryMatrix, TRUST_BOUNDARY_ANALYSIS_RULE_ID } from '../../core/trust-boundary-analysis';
import { inspectTaskEventFile, readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import { joinOrchestratorPath } from '../shared/helpers';
import { computeAnswerSha256, normalizeQualityChecklistAnswerInput } from './quality-checklist-answers';
import {
    bindingMatchesTemplate,
    normalizeActiveRuleIds,
    normalizeActiveRuleFingerprints,
    normalizeRuleFingerprint,
    normalizeRuleId,
    normalizeTakenOverAnswer,
    type QualityChecklistAnswersTemplate,
    type QualityChecklistAnswersTemplateAnswer,
    type QualityChecklistAnswersTemplateBinding
} from './quality-checklist-template-contract';

function isOptionalTextList(value: unknown): value is string[] | undefined {
    return value === undefined || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
}

/** The editable fields of a template answer apart from the matrix; the questions themselves stay out of the file. */
export function hasEditableAnswerFields(value: unknown): value is Omit<QualityChecklistAnswersTemplateAnswer, 'rule_id'
    | 'trust_boundary_matrix' | 'taken_over_from'> & Record<string, unknown> {
    return isPlainRecord(value)
        && !Object.hasOwn(value, 'title')
        && !Object.hasOwn(value, 'prompt')
        && typeof value.status === 'string'
        && typeof value.answer === 'string'
        && isOptionalTextList(value.evidence_files)
        && isOptionalTextList(value.actions_taken)
        && isOptionalTextList(value.actions_required);
}

export function normalizeReusableTemplateAnswer(value: unknown): QualityChecklistAnswersTemplateAnswer | null {
    if (!hasEditableAnswerFields(value)) {
        return null;
    }
    const ruleId = normalizeRuleId(value.rule_id);
    if (!ruleId) {
        return null;
    }
    const trustBoundaryMatrix = value.trust_boundary_matrix === undefined
        ? undefined
        : assessTrustBoundaryMatrix(value.trust_boundary_matrix).matrix;
    const takenOverFrom = normalizeTakenOverAnswer(value.taken_over_from);
    return {
        rule_id: ruleId,
        status: value.status,
        answer: value.answer,
        ...(value.evidence_files !== undefined ? { evidence_files: [...value.evidence_files] } : {}),
        ...(value.actions_taken !== undefined ? { actions_taken: [...value.actions_taken] } : {}),
        ...(value.actions_required !== undefined ? { actions_required: [...value.actions_required] } : {}),
        ...(trustBoundaryMatrix !== undefined ? { trust_boundary_matrix: trustBoundaryMatrix } : {}),
        ...(takenOverFrom ? { taken_over_from: takenOverFrom } : {})
    };
}

function reusableTemplateAnswersByRuleId(
    template: QualityChecklistAnswersTemplate | null,
    currentTemplate: QualityChecklistAnswersTemplate,
    binding: QualityChecklistAnswersTemplateBinding | null
): Map<string, QualityChecklistAnswersTemplateAnswer> {
    const reusableAnswers = new Map<string, QualityChecklistAnswersTemplateAnswer>();
    if (!template || !Array.isArray(template.active_rule_ids) || !Array.isArray(template.answers)) {
        return reusableAnswers;
    }
    if (!bindingMatchesTemplate(binding, template)) {
        return reusableAnswers;
    }
    const staleActiveRuleIds = normalizeActiveRuleIds(template.active_rule_ids);
    const currentActiveRuleIds = normalizeActiveRuleIds(currentTemplate.active_rule_ids);
    if (!staleActiveRuleIds || !currentActiveRuleIds) {
        return reusableAnswers;
    }
    const currentRuleFingerprints = normalizeActiveRuleFingerprints(
        currentTemplate.active_rule_fingerprints,
        currentActiveRuleIds
    );
    if (!currentRuleFingerprints) {
        return reusableAnswers;
    }
    const staleActiveRuleIdsSet = new Set(staleActiveRuleIds);
    const currentActiveRuleIdsSet = new Set(currentActiveRuleIds);
    const duplicateRuleIds = new Set<string>();
    for (const answer of template.answers) {
        const normalizedAnswer = normalizeReusableTemplateAnswer(answer);
        if (!normalizedAnswer
            || !staleActiveRuleIdsSet.has(normalizedAnswer.rule_id)
            || !currentActiveRuleIdsSet.has(normalizedAnswer.rule_id)) {
            continue;
        }
        const staleFingerprint = normalizeRuleFingerprint(binding.active_rule_fingerprints[normalizedAnswer.rule_id]);
        const currentFingerprint = normalizeRuleFingerprint(currentRuleFingerprints[normalizedAnswer.rule_id]);
        if (!staleFingerprint || staleFingerprint !== currentFingerprint) {
            continue;
        }
        if (reusableAnswers.has(normalizedAnswer.rule_id)) {
            duplicateRuleIds.add(normalizedAnswer.rule_id);
            reusableAnswers.delete(normalizedAnswer.rule_id);
            continue;
        }
        reusableAnswers.set(normalizedAnswer.rule_id, normalizedAnswer);
    }
    for (const duplicateRuleId of duplicateRuleIds) {
        reusableAnswers.delete(duplicateRuleId);
    }
    return reusableAnswers;
}

/** The questions a change of tests alone reopens; the answers to the others rest on the unchanged non-test files. */
const TEST_CHANGE_RULE_IDS: ReadonlySet<string> = new Set([TEST_VERIFICATION_SCOPE_RULE_ID, TRUST_BOUNDARY_ANALYSIS_RULE_ID]);

type ChecklistScopeChange =
    | { kind: 'none' }
    | { kind: 'tests_only'; nonTestScopeContentSha256: string }
    | { kind: 'changed' };

/** What changed between two preflights, by the fingerprints of their authenticated classifications. */
function resolveChecklistScopeChange(
    repoRoot: string,
    current: QualityChecklistAnswersTemplate,
    previous: QualityChecklistAnswersTemplate
): ChecklistScopeChange {
    if (current.preflight_sha256 === previous.preflight_sha256) return { kind: 'none' };
    const timeline = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${current.task_id}.jsonl`));
    try {
        if (!['PASS', 'PASS_WITH_LEGACY_PREFIX'].includes(inspectTaskEventFile(timeline, current.task_id).status)) return { kind: 'changed' };
        const entries = readTaskTimelineJsonlEntries(timeline);
        const scopeFor = (sha: string) => {
            const event = [...entries].reverse().find(entry => entry.record?.event_type === 'PREFLIGHT_CLASSIFIED'
                && entry.record.actor === 'gate' && isPlainRecord(entry.record.details)
                && entry.record.details.output_sha256 === sha)?.record;
            const details = event && isPlainRecord(event.details) ? event.details : {};
            return {
                content: normalizeRuleFingerprint(details.scope_content_sha256),
                nonTestContent: normalizeRuleFingerprint(details.non_test_scope_content_sha256),
                criteria: normalizeRuleFingerprint(details.task_criteria_sha256)
            };
        };
        const before = scopeFor(previous.preflight_sha256);
        const after = scopeFor(current.preflight_sha256);
        if (!before.content || !after.content || !before.criteria || before.criteria !== after.criteria) return { kind: 'changed' };
        if (before.content === after.content) return { kind: 'none' };
        return before.nonTestContent && before.nonTestContent === after.nonTestContent
            ? { kind: 'tests_only', nonTestScopeContentSha256: after.nonTestContent }
            : { kind: 'changed' };
    } catch { return { kind: 'changed' }; }
}

/**
 * The answer with a record of where it was given; one kept before still names its first preflight.
 * Null for an answer without a verdict or with an open action: that action may be what the change was made for.
 */
function takeOverAnswer(
    previous: QualityChecklistAnswersTemplateAnswer,
    preflightSha256: string,
    nonTestScopeContentSha256: string
): QualityChecklistAnswersTemplateAnswer | null {
    const answered = normalizeQualityChecklistAnswerInput(previous);
    if (!answered || answered.status === 'ACTION_REQUIRED' || answered.actions_required.length > 0) return null;
    if (answered.taken_over_from) return previous;
    return { ...previous, taken_over_from: { preflight_sha256: preflightSha256,
        non_test_scope_content_sha256: nonTestScopeContentSha256, answer_sha256: computeAnswerSha256(answered) } };
}

export function mergeReusableAnswersIntoTemplate(
    repoRoot: string,
    currentTemplate: QualityChecklistAnswersTemplate,
    staleTemplate: QualityChecklistAnswersTemplate | null,
    binding: QualityChecklistAnswersTemplateBinding | null
): QualityChecklistAnswersTemplate {
    const reusableAnswers = reusableTemplateAnswersByRuleId(staleTemplate, currentTemplate, binding);
    if (!staleTemplate || reusableAnswers.size === 0) {
        return currentTemplate;
    }
    const change = resolveChecklistScopeChange(repoRoot, currentTemplate, staleTemplate);
    return {
        ...currentTemplate,
        answers: currentTemplate.answers.map((answer) => {
            const previous = reusableAnswers.get(answer.rule_id);
            if (!previous) return answer;
            if (change.kind === 'none') return previous;
            const takenOver = change.kind === 'tests_only' && !TEST_CHANGE_RULE_IDS.has(answer.rule_id)
                ? takeOverAnswer(previous, staleTemplate.preflight_sha256, change.nonTestScopeContentSha256)
                : null;
            // Keep the text as a draft, but never carry a passing verdict to changed or unproven files.
            return takenOver ?? { ...answer, answer: previous.answer };
        })
    };
}
