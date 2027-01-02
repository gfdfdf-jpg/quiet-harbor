import * as path from 'node:path';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';

import { resolveBundleRootForTarget } from '../../core/constants';
import { isPlainRecord } from '../../core/records';
import { resolveTaskProfileSelection } from '../../policy/task-profile-selection';
import { isSourceCheckoutGeneratedRuntimeArtifactPath, splitGeneratedRuntimeControlPlaneArtifacts } from '../shared/generated-runtime-artifacts';
import { fileSha256, isOrchestratorSourceCheckout, normalizePath } from '../shared/helpers';
import { readFreshEntryPlanScopeFiles, type ProtectedScopeSelection } from '../task-mode/task-mode-plan-protection';
import { getWorkflowConfigChangedFiles } from '../workflow-config/workflow-config-work';
import { findFilesOfOtherTasks } from '../workspace/active-implementation-ownership';
import { normalizeDirtyWorkspaceBaseline } from '../workspace/dirty-worktree-protection';
import { selectForeignBaselineFiles } from '../workspace/task-baseline-drift';
import type { NextStepEnterTaskModeArguments } from './next-step-command-execution';
import { quoteCommandValue } from './next-step-command-formatters';
import { expandDirectoryPlaceholdersForCommand, readCurrentWorkspaceChangedFiles } from './next-step-command-workspace-files';
import { plannedFilesNeedOrchestratorWork } from './next-step-protected-entry-hint';
import { getTaskModeDirtyWorkspaceBaselineCommandChangedFiles } from './next-step-task-mode-scope-files';
import type { TaskQueueEntry } from './next-step-task-queue';

function resolveDefaultDepthFromTaskQueue(repoRoot: string, taskEntry: TaskQueueEntry | null): string {
    try {
        const resolvedProfile = resolveTaskProfileSelection(
            resolveBundleRootForTarget(repoRoot),
            taskEntry?.profile || null
        );
        const depth = resolvedProfile.effective_policy.depth;
        if (Number.isInteger(depth) && depth >= 1 && depth <= 3) {
            return String(depth);
        }
    } catch {
        // Fall back to legacy queue-name mapping when profile config is unavailable.
    }
    const profile = String(taskEntry?.profile || '').trim().toLowerCase();
    if (profile === 'fast' || profile === 'free' || profile === 'docs-only') return '1';
    return '2';
}

function resolveDefaultDepthFromTaskMode(taskMode: Record<string, unknown> | null): string {
    // Restart commands must preserve the task-mode artifact snapshot. Fresh task
    // entry resolves profile defaults; restart should not drift if profiles.json changes later.
    return getNumberField(taskMode, 'requested_depth', '<1|2|3>');
}

function shouldPreserveEffectiveDepthForRestart(
    taskMode: Record<string, unknown> | null,
    requestedDepth: string,
    effectiveDepth: string
): boolean {
    if (!effectiveDepth) {
        return false;
    }
    const effectiveDepthSource = getStringField(taskMode, 'effective_depth_source', '');
    if (effectiveDepthSource === 'explicit') {
        return true;
    }
    return !effectiveDepthSource && requestedDepth !== effectiveDepth;
}

export function getStringField(source: Record<string, unknown> | null, field: string, fallback: string): string {
    const rawValue = source?.[field];
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    return value || fallback;
}

function getNumberField(source: Record<string, unknown> | null, field: string, fallback: string): string {
    const value = source?.[field];
    return Number.isInteger(value) ? String(value) : fallback;
}

export function buildProtectedOperatorConfirmationCommandParts(): string[] {
    return [
        '--operator-confirmed yes',
        '--operator-confirmed-at-utc "<ISO-8601 timestamp>"'
    ];
}

export function quoteProviderForCommand(provider: string | null): string {
    if (provider) {
        return quoteCommandValue(provider);
    }
    return '"<provider>"';
}

/** Fresh-entry values of the ordinary enter-task-mode command; the runtime provider is never derived here. */
export function buildFreshEnterTaskModeArguments(
    repoRoot: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null,
    beside: SeparateFilesEntry | null = null
): NextStepEnterTaskModeArguments {
    return {
        task_id: taskId,
        entry_mode: 'EXPLICIT_TASK_EXECUTION',
        ...(readTaskQueueStatusToken(taskEntry?.status ?? null) === 'TODO' ? { claim_todo: true } : {}),
        requested_depth: resolveDefaultDepthFromTaskQueue(repoRoot, taskEntry),
        task_summary: taskEntry?.title || taskId,
        ...(beside ? { planned_changed_files: [...beside.files] } : {})
    };
}

