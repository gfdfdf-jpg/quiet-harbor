import * as path from 'node:path';
import { pendingScopeEdits } from '../../../../core/deferred-compile';
import { isPlainRecord } from '../../../../core/records';
import { readTaskEventAppendState } from '../../../../gate-runtime/task-events';
import type { TaskEvent } from '../../../../gate-runtime/timeline/task-events-io-types';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { readPostPreflightRulePackReadiness } from '../../../../gates/next-step/next-step-preflight-recovery';
import { recordOperatorTaskIntentUpdate } from '../../../../gates/review-context/review-context-task-intent';
import { getPostPreflightRulePackRebindDecision, getRulePackEvidence } from '../../../../gates/rule-pack/rule-pack';
import { taskRequiresExpectedRed } from '../../../../gates/test-first/expected-red-evidence';
import {
    runClassifyChangeCommand,
    runCompileGateCommand,
    type CompileGateCommandOptions
} from '../compile/compile-flow';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import {
    runBindRulePackToPreflightCommand,
    runEnterTaskModeCommand,
    runHandshakeDiagnosticsCommand,
    runLoadRulePackCommand,
    runShellSmokePreflightCommand
} from '../task-mode/task-mode-flow';
import type { CoherentRestartAdmission, CoherentRestartPlan, RestartedTask } from './recovery-flow-coherent-cycle-admission';
import { publishCoherentRestart, type CoherentRestartResult } from './recovery-flow-coherent-cycle-publication';
import { pendingCoherentRed } from './recovery-flow-coherent-red-resume';
import {
    buildOptionalSkillRebindDetails,
    readRestartOptionalSkillActivationSnapshot,
    readRestartOptionalSkillDeclineSnapshot,
    rebindRestartOptionalSkillActivationsForCurrentCycle,
    rebindRestartOptionalSkillDeclinesForCurrentCycle
} from './recovery-flow-optional-skills';
import { MISSING_PENDING_SCOPE_STARTUP, bindCoherentScopeStage, coherentScopeRequestSha256, readPendingCoherentScope,
    readPendingCoherentScopeStartup, recordCoherentScopeIntent, type PendingCoherentScope } from './recovery-flow-pending-coherent-scope';
import { getEffectiveDepthFromPreflight, getTaskEntryRuleFilesForDepth, normalizeRuleFileList } from './recovery-flow-replay-scope';
import { ensureRestartStepPassed, resolveRecoveryPreflightPath } from './recovery-flow-restart-evidence';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';
import { normalizedCoherentRequest, publishCoherentRedCheckpoint } from './recovery-flow-validation-checkpoint';

type PendingScopeState = NonNullable<ReturnType<typeof readPendingCoherentScope>>;
type ScopeStageBinding = (event: Readonly<TaskEvent>) => void;
type ReplayedPreflight = { path: string; context: ReturnType<typeof getPreflightContext> };

// A restart continues the same task, even when a different client runs the command.
function restartProvider(task: RestartedTask): string | undefined {
    return task.previousTaskMode.provider || undefined;
}

/** Re-enters task mode for a fresh restart. Returns whether the entry kept its current TASK_ENTRY rules. */
function replayTaskEntry(
    task: RestartedTask,
    options: RestartCoherentCycleCommandOptions,
    admission: CoherentRestartAdmission,
    sealedRequest: Pick<PendingCoherentScope, 'request' | 'request_sha256'> | null
): boolean {
    const { previousTaskMode } = task;
    const { taskSummary, replayScope, scopeApproval, intentUpdate, restartDetails } = admission.plan;
    const entry = runEnterTaskModeCommand({
        repoRoot: task.repoRoot,
        taskId: task.resolvedTaskId,
        artifactPath: task.resolvedTaskModePath,
        entryMode: previousTaskMode.entry_mode || 'EXPLICIT_TASK_EXECUTION',
        requestedDepth: previousTaskMode.requested_depth || 2,
        effectiveDepth: previousTaskMode.effective_depth || previousTaskMode.requested_depth || 2,
        // Classification may use the queue title. A scope-only expansion keeps the original entry summary.
        taskSummary: admission.keepsTaskIntent && (scopeApproval || previousTaskMode.orchestrator_work)
            ? previousTaskMode.task_summary || taskSummary : taskSummary,
        startBanner: previousTaskMode.start_banner,
        plannedChangedFiles: replayScope.plannedChangedFiles,
        upgradeExistingTaskMode: scopeApproval !== null,
        coherentScopeApproval: scopeApproval,
        pendingCoherentScope: sealedRequest ? {
            request_sha256: sealedRequest.request_sha256, request: sealedRequest.request, task_summary: taskSummary,
            replay_scope: replayScope, intent_update: intentUpdate, restart_details: restartDetails
        } : null,
        assertReviewRestartApproval: admission.assertReviewRestartApproval,
        orchestratorWork: previousTaskMode.orchestrator_work === true,
        workflowConfigWork: previousTaskMode.workflow_config_work === true,
        operatorConfirmed: options.operatorConfirmed,
        operatorConfirmedAtUtc: options.operatorConfirmedAtUtc,
        allowedDirtyWorkflowConfigFiles: admission.allowedDirtyWorkflowConfigFiles,
        workflowConfigFileHashesOverride: previousTaskMode.workflow_config_file_hashes,
        workflowConfigCompatibilityBaselineFilesOverride: previousTaskMode.workflow_config_compatibility_baseline_files,
        provider: restartProvider(task),
        routedTo: previousTaskMode.routed_to || undefined,
        planPath: previousTaskMode.plan?.plan_path || undefined,
        emitMetrics: options.emitMetrics
    });
    ensureRestartStepPassed('enter-task-mode', entry);
    return entry.startupReused;
}

