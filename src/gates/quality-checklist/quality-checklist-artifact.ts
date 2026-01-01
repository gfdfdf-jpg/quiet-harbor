import * as path from 'node:path';

import {
    getOptionalQualityCheckRuleScopeSkipReason,
    normalizeOptionalQualityCheckChangedFileRegexes,
    normalizeOptionalQualityCheckScopeCategories,
    type OptionalQualityCheckRule
} from '../../core/workflow-config';
import {
    assessBoundTrustBoundaryMatrix,
    assessTrustBoundaryAnalysisApplicability,
    TRUST_BOUNDARY_ANALYSIS_RULE_ID,
    type TrustBoundaryMatrixAssessment
} from '../../core/trust-boundary-analysis';
import { assertValidTaskId } from '../../gate-runtime/task-events';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import {
    normalizeAnswers,
    readRawTrustBoundaryMatrices,
    toTextArray,
    type QualityChecklistAnswer
} from './quality-checklist-answers';
import {
    findRepeatedRuleIds,
    readChecklistRules,
    readPreflightEvidence,
    resolvePreflightPath,
    type QualityChecklistChangedFileEvidence
} from './quality-checklist-inputs';
import { computeQualityChecklistEffectivePolicySha256 } from './quality-checklist-policy';
import { normalizeRuleId, QUALITY_CHECKLIST_ID } from './quality-checklist-template-contract';
import { inspectQualityValidationPhases, type QualityValidationPhases } from './quality-checklist-validation-phases';

export const QUALITY_CHECKLIST_STATUSES = Object.freeze([
    'PENDING_VALIDATION',
    'PASS',
    'WARN',
    'ACTION_REQUIRED',
    'SKIPPED_DISABLED',
    'SKIPPED_CADENCE',
    'CONFIG_ERROR'
] as const);

export type QualityChecklistStatus = typeof QUALITY_CHECKLIST_STATUSES[number];

export interface QualityChecklistRuleArtifact {
    id: string;
    title: string;
    prompt: string;
    enabled: boolean;
    included_scope_categories: string[];
    included_changed_file_regexes: string[];
    excluded_scope_categories: string[];
    scope_applicability: 'active' | 'disabled' | 'skipped_by_scope';
    scope_skip_reason: string | null;
}

export interface QualityChecklistArtifact {
    validation_phases?: QualityValidationPhases;
    schema_version: 1;
    timestamp_utc: string;
    event_source: 'quality-checklist';
    task_id: string;
    checklist_id: typeof QUALITY_CHECKLIST_ID;
    status: QualityChecklistStatus;
    outcome: 'PASS' | 'WARN' | 'FAIL' | 'INFO';
    workflow_config_path: string;
    workflow_config_sha256: string | null;
    effective_policy_sha256: string;
    preflight_path: string;
    preflight_sha256: string | null;
    changed_file_evidence: QualityChecklistChangedFileEvidence;
    scope_category: string | null;
    enabled_rule_count: number;
    active_rule_count: number;
    skipped_by_scope_rule_count: number;
    rules: QualityChecklistRuleArtifact[];
    answers: QualityChecklistAnswer[];
    actions_taken: string[];
    actions_required: string[];
    violations: string[];
    /** The record these answers were given for, when a refresh of file roles alone carried them over. */
    carried_from?: { preflight_sha256: string; effective_policy_sha256: string; artifact_sha256: string };
}

export interface BuildQualityChecklistOptions {
    repoRoot: string;
    taskId: string;
    preflightPath?: unknown;
    answers?: unknown;
    actionsTaken?: unknown;
    actionsRequired?: unknown;
}

