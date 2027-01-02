import { buildCoherentCycleRestartCommand } from '../../../../gates/completion/completion-reporting';
import { resolveRestartTaskIntent, taskIntentSha256 } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { withNewForeignChanges } from '../../../../gates/workspace/foreign-file-changes';
import { EXIT_GATE_FAILURE } from '../../../exit-codes';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';
import {
    buildOptionalSkillRebindDetails,
    readRestartOptionalSkillActivationSnapshot,
    readRestartOptionalSkillDeclineSnapshot,
    rebindRestartOptionalSkillActivationsForCurrentCycle,
    rebindRestartOptionalSkillDeclinesForCurrentCycle
} from './recovery-flow-optional-skills';
import { runRecoveryFlowPreflightPipeline, type RecoveryFlowPreflightPipelineOutput } from './recovery-flow-preflight-pipeline';
import { resolveReviewCycleReplayScope } from './recovery-flow-replay-scope';
import { resolveRecoveryPreflightPath } from './recovery-flow-restart-evidence';
import { resolveReviewRestartApproval, type ReviewRestartApproval } from './recovery-flow-review-restart-approval';
import type { RestartReviewCycleCommandOptions } from './recovery-flow-types';
import { isClosedReviewContextRecoveryVerified } from './review-cycle-closed-context-recovery';
import { runReviewEvidenceOnlyRestart } from './review-cycle-evidence-only-restart';
import { confirmRemediationScope, detectRemediationScope } from './review-cycle-remediation-scope';
import { canRestartForFollowUpDelta, runReplayedFixRestart, type ReviewRestartIntent } from './review-cycle-replayed-fix-restart';
import { planReviewRestartStartup, readRetainedSubagentDeclaration, refreshReviewRestartStartup } from './review-cycle-restart-startup';

export {
    resolveRemediationDeltaReviewTriggers,
    resolveRuntimeReviewRemediationModeGuards,
    type RuntimeReviewRemediationModeGuards
} from './recovery-flow-remediation-mode-guards';
export { resolveRuntimeDecisionInputs } from './recovery-flow-runtime-decision';
export { buildReviewEvidenceOnlyRestartPlan } from './review-cycle-evidence-only-restart';

function buildRestartFailure(
    status: 'REVIEW_CYCLE_RESTART_REFUSED' | 'REVIEW_CYCLE_RESTART_FAILED',
    taskId: string,
    error: unknown
): { outputLines: string[]; exitCode: number } {
    return {
        outputLines: [status, `TaskId: ${taskId}`, error instanceof Error ? error.message : String(error)],
        exitCode: EXIT_GATE_FAILURE
    };
}

function resolveReviewRestartIntent(cycle: RecoveryFlowPreflightPipelineOutput, requestedIntent: unknown): ReviewRestartIntent {
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode } = cycle;
    const readPreviousIntent = () => resolveRestartTaskIntent({
        repoRoot, taskId, preflight: cycle.previousPreflight.preflight, taskMode: previousTaskMode
    });
    // Reclassify with the current preflight's intent unless the agent names a new one.
    const taskSummary = String(requestedIntent || readPreviousIntent() || '').trim();
    if (!taskSummary) {
        throw new Error('Task intent could not be resolved for review-cycle restart.');
    }
    const previousTaskIntent = readPreviousIntent();
    const previousSha256 = taskIntentSha256(taskId, previousTaskIntent);
    const currentSha256 = taskIntentSha256(taskId, taskSummary);
    return {
        taskSummary,
        update: previousSha256 === currentSha256 ? null : {
            task_id: taskId, previous_task_intent: previousTaskIntent, task_intent: taskSummary,
            previous_task_intent_sha256: previousSha256, task_intent_sha256: currentSha256
        },
        // The older criteria comparison (failed-review contexts without a criteria binding) keeps its own inputs.
        legacyTaskCriteria: String(requestedIntent || previousTaskMode.task_summary || '').trim()
    };
}

/** Reads the current optional-skill decisions; the returned step binds them to the restarted cycle. */
function retainOptionalSkillDecisions(orchestratorRoot: string, taskId: string): () => Promise<Record<string, unknown> | undefined> {
    const activationSnapshot = readRestartOptionalSkillActivationSnapshot(orchestratorRoot, taskId);
    const declineSnapshot = readRestartOptionalSkillDeclineSnapshot(orchestratorRoot, taskId);
    return async () => {
        const activationRebind = await rebindRestartOptionalSkillActivationsForCurrentCycle({
            orchestratorRoot, taskId, snapshot: activationSnapshot
        });
        const declineRebind = await rebindRestartOptionalSkillDeclinesForCurrentCycle({
            orchestratorRoot, taskId, snapshot: declineSnapshot
        });
        return buildOptionalSkillRebindDetails(activationRebind, declineRebind);
    };
}

export async function runRestartReviewCycleCommand(
    options: RestartReviewCycleCommandOptions
): Promise<{ outputLines: string[]; exitCode: number }> {
    const startedAt = Date.now();
    const cycle = runRecoveryFlowPreflightPipeline(options);
    return withNewForeignChanges(cycle.repoRoot, cycle.resolvedTaskId, cycle.previousPreflight.preflight,
        () => restartReviewCycle(options, cycle, startedAt));
}

