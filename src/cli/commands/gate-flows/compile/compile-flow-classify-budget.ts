import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    buildBudgetForecast,
    resolveDepthEscalation,
    resolveRiskAwareDepth,
    type BudgetForecastInput
} from '../../../../gate-runtime/budget-preflight';
import { resolveGateExecutionPath } from '../../../../gates/isolation/isolation-sandbox';
import type { ClassifyChangeResult } from '../../../../gates/preflight/classify-change';
import type { EffectiveTaskPolicy } from './compile-flow-classify-required-reviews';

function parseFiniteNumber(value: unknown): number | null {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    if (typeof value === 'string' && value.trim()) {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
}

function getReviewTriggerEffectiveMetric(
    result: ClassifyChangeResult,
    rawMetric: 'changed_files_count' | 'changed_lines_total'
): number {
    if (result.triggers.ui_i18n_review_trigger_suppressed !== true && result.triggers.ui_i18n_companion_scope !== true) {
        return result.metrics[rawMetric];
    }
    const effectiveValue = rawMetric === 'changed_files_count'
        ? result.metrics.review_trigger_effective_changed_files_count
        : result.metrics.review_trigger_effective_changed_lines_total;
    return parseFiniteNumber(effectiveValue)
        ?? result.metrics[rawMetric];
}

/** Keeps enabled_depths unfiltered, unlike loadTokenEconomyConfig; the effective policy overrides the file. */
function resolvePreflightTokenEconomy(repoRoot: string, effectiveTaskPolicy: EffectiveTaskPolicy | null) {
    let tokenEconomyEnabled = true;
    let enabledDepths = [1, 2];
    let baseStripExamples = true;
    let baseStripCodeBlocks = true;
    let baseScopedDiffs = true;
    let baseCompactReviewerOutput = true;
    const tokenEconomyPath = resolveGateExecutionPath(repoRoot, path.join('live', 'config', 'token-economy.json'));
    try {
        if (fs.existsSync(tokenEconomyPath)) {
            const teConfig = JSON.parse(fs.readFileSync(tokenEconomyPath, 'utf8')) as Record<string, unknown>;
            if (typeof teConfig.enabled === 'boolean') tokenEconomyEnabled = teConfig.enabled;
            if (Array.isArray(teConfig.enabled_depths)) enabledDepths = teConfig.enabled_depths as number[];
            if (typeof teConfig.strip_examples === 'boolean') baseStripExamples = teConfig.strip_examples;
            if (typeof teConfig.strip_code_blocks === 'boolean') baseStripCodeBlocks = teConfig.strip_code_blocks;
            if (typeof teConfig.scoped_diffs === 'boolean') baseScopedDiffs = teConfig.scoped_diffs;
            if (typeof teConfig.compact_reviewer_output === 'boolean') baseCompactReviewerOutput = teConfig.compact_reviewer_output;
        }
    } catch { /* use defaults */ }

    if (effectiveTaskPolicy) {
        tokenEconomyEnabled = effectiveTaskPolicy.token_economy.enabled;
        enabledDepths = effectiveTaskPolicy.token_economy.enabled_depths;
        baseStripExamples = effectiveTaskPolicy.token_economy.strip_examples;
        baseStripCodeBlocks = effectiveTaskPolicy.token_economy.strip_code_blocks;
        baseScopedDiffs = effectiveTaskPolicy.token_economy.scoped_diffs;
        baseCompactReviewerOutput = effectiveTaskPolicy.token_economy.compact_reviewer_output;
    }
    return { tokenEconomyEnabled, enabledDepths, baseStripExamples, baseStripCodeBlocks, baseScopedDiffs, baseCompactReviewerOutput };
}

function buildReviewBudgetInput(
    taskId: string,
    depth: { requested_depth: number; effective_depth: number },
    workspaceChangedFilesCount: number,
    result: ClassifyChangeResult
): BudgetForecastInput {
    return {
        taskId,
        requestedDepth: depth.requested_depth,
        effectiveDepth: depth.effective_depth,
        pathMode: result.mode,
        changedFilesCount: Math.min(
            workspaceChangedFilesCount,
            getReviewTriggerEffectiveMetric(result, 'changed_files_count')
        ),
        changedLinesTotal: getReviewTriggerEffectiveMetric(result, 'changed_lines_total'),
        requiredReviews: result.required_reviews
    };
}

/** Records the risk-aware depth, its escalation and the review budget of the classified change. */
export function recordDepthAndBudget(
    repoRoot: string,
    taskId: string,
    requestedDepth: number,
    workspaceChangedFilesCount: number,
    effectiveTaskPolicy: EffectiveTaskPolicy | null,
    result: ClassifyChangeResult
): void {
    const {
        tokenEconomyEnabled, enabledDepths, baseStripExamples, baseStripCodeBlocks, baseScopedDiffs, baseCompactReviewerOutput
    } = resolvePreflightTokenEconomy(repoRoot, effectiveTaskPolicy);
    const riskAwareDepth = resolveRiskAwareDepth(
        requestedDepth,
        result.mode,
        {
            db: !!result.triggers.db,
            security: !!result.triggers.security,
            refactor: !!result.triggers.refactor,
            api: !!result.triggers.api,
            test: !!result.triggers.test,
            performance: !!result.triggers.performance,
            infra: !!result.triggers.infra,
            dependency: !!result.triggers.dependency
        },
        {
            strip_examples: baseStripExamples,
            strip_code_blocks: baseStripCodeBlocks,
            scoped_diffs: baseScopedDiffs,
            compact_reviewer_output: baseCompactReviewerOutput
        }
    );
    const budgetInput = buildReviewBudgetInput(
        taskId,
        { requested_depth: requestedDepth, effective_depth: riskAwareDepth.effective_depth },
        workspaceChangedFilesCount,
        result
    );
    const depthEscalation = resolveDepthEscalation(budgetInput);
    result.budget_forecast = buildBudgetForecast({
        ...budgetInput,
        tokenEconomyEnabled,
        tokenEconomyEnabledDepths: enabledDepths
    });
    result.depth_escalation = depthEscalation;
    result.risk_aware_depth = riskAwareDepth;
}

/** Repeats the recorded escalation and budget for the reviews the effective review snapshot settled on. */
export function refreshBudgetForRequiredReviews(
    taskId: string,
    workspaceChangedFilesCount: number,
    effectiveTaskPolicy: EffectiveTaskPolicy | null,
    result: ClassifyChangeResult
): void {
    if (!result.budget_forecast || !result.risk_aware_depth) {
        return;
    }
    const budgetInput = buildReviewBudgetInput(taskId, result.risk_aware_depth, workspaceChangedFilesCount, result);
    result.depth_escalation = resolveDepthEscalation(budgetInput);
    result.budget_forecast = buildBudgetForecast({
        ...budgetInput,
        tokenEconomyEnabled: effectiveTaskPolicy?.token_economy.enabled ?? true,
        tokenEconomyEnabledDepths: effectiveTaskPolicy?.token_economy.enabled_depths ?? [1, 2]
    });
}
