import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { qualityBindingRepairPrefix } from '../../gate-runtime/timeline/task-verified-event-index';
import {
    assessQualityChecklistAnswersTemplateFile,
    buildQualityChecklistAnswersTemplate,
    materializeQualityChecklistAnswersTemplate,
    resolveDefaultQualityChecklistAnswersTemplatePath
} from '../quality-checklist';
import { fileSha256, joinOrchestratorPath } from '../shared/helpers';
import { normalizePath } from '../shared/path-utils';
import { NextStepEffectPlanStaleError, type NextStepEffectController } from './next-step-effects';
import { fileExists } from './next-step-review-artifact-files';
import { readImmutableQualityBindingWitness, readImmutableQualityRepairCandidate,
    readImmutableTaskTimelineEventLikes } from './next-step-review-timeline-evidence';

/** The task and preflight that checklist answers are written for, and the executor of the write. */
export interface QualityChecklistTarget {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    effects: NextStepEffectController;
}

export interface QualityChecklistTemplateMaterialization {
    error: string | null;
    answersPath: string | null;
}

function currentAnswersTemplatePolicySha256(options: {
    binding: Record<string, unknown>;
    template: Record<string, unknown>;
}): string | null {
    if (!Array.isArray(options.binding.active_rule_ids)
        || !Array.isArray(options.template.active_rule_ids)
        || !isPlainRecord(options.binding.active_rule_fingerprints)
        || !isPlainRecord(options.template.active_rule_fingerprints)) {
        return null;
    }
    const bindingFingerprints = options.binding.active_rule_fingerprints;
    const templateFingerprints = options.template.active_rule_fingerprints;
    const bindingRuleIds = options.binding.active_rule_ids.map((entry) => (countNextStepWork('visit:next-step-quality-checklist-readiness:128'), String(entry || '').trim()));
    const templateRuleIds = options.template.active_rule_ids.map((entry) => (countNextStepWork('visit:next-step-quality-checklist-readiness:129'), String(entry || '').trim()));
    if (
        bindingRuleIds.some((ruleId) => (countNextStepWork('visit:next-step-quality-checklist-readiness:131'), !ruleId))
        || JSON.stringify(bindingRuleIds) !== JSON.stringify(templateRuleIds)
    ) {
        return null;
    }
    const fingerprints = bindingRuleIds.map((ruleId) => {
        countNextStepWork('visit:next-step-quality-checklist-readiness:136');
        const bindingFingerprint = String(bindingFingerprints[ruleId] || '')
            .trim()
            .toLowerCase();
        const templateFingerprint = String(templateFingerprints[ruleId] || '')
            .trim()
            .toLowerCase();
        return /^[a-f0-9]{64}$/u.test(bindingFingerprint) && bindingFingerprint === templateFingerprint
            ? [ruleId, bindingFingerprint]
            : null;
    });
    if (fingerprints.some((entry) => (countNextStepWork('visit:next-step-quality-checklist-readiness:147'), entry === null))) {
        return null;
    }
    return createHash('sha256').update(JSON.stringify({
        schema_version: 1,
        active_rule_ids: bindingRuleIds,
        active_rule_fingerprints: fingerprints
    })).digest('hex');
}

function qualityChecklistAnswersMaterializationRequired(options: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    refreshIfOlderThanUtc: string | null;
    answersPath?: string;
}): boolean {
    const answersPath = options.answersPath
        ?? resolveDefaultQualityChecklistAnswersTemplatePath(options.repoRoot, options.taskId);
    const assessment = assessQualityChecklistAnswersTemplateFile({
        repoRoot: options.repoRoot,
        taskId: options.taskId,
        preflightPath: options.preflightPath,
        answersPath
    });
    if (assessment.status !== 'current' || !assessment.template) {
        return true;
    }
    const refreshThreshold = Date.parse(String(options.refreshIfOlderThanUtc || ''));
    const templateTimestamp = Date.parse(String(assessment.template.timestamp_utc || ''));
    if (Number.isFinite(refreshThreshold) && (!Number.isFinite(templateTimestamp) || templateTimestamp <= refreshThreshold)) {
        return true;
    }
    const bindingPath = `${answersPath}.binding.json`;
    if (!fileExists(bindingPath)) {
        return true;
    }
    try {
        const binding = JSON.parse(readInvocationTextFile(bindingPath)) as Record<string, unknown>;
        const template = assessment.template as unknown as Record<string, unknown>;
        const expectedPolicySha256 = currentAnswersTemplatePolicySha256({ binding, template });
        const scalarKeys = [
            'task_id',
            'checklist_id',
            'preflight_path',
            'preflight_sha256',
            'workflow_config_path',
            'workflow_config_sha256',
            'effective_policy_sha256'
        ];
        if (
            binding.schema_version !== 1
            || binding.event_source !== 'quality-checklist-answers-template-binding'
            || normalizePath(binding.answers_path) !== normalizePath(answersPath)
            || scalarKeys.some((key) => (countNextStepWork('visit:next-step-quality-checklist-readiness:201'), binding[key] !== template[key]))
            || JSON.stringify(binding.active_rule_ids) !== JSON.stringify(template.active_rule_ids)
            || !expectedPolicySha256
            || binding.answers_template_policy_sha256 !== expectedPolicySha256
        ) {
            return true;
        }
        const bindingSha256 = fileSha256(bindingPath);
        const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
        const witness = readImmutableQualityBindingWitness(eventsRoot, options.taskId, {
            answersPath, bindingPath, bindingSha256, policySha256: binding.answers_template_policy_sha256
        });
        if (witness !== null) return !witness;
        return !readImmutableTaskTimelineEventLikes(eventsRoot, options.taskId, 'QUALITY_CHECKLIST_ANSWERS_TEMPLATE_BINDING_RECORDED').some((event) => {
            countNextStepWork('visit:next-step-quality-checklist-readiness:210');
            if (String(event.event_type || '') !== 'QUALITY_CHECKLIST_ANSWERS_TEMPLATE_BINDING_RECORDED') {
                return false;
            }
            const details = isPlainRecord(event.details) ? event.details : {};
            return normalizePath(details.answers_path) === normalizePath(answersPath)
                && normalizePath(details.binding_path) === normalizePath(bindingPath)
                && String(details.binding_sha256 || '').trim().toLowerCase() === bindingSha256
                && String(details.answers_template_policy_sha256 || '').trim().toLowerCase()
                    === String(binding.answers_template_policy_sha256).trim().toLowerCase();
        });
    } catch {
        return true;
    }
}

