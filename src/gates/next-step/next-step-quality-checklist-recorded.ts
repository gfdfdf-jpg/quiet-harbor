import { isDeepStrictEqual } from 'node:util';
import { resolveWorkflowConfigPath } from '../full-suite/full-suite-validation';
import {
    assessQualityChecklistAnswersTemplateFile,
    assessQualityChecklistPolicyCompatibility,
    buildQualityChecklistArtifact,
    QUALITY_CHECKLIST_ID,
    QUALITY_CHECKLIST_STATUSES
} from '../quality-checklist';
import { fileSha256 } from '../shared/helpers';
import { formatNextStepInlineValue, toRepoDisplayPath } from './next-step-command-formatters';
import { materializePendingQualityChecklistAnswers, type QualityChecklistTarget } from './next-step-quality-checklist-answers';
import { normalizeChecklistStatus, readExpectedPreflightSha256, readJsonRecordOrNull,
    recordedWorkflowConfigSha256 } from './next-step-quality-checklist-artifact';
import { replaceUnusableChecklist, requireFreshChecklistAnswers } from './next-step-quality-checklist-required-answers';
import { countArray, formatQualityChecklistActions, type NextStepQualityChecklistEffect,
    type QualityChecklistDecision } from './next-step-quality-checklist-result';
import { parseOptionalNumberField, type QualityChecklistPolicy, type QualityChecklistScope } from './next-step-quality-checklist-scope';
import { fileExists } from './next-step-review-artifact-files';

interface RecordedChecklist {
    artifactPath: string;
    artifact: Record<string, unknown>;
    status: string;
}

function isKnownChecklistStatus(status: string): boolean {
    return QUALITY_CHECKLIST_STATUSES.includes(status as typeof QUALITY_CHECKLIST_STATUSES[number]);
}

/** A record of this checklist, for this task, with a status Garda writes. */
export function isUsableChecklistRecord(artifact: Record<string, unknown> | null, taskId: string): boolean {
    return !!artifact && isKnownChecklistStatus(normalizeChecklistStatus(artifact.status))
        && artifact.task_id === taskId && artifact.checklist_id === QUALITY_CHECKLIST_ID;
}

function describeUnusableChecklist({ artifact, status }: RecordedChecklist, taskId: string): string | null {
    if (!isKnownChecklistStatus(status))
        return `Quality checklist evidence has unsupported status ${formatNextStepInlineValue(status || '<empty>')}.`;
    if (artifact.task_id !== taskId)
        return `Quality checklist evidence belongs to task ${formatNextStepInlineValue(String(artifact.task_id || '<missing>'))}, not ${formatNextStepInlineValue(taskId)}.`;
    if (artifact.checklist_id !== QUALITY_CHECKLIST_ID)
        return `Quality checklist evidence has checklist_id ${formatNextStepInlineValue(String(artifact.checklist_id || '<missing>'))}, not ${formatNextStepInlineValue(QUALITY_CHECKLIST_ID)}.`;
    return null;
}

function describeStalePreflight(target: QualityChecklistTarget, artifact: Record<string, unknown>, preflightSha256: string | null): string | null {
    const expectedPreflightSha256 = readExpectedPreflightSha256(target.preflightPath, preflightSha256);
    const artifactPreflightSha256 = String(artifact.preflight_sha256 || '').trim().toLowerCase();
    return expectedPreflightSha256 && artifactPreflightSha256 !== expectedPreflightSha256
        ? 'Quality checklist evidence is stale for the current preflight hash. ' +
            `Expected ${formatNextStepInlineValue(expectedPreflightSha256)}, found ${formatNextStepInlineValue(artifactPreflightSha256 || '<missing>')}.`
        : null;
}