export function projectScopeExpansionHint(cliPrefix: string, taskId: string): string {
    return ' Edit files already in scope directly, including after a failed test or review. '
        + 'At doc-impact, add ordinary documentation such as a new README directly after checking ownership, then rerun next-step. '
        + 'Choose related project files yourself. No approval is needed. Only to add files outside the current scope, '
        + 'repeat the path flag for each additional file before editing it. '
        + cliPrefix + ' gate restart-coherent-cycle --task-id ' + quoteCommandValue(taskId)
        + ' --planned-changed-file "<related path>" --repo-root "."';
}

export function buildTaskRepairScopeHint(repoRoot: string, cliPrefix: string, taskId: string,
    taskMode: Record<string, unknown>, detection: string, preflightHash: string | null | undefined,
    failure: Record<string, unknown> | null): string {
    if (!preflightHash || taskMode.workflow_config_work || failure?.harness_failure_detected
        || failure?.out_of_scope_failure_detected || !taskMode.provider) return '';
    const sourceWork = taskMode.orchestrator_work === true && isOrchestratorSourceCheckout(repoRoot);
    if (taskMode.orchestrator_work && !sourceWork) return '';
    if (!sourceWork) return projectScopeExpansionHint(cliPrefix, taskId);
    if (['git_auto', 'explicit_changed_files', 'git_staged_only'].includes(detection)) {
        const reason = { '<path>': { preflight: preflightHash, reason: '<why required>', change: '<correction>' } };
        return ' Before editing, group necessary new or unchanged source/test paths in one call. Repeat the path flag and JSON entry per file. '
            + cliPrefix + ' gate restart-coherent-cycle --task-id ' + quoteCommandValue(taskId)
            + ' --planned-changed-file "<path>" --allow-plan-drift-reason ' + quoteCommandValue(JSON.stringify(reason)) + ' --repo-root "."';
    }
    return ' Only with fresh approval covering these exact additional paths, preserve the original baseline. '
        + 'Never reuse consent for the initial task or ask twice for the same valid approval. '
        + buildEnterTaskModeCommand(repoRoot, cliPrefix, taskId, null, String(taskMode.provider),
            taskMode, null, ['<approved repair path>']);
}

/** No approval flag here: only the protected work of the task itself still needs the operator. */
function buildSeparateFilesParts(
    { files, completeScope }: SeparateFilesEntry, taskMode: Record<string, unknown> | null
): string[] {
    const parts = (files.length > 0 ? files : ['<task-owned-file>']).map(file => `--planned-changed-file ${quoteCommandValue(file)}`);
    if (!taskMode) return parts;
    if (completeScope) parts.push('--upgrade-existing-task-mode');
    if (taskMode.orchestrator_work === true) parts.push('--orchestrator-work');
    if (taskMode.workflow_config_work === true) parts.push('--workflow-config-work');
    return taskMode.orchestrator_work === true || taskMode.workflow_config_work === true
        ? [...parts, ...buildProtectedOperatorConfirmationCommandParts()] : parts;
}

/** An entry that needs no question because its files are separate from those of the other unfinished tasks. */
export interface SeparateFilesEntry {
    /** The files to declare; empty while only the agent knows them. */
    files: readonly string[];
    /** Every change made since the first entry is among the files. */
    completeScope: boolean;
}

/** How an entry beside other unfinished tasks is admitted: the tasks the operator approved, or separate files. */
export type EntryBesideTasks = readonly string[] | SeparateFilesEntry;