function hasPassedTaskEntryRules(pendingScope: PendingScopeState): boolean {
    return pendingScope.currentEvents.some(event =>
        event.event_type === 'RULE_PACK_LOADED' && event.outcome === 'PASS' && event.actor === 'gate'
        && isPlainRecord(event.details) && event.details.stage === 'TASK_ENTRY');
}

/** Runs every startup step the cycle does not already hold; a pending scope keeps the ones it completed. */
function replayStartup(
    task: RestartedTask,
    pendingScope: PendingScopeState | null,
    entryRulesRetained: boolean,
    { canLaunchSubagents, emitMetrics }: Pick<RestartCoherentCycleCommandOptions, 'canLaunchSubagents' | 'emitMetrics'>
): void {
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode, resolvedTaskModePath: taskModePath, timelinePath } = task;
    if (!entryRulesRetained || (pendingScope && getRulePackEvidence(repoRoot, taskId, 'TASK_ENTRY',
        { taskModePath }).evidence_status !== 'PASS')) {
        ensureRestartStepPassed('load-rule-pack (TASK_ENTRY)', runLoadRulePackCommand({
            repoRoot,
            taskId,
            taskModePath,
            stage: 'TASK_ENTRY',
            loadedRuleFiles: getTaskEntryRuleFilesForDepth(
                previousTaskMode.effective_depth || previousTaskMode.requested_depth || 2
            ),
            emitMetrics
        }));
    }
    const startup = pendingScope ? readPendingCoherentScopeStartup({ repoRoot, taskId, timelinePath }) : null;
    if (pendingScope?.authority.classification && !startup?.smoke) throw new Error(MISSING_PENDING_SCOPE_STARTUP);
    const provider = restartProvider(task);
    if (!startup?.handshake) ensureRestartStepPassed('handshake-diagnostics', runHandshakeDiagnosticsCommand({
        canLaunchSubagents, repoRoot, taskId, provider, emitMetrics
    }));
    if (!startup?.smoke) ensureRestartStepPassed('shell-smoke-preflight', runShellSmokePreflightCommand({
        repoRoot, taskId, provider, emitMetrics
    }));
}

function replayClassification(
    task: RestartedTask,
    options: RestartCoherentCycleCommandOptions,
    { taskSummary, replayScope }: CoherentRestartPlan,
    classifiedPath: string | null | undefined,
    validateCoherentScopeClassification: ScopeStageBinding | undefined
): ReplayedPreflight {
    const { repoRoot, resolvedTaskId: taskId } = task;
    const preflightPath = resolveRecoveryPreflightPath(
        repoRoot,
        taskId,
        options.preflightOutputPath || task.resolvedPreflightPath,
        'PreflightOutputPath'
    );
    const alreadyClassified = classifiedPath && path.resolve(classifiedPath) === path.resolve(preflightPath);
    if (!alreadyClassified) runClassifyChangeCommand({
        repoRoot,
        taskId,
        taskModePath: task.resolvedTaskModePath,
        outputPath: preflightPath,
        taskIntent: taskSummary,
        changedFiles: replayScope.changedFiles,
        useStaged: replayScope.useStaged,
        includeUntracked: replayScope.includeUntracked,
        validateCoherentScopeClassification,
        emitMetrics: options.emitMetrics
    });
    return { path: preflightPath, context: getPreflightContext(preflightPath, taskId) };
}