function resolveRecordedChecklistEffect({ artifact, status }: RecordedChecklist): NextStepQualityChecklistEffect {
    switch (status) {
        case 'ACTION_REQUIRED': return 'required_rework';
        case 'WARN': return 'warned';
        case 'SKIPPED_DISABLED': return 'disabled';
        case 'SKIPPED_CADENCE': return 'skipped_cadence';
        case 'CONFIG_ERROR': return 'invalid';
        default: return countArray(artifact.actions_taken) > 0 ? 'helped' : 'passed';
    }
}

/** Accepts the recorded checklist; a configuration error keeps an answers template ready for its correction. */
function acceptRecordedChecklist(target: QualityChecklistTarget, recorded: RecordedChecklist, reason: string): QualityChecklistDecision {
    const templateMaterialization = recorded.status === 'CONFIG_ERROR' ? materializePendingQualityChecklistAnswers(target) : null;
    return {
        ...recorded,
        ready: true,
        evidenceStatus: 'current',
        effect: resolveRecordedChecklistEffect(recorded),
        reason,
        templateMaterializationError: templateMaterialization?.error,
        answersTemplatePath: templateMaterialization?.answersPath
    };
}

/** The record under another workflow configuration: accepted while the effective policy is compatible, null when unchanged. */
function decideChangedWorkflowConfig(
    target: QualityChecklistTarget,
    policy: QualityChecklistPolicy,
    { activeRules, scopeCategory, changedFiles }: QualityChecklistScope,
    recorded: RecordedChecklist
): QualityChecklistDecision | null {
    const { artifactPath, artifact } = recorded;
    const expectedWorkflowConfigSha256 = fileExists(resolveWorkflowConfigPath(target.repoRoot))
        ? fileSha256(resolveWorkflowConfigPath(target.repoRoot))
        : null;
    const artifactWorkflowConfigSha256 = recordedWorkflowConfigSha256(artifact);
    if (expectedWorkflowConfigSha256 === artifactWorkflowConfigSha256) return null;
    const compatibility = expectedWorkflowConfigSha256 && artifactWorkflowConfigSha256
        ? assessQualityChecklistPolicyCompatibility({
            currentRules: policy.rules,
            artifactRules: artifact.rules,
            artifactAnswers: artifact.answers,
            scopeCategory,
            changedFiles,
            currentRuleSetDiagnostic: policy.ruleSetDiagnostic
        })
        : null;
    if (compatibility?.compatible === true) {
        return acceptRecordedChecklist(target, recorded,
            'Quality checklist evidence is current after compatible workflow configuration normalization. ' +
            `Effective policy ${formatNextStepInlineValue(compatibility.effective_policy_sha256)} remains compatible with ` +
            `${formatNextStepInlineValue(toRepoDisplayPath(target.repoRoot, artifactPath))}.`);
    }
    return requireFreshChecklistAnswers(target, activeRules, {
        ...recorded,
        reason:
            'Quality checklist evidence is stale for the current workflow configuration. ' +
            `Expected ${formatNextStepInlineValue(expectedWorkflowConfigSha256 || '<missing>')}, found ${formatNextStepInlineValue(artifactWorkflowConfigSha256 || '<missing>')}.` +
            (compatibility && !compatibility.compatible ? ` Effective policy mismatch: ${compatibility.reasons[0] || 'unknown'}.` : '')
    });
}