function deferFollowUpDelta(cycle: RecoveryFlowPreflightPipelineOutput, changedFiles: string[]) {
    const { repoRoot, resolvedTaskId, resolvedPreflightPath, resolvedTaskModePath, previousTaskMode } = cycle;
    const operatorRoute = buildCoherentCycleRestartCommand(repoRoot, resolvedTaskId, resolvedPreflightPath,
        resolvedTaskModePath, null, null, {
            operatorStatedTaskIntentChange: true,
            changedFiles,
            requiresOperatorConfirmation: previousTaskMode.orchestrator_work === true || previousTaskMode.workflow_config_work === true
        });
    return { exitCode: 0, outputLines: [
        'FOLLOW_UP_DELTA_DEFERRED',
        'The proposed change does not qualify for a follow-up DELTA. No review cycle was started.',
        'Do not retry unchanged. Save the patch for the follow-up, restore only your trial edits and run next-step again.',
        'Use the following command only if the operator explicitly changes the task criteria.',
        operatorRoute
    ] };
}

async function restartReviewCycle(
    options: RestartReviewCycleCommandOptions, cycle: RecoveryFlowPreflightPipelineOutput, startedAt: number
): Promise<{ outputLines: string[]; exitCode: number }> {
    const { repoRoot, resolvedTaskId, previousTaskMode, resolvedPreflightPath, previousPreflight } = cycle;
    const retainedDeclaration = readRetainedSubagentDeclaration(repoRoot, resolvedTaskId, cycle.timelinePath);
    // A review restart completes before validation: selection and native evidence
    // belong to the new cycle. Review preparation still enforces those barriers.
    // A write after REVIEW_GATE_PASSED requires the user's approval before any mutation.
    let reviewRestartApproval: ReviewRestartApproval;
    try {
        reviewRestartApproval = resolveReviewRestartApproval({
            repoRoot, taskId: resolvedTaskId, preflightPath: resolvedPreflightPath,
            taskMode: previousTaskMode as unknown as Record<string, unknown>,
            approved: options.reviewRestartApproved, approvedAtUtc: options.reviewRestartApprovedAtUtc,
            gate: 'restart-review-cycle'
        });
    } catch (error: unknown) {
        return buildRestartFailure('REVIEW_CYCLE_RESTART_REFUSED', resolvedTaskId, error);
    }
    const reviewEvidenceOnly = options.reviewEvidenceOnly === true;
    const remediationReviewType = String(options.reviewType || '').trim().toLowerCase();
    const verifiedClosedContextRecovery = (): boolean => isClosedReviewContextRecoveryVerified({
        repoRoot, taskId: resolvedTaskId, reviewEvidenceOnly, reviewType: remediationReviewType, reviewRestartApproval,
        preflight: previousPreflight.preflight, preflightPath: resolvedPreflightPath,
        taskMode: previousTaskMode as unknown as Record<string, unknown>
    });
    const replayScope = resolveReviewCycleReplayScope(options, previousPreflight, previousTaskMode);
    const detectedScope = detectRemediationScope(cycle, replayScope, reviewEvidenceOnly);
    const intent = resolveReviewRestartIntent(cycle, options.taskIntent);
    if (reviewEvidenceOnly && intent.update) {
        return buildRestartFailure('REVIEW_CYCLE_RESTART_REFUSED', resolvedTaskId,
            'An intent update requires ordinary restart-review-cycle so classification and reviewer requirements are refreshed.');
    }
    try {
        const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
        const rebindOptionalSkills = retainOptionalSkillDecisions(orchestratorRoot, resolvedTaskId);
        const refreshedPreflightPath = resolveRecoveryPreflightPath(
            repoRoot,
            resolvedTaskId,
            options.preflightOutputPath || resolvedPreflightPath,
            'PreflightOutputPath'
        );
        const closedContextRecovery = verifiedClosedContextRecovery();
        const startupPlan = planReviewRestartStartup(repoRoot, resolvedTaskId, orchestratorRoot, {
            reviewGateReopenApproved: reviewRestartApproval.required,
            verifiedLostReviewContextRecovery: closedContextRecovery
        });
        const remediation = confirmRemediationScope(cycle, replayScope, detectedScope, reviewEvidenceOnly);
        if (options.tryFollowUpDelta && (reviewEvidenceOnly || reviewRestartApproval.required || !canRestartForFollowUpDelta({
            cycle, reviewType: remediationReviewType, reviewTriggerPolicy: detectedScope.reviewTriggerPolicy,
            remediation, replayScope, intent
        }))) {
            return deferFollowUpDelta(cycle, remediation.scopeBoundary.currentChangedFiles);
        }
        if (reviewEvidenceOnly) {
            return await runReviewEvidenceOnlyRestart({
                cycle, reviewType: remediationReviewType, reviewTriggerPolicy: detectedScope.reviewTriggerPolicy,
                remediation, compileOptions: options,
                reverifyClosedContextRecovery: closedContextRecovery ? verifiedClosedContextRecovery : null,
                startedAt
            });
        }

        refreshReviewRestartStartup(cycle, startupPlan, options.canLaunchSubagents ?? retainedDeclaration, options.emitMetrics);
        return await runReplayedFixRestart({
            cycle, reviewType: remediationReviewType, reviewTriggerPolicy: detectedScope.reviewTriggerPolicy,
            remediation, replayScope, intent, reviewRestartApproval,
            preflightOutputPath: refreshedPreflightPath, rebindOptionalSkills, compileOptions: options, startedAt
        });
    } catch (error: unknown) {
        return buildRestartFailure('REVIEW_CYCLE_RESTART_FAILED', resolvedTaskId, error);
    }
}