function replayPostPreflightRules(
    task: RestartedTask,
    preflight: ReplayedPreflight,
    entryRulesRetained: boolean,
    emitMetrics: unknown
): void {
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath: taskModePath } = task;
    const requiredReviews = preflight.context.preflight.required_reviews as Record<string, boolean>;
    const effectiveDepth = getEffectiveDepthFromPreflight(task.previousTaskMode, preflight.context);
    // A retained stage that the new classification already linked, or a binding recorded before an interruption,
    // is current for this preflight and cycle: record it again only when rules or review decisions changed.
    if (readPostPreflightRulePackReadiness(repoRoot, taskId, preflight.path, '', taskModePath).ready) return;
    const ruleOptions = { repoRoot, taskId, taskModePath, preflightPath: preflight.path, emitMetrics };
    const rebind = entryRulesRetained
        && getPostPreflightRulePackRebindDecision(repoRoot, taskId, preflight.path, { taskModePath }).can_bind;
    ensureRestartStepPassed('POST_PREFLIGHT rule evidence', rebind
        ? runBindRulePackToPreflightCommand(ruleOptions)
        : runLoadRulePackCommand({ ...ruleOptions, stage: 'POST_PREFLIGHT',
            loadedRuleFiles: normalizeRuleFileList(requiredReviews, effectiveDepth) }));
}

/** Even tracked files need an edit before a baseline-only restart can build the intended change. */
function readAwaitedFiles(repoRoot: string, { scopeApproval }: CoherentRestartPlan, preflight: ReplayedPreflight): string[] {
    const added = scopeApproval?.added_files ?? [];
    const guard = preflight.context.preflight.zero_diff_guard;
    if (isPlainRecord(guard) && guard.zero_diff_detected === true) return added;
    return pendingScopeEdits(repoRoot, added, preflight.context.changed_files);
}

/** Compiles the replayed cycle, unless files it adds must be written first, and publishes its restart. */
async function completeReplayedCycle(input: {
    task: RestartedTask;
    options: RestartCoherentCycleCommandOptions;
    plan: CoherentRestartPlan;
    preflight: ReplayedPreflight;
    skillRebindDetails: Record<string, unknown> | undefined;
    startedAt: number;
}): Promise<CoherentRestartResult> {
    const { task, options, preflight } = input;
    const { replayScope, scopeApproval, intentUpdate, restartDetails } = input.plan;
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath: taskModePath } = task;
    const awaitedFiles = readAwaitedFiles(repoRoot, input.plan, preflight);
    if (!awaitedFiles.length) ensureRestartStepPassed('compile-gate', await runCompileGateCommand({
        allowPlanDrift: options.allowPlanDrift,
        allowPlanDriftReason: options.allowPlanDriftReason,
        repoRoot,
        taskId,
        taskModePath,
        preflightPath: preflight.path,
        commandsPath: options.commandsPath,
        outputFiltersPath: options.outputFiltersPath,
        failTailLines: options.failTailLines,
        emitMetrics: options.emitMetrics
    } as CompileGateCommandOptions));
    return publishCoherentRestart({
        repoRoot,
        taskId,
        taskModePath,
        preflightPath: preflight.path,
        preflight: preflight.context,
        detectionSource: replayScope.detectionSource,
        plannedChangedFilesCount: replayScope.plannedChangedFiles.length
    }, {
        startedAt: input.startedAt,
        awaitedFiles,
        ...(awaitedFiles.length ? {
            message: 'Coherent cycle restarted. Compilation waits for the task edits.',
            restartReason: 'coherent_cycle_restart_before_task_edits',
            nextStepSummary: 'edit or create the added files, then rerun next-step for the required compile.'
        } : {
            message: 'Coherent task cycle restarted after compile gate pass.',
            restartReason: 'coherent_cycle_restart_after_downstream_boundary_or_invalid_preflight_order',
            nextStepSummary: 'materialize review artifacts for the new compile cycle, then rerun required-reviews-check, doc-impact-gate, and completion-gate.'
        }),
        scopePublication: scopeApproval ? {
            expectedPreviousState: readTaskEventAppendState(task.timelinePath, taskId),
            validateBeforeCanonicalAppend: () => {
                const current = readPendingCoherentScope({ repoRoot, taskId, taskModePath,
                    plannedFiles: replayScope.plannedChangedFiles, options });
                if (!current || current.preflightPath !== path.resolve(preflight.path))
                    throw new Error('Coherent restart requires its current protected classification.');
            }
        } : undefined,
        extraDetails: {
            ...(scopeApproval ? { coherent_scope_approval: scopeApproval } : {}),
            ...(intentUpdate ? { task_intent_update: intentUpdate } : {}),
            ...input.skillRebindDetails,
            ...restartDetails
        }
    });
}

