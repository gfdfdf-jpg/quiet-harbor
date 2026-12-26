import * as path from 'node:path';
import { buildProtectedOperatorConfirmationCommandParts } from '../../../../gates/next-step/next-step-task-mode-entry-commands';
import {
    normalizeTaskModeEntryMode,
    parseTaskModeDepth
} from '../../../../gates/task-mode/task-mode';
import {
    quotePowerShellCliValue,
    buildGateCommandPrefix
} from './task-mode-command-format';

export interface TaskModeHandoffOptions {
    entryMode?: unknown;
    requestedDepth?: unknown;
    effectiveDepth?: unknown;
    taskSummary?: unknown;
    startBanner?: unknown;
    provider?: unknown;
    routedTo?: unknown;
    actor?: unknown;
    planPath?: string;
    artifactPath?: string;
    metricsPath?: string;
    emitMetrics?: unknown;
}

export function buildOrchestratorWorkHandoffCommand(
    repoRoot: string,
    taskId: string,
    options: TaskModeHandoffOptions,
    plannedChangedFiles: string[],
    includeWorkflowConfigWork = false
): string {
    const requestedDepthRaw = String(options.requestedDepth || '').trim();
    const parts: string[] = [
        `${buildGateCommandPrefix(repoRoot)} gate enter-task-mode`,
        `--repo-root ${quotePowerShellCliValue(path.resolve(repoRoot))}`,
        `--task-id ${quotePowerShellCliValue(taskId)}`,
        `--entry-mode ${quotePowerShellCliValue(normalizeTaskModeEntryMode(options.entryMode || 'EXPLICIT_TASK_EXECUTION'))}`,
        `--task-summary ${quotePowerShellCliValue(String(options.taskSummary || '').trim())}`,
        '--orchestrator-work'
    ];
    if (requestedDepthRaw) {
        parts.splice(4, 0, `--requested-depth ${quotePowerShellCliValue(String(parseTaskModeDepth(requestedDepthRaw, 'RequestedDepth', 2)))}`);
    }
    if (includeWorkflowConfigWork) {
        parts.push('--workflow-config-work');
    }
    parts.push(...buildProtectedOperatorConfirmationCommandParts());
    const startBanner = String(options.startBanner || '').trim();
    if (startBanner) {
        parts.push(`--start-banner ${quotePowerShellCliValue(startBanner)}`);
    }

    const effectiveDepthRaw = String(options.effectiveDepth || '').trim();
    if (effectiveDepthRaw) {
        const effectiveDepthFallback = requestedDepthRaw
            ? parseTaskModeDepth(requestedDepthRaw, 'RequestedDepth', 2)
            : 2;
        parts.push(`--effective-depth ${quotePowerShellCliValue(String(parseTaskModeDepth(effectiveDepthRaw, 'EffectiveDepth', effectiveDepthFallback)))}`);
    }
    const provider = String(options.provider || '').trim();
    if (provider) {
        parts.push(`--provider ${quotePowerShellCliValue(provider)}`);
    }
    const routedTo = String(options.routedTo || '').trim();
    if (routedTo) {
        parts.push(`--routed-to ${quotePowerShellCliValue(routedTo)}`);
    }
    const actor = String(options.actor || '').trim();
    if (actor) {
        parts.push(`--actor ${quotePowerShellCliValue(actor)}`);
    }
    const planPath = String(options.planPath || '').trim();
    if (planPath) {
        parts.push(`--plan-path ${quotePowerShellCliValue(planPath)}`);
    }
    const artifactPath = String(options.artifactPath || '').trim();
    if (artifactPath) {
        parts.push(`--artifact-path ${quotePowerShellCliValue(artifactPath)}`);
    }
    const metricsPath = String(options.metricsPath || '').trim();
    if (metricsPath) {
        parts.push(`--metrics-path ${quotePowerShellCliValue(metricsPath)}`);
    }
    if (options.emitMetrics === false || String(options.emitMetrics || '').trim().toLowerCase() === 'false') {
        parts.push('--emit-metrics false');
    }
    for (const plannedChangedFile of plannedChangedFiles) {
        parts.push(`--planned-changed-file ${quotePowerShellCliValue(plannedChangedFile)}`);
    }
    return parts.join(' ');
}

export function buildProtectedManifestRepairCommand(repoRoot: string): string {
    return `${buildGateCommandPrefix(repoRoot)} repair protected-manifest --target-root "." --confirm`;
}
