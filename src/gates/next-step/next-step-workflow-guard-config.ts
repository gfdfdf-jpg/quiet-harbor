import * as fs from 'node:fs';
import * as path from 'node:path';

import { resolveBundleNameForTarget } from '../../core/constants';
import { readInvocationTextFile } from '../../core/invocation-file-observation';
import { isPlainRecord } from '../../core/records';
import {
    evaluateScopeBudgetGuard,
    normalizeScopeBudgetGuardConfig,
    readScopeBudgetChangedFilesCount,
    readScopeBudgetChangedLinesTotal,
    type ScopeBudgetGuardEvaluation
} from '../../core/scope-budget-guard';
import {
    buildDefaultWorkflowConfig,
    isGardaSelfGuardDenyAgentEntryForBundle
} from '../../core/workflow-config';
import { assertWorkflowTransactionReadable } from '../../core/workflow-transaction-state';
import { validateWorkflowConfig } from '../../schemas/config-artifacts';
import { resolveWorkflowConfigPath } from '../full-suite/full-suite-validation';
import { isOrchestratorSourceCheckout } from '../protected-control-plane/protected-control-plane';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { parseOptionalNumberField, type NextStepProfileSummary } from './next-step-startup-entry';

export function fileExists(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

export function resolveBundleRootForNextStep(repoRoot: string): string {
    const sourceCheckoutBundleRoot = path.resolve(repoRoot);
    return fs.existsSync(path.join(sourceCheckoutBundleRoot, 'bin', 'garda.js'))
        ? sourceCheckoutBundleRoot
        : path.join(sourceCheckoutBundleRoot, resolveBundleNameForTarget(repoRoot));
}

/** A damaged workflow config is protected: the operator restores it, and the stated check proves the repair. */
export function buildWorkflowConfigValidationRoute(repoRoot: string, cliPrefix: string, error: unknown): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED',
        nextGate: 'workflow-config-validation',
        title: 'Ask the operator to restore the workflow configuration.',
        reason: `${error instanceof Error ? error.message : String(error)} `
            + `This configuration is protected. Ask the operator to restore the last valid content of ${
                toRepoDisplayPath(repoRoot, resolveWorkflowConfigPath(repoRoot))}, for example from version control or a Garda backup, `
            + 'or to approve that you restore it. Change no other setting. After that run the command below; when it passes, rerun next-step.',
        commands: [buildCommand('Validate workflow config', `${cliPrefix} workflow validate --target-root "."`)]
    };
}

export function readWorkflowConfigRecordForNextStep(repoRoot: string): Record<string, unknown> | null {
    const workflowConfigPath = resolveWorkflowConfigPath(repoRoot);
    assertWorkflowTransactionReadable(path.dirname(path.dirname(path.dirname(workflowConfigPath))));
    if (!fileExists(workflowConfigPath)) {
        return null;
    }

    let workflowConfig: unknown;
    try {
        workflowConfig = JSON.parse(readInvocationTextFile(workflowConfigPath));
    } catch (error: unknown) {
        throw new Error(
            `Workflow config at '${toRepoDisplayPath(repoRoot, workflowConfigPath)}' is not valid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
    if (!isPlainRecord(workflowConfig)) {
        throw new Error(
            `Workflow config at '${toRepoDisplayPath(repoRoot, workflowConfigPath)}' must be a JSON object.`
        );
    }
    return workflowConfig;
}

export function readScopeBudgetGuardEvaluation(
    repoRoot: string,
    preflight: Record<string, unknown> | null,
    profileSummary: NextStepProfileSummary | null,
    requiredReviewTypes: string[]
): ScopeBudgetGuardEvaluation | null {
    if (!preflight) {
        return null;
    }
    const budgetForecast = isPlainRecord(preflight.budget_forecast) ? preflight.budget_forecast : {};
    const defaultWorkflowConfig = buildDefaultWorkflowConfig();
    let rawScopeBudgetGuard: unknown = defaultWorkflowConfig.scope_budget_guard;
    const workflowConfig = readWorkflowConfigRecordForNextStep(repoRoot);
    if (workflowConfig?.scope_budget_guard !== undefined) {
        const validatedWorkflowConfig = validateWorkflowConfig({
            full_suite_validation: defaultWorkflowConfig.full_suite_validation,
            review_execution_policy: defaultWorkflowConfig.review_execution_policy,
            scope_budget_guard: workflowConfig.scope_budget_guard
        });
        rawScopeBudgetGuard = isPlainRecord(validatedWorkflowConfig.scope_budget_guard)
            ? validatedWorkflowConfig.scope_budget_guard
            : defaultWorkflowConfig.scope_budget_guard;
    }

    const changedFilesCount = readScopeBudgetChangedFilesCount(preflight);
    const changedLinesTotal = readScopeBudgetChangedLinesTotal(preflight);
    const totalEstimatedReviewTokens =
        parseOptionalNumberField(budgetForecast.total_estimated_review_tokens)
        ?? 0;
    return evaluateScopeBudgetGuard(
        normalizeScopeBudgetGuardConfig(rawScopeBudgetGuard),
        {
            profileName: profileSummary?.effective_profile || profileSummary?.task_selected_profile || null,
            changedFilesCount,
            changedLinesTotal,
            requiredReviewCount: requiredReviewTypes.length,
            totalEstimatedReviewTokens
        }
    );
}

export function isGardaSelfGuardDenyAgentEntry(repoRoot: string): boolean {
    return isGardaSelfGuardDenyAgentEntryForBundle(
        isOrchestratorSourceCheckout(repoRoot),
        resolveBundleRootForNextStep(repoRoot)
    );
}
