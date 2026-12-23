import { getHandshakeEvidence } from '../../../../gates/diagnostics/handshake-diagnostics';
import { resolveRestartTaskIntent } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { prepareOperatorTaskIntentUpdate, recordOperatorTaskIntentUpdate } from '../../../../gates/review-context/review-context-task-intent';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { getPreflightContext } from '../../../../gates/compile/compile-gate';
import {
    runClassifyChangeCommand,
    runCompileGateCommand,
    type CompileGateCommandOptions
} from '../compile/compile-flow';
import { buildNextStepRecoveryCommand } from '../compile/compile-flow-shared-evidence';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import { parseBooleanOption } from '../../../gate-cli/gates-parser';
import { resolveTaskModeEntryScope } from '../task-mode/task-mode-entry-scope';
import { coherentScopeAdditions, confirmCoherentScopeExpansion, readCoherentScopePredecessor, readAgentScopeExpansion } from '../task-mode/task-mode-coherent-scope-approval';
import { taskIntentSha256 } from '../../../../gates/review-context/review-context-task-intent';
import { MISSING_PENDING_SCOPE_STARTUP, readPendingCoherentScopeStartup, readPendingCoherentScope, coherentScopeRequestSha256,
    recordCoherentScopeIntent, bindCoherentScopeStage } from './recovery-flow-pending-coherent-scope';