export function resolveDefaultQualityChecklistArtifactPath(repoRoot: string, taskId: string): string {
    return joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-quality-checklist.json`));
}

/** The trust-boundary rule cannot be switched off or left out by scope while the change needs that analysis. */
function normalizeRuleForArtifact(
    rule: OptionalQualityCheckRule,
    scope: QualityChecklistChangedFileEvidence,
    trustBoundaryRequired: boolean,
    checklistEnabled: boolean
): QualityChecklistRuleArtifact {
    const id = normalizeRuleId(rule.id);
    const mandatory = trustBoundaryRequired && id === TRUST_BOUNDARY_ANALYSIS_RULE_ID;
    const enabled = mandatory || (rule.enabled !== false && (checklistEnabled || !trustBoundaryRequired));
    const scopeSkipReason = mandatory
        ? null
        : getOptionalQualityCheckRuleScopeSkipReason(rule, scope.scope_category, scope.changed_files);
    return {
        id,
        title: String(rule.title || '').trim(),
        prompt: String(rule.prompt || '').trim(),
        enabled,
        included_scope_categories: normalizeOptionalQualityCheckScopeCategories(rule.included_scope_categories),
        included_changed_file_regexes: normalizeOptionalQualityCheckChangedFileRegexes(rule.included_changed_file_regexes),
        excluded_scope_categories: normalizeOptionalQualityCheckScopeCategories(rule.excluded_scope_categories),
        scope_applicability: !enabled ? 'disabled' : scopeSkipReason ? 'skipped_by_scope' : 'active',
        scope_skip_reason: scopeSkipReason
    };
}

function findRepeatedAnswerViolations(
    answers: readonly QualityChecklistAnswer[],
    trustBoundaryAnswerCount: number
): string[] {
    const repeatedRuleIds = new Set(findRepeatedRuleIds(answers.map((answer) => answer.rule_id)));
    if (trustBoundaryAnswerCount > 1) {
        repeatedRuleIds.add(TRUST_BOUNDARY_ANALYSIS_RULE_ID);
    }
    return [...repeatedRuleIds].map((ruleId) => `Duplicate answer for quality-check rule '${ruleId}'.`);
}

/** The matrix is judged as the agent gave it; repeated answers are reported instead. */
function findMatrixViolations(
    repoRoot: string,
    matrices: readonly unknown[],
    boundAssessment: Pick<TrustBoundaryMatrixAssessment, 'violations'> | null | undefined
): string[] {
    if (matrices.length !== 1) {
        return [];
    }
    const assessment = boundAssessment ?? assessBoundTrustBoundaryMatrix(matrices[0], { repoRoot });
    return assessment.violations.map((violation) => `Answer '${TRUST_BOUNDARY_ANALYSIS_RULE_ID}' ${violation}`);
}

function findAnswerRuleViolations(
    answers: readonly QualityChecklistAnswer[],
    activeRuleIds: readonly string[],
    skippedByScopeRuleIds: readonly string[]
): string[] {
    const answeredRuleIds = new Set(answers.map((answer) => answer.rule_id));
    const violations = activeRuleIds
        .filter((ruleId) => !answeredRuleIds.has(ruleId))
        .map((ruleId) => `Missing answer for active quality-check rule '${ruleId}'.`);
    for (const answer of answers) {
        if (skippedByScopeRuleIds.includes(answer.rule_id)) {
            violations.push(`Answer references quality-check rule '${answer.rule_id}' skipped for the current preflight scope.`);
        } else if (!activeRuleIds.includes(answer.rule_id)) {
            violations.push(`Answer references unknown or disabled quality-check rule '${answer.rule_id}'.`);
        }
        if (answer.status === 'ACTION_REQUIRED' && answer.actions_required.length === 0) {
            violations.push(`Answer '${answer.rule_id}' is ACTION_REQUIRED but has no actions_required entry.`);
        }
    }
    return violations;
}

/** The status of a checklist without violations. */
function decideStatus(
    checklistApplies: boolean,
    answers: readonly QualityChecklistAnswer[],
    actionsRequired: readonly string[],
    awaitsValidation: boolean
): QualityChecklistStatus {
    if (checklistApplies && (actionsRequired.length > 0 || answers.some((answer) => answer.status === 'ACTION_REQUIRED'))) {
        return 'ACTION_REQUIRED';
    }
    if (awaitsValidation) {
        return 'PENDING_VALIDATION';
    }
    if (!checklistApplies) {
        return 'SKIPPED_DISABLED';
    }
    return answers.some((answer) => answer.status === 'WARN') ? 'WARN' : 'PASS';
}

function outcomeForStatus(status: QualityChecklistStatus): QualityChecklistArtifact['outcome'] {
    if (status === 'PENDING_VALIDATION') return 'INFO';
    if (status === 'PASS') return 'PASS';
    if (status === 'WARN') return 'WARN';
    if (status === 'SKIPPED_DISABLED' || status === 'SKIPPED_CADENCE') return 'INFO';
    return 'FAIL';
}

export function buildQualityChecklistArtifact(options: BuildQualityChecklistOptions): QualityChecklistArtifact {
    const repoRoot = path.resolve(String(options.repoRoot || '.'));
    const taskId = assertValidTaskId(String(options.taskId || '').trim());
    const preflightPath = resolvePreflightPath(repoRoot, taskId, options.preflightPath);
    const config = readChecklistRules(repoRoot);
    const { evidence, preflight, sha256: preflightSha256, violation: preflightViolation }
        = readPreflightEvidence(preflightPath, taskId);
    const violations = [config.violation, preflightViolation].filter((entry): entry is string => !!entry);
    const trustBoundaryRequired = assessTrustBoundaryAnalysisApplicability(preflight).required;
    const checklistApplies = config.enabled || trustBoundaryRequired;
    const rules = config.rules.map((rule) => normalizeRuleForArtifact(rule, evidence, trustBoundaryRequired, config.enabled));
    const activeRuleIds = rules.filter((rule) => rule.scope_applicability === 'active').map((rule) => rule.id);
    const skippedByScopeRuleIds = rules.filter((rule) => rule.scope_applicability === 'skipped_by_scope').map((rule) => rule.id);
    const matrixRequired = activeRuleIds.includes(TRUST_BOUNDARY_ANALYSIS_RULE_ID);
    const answers = normalizeAnswers(options.answers);
    const matrices = readRawTrustBoundaryMatrices(options.answers);
    let validation: ReturnType<typeof inspectQualityValidationPhases> = null;
    try {
        // Without a readable workflow config there is no project validation to inspect.
        if (preflight && !config.violation?.startsWith('Workflow config is not valid JSON object')) {
            validation = inspectQualityValidationPhases({ repoRoot, taskId, preflight,
                preflightSha256, matrixRequired, matrix: matrices[0] });
        }
    } catch (error) { violations.push(`Project validation quality rejected: ${String(error)}`); }

    if (violations.length === 0 && checklistApplies) {
        const judgedMatrices = matrixRequired ? matrices : [];
        violations.push(
            ...findRepeatedAnswerViolations(answers, judgedMatrices.length),
            ...findMatrixViolations(repoRoot, judgedMatrices, validation?.matrixAssessment),
            ...findAnswerRuleViolations(answers, activeRuleIds, skippedByScopeRuleIds)
        );
    }
    const actionsTaken = [...toTextArray(options.actionsTaken), ...answers.flatMap((answer) => answer.actions_taken)];
    const actionsRequired = [...toTextArray(options.actionsRequired), ...answers.flatMap((answer) => answer.actions_required)];
    const status = violations.length > 0
        ? 'CONFIG_ERROR'
        : decideStatus(checklistApplies, answers, actionsRequired, validation !== null);
    if (status === 'CONFIG_ERROR' && config.ruleSetDiagnostic) {
        violations.unshift(config.ruleSetDiagnostic);
    }

    return {
        schema_version: 1,
        timestamp_utc: new Date().toISOString(),
        event_source: 'quality-checklist',
        task_id: taskId,
        checklist_id: QUALITY_CHECKLIST_ID,
        ...(validation ? { validation_phases: validation.phases } : {}),
        status,
        outcome: outcomeForStatus(status),
        workflow_config_path: normalizePath(config.workflowConfigPath),
        workflow_config_sha256: config.workflowConfigSha256,
        effective_policy_sha256: computeQualityChecklistEffectivePolicySha256(
            config.rules,
            evidence.scope_category,
            evidence.changed_files
        ),
        preflight_path: normalizePath(preflightPath),
        preflight_sha256: preflightSha256,
        changed_file_evidence: evidence,
        scope_category: evidence.scope_category,
        enabled_rule_count: activeRuleIds.length + skippedByScopeRuleIds.length,
        active_rule_count: activeRuleIds.length,
        skipped_by_scope_rule_count: skippedByScopeRuleIds.length,
        rules,
        answers: status === 'SKIPPED_DISABLED' ? [] : answers,
        actions_taken: [...new Set(actionsTaken)].sort(),
        actions_required: [...new Set(actionsRequired)].sort(),
        violations
    };
}

/** The violations of a checklist built without answers that stand whatever the answers will be. */
export function nonAnswerTemplateViolations(artifact: QualityChecklistArtifact): string[] {
    return artifact.violations.filter((violation) => (
        !violation.startsWith('Missing answer for active quality-check rule ')
        && !violation.startsWith('Quality-checklist workflow config baseline_version ')
    ));
}

export function buildQualityChecklistCadenceSkipArtifact(
    options: Omit<BuildQualityChecklistOptions, 'answers' | 'actionsTaken' | 'actionsRequired'>
): QualityChecklistArtifact {
    const artifact = buildQualityChecklistArtifact({ ...options, answers: [] });
    const blockingViolations = nonAnswerTemplateViolations(artifact);
    return {
        ...artifact,
        ...(blockingViolations.length > 0
            ? { status: 'CONFIG_ERROR', outcome: 'FAIL' }
            : { status: 'SKIPPED_CADENCE', outcome: 'INFO' }),
        answers: [],
        actions_taken: [],
        actions_required: [],
        violations: blockingViolations
    };
}
