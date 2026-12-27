import { isPlainRecord } from '../../core/records';
import { collectStrictDecompositionTaskPlanSignals } from '../task-mode/strict-decomposition-plan';
import { readStrictDecompositionPreflightChangedFilesCount } from '../task-mode/strict-decomposition-recheck';
import type { NextStepProfileSummary } from './next-step';
import { getStringField, getTaskModePlannedChangedFiles } from './next-step-lifecycle-command-builders';
import type { TaskQueueEntry } from './next-step-task-queue';

const STRICT_DECOMPOSITION_STRONG_RISK_TERMS = Object.freeze([
    'strict-decomposition',
    'decomposition',
    'decompose',
    'split-required',
    'split required',
    'scope-budget',
    'review-cycle',
    'umbrella',
    'parent-derived',
    'next-step',
    'large strict',
    'broad strict'
]);
const STRICT_DECOMPOSITION_LOW_RISK_TERMS = Object.freeze([
    'tiny',
    'small',
    'local',
    'one-line',
    'single file',
    'typo',
    'wording',
    'copy'
]);
const STRICT_DECOMPOSITION_BROAD_DOMAIN_TERMS = Object.freeze([
    { key: 'api', aliases: ['api'] },
    { key: 'audit', aliases: ['audit', 'audits'] },
    { key: 'backup', aliases: ['backup', 'backups'] },
    { key: 'checks', aliases: ['checks', 'validation', 'validations'] },
    { key: 'config', aliases: ['config', 'configuration', 'settings'] },
    { key: 'docs', aliases: ['docs', 'documentation', 'changelog'] },
    { key: 'full-suite', aliases: ['full-suite', 'full suite', 'full tests'] },
    { key: 'i18n', aliases: ['i18n', 'translation', 'translations', 'localization', 'language pack'] },
    { key: 'init', aliases: ['init', 'setup', 'materialization'] },
    { key: 'memory', aliases: ['memory', 'project memory'] },
    { key: 'protected', aliases: ['protected', 'control-plane'] },
    { key: 'reset', aliases: ['reset', 'task reset', 'discard'] },
    { key: 'review', aliases: ['review', 'reviews', 'reviewer'] },
    { key: 'ui', aliases: ['ui', 'dashboard', 'report', 'reports'] },
    { key: 'workflow', aliases: ['workflow', 'gate', 'gates', 'next step'] }
]);
const STRICT_DECOMPOSITION_CHANGED_FILE_THRESHOLD = 3;
const STRICT_DECOMPOSITION_CHANGED_LINE_THRESHOLD = 120;
const STRICT_DECOMPOSITION_REVIEW_COUNT_THRESHOLD = 2;
const STRICT_DECOMPOSITION_BROAD_DOMAIN_THRESHOLD = 3;
export const TINY_SCOPE_CHANGED_LINE_LIMIT = 20;

export interface StrictDecompositionDecisionRequirement {
    required: boolean;
    decompositionEnabled?: boolean;
    taskSummary: string;
    splitTaskSummary?: string;
    taskProfile: string;
    taskDecompositionProvenance: string;
    riskSignals: string[];
}

function parseOptionalNumberField(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string') {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function normalizeStrictDecompositionSearchText(...values: Array<string | null | undefined>): string {
    return values
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
        .join(' ');
}

function containsStrictDecompositionTerm(text: string, term: string): boolean {
    return text.includes(term);
}

function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsStrictDecompositionDelimitedTerm(text: string, term: string): boolean {
    return new RegExp(`(^|[^a-z0-9])${escapeRegex(term)}([^a-z0-9]|$)`).test(text);
}

function containsStrictDecompositionBroadAlias(text: string, alias: string): boolean {
    return containsStrictDecompositionDelimitedTerm(text, alias);
}

function isTaskDecompositionEnabled(
    profileSummary: NextStepProfileSummary | null
): boolean {
    return profileSummary?.task_decomposition_enabled === true;
}

function getPreflightTriggers(preflight: Record<string, unknown> | null): Record<string, unknown> {
    return isPlainRecord(preflight?.triggers) ? preflight.triggers : {};
}

export function getPreflightMetricNumber(
    preflight: Record<string, unknown> | null,
    field: string
): number | null {
    const metrics = isPlainRecord(preflight?.metrics) ? preflight.metrics : {};
    return parseOptionalNumberField(metrics[field]);
}