function resolveBoundQualityChecklistAnswersPath(options: {
    repoRoot: string;
    taskId: string;
    preflightPath: string;
    refreshIfOlderThanUtc: string | null;
}): string {
    const defaultPath = resolveDefaultQualityChecklistAnswersTemplatePath(options.repoRoot, options.taskId);
    if (!qualityChecklistAnswersMaterializationRequired({ ...options, answersPath: defaultPath })) {
        return defaultPath;
    }
    const repairPrefix = `${normalizePath(defaultPath)}.repair.json`;
    const eventsRoot = joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events'));
    const selected = readImmutableQualityRepairCandidate(eventsRoot, options.taskId, repairPrefix);
    if (selected) {
        if (selected.answersPath === null) return defaultPath;
        if (!qualityChecklistAnswersMaterializationRequired({ ...options, answersPath: selected.answersPath }))
            return selected.answersPath;
    }
    const events = readImmutableTaskTimelineEventLikes(eventsRoot, options.taskId, 'QUALITY_CHECKLIST_ANSWERS_TEMPLATE_BINDING_RECORDED');
    for (let index = events.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step-quality-checklist-readiness:239');
        const event = events[index];
        if (String(event.event_type || '') !== 'QUALITY_CHECKLIST_ANSWERS_TEMPLATE_BINDING_RECORDED') continue;
        const details = isPlainRecord(event.details) ? event.details : {};
        const candidate = normalizePath(details.answers_path);
        if (qualityBindingRepairPrefix(candidate) !== repairPrefix) continue;
        if (!qualityChecklistAnswersMaterializationRequired({ ...options, answersPath: candidate })) {
            return candidate;
        }
    }
    return defaultPath;
}

export function materializePendingQualityChecklistAnswers(
    options: QualityChecklistTarget,
    refreshIfOlderThanUtc: string | null = null
): QualityChecklistTemplateMaterialization {
    try {
        const defaultAnswersPath = resolveBoundQualityChecklistAnswersPath({
            ...options,
            refreshIfOlderThanUtc
        });
        if (!qualityChecklistAnswersMaterializationRequired({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            preflightPath: options.preflightPath,
            refreshIfOlderThanUtc,
            answersPath: defaultAnswersPath
        })) {
            return { error: null, answersPath: normalizePath(defaultAnswersPath) };
        }
        const expectedTemplate = buildQualityChecklistAnswersTemplate({
            repoRoot: options.repoRoot,
            taskId: options.taskId,
            preflightPath: options.preflightPath
        });
        return options.effects.run({
            kind: 'materialize-quality-checklist-answers',
            summary: `Materialize the quality-checklist answers template for ${options.taskId}`,
            input: {
                task_id: options.taskId,
                preflight_path: normalizePath(options.preflightPath),
                preflight_sha256: fileSha256(options.preflightPath),
                answers_path: normalizePath(defaultAnswersPath),
                workflow_config_path: expectedTemplate.workflow_config_path,
                workflow_config_sha256: expectedTemplate.workflow_config_sha256,
                effective_policy_sha256: expectedTemplate.effective_policy_sha256,
                refresh_if_older_than_utc: refreshIfOlderThanUtc
            },
            preview: () => ({ error: null, answersPath: normalizePath(defaultAnswersPath) }),
            execute: () => {
                const result = materializeQualityChecklistAnswersTemplate({
                    repoRoot: options.repoRoot,
                    taskId: options.taskId,
                    preflightPath: options.preflightPath,
                    refreshIfOlderThanUtc
                });
                return { error: result.warning || null, answersPath: result.answers_path || null };
            }
        });
    } catch (error) {
        if (error instanceof NextStepEffectPlanStaleError) {
            throw error;
        }
        return {
            error: error instanceof Error ? error.message : String(error),
            answersPath: null
        };
    }
}