export function buildEnterTaskModeCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null,
    provider: string | null,
    taskMode: Record<string, unknown> | null = null,
    beside?: EntryBesideTasks | null,
    scopeUpgradeFiles?: readonly string[],
    freshEntryProtectedPlan?: ProtectedScopeSelection | null
): string {
    const requestedDepth = taskMode
        ? resolveDefaultDepthFromTaskMode(taskMode)
        : resolveDefaultDepthFromTaskQueue(repoRoot, taskEntry);
    const parts = [
        `${cliPrefix} gate enter-task-mode`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--entry-mode ${quoteCommandValue(getStringField(taskMode, 'entry_mode', 'EXPLICIT_TASK_EXECUTION'))}`,
        `--requested-depth ${quoteCommandValue(requestedDepth)}`,
        `--task-summary ${quoteCommandValue(getStringField(taskMode, 'task_summary', taskEntry?.title || taskId))}`
    ];
    parts.push(`--provider ${taskMode ? quoteCommandValue(provider || '<provider>') : quoteProviderForCommand(provider)}`);
    if (!taskMode && readTaskQueueStatusToken(taskEntry?.status ?? null) === 'TODO') parts.push('--claim-todo');
    if (taskMode) {
        const plan = isPlainRecord(taskMode.plan) ? taskMode.plan : null;
        const planPath = getStringField(plan, 'plan_path', '');
        if (planPath) parts.push(`--plan-path ${quoteCommandValue(planPath)}`);
        const startBanner = getStringField(taskMode, 'start_banner', '');
        if (startBanner) parts.push(`--start-banner ${quoteCommandValue(startBanner)}`);
        const effectiveDepth = getNumberField(taskMode, 'effective_depth', '');
        if (shouldPreserveEffectiveDepthForRestart(taskMode, requestedDepth, effectiveDepth)) {
            parts.push(`--effective-depth ${quoteCommandValue(effectiveDepth)}`);
        }
    }
    const owners = beside && !('files' in beside) ? beside : [];
    if (beside && 'files' in beside) parts.push(...buildSeparateFilesParts(beside, taskMode));
    if (owners.length > 0 || scopeUpgradeFiles) {
        for (const owner of owners) parts.push(`--allow-active-task ${quoteCommandValue(owner)}`);
        // A fresh entry whose authenticated follow-up scope or attached plan names the files declares exactly those,
        // never a placeholder.
        const plannedFiles = [...new Set([...(Array.isArray(taskMode?.planned_changed_files)
            ? taskMode.planned_changed_files.map(String) : []), ...scopeUpgradeFiles ?? [],
        ...(!taskMode ? [...freshEntryProtectedPlan?.plannedFiles ?? [], ...readFreshEntryPlanScopeFiles(repoRoot, taskId)] : [])])];
        for (const file of plannedFiles.length > 0 ? plannedFiles : ['<task-owned-file>']) {
            parts.push(`--planned-changed-file ${quoteCommandValue(file)}`);
        }
        if (taskMode) {
            parts.push('--upgrade-existing-task-mode');
            // Entry refuses protected planned files without the flag; the operator confirmation stays required.
            if (taskMode.orchestrator_work === true || plannedFilesNeedOrchestratorWork(repoRoot, plannedFiles)) parts.push('--orchestrator-work');
            if (taskMode.workflow_config_work === true) parts.push('--workflow-config-work');
        }
        parts.push(...buildProtectedOperatorConfirmationCommandParts());
    }
    if (!taskMode && freshEntryProtectedPlan?.protectedFiles.length) {
        // The attached plan or the authenticated follow-up scope already names protected scope: declare it at entry.
        // The confirmation stays a placeholder that only the operator's answer fills.
        for (const file of freshEntryProtectedPlan.plannedFiles ?? []) {
            const flag = `--planned-changed-file ${quoteCommandValue(file)}`;
            if (!parts.includes(flag)) parts.push(flag);
        }
        parts.push('--orchestrator-work');
        if (freshEntryProtectedPlan.workflowConfigFiles.length > 0) {
            // Entry requires --workflow-config-work to name its workflow-config files as planned files.
            for (const file of freshEntryProtectedPlan.workflowConfigFiles) {
                const flag = `--planned-changed-file ${quoteCommandValue(file)}`;
                if (!parts.includes(flag)) parts.push(flag);
            }
            parts.push('--workflow-config-work');
        }
        if (!parts.some((part) => part.startsWith('--operator-confirmed '))) {
            parts.push(...buildProtectedOperatorConfirmationCommandParts());
        }
    }
    parts.push('--repo-root "."');
    return parts.join(' ');
}

/**
 * Task-mode re-entry that adopts an operator-approved review-policy change. Re-entry cannot drop a protected
 * task's authorization, so the command keeps its orchestrator and workflow-config flags and planned scope.
 */
export function buildReviewPolicyAdoptionCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskEntry: TaskQueueEntry | null,
    provider: string | null,
    taskMode: Record<string, unknown> | null,
    policyDigest: string,
    /** Beside other unfinished tasks every entry names its planned files again; null without such a task. */
    plannedFilesBesideTasks: readonly string[] | null = null
): string {
    // The unfinished-task route returns before this one, so the base command carries no active-task grant.
    let entry = buildEnterTaskModeCommand(repoRoot, cliPrefix, taskId, taskEntry, provider, taskMode)
        .replace(/ --repo-root "\."$/u, '');
    if (taskMode?.requested_depth_source === 'profile_default') {
        entry = entry.replace(/ --requested-depth "[1-3]"/u, '');
    }
    const parts = [entry];
    const protectedWork = taskMode?.orchestrator_work === true || taskMode?.workflow_config_work === true;
    const plannedFiles = protectedWork && Array.isArray(taskMode?.planned_changed_files)
        ? taskMode.planned_changed_files.map(String) : plannedFilesBesideTasks ?? [];
    for (const file of plannedFiles) parts.push(`--planned-changed-file ${quoteCommandValue(file)}`);
    if (taskMode?.orchestrator_work === true) parts.push('--orchestrator-work');
    if (taskMode?.workflow_config_work === true) parts.push('--workflow-config-work');
    parts.push(`--adopt-changed-review-policy ${quoteCommandValue(policyDigest)}`, ...buildProtectedOperatorConfirmationCommandParts(),
        '--repo-root "."');
    return parts.join(' ');
}

export function buildOrchestratorWorkRestartCommand(
    repoRoot: string,
    cliPrefix: string,
    taskId: string,
    taskMode: Record<string, unknown> | null,
    additionalPlannedChangedFiles: string[] = [],
    includeWorkflowConfigWork = false,
    provider: string | null = null
): string {
    const requestedDepth = resolveDefaultDepthFromTaskMode(taskMode);
    const parts = [
        `${cliPrefix} gate enter-task-mode`,
        `--task-id ${quoteCommandValue(taskId)}`,
        `--entry-mode ${quoteCommandValue(getStringField(taskMode, 'entry_mode', 'EXPLICIT_TASK_EXECUTION'))}`,
        `--requested-depth ${quoteCommandValue(requestedDepth)}`,
        `--task-summary ${quoteCommandValue(getStringField(taskMode, 'task_summary', '<TASK.md summary>'))}`,
        `--provider ${quoteCommandValue(provider || '<provider>')}`
    ];
    const startBanner = getStringField(taskMode, 'start_banner', '');
    if (startBanner) {
        parts.push(`--start-banner ${quoteCommandValue(startBanner)}`);
    }
    const effectiveDepth = getNumberField(taskMode, 'effective_depth', '');
    if (shouldPreserveEffectiveDepthForRestart(taskMode, requestedDepth, effectiveDepth)) {
        parts.push(`--effective-depth ${quoteCommandValue(effectiveDepth)}`);
    }
    parts.push('--orchestrator-work');
    if (includeWorkflowConfigWork) {
        parts.push('--workflow-config-work');
    }
    parts.push('--upgrade-existing-task-mode');
    parts.push(...buildProtectedOperatorConfirmationCommandParts());
    const plannedChangedFiles = Array.isArray(taskMode?.planned_changed_files)
        ? taskMode.planned_changed_files.map((entry) => normalizePath(entry)).filter(Boolean)
        : [];
    const baseline = normalizeDirtyWorkspaceBaseline(taskMode?.dirty_workspace_baseline, repoRoot);
    const planned = new Set(plannedChangedFiles);
    const baselineFiles = new Set(baseline?.changed_files || []);
    const current = baseline ? readCurrentWorkspaceChangedFiles(repoRoot) : null;
    // Orchestrator work that names no files owns every file that was changed at its entry.
    const foreignFiles = new Set(!current?.reliable || (taskMode?.orchestrator_work === true && planned.size === 0) ? []
        : selectForeignBaselineFiles(repoRoot, baseline, current.changedFiles, plannedChangedFiles));
    const taskChangedFiles = current?.reliable ? current.changedFiles.filter(file => {
        if (foreignFiles.has(file)) return false;
        if (planned.has(file) || !baselineFiles.has(file)) return true;
        const expected = baseline?.file_hashes[file];
        return !expected || fileSha256(path.resolve(repoRoot, file)) !== expected;
    }) : [];
    // Legacy entries without a readable Git workspace still need their existing fallback scope.
    const fallbackScope = !current?.reliable && plannedChangedFiles.length === 0 && additionalPlannedChangedFiles.length === 0
        ? getTaskModeDirtyWorkspaceBaselineCommandChangedFiles(repoRoot, taskMode)
        : [];
    const filesOfOtherTasks = new Set(findFilesOfOtherTasks(repoRoot, taskId,
        [...additionalPlannedChangedFiles, ...taskChangedFiles].filter(file => !planned.has(file))));
    const isSourceCheckout = isOrchestratorSourceCheckout(repoRoot);
    const restartScopeFiles = splitGeneratedRuntimeControlPlaneArtifacts([
        ...plannedChangedFiles, ...[...additionalPlannedChangedFiles, ...taskChangedFiles].filter(file => !filesOfOtherTasks.has(file)),
        ...fallbackScope
    ], { isSourceCheckout }).reviewableFiles.filter(file => !isSourceCheckoutGeneratedRuntimeArtifactPath(file, isSourceCheckout));
    const mergedPlannedChangedFiles = expandDirectoryPlaceholdersForCommand(repoRoot, restartScopeFiles);
    const workflowConfigFileSet = includeWorkflowConfigWork
        ? new Set<string>()
        : new Set(getWorkflowConfigChangedFiles(mergedPlannedChangedFiles));
    for (const plannedChangedFile of mergedPlannedChangedFiles) {
        if (workflowConfigFileSet.has(plannedChangedFile)) {
            continue;
        }
        parts.push(`--planned-changed-file ${quoteCommandValue(plannedChangedFile)}`);
    }
    parts.push('--repo-root "."');
    return parts.join(' ');
}