function getCompanionScopeEffectivePreflightMetricNumber(
    preflight: Record<string, unknown> | null,
    field: 'changed_files_count' | 'changed_lines_total'
): number | null {
    const triggers = getPreflightTriggers(preflight);
    if (triggers.ui_i18n_companion_scope !== true && triggers.ui_i18n_review_trigger_suppressed !== true) {
        return null;
    }
    const effectiveField = field === 'changed_files_count'
        ? 'review_trigger_effective_changed_files_count'
        : 'review_trigger_effective_changed_lines_total';
    const legacyEffectiveField = field === 'changed_files_count'
        ? 'companion_scope_effective_changed_files_count'
        : 'companion_scope_effective_changed_lines_total';
    return getPreflightMetricNumber(preflight, effectiveField)
        ?? getPreflightMetricNumber(preflight, legacyEffectiveField);
}

function getPreflightChangedFilesCount(preflight: Record<string, unknown> | null): number {
    return readStrictDecompositionPreflightChangedFilesCount(preflight) ?? 0;
}

function collectStrictDecompositionTaskRiskSignals(
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null
): string[] {
    const text = taskEntry
        ? normalizeStrictDecompositionSearchText(taskEntry.area, taskEntry.title, taskEntry.notes)
        : normalizeStrictDecompositionSearchText(getStringField(taskMode, 'task_summary', ''));
    return STRICT_DECOMPOSITION_STRONG_RISK_TERMS
        .filter((term) => containsStrictDecompositionTerm(text, term))
        .map((term) => `task_text:${term}`);
}

function collectStrictDecompositionBroadTaskRiskSignals(
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null
): string[] {
    const text = taskEntry
        ? normalizeStrictDecompositionSearchText(taskEntry.area, taskEntry.title, taskEntry.notes)
        : normalizeStrictDecompositionSearchText(getStringField(taskMode, 'task_summary', ''));
    const matchedDomains = STRICT_DECOMPOSITION_BROAD_DOMAIN_TERMS
        .filter((domain) => domain.aliases.some((alias) => containsStrictDecompositionBroadAlias(text, alias)))
        .map((domain) => domain.key);
    if (matchedDomains.length < STRICT_DECOMPOSITION_BROAD_DOMAIN_THRESHOLD) {
        return [];
    }

    const signals = [`task_text:broad-domains=${matchedDomains.join('+')}`];
    const separatorCount = (text.match(/[;,]/g) || []).length;
    if (separatorCount >= 4) {
        signals.push('task_text:broad-enumerated-scope');
    }
    return signals;
}

/**
 * Before implementation the preflight has no diff, so the planned files and the notes plan stand for the work.
 * This lets next-step ask for the decision at the first preflight instead of after the code is written.
 */
function collectStrictDecompositionPlannedWorkSignals(
    repoRoot: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null,
    preflight: Record<string, unknown> | null
): string[] {
    const signals = taskEntry ? collectStrictDecompositionTaskPlanSignals(repoRoot, taskId, taskEntry.notes) : [];
    if (preflight && getPreflightChangedFilesCount(preflight) === 0) {
        const plannedFilesCount = new Set(getTaskModePlannedChangedFiles(taskMode)).size;
        if (plannedFilesCount >= STRICT_DECOMPOSITION_CHANGED_FILE_THRESHOLD) {
            signals.push(`planned_changed_files_count=${plannedFilesCount}`);
        }
    }
    return signals;
}

function collectStrictDecompositionPreflightRiskSignals(
    preflight: Record<string, unknown> | null,
    requiredReviewTypes: string[]
): string[] {
    if (!preflight) {
        return [];
    }

    const signals: string[] = [];
    const changedFilesCount = getPreflightChangedFilesCount(preflight);
    const changedLinesTotal = getCompanionScopeEffectivePreflightMetricNumber(preflight, 'changed_lines_total')
        ?? getPreflightMetricNumber(preflight, 'changed_lines_total')
        ?? 0;
    if (changedFilesCount >= STRICT_DECOMPOSITION_CHANGED_FILE_THRESHOLD) {
        signals.push(`changed_files_count=${changedFilesCount}`);
    }
    if (changedLinesTotal >= STRICT_DECOMPOSITION_CHANGED_LINE_THRESHOLD) {
        signals.push(`changed_lines_total=${changedLinesTotal}`);
    }
    if (requiredReviewTypes.length >= STRICT_DECOMPOSITION_REVIEW_COUNT_THRESHOLD) {
        signals.push(`required_reviews=${requiredReviewTypes.join(',')}`);
    }

    const scopeCategory = String(preflight.scope_category || '').trim().toLowerCase();
    if (scopeCategory === 'mixed') {
        signals.push('scope_category=mixed');
    }

    const triggers = getPreflightTriggers(preflight);
    for (const triggerName of ['api', 'security', 'infra', 'dependency', 'db', 'performance']) {
        if (triggers[triggerName] === true) {
            signals.push(`trigger:${triggerName}`);
        }
    }
    if (
        triggers.protected_control_plane_changed === true
        || (Array.isArray(triggers.changed_protected_files) && triggers.changed_protected_files.length > 0)
    ) {
        signals.push('trigger:protected-control-plane');
    }
    return signals;
}