import { readProtectedCoherentScope } from '../../../../core/auth/protected-coherent-scope';
import type { TaskEvent } from '../../../../gate-runtime/timeline/task-events-io-types';
import { getRulePackEvidence } from '../../../../gates/rule-pack/rule-pack';
import { isPlainRecord } from '../../../../core/records';
import { acquireFilesystemLockAsync, assertValidTaskId, readTaskEventAppendState, releaseFilesystemLock } from '../../../../gate-runtime/task-events';
import { collectLostRecordedReviewEvidenceTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import {
    runEnterTaskModeCommand,
    runBindRulePackToPreflightCommand,
    runHandshakeDiagnosticsCommand,
    runLoadRulePackCommand,
    runShellSmokePreflightCommand
} from '../task-mode/task-mode-flow';
import { getPostPreflightRulePackRebindDecision } from '../../../../gates/rule-pack/rule-pack';
import { readPostPreflightRulePackReadiness } from '../../../../gates/next-step/next-step-preflight-recovery';
import {
    getEffectiveDepthFromPreflight,
    getTaskEntryRuleFilesForDepth,
    normalizeRuleFileList,
    resolveReplayScope
} from './recovery-flow-replay-scope';
import { buildCoherentCycleRestartedOutput } from './recovery-flow-rendering';
import type { RestartCoherentCycleCommandOptions } from './recovery-flow-types';
import {
    buildOptionalSkillRebindDetails,
    readRestartOptionalSkillActivationSnapshot,
    readRestartOptionalSkillDeclineSnapshot,
    rebindRestartOptionalSkillActivationsForCurrentCycle,
    rebindRestartOptionalSkillDeclinesForCurrentCycle
} from './recovery-flow-optional-skills';
import {
    appendRestartCompletedEvidence,
    collectRequiredRestartReviewTypes,
    ensureRestartStepPassed,
    resolveRecoveryPreflightPath,
    resolveRestartAllowedDirtyWorkflowConfigFiles,
    toNonNegativeRestartCount
} from './recovery-flow-restart-evidence';
import { runRecoveryFlowTaskModePipeline } from './recovery-flow-preflight-pipeline';
import { readInterruptedCoherentCycleReadiness, readInterruptedCompileRecovery } from './recovery-flow-interrupted-coherent-cycle';
import { taskRequiresExpectedRed } from '../../../../gates/test-first/expected-red-evidence';
import { assertCoherentRecoveryRequest, publishCoherentRedCheckpoint, readCoherentRedCheckpoint,
    readCoherentRedCompletionReadiness, normalizedCoherentRequest, type CoherentRedCheckpoint } from './recovery-flow-validation-checkpoint';

function pendingCoherentRed(taskId: string, checkpoint: CoherentRedCheckpoint) {
    return { exitCode: EXIT_GATE_FAILURE, outputLines: [
        'COHERENT_CYCLE_RECOVERY_PENDING', `TaskId: ${taskId}`, 'PendingPhase: expected-red',
        'RestartCompleted: false', `CheckpointPath: ${checkpoint.artifactPath}`,
        'Record RED before compile: run the task test command with --expect-failure while its test fails (set the fix aside '
            + 'for that run); a build failure is not a RED. Source is never rewound automatically.'
    ] };
}

function resumeCoherentRed(repoRoot: string, taskId: string, checkpoint: CoherentRedCheckpoint, startedAt: number,
    scopePublication?: Parameters<typeof appendRestartCompletedEvidence>[0]['scopePublication']) {
    const preflightPath = checkpoint.record.original_preflight_path;
    const preflight = getPreflightContext(preflightPath, taskId);
    const compileEvidencePath = resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`);
    let restartArtifactPath = checkpoint.completedArtifactPath;
    if (!restartArtifactPath) {
        const readiness = readCoherentRedCompletionReadiness(repoRoot, taskId, checkpoint);
        if (!readiness.ready) {
            const pending = pendingCoherentRed(taskId, checkpoint);
            pending.outputLines.push(`Reason: ${readiness.reason}`);
            return pending;
        }
        restartArtifactPath = appendRestartCompletedEvidence({ repoRoot, taskId,
            eventType: 'COHERENT_CYCLE_RESTARTED', artifactSuffix: '-coherent-cycle-restart.json',
            message: 'Prepared coherent cycle finalized after genuine current RED, implementation and GREEN.',
            taskModePath: checkpoint.record.task_mode_path, preflightPath, compileEvidencePath,
            detectionSource: String(preflight.detection_source),
            plannedChangedFilesCount: checkpoint.record.planned_changed_files.length,
            detectedChangedFilesCount: preflight.changed_files_count, elapsedMs: Date.now() - startedAt,
            restartReason: 'coherent_red_recovery_resumed',
            nextStepSummary: 'Continue normal task-test validation and required independent review gates; preparation grants no review acceptance.',
            scopePublication,
            extraDetails: { ...checkpoint.record.optional_skill_rebind_details,
                coherent_red_checkpoint_sha256: checkpoint.artifactSha256 }
        });
    }
    return { exitCode: 0, outputLines: buildCoherentCycleRestartedOutput({ taskId,
        navigatorCommand: buildNextStepRecoveryCommand(repoRoot, taskId),
        taskModePath: checkpoint.record.task_mode_path, preflightPath, restartArtifactPath,
        detectionSource: String(preflight.detection_source), plannedChangedFilesCount: checkpoint.record.planned_changed_files.length,
        changedFilesCount: preflight.changed_files_count, preflightMode: preflight.preflight.mode,
        preflightScopeCategory: preflight.preflight.scope_category, preflightChangedFilesCount: preflight.changed_files_count,
        preflightRequiredReviewTypes: collectRequiredRestartReviewTypes(preflight.preflight.required_reviews as Record<string, boolean>)
    }) };
}
import { resolveReviewRestartApproval } from './recovery-flow-review-restart-approval';
import { readUnrequiredCoherentRestart } from './recovery-flow-restart-requirement';
import { readNavigatorRoute } from '../support/out-of-order-gate-guard';
import { readCoherentScopeTimeline } from '../task-mode/task-mode-coherent-scope-timeline';
import { readRestartPreflightIntentViolation } from './recovery-flow-restart-intent-binding';

export async function runRestartCoherentCycleCommand(
    options: RestartCoherentCycleCommandOptions
): Promise<{ outputLines: string[]; exitCode: number }> {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = assertValidTaskId(String(options.taskId ?? '').trim());
    const lockPath = path.join(resolveOrchestratorRoot(repoRoot), 'runtime', 'task-events', `.${taskId}.coherent-scope-restart.lock`);
    const { handle } = await acquireFilesystemLockAsync(lockPath, {});
    try {
        if (options.resumePendingScope === undefined) return await runCoherentCycleRestart(options);
        if (Object.keys(options).some(key => !['repoRoot', 'taskId', 'resumePendingScope', 'canLaunchSubagents'].includes(key)
            && options[key as keyof RestartCoherentCycleCommandOptions] !== undefined))
            throw new Error('Resume the protected pending scope without additional recovery arguments.');
        const state = readProtectedCoherentScope(repoRoot, taskId);
        if (!state || state.revoked_by_reset || state.ended_by || state.admission.request_sha256 !== options.resumePendingScope
            || !isPlainRecord(state.admission.request))
            throw new Error('The requested protected coherent scope is missing, changed or already ended. Run next-step.');
        // The current session declares its capability separately from the sealed file list.
        return await runCoherentCycleRestart({ ...state.admission.request, taskId, repoRoot, canLaunchSubagents: options.canLaunchSubagents });
    } finally {
        releaseFilesystemLock(handle);
    }
}

async function runCoherentCycleRestart(
    options: RestartCoherentCycleCommandOptions
): Promise<{ outputLines: string[]; exitCode: number }> {
    const startedAt = Date.now();
    const {
        repoRoot,
        resolvedTaskId,
        timelinePath,
        previousTaskMode,
        resolvedTaskModePath,
        resolvedPreflightPath
    } = runRecoveryFlowTaskModePipeline(options);
    const scopeBinding = { repoRoot, taskId: resolvedTaskId, taskModePath: resolvedTaskModePath,
        plannedFiles: previousTaskMode.planned_changed_files };
    const pendingScope = readPendingCoherentScope({ ...scopeBinding, options });
    // A restart continues the same task, even when a different client runs the command.
    const restartProvider = previousTaskMode.provider || undefined;
    const priorHandshake = getHandshakeEvidence(repoRoot, resolvedTaskId, { taskModePath: resolvedTaskModePath });
    const retainedDeclaration = priorHandshake.can_launch_subagents ? 'yes' : undefined;
    // Until classification is bound, a retry uses only the authenticated replay scope and can recreate its output.
    const previousPreflight = pendingScope ? null : getPreflightContext(resolvedPreflightPath, resolvedTaskId);
    if (pendingScope?.preflightPath) getPreflightContext(resolvedPreflightPath, resolvedTaskId);
    // A prepared coherent RED recovery only finalizes its own authenticated checkpoint; it never rolls the
    // task back again, so it resumes before the refusals that protect a fresh restart.
    const pendingRed = readCoherentRedCheckpoint(repoRoot, resolvedTaskId);
    if (pendingRed) {
        assertCoherentRecoveryRequest(repoRoot, options, pendingRed);
        const validate = () => {
            const current = readPendingCoherentScope({ ...scopeBinding, options });
            if (current?.authority.red?.artifact_sha256 !== pendingRed.artifactSha256
                || current.authority.red.artifact_path !== pendingRed.artifactPath)
                throw new Error('Coherent RED does not match the protected pending scope checkpoint.');
        };
        if (pendingScope) validate();
        return resumeCoherentRed(repoRoot, resolvedTaskId, pendingRed, startedAt, pendingScope ? {
            expectedPreviousState: readTaskEventAppendState(timelinePath, resolvedTaskId), validateBeforeCanonicalAppend: validate
        } : undefined);
    }
    if (pendingScope?.authority.red) throw new Error('Protected pending scope RED checkpoint is missing.');
    const expansion = options.plannedChangedFiles?.length
        ? resolveTaskModeEntryScope(repoRoot, options.plannedChangedFiles).plannedChangedFiles : null;
    const predecessor = expansion && !pendingScope ? readCoherentScopePredecessor({ repoRoot, taskId: resolvedTaskId,
        taskMode: previousTaskMode, taskModePath: resolvedTaskModePath, preflightPath: resolvedPreflightPath }) : null;
    // Refuse before any state change: a write after REVIEW_GATE_PASSED reopens reviews only with the user's approval.
    const readReviewRestartApproval = () => resolveReviewRestartApproval({
            repoRoot,
            taskId: resolvedTaskId,
            preflightPath: resolvedPreflightPath,
            taskMode: previousTaskMode as unknown as Record<string, unknown>,
            approved: options.reviewRestartApproved,
            approvedAtUtc: options.reviewRestartApprovedAtUtc
        });
    let reviewRestartApproval: ReturnType<typeof resolveReviewRestartApproval> | null = null;
    try {
        if (!pendingScope) reviewRestartApproval = readReviewRestartApproval();
    } catch (error: unknown) {
        return {
            outputLines: [
                'COHERENT_CYCLE_RESTART_REFUSED',
                `TaskId: ${resolvedTaskId}`,
                error instanceof Error ? error.message : String(error)
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }
    // Refuse before any state change when the navigator does not route here: an agent that runs this gate
    // by mistake must not roll the task back and pay for a new review cycle.
    const staleIntentViolation = previousPreflight && readRestartPreflightIntentViolation({
        repoRoot, taskId: resolvedTaskId, preflight: previousPreflight.preflight as unknown as Record<string, unknown>,
        preflightPath: resolvedPreflightPath
    });
    if (staleIntentViolation) {
        return {
            outputLines: ['COHERENT_CYCLE_RESTART_REFUSED', `TaskId: ${resolvedTaskId}`, staleIntentViolation],
            exitCode: EXIT_GATE_FAILURE
        };
    }
    const previousTaskIntent = previousPreflight ? resolveRestartTaskIntent({
        repoRoot, taskId: resolvedTaskId, preflight: previousPreflight.preflight, taskMode: previousTaskMode
    }) : '';
    const taskSummary = pendingScope?.pending.task_summary ?? String(options.taskIntent || previousTaskIntent || '').trim();
    if (!taskSummary) throw new Error('Task intent could not be resolved for coherent-cycle restart.');
    const operatorIntentUpdate = pendingScope ? pendingScope.pending.intent_update : options.taskIntent ? prepareOperatorTaskIntentUpdate({
        repoRoot, taskId: resolvedTaskId, previousIntent: previousTaskIntent, taskIntent: taskSummary,
        operatorConfirmed: options.operatorConfirmed, operatorConfirmedAtUtc: options.operatorConfirmedAtUtc
    }) : null;
    const addedFiles = expansion?.filter(file => !previousTaskMode.planned_changed_files.includes(file)).sort() ?? [];
    const diagnoseRepair = predecessor && options.operatorConfirmed === undefined && options.operatorConfirmedAtUtc === undefined
        && options.allowPlanDriftReason !== undefined;
    if (diagnoseRepair && (options.taskIntent !== undefined || parseBooleanOption(options.allowPlanDrift, false)
        || options.changedFiles !== undefined || options.useStaged !== undefined || options.includeUntracked !== undefined
        || options.preflightOutputPath !== undefined || options.commandsPath !== undefined || options.outputFiltersPath !== undefined
        || options.reviewRestartApproved !== undefined || options.reviewRestartApprovedAtUtc !== undefined))
        throw new Error('Selected-test scope repair must keep the original intent, classification scope, and mandatory commands.');
    const agentExpansion = diagnoseRepair ? readAgentScopeExpansion({
        repoRoot, taskId: resolvedTaskId, preflightPath: resolvedPreflightPath, taskMode: previousTaskMode,
        addedFiles, reason: String(options.allowPlanDriftReason).trim()
    }) : null;
    // Approved new paths are themselves the reason to restart while implementation is open. Files the preflight already
    // covers add nothing, and the exact confirmation is still checked below before any state change.
    const expansionGate = predecessor && !agentExpansion && options.operatorConfirmed !== undefined
        && addedFiles.some(file => !previousPreflight?.authorized_files.includes(file))
        ? readNavigatorRoute(repoRoot, resolvedTaskId)?.nextGate : null;
    // A restart seals classification before compiling. Do not seal a known broken build that still needs edits.
    const expandsOpenImplementation = expansionGate === 'implementation' || expansionGate === 'full-suite-validation'
        || (expansionGate === 'compile-gate' && readCoherentScopeTimeline(repoRoot, resolvedTaskId)
            .filter(event => ['PREFLIGHT_CLASSIFIED', 'COMPILE_GATE_FAILED', 'COMPILE_GATE_PASSED']
                .includes(String(event.event_type))).at(-1)?.event_type !== 'COMPILE_GATE_FAILED');
    const unrequiredRestart = operatorIntentUpdate || pendingScope || agentExpansion || expandsOpenImplementation
        ? null : readUnrequiredCoherentRestart(repoRoot, resolvedTaskId);
    if (unrequiredRestart) {
        return {
            outputLines: [
                'COHERENT_CYCLE_RESTART_REFUSED',
                `TaskId: ${resolvedTaskId}`,
                unrequiredRestart
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }
    // Read before any state change: a review whose recorded result was lost repeats in the new cycle instead of
    // coming back through historical reuse of its snapshot (review-context-flow-historical-reuse.ts).
    const lostReviewEvidenceTypes = pendingScope ? [] : collectLostRecordedReviewEvidenceTypes({
        repoRoot, taskId: resolvedTaskId,
        reviewsRoot: path.dirname(resolveDefaultReviewsPath(repoRoot, `${resolvedTaskId}-compile-gate.json`))
    });
    const reviewRestartApprovalDetails: Record<string, unknown> = reviewRestartApproval?.required
        ? {
            review_restart_approved: true,
            review_restart_approved_at_utc: reviewRestartApproval.approvedAtUtc,
            review_restart_after_event: reviewRestartApproval.blockingEvent,
            review_restart_changed_files: reviewRestartApproval.changedFilesAfterReviewGate
        }
        : {};
    const replayScope = previousPreflight ? resolveReplayScope(options, previousPreflight, previousTaskMode)
        : pendingScope?.pending.replay_scope;
    if (!replayScope) throw new Error('Coherent restart requires its original preflight or an authenticated replay scope.');
    const scopeApproval = pendingScope?.approval ?? (expansion && predecessor ? {
        ...(agentExpansion ? agentExpansion
            : { approved_at_utc: String(options.operatorConfirmedAtUtc ?? '').trim() }),
        added_files: addedFiles,
        task_intent_sha256: taskIntentSha256(resolvedTaskId, taskSummary),
        ...predecessor
    } : null);
    if (scopeApproval && !pendingScope) {
        if (!scopeApproval.added_files.length) throw new Error('Approved scope expansion must add a planned file.');
        if (!agentExpansion) confirmCoherentScopeExpansion(options.operatorConfirmed, scopeApproval.approved_at_utc ?? '');
        replayScope.plannedChangedFiles = resolveTaskModeEntryScope(repoRoot,
            [...replayScope.plannedChangedFiles, ...scopeApproval.added_files]).plannedChangedFiles;
        const admitted = coherentScopeAdditions(replayScope.plannedChangedFiles, previousTaskMode, scopeApproval, resolvedTaskId);
        if (!isDeepStrictEqual(admitted, scopeApproval.added_files))
            throw new Error(`Ask the operator to approve the exact added files and list them with --planned-changed-file: ${admitted.join(', ')}.`);
    }
    const restartDetails = pendingScope?.pending.restart_details ?? {
        ...reviewRestartApprovalDetails,
        ...(lostReviewEvidenceTypes.length ? { lost_review_evidence_types: lostReviewEvidenceTypes } : {})
    };
    const allowedDirtyWorkflowConfigFiles = previousPreflight && previousTaskMode.orchestrator_work === true
        && previousTaskMode.workflow_config_work === true
        ? resolveRestartAllowedDirtyWorkflowConfigFiles(repoRoot, previousPreflight, replayScope.plannedChangedFiles)
        : [];

    const compileEvidencePath = resolveDefaultReviewsPath(repoRoot, `${resolvedTaskId}-compile-gate.json`);
    const preservesScope = previousPreflight && (options.changedFiles === undefined || (
        previousPreflight.detection_source === 'explicit_changed_files'
        && isDeepStrictEqual(replayScope.changedFiles, previousPreflight.authorized_files)
    )) && (options.useStaged !== true || replayScope.detectionSource === previousPreflight.detection_source)
        && (options.includeUntracked == null || parseBooleanOption(options.includeUntracked, previousPreflight.include_untracked)
            === previousPreflight.include_untracked);
    const recoveredCompile = preservesScope && !scopeApproval && !operatorIntentUpdate && taskSummary === previousTaskIntent
        && previousTaskMode.orchestrator_work !== true && previousTaskMode.workflow_config_work !== true
        && (!options.preflightOutputPath || path.resolve(repoRoot, options.preflightOutputPath) === path.resolve(resolvedPreflightPath))
        ? readInterruptedCompileRecovery({
            repoRoot,
            taskId: resolvedTaskId,
            timelinePath,
            taskMode: previousTaskMode,
            taskModePath: resolvedTaskModePath,
            preflightPath: resolvedPreflightPath,
            compileEvidencePath,
            outputFiltersPath: options.outputFiltersPath,
            allowPlanDriftReason: parseBooleanOption(options.allowPlanDrift, false)
                ? String(options.allowPlanDriftReason || '').trim() : undefined
        }) : null;
    const interruptedShellSmoke = !recoveredCompile && !scopeApproval && !operatorIntentUpdate
        ? readInterruptedCoherentCycleReadiness({ repoRoot, taskId: resolvedTaskId, taskModePath: resolvedTaskModePath,
            preflightPath: resolvedPreflightPath, compileEvidencePath })
        : null;
    try {
        if (previousPreflight && (recoveredCompile || interruptedShellSmoke?.ready)) {
            const detectionSource = recoveredCompile ? previousPreflight.detection_source : replayScope.detectionSource;
            const refreshedRequiredReviews = previousPreflight.preflight.required_reviews as Record<string, boolean>;
            const nextStepSummary = 'continue from current compile evidence after finalizing the interrupted coherent-cycle restart.';
            const restartArtifactPath = appendRestartCompletedEvidence({
                repoRoot,
                taskId: resolvedTaskId,
                eventType: 'COHERENT_CYCLE_RESTARTED',
                artifactSuffix: '-coherent-cycle-restart.json',
                message: 'Interrupted coherent task cycle finalized from current verified compile evidence.',
                taskModePath: resolvedTaskModePath,
                preflightPath: resolvedPreflightPath,
                compileEvidencePath,
                detectionSource,
                plannedChangedFilesCount: replayScope.plannedChangedFiles.length,
                detectedChangedFilesCount: toNonNegativeRestartCount(
                    previousPreflight.changed_files_count,
                    previousPreflight.changed_files.length
                ),
                elapsedMs: Date.now() - startedAt,
                restartReason: recoveredCompile
                    ? 'coherent_cycle_restart_resumed_after_interrupted_compile'
                    : 'coherent_cycle_restart_resumed_after_interrupted_shell_smoke',
                recoveredCompile: recoveredCompile ?? undefined,
                nextStepSummary,
                extraDetails: {
                    resumed_interrupted_restart: true,
                    ...(recoveredCompile ? {
                        failed_compile_sequence: recoveredCompile.failedCompileSequence,
                        ...reviewRestartApprovalDetails,
                        ...(lostReviewEvidenceTypes.length ? { lost_review_evidence_types: lostReviewEvidenceTypes } : {})
                    } : { failed_shell_smoke_sequence: interruptedShellSmoke?.failedShellSmokeSequence }),
                    passed_shell_smoke_sequence: recoveredCompile?.passedShellSmokeSequence ?? interruptedShellSmoke?.passedShellSmokeSequence,
                    compile_sequence: recoveredCompile?.compileSequence ?? interruptedShellSmoke?.compileSequence
                }
            });
            return {
                outputLines: buildCoherentCycleRestartedOutput({
                    taskId: resolvedTaskId,
                    navigatorCommand: buildNextStepRecoveryCommand(repoRoot, resolvedTaskId),
                    taskModePath: resolvedTaskModePath,
                    preflightPath: resolvedPreflightPath,
                    restartArtifactPath,
                    detectionSource,
                    plannedChangedFilesCount: replayScope.plannedChangedFiles.length,
                    changedFilesCount: previousPreflight.changed_files_count,
                    preflightMode: previousPreflight.preflight.mode,
                    preflightScopeCategory: previousPreflight.preflight.scope_category,
                    preflightChangedFilesCount: previousPreflight.changed_files_count,
                    preflightRequiredReviewTypes: collectRequiredRestartReviewTypes(refreshedRequiredReviews)
                }),
                exitCode: 0
            };
        }

        const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
        const optionalSkillActivationSnapshot = readRestartOptionalSkillActivationSnapshot(
            orchestratorRoot,
            resolvedTaskId
        );
        const optionalSkillDeclineSnapshot = readRestartOptionalSkillDeclineSnapshot(
            orchestratorRoot,
            resolvedTaskId
        );

        const scopedRequest = scopeApproval ? normalizedCoherentRequest(repoRoot, options) : null;
        const scopeRequestSha256 = scopeApproval ? coherentScopeRequestSha256(repoRoot, options) : null;
        const entry = pendingScope ? null : runEnterTaskModeCommand({
            repoRoot,
            taskId: resolvedTaskId,
            artifactPath: resolvedTaskModePath,
            entryMode: previousTaskMode.entry_mode || 'EXPLICIT_TASK_EXECUTION',
            requestedDepth: previousTaskMode.requested_depth || 2,
            effectiveDepth: previousTaskMode.effective_depth || previousTaskMode.requested_depth || 2,
            // Protected entry authenticates the original summary. Classification may use the queue title instead.
            taskSummary: previousTaskMode.orchestrator_work && taskSummary === previousTaskIntent
                ? previousTaskMode.task_summary || taskSummary : taskSummary,
            startBanner: previousTaskMode.start_banner,
            plannedChangedFiles: replayScope.plannedChangedFiles,
            upgradeExistingTaskMode: scopeApproval !== null,
            coherentScopeApproval: scopeApproval,
            pendingCoherentScope: scopedRequest && scopeRequestSha256 ? {
                request_sha256: scopeRequestSha256, request: scopedRequest, task_summary: taskSummary, replay_scope: replayScope,
                intent_update: operatorIntentUpdate, restart_details: restartDetails
            } : null,
            assertReviewRestartApproval: () => {
                if (!isDeepStrictEqual(reviewRestartApproval, readReviewRestartApproval()))
                    throw new Error('Review restart approval no longer matches the current lifecycle boundary or workspace.');
            },
            orchestratorWork: previousTaskMode.orchestrator_work === true,
            workflowConfigWork: previousTaskMode.workflow_config_work === true,
            operatorConfirmed: options.operatorConfirmed,
            operatorConfirmedAtUtc: options.operatorConfirmedAtUtc,
            allowedDirtyWorkflowConfigFiles,
            workflowConfigFileHashesOverride: previousTaskMode.workflow_config_file_hashes,
            workflowConfigCompatibilityBaselineFilesOverride: previousTaskMode.workflow_config_compatibility_baseline_files,
            provider: restartProvider,
            routedTo: previousTaskMode.routed_to || undefined,
            planPath: previousTaskMode.plan?.plan_path || undefined,
            emitMetrics: options.emitMetrics
        });
        if (entry) ensureRestartStepPassed('enter-task-mode', entry);

        // Persist before classification so failed/interrupted compilation cannot revive old PASS criteria.
        if (operatorIntentUpdate) {
            if (scopeApproval) recordCoherentScopeIntent(repoRoot, operatorIntentUpdate);
            else recordOperatorTaskIntentUpdate(repoRoot, operatorIntentUpdate);
        }

        const sealedStartup = !!pendingScope?.authority.classification;
        const entryRulesRetained = entry?.startupReused || !!pendingScope?.currentEvents.some(event =>
            event.event_type === 'RULE_PACK_LOADED' && event.outcome === 'PASS' && event.actor === 'gate'
            && isPlainRecord(event.details) && event.details.stage === 'TASK_ENTRY');
        if (!entryRulesRetained || (pendingScope && getRulePackEvidence(repoRoot, resolvedTaskId, 'TASK_ENTRY',
            { taskModePath: resolvedTaskModePath }).evidence_status !== 'PASS')) {
            ensureRestartStepPassed('load-rule-pack (TASK_ENTRY)', runLoadRulePackCommand({
                repoRoot,
                taskId: resolvedTaskId,
                taskModePath: resolvedTaskModePath,
                stage: 'TASK_ENTRY',
                loadedRuleFiles: getTaskEntryRuleFilesForDepth(
                    previousTaskMode.effective_depth || previousTaskMode.requested_depth || 2
                ),
                emitMetrics: options.emitMetrics
            }));

        }
        const startup = pendingScope ? readPendingCoherentScopeStartup({ ...scopeBinding, timelinePath }) : null;
        if (sealedStartup && !startup?.smoke) throw new Error(MISSING_PENDING_SCOPE_STARTUP);
        if (!startup?.handshake) ensureRestartStepPassed('handshake-diagnostics', runHandshakeDiagnosticsCommand({
            canLaunchSubagents: options.canLaunchSubagents ?? retainedDeclaration,
            repoRoot, taskId: resolvedTaskId, provider: restartProvider, emitMetrics: options.emitMetrics
        }));
        if (!startup?.smoke) ensureRestartStepPassed('shell-smoke-preflight', runShellSmokePreflightCommand({
            repoRoot, taskId: resolvedTaskId, provider: restartProvider, emitMetrics: options.emitMetrics
        }));

        const refreshedPreflightPath = resolveRecoveryPreflightPath(
            repoRoot,
            resolvedTaskId,
            options.preflightOutputPath || resolvedPreflightPath,
            'PreflightOutputPath'
        );
        const stageBinding = { ...scopeBinding, plannedFiles: replayScope.plannedChangedFiles };
        const bindStage = (stage: 'classification' | 'red') => scopeRequestSha256
            ? (event: Readonly<TaskEvent>) => bindCoherentScopeStage({ ...stageBinding, requestSha256: scopeRequestSha256, stage, event })
            : undefined;
        const alreadyClassified = pendingScope?.preflightPath
            && path.resolve(pendingScope.preflightPath) === path.resolve(refreshedPreflightPath);
        if (!alreadyClassified) runClassifyChangeCommand({
            repoRoot,
            taskId: resolvedTaskId,
            taskModePath: resolvedTaskModePath,
            outputPath: refreshedPreflightPath,
            taskIntent: taskSummary,
            changedFiles: replayScope.changedFiles,
            useStaged: replayScope.useStaged,
            includeUntracked: replayScope.includeUntracked,
            validateCoherentScopeClassification: bindStage('classification'),
            emitMetrics: options.emitMetrics
        });
        const refreshedPreflight = getPreflightContext(refreshedPreflightPath, resolvedTaskId);
        const refreshedRequiredReviews = refreshedPreflight.preflight.required_reviews as Record<string, boolean>;
        const effectiveDepth = getEffectiveDepthFromPreflight(previousTaskMode, refreshedPreflight);

        const postRulesOptions = {
            repoRoot,
            taskId: resolvedTaskId,
            taskModePath: resolvedTaskModePath,
            preflightPath: refreshedPreflightPath,
            emitMetrics: options.emitMetrics
        };
        // A retained stage that the new classification already linked, or a binding recorded before an interruption,
        // is current for this preflight and cycle: record it again only when rules or review decisions changed.
        const postRulesReady = readPostPreflightRulePackReadiness(repoRoot, resolvedTaskId, refreshedPreflightPath,
            '', resolvedTaskModePath).ready;
        if (!postRulesReady) {
            const rebind = entryRulesRetained && getPostPreflightRulePackRebindDecision(repoRoot, resolvedTaskId,
                refreshedPreflightPath, { taskModePath: resolvedTaskModePath }).can_bind;
            ensureRestartStepPassed('POST_PREFLIGHT rule evidence', rebind
                ? runBindRulePackToPreflightCommand(postRulesOptions)
                : runLoadRulePackCommand({ ...postRulesOptions, stage: 'POST_PREFLIGHT',
                    loadedRuleFiles: normalizeRuleFileList(refreshedRequiredReviews, effectiveDepth) }));
        }

        const optionalSkillActivationRebind = await rebindRestartOptionalSkillActivationsForCurrentCycle({
            orchestratorRoot,
            taskId: resolvedTaskId,
            snapshot: optionalSkillActivationSnapshot
        });
        const optionalSkillDeclineRebind = await rebindRestartOptionalSkillDeclinesForCurrentCycle({
            orchestratorRoot,
            taskId: resolvedTaskId,
            snapshot: optionalSkillDeclineSnapshot
        });
        if (taskRequiresExpectedRed(repoRoot, resolvedTaskId)) {
            const checkpoint = publishCoherentRedCheckpoint({ repoRoot, taskId: resolvedTaskId,
                taskModePath: resolvedTaskModePath, plannedChangedFiles: replayScope.plannedChangedFiles, options,
                validateCoherentScopeCheckpoint: bindStage('red'),
                // The deferred COHERENT_CYCLE_RESTARTED must carry the same restart facts as an immediate one.
                optionalSkillRebindDetails: {
                    ...(operatorIntentUpdate ? { task_intent_update: operatorIntentUpdate } : {}),
                    ...(scopeApproval ? { coherent_scope_approval: scopeApproval } : {}),
                    ...buildOptionalSkillRebindDetails(optionalSkillActivationRebind, optionalSkillDeclineRebind),
                    ...restartDetails
                } });
            return pendingCoherentRed(resolvedTaskId, checkpoint);
        }
        const compileResult = await runCompileGateCommand({
            allowPlanDrift: options.allowPlanDrift,
            allowPlanDriftReason: options.allowPlanDriftReason,
            repoRoot,
            taskId: resolvedTaskId,
            taskModePath: resolvedTaskModePath,
            preflightPath: refreshedPreflightPath,
            commandsPath: options.commandsPath,
            outputFiltersPath: options.outputFiltersPath,
            failTailLines: options.failTailLines,
            emitMetrics: options.emitMetrics
        } as CompileGateCommandOptions);
        ensureRestartStepPassed('compile-gate', compileResult);
        const nextStepSummary = 'materialize review artifacts for the new compile cycle, then rerun required-reviews-check, doc-impact-gate, and completion-gate.';
        const restartArtifactPath = appendRestartCompletedEvidence({
            repoRoot,
            taskId: resolvedTaskId,
            eventType: 'COHERENT_CYCLE_RESTARTED',
            artifactSuffix: '-coherent-cycle-restart.json',
            message: 'Coherent task cycle restarted after compile gate pass.',
            taskModePath: resolvedTaskModePath,
            preflightPath: refreshedPreflightPath,
            compileEvidencePath,
            detectionSource: replayScope.detectionSource,
            plannedChangedFilesCount: replayScope.plannedChangedFiles.length,
            detectedChangedFilesCount: toNonNegativeRestartCount(
                refreshedPreflight.changed_files_count,
                refreshedPreflight.changed_files.length
            ),
            elapsedMs: Date.now() - startedAt,
            restartReason: 'coherent_cycle_restart_after_downstream_boundary_or_invalid_preflight_order',
            nextStepSummary,
            scopePublication: scopeApproval ? {
                expectedPreviousState: readTaskEventAppendState(timelinePath, resolvedTaskId),
                validateBeforeCanonicalAppend: () => {
                    const current = readPendingCoherentScope({ ...stageBinding, options });
                    if (!current || current.preflightPath !== path.resolve(refreshedPreflightPath))
                        throw new Error('Coherent restart requires its current protected classification.');
                }
            } : undefined,
            extraDetails: {
                ...(scopeApproval ? { coherent_scope_approval: scopeApproval } : {}),
                ...(operatorIntentUpdate ? { task_intent_update: operatorIntentUpdate } : {}),
                ...buildOptionalSkillRebindDetails(optionalSkillActivationRebind, optionalSkillDeclineRebind),
                ...restartDetails
            }
        });

        return {
            outputLines: buildCoherentCycleRestartedOutput({
                taskId: resolvedTaskId,
                navigatorCommand: buildNextStepRecoveryCommand(repoRoot, resolvedTaskId),
                taskModePath: resolvedTaskModePath,
                preflightPath: refreshedPreflightPath,
                restartArtifactPath,
                detectionSource: replayScope.detectionSource,
                plannedChangedFilesCount: replayScope.plannedChangedFiles.length,
                changedFilesCount: refreshedPreflight.changed_files_count,
                preflightMode: refreshedPreflight.preflight.mode,
                preflightScopeCategory: refreshedPreflight.preflight.scope_category,
                preflightChangedFilesCount: refreshedPreflight.changed_files_count,
                preflightRequiredReviewTypes: collectRequiredRestartReviewTypes(refreshedRequiredReviews)
            }),
            exitCode: 0
        };
    } catch (error: unknown) {
        return {
            outputLines: [
                'COHERENT_CYCLE_RESTART_FAILED',
                `TaskId: ${resolvedTaskId}`,
                error instanceof Error ? error.message : String(error)
            ],
            exitCode: EXIT_GATE_FAILURE
        };
    }
}