/**
 * Replays the task cycle from entry to compile; a restart that adds files not written yet stops before the compile. A fresh restart carries its admission; a pending one was already
 * admitted and continues after the last stage bound to its protected scope.
 */
export async function replayCoherentCycle(input: {
    task: RestartedTask;
    options: RestartCoherentCycleCommandOptions;
    plan: CoherentRestartPlan;
    admission: CoherentRestartAdmission | null;
    pendingScope: PendingScopeState | null;
    canLaunchSubagents: string | undefined;
    startedAt: number;
}): Promise<CoherentRestartResult> {
    const { task, options, plan, admission, pendingScope } = input;
    const { repoRoot, resolvedTaskId: taskId, resolvedTaskModePath: taskModePath } = task;
    const { replayScope, scopeApproval, intentUpdate } = plan;
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const activationSnapshot = readRestartOptionalSkillActivationSnapshot(orchestratorRoot, taskId);
    const declineSnapshot = readRestartOptionalSkillDeclineSnapshot(orchestratorRoot, taskId);

    const sealedRequest = scopeApproval ? {
        request: normalizedCoherentRequest(repoRoot, options), request_sha256: coherentScopeRequestSha256(repoRoot, options)
    } : null;
    const startupReused = admission !== null && replayTaskEntry(task, options, admission, sealedRequest);

    // Persist before classification so failed/interrupted compilation cannot revive old PASS criteria.
    if (intentUpdate) {
        if (scopeApproval) recordCoherentScopeIntent(repoRoot, intentUpdate);
        else recordOperatorTaskIntentUpdate(repoRoot, intentUpdate);
    }

    const entryRulesRetained = startupReused || (pendingScope !== null && hasPassedTaskEntryRules(pendingScope));
    replayStartup(task, pendingScope, entryRulesRetained,
        { canLaunchSubagents: input.canLaunchSubagents, emitMetrics: options.emitMetrics });

    const bindStage = (stage: 'classification' | 'red'): ScopeStageBinding | undefined => sealedRequest
        ? event => bindCoherentScopeStage({ repoRoot, taskId, taskModePath, plannedFiles: replayScope.plannedChangedFiles,
            requestSha256: sealedRequest.request_sha256, stage, event })
        : undefined;
    const preflight = replayClassification(task, options, plan, pendingScope?.preflightPath, bindStage('classification'));
    replayPostPreflightRules(task, preflight, entryRulesRetained, options.emitMetrics);

    const activationRebind = await rebindRestartOptionalSkillActivationsForCurrentCycle({
        orchestratorRoot, taskId, snapshot: activationSnapshot
    });
    const declineRebind = await rebindRestartOptionalSkillDeclinesForCurrentCycle({
        orchestratorRoot, taskId, snapshot: declineSnapshot
    });
    const skillRebindDetails = buildOptionalSkillRebindDetails(activationRebind, declineRebind);
    if (taskRequiresExpectedRed(repoRoot, taskId)) {
        return pendingCoherentRed(taskId, publishCoherentRedCheckpoint({
            repoRoot, taskId, taskModePath, plannedChangedFiles: replayScope.plannedChangedFiles, options,
            validateCoherentScopeCheckpoint: bindStage('red'),
            // The deferred COHERENT_CYCLE_RESTARTED must carry the same restart facts as an immediate one.
            optionalSkillRebindDetails: {
                ...(intentUpdate ? { task_intent_update: intentUpdate } : {}),
                ...(scopeApproval ? { coherent_scope_approval: scopeApproval } : {}),
                ...skillRebindDetails,
                ...plan.restartDetails
            }
        }));
    }
    return completeReplayedCycle({ task, options, plan, preflight, skillRebindDetails, startedAt: input.startedAt });
}