/** Answers corrected since the blocking record was written; null when the template still says what the record says. */
function replaceRemediatedChecklist(target: QualityChecklistTarget, recorded: RecordedChecklist): QualityChecklistDecision | null {
    const { artifact, status } = recorded;
    const { answersPath, error } = materializePendingQualityChecklistAnswers(target);
    if (!answersPath || error) return null;
    try {
        const assessment = assessQualityChecklistAnswersTemplateFile({
            repoRoot: target.repoRoot,
            taskId: target.taskId,
            preflightPath: target.preflightPath,
            answersPath
        });
        if (assessment.status !== 'current' || !assessment.template) return null;
        const candidate = buildQualityChecklistArtifact({
            repoRoot: target.repoRoot,
            taskId: target.taskId,
            preflightPath: target.preflightPath,
            answers: assessment.template
        });
        const updatedBlockingAnswers = candidate.status === 'ACTION_REQUIRED'
            && !isDeepStrictEqual(candidate.answers, artifact.answers);
        if (candidate.status !== 'PASS' && candidate.status !== 'WARN' && candidate.status !== 'PENDING_VALIDATION'
            && !updatedBlockingAnswers) return null;
        return {
            ...recorded,
            ready: false,
            evidenceStatus: 'stale',
            effect: 'stale',
            reason:
                `Quality checklist answers were updated after ${status} remediation` +
                (updatedBlockingAnswers ? ' and retain unresolved action items. ' : ' and now produce a non-blocking candidate. ') +
                'Rerun the quality checklist to replace the blocking artifact before compile, review, task test validation, or completion gates.',
            answersTemplatePath: answersPath
        };
    } catch {
        // The executable command builder performs the same fail-closed assessment.
        return null;
    }
}

function recordedRuleCounts(artifact: Record<string, unknown>) {
    return {
        enabledRuleCount: parseOptionalNumberField(artifact.enabled_rule_count) ?? undefined,
        activeRuleCount: parseOptionalNumberField(artifact.active_rule_count) ?? undefined,
        skippedByScopeRuleCount: parseOptionalNumberField(artifact.skipped_by_scope_rule_count) ?? undefined
    };
}

function acceptCurrentChecklist(target: QualityChecklistTarget, recorded: RecordedChecklist): QualityChecklistDecision {
    const configErrorDetails = recorded.status === 'CONFIG_ERROR'
        ? formatQualityChecklistActions(recorded.artifact.violations)
        : null;
    return acceptRecordedChecklist(target, recorded,
        `Quality checklist evidence is current with status ${formatNextStepInlineValue(recorded.status)} at ` +
        `${formatNextStepInlineValue(toRepoDisplayPath(target.repoRoot, recorded.artifactPath))}.` +
        (configErrorDetails ? ` Violations: ${configErrorDetails}.` : ''));
}

/** Decides an existing checklist record: its identity, preflight and workflow configuration, then its corrected answers. */
export function decideRecordedChecklist(
    target: QualityChecklistTarget,
    policy: QualityChecklistPolicy,
    scope: QualityChecklistScope,
    artifactPath: string,
    preflightSha256: string | null
): QualityChecklistDecision {
    const artifact = readJsonRecordOrNull(artifactPath);
    if (!artifact) {
        return replaceUnusableChecklist(target, scope.activeRules, { artifactPath, artifact, status: null,
            reason: `Quality checklist evidence at ${formatNextStepInlineValue(toRepoDisplayPath(target.repoRoot, artifactPath))} is not a valid JSON object.` });
    }
    const status = normalizeChecklistStatus(artifact.status);
    const recorded = { artifactPath, artifact, status };
    const unusableReason = describeUnusableChecklist(recorded, target.taskId);
    if (unusableReason) {
        return replaceUnusableChecklist(target, scope.activeRules, { ...recorded,
            status: isKnownChecklistStatus(status) ? status : null, reason: unusableReason });
    }
    const stalePreflightReason = describeStalePreflight(target, artifact, preflightSha256);
    if (stalePreflightReason) {
        return requireFreshChecklistAnswers(target, scope.activeRules, { ...recorded, reason: stalePreflightReason });
    }
    const changedConfig = decideChangedWorkflowConfig(target, policy, scope, recorded);
    if (changedConfig) return changedConfig;
    const blocking = status === 'ACTION_REQUIRED' || status === 'CONFIG_ERROR';
    return { ...((blocking ? replaceRemediatedChecklist(target, recorded) : null) ?? acceptCurrentChecklist(target, recorded)),
        ...recordedRuleCounts(artifact) };
}