function hasTinyStrictDecompositionExemption(
    taskEntry: TaskQueueEntry | null,
    taskMode: Record<string, unknown> | null,
    preflight: Record<string, unknown> | null,
    requiredReviewTypes: string[],
    taskRiskSignals: string[]
): boolean {
    if (taskRiskSignals.length > 0) {
        return false;
    }
    const text = taskEntry
        ? normalizeStrictDecompositionSearchText(taskEntry.area, taskEntry.title, taskEntry.notes)
        : normalizeStrictDecompositionSearchText(getStringField(taskMode, 'task_summary', ''));
    const hasLowRiskTerm = STRICT_DECOMPOSITION_LOW_RISK_TERMS.some((term) => containsStrictDecompositionDelimitedTerm(text, term));
    if (!hasLowRiskTerm) {
        return false;
    }
    if (!preflight) {
        return true;
    }
    return getPreflightChangedFilesCount(preflight) <= 1
        && (
            getCompanionScopeEffectivePreflightMetricNumber(preflight, 'changed_lines_total')
            ?? getPreflightMetricNumber(preflight, 'changed_lines_total')
            ?? 0
        ) <= TINY_SCOPE_CHANGED_LINE_LIMIT
        && requiredReviewTypes.length <= 1;
}

export function buildStrictDecompositionDecisionRequirement(params: {
    repoRoot: string;
    taskId: string;
    taskEntry: TaskQueueEntry | null;
    taskMode: Record<string, unknown> | null;
    preflight: Record<string, unknown> | null;
    profileSummary: NextStepProfileSummary | null;
    requiredReviewTypes: string[];
}): StrictDecompositionDecisionRequirement {
    const splitTaskSummary = getStringField(params.taskMode, 'task_summary', '');
    const taskSummary = splitTaskSummary || params.taskEntry?.title || params.taskId;
    const taskProfile = String(
        params.profileSummary?.effective_profile
        || params.profileSummary?.task_selected_profile
        || params.taskEntry?.profile
        || ''
    ).trim().toLowerCase();
    const taskDecompositionProvenance = String(
        params.profileSummary?.task_decomposition_provenance || 'unavailable'
    );
    if (!isTaskDecompositionEnabled(params.profileSummary)) {
        return {
            required: false,
            taskSummary,
            splitTaskSummary,
            taskProfile,
            taskDecompositionProvenance,
            riskSignals: []
        };
    }

    const strongTaskRiskSignals = collectStrictDecompositionTaskRiskSignals(params.taskEntry, params.taskMode);
    const enabledRequirement = { taskSummary, splitTaskSummary, taskProfile, taskDecompositionProvenance, decompositionEnabled: true };
    const broadTaskRiskSignals = collectStrictDecompositionBroadTaskRiskSignals(params.taskEntry, params.taskMode);
    const plannedWorkSignals = collectStrictDecompositionPlannedWorkSignals(params.repoRoot, params.taskId, params.taskEntry, params.taskMode, params.preflight);
    const preflightRiskSignals = collectStrictDecompositionPreflightRiskSignals(params.preflight, params.requiredReviewTypes);
    if (
        hasTinyStrictDecompositionExemption(
            params.taskEntry,
            params.taskMode,
            params.preflight,
            params.requiredReviewTypes,
            [...strongTaskRiskSignals, ...broadTaskRiskSignals, ...plannedWorkSignals]
        )
    ) {
        return { ...enabledRequirement, required: false, riskSignals: [] };
    }

    const riskSignals = [...new Set([...strongTaskRiskSignals, ...broadTaskRiskSignals, ...plannedWorkSignals,
        ...preflightRiskSignals])].sort();
    return { ...enabledRequirement, required: riskSignals.length > 0, riskSignals };
}
