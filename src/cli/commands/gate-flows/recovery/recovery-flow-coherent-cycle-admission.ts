import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { getPreflightContext } from '../../../../gates/compile/compile-gate';
import { resolveRestartTaskIntent } from '../../../../gates/review-context/review-context-task-criteria-binding';
import { prepareOperatorTaskIntentUpdate } from '../../../../gates/review-context/review-context-task-intent';
import { collectLostRecordedReviewEvidenceTypes } from '../../../../gates/review-remediation/review-evidence-only-restart-scope';
import { resolveDefaultReviewsPath } from '../../../gate-cli/gates-artifacts';
import type { CoherentScopeApproval } from '../task-mode/task-mode-coherent-scope-approval';
import {
    approveScopeExpansion,
    expandsOpenImplementation,
    readDiagnosedScopeExpansion,
    readRequestedScopeExpansion
} from './recovery-flow-coherent-scope-expansion';
import type { PendingCoherentScope } from './recovery-flow-pending-coherent-scope';
import type { runRecoveryFlowTaskModePipeline } from './recovery-flow-preflight-pipeline';
import { readCurrentGitWorkspaceSnapshot } from '../../../../gates/scope/docs-only-delta-readiness';
import { resolveReplayScope } from './recovery-flow-replay-scope';
import { resolveRestartAllowedDirtyWorkflowConfigFiles } from './recovery-flow-restart-evidence';
import { readRestartPreflightIntentViolation } from './recovery-flow-restart-intent-binding';
import { readUnrequiredCoherentRestart, unchangedDocumentationRoute } from './recovery-flow-restart-requirement';
import { resolveReviewRestartApproval, type ReviewRestartApproval } from './recovery-flow-review-restart-approval';
import type { ResolvedReplayScope, RestartCoherentCycleCommandOptions } from './recovery-flow-types';

export type RestartedTask = ReturnType<typeof runRecoveryFlowTaskModePipeline>;

/** What a restart replays: decided once for a fresh restart, and read back from the sealed scope of a pending one. */
export interface CoherentRestartPlan {
    taskSummary: string;
    intentUpdate: PendingCoherentScope['intent_update'];
    replayScope: ResolvedReplayScope;
    scopeApproval: CoherentScopeApproval | null;
    restartDetails: Record<string, unknown>;
}

export interface CoherentRestartAdmission {
    plan: CoherentRestartPlan;
    previousPreflight: ReturnType<typeof getPreflightContext>;
    keepsTaskIntent: boolean;
    allowedDirtyWorkflowConfigFiles: string[];
    assertReviewRestartApproval: () => void;
}

function requireTaskSummary(taskSummary: string): string {
    if (!taskSummary) throw new Error('Task intent could not be resolved for coherent-cycle restart.');
    return taskSummary;
}

export function readSealedRestartPlan(pending: PendingCoherentScope, scopeApproval: CoherentScopeApproval): CoherentRestartPlan {
    return {
        taskSummary: requireTaskSummary(pending.task_summary),
        intentUpdate: pending.intent_update,
        replayScope: pending.replay_scope,
        scopeApproval,
        restartDetails: pending.restart_details ?? {}
    };
}

function buildRestartDetails(approval: ReviewRestartApproval, lostReviewEvidenceTypes: string[]): Record<string, unknown> {
    return {
        ...(approval.required ? {
            review_restart_approved: true,
            review_restart_approved_at_utc: approval.approvedAtUtc,
            review_restart_after_event: approval.blockingEvent,
            review_restart_changed_files: approval.changedFilesAfterReviewGate
        } : {}),
        ...(lostReviewEvidenceTypes.length ? { lost_review_evidence_types: lostReviewEvidenceTypes } : {})
    };
}

function applyExpansion(repoRoot: string, scope: ResolvedReplayScope, expansion: NonNullable<ReturnType<typeof approveScopeExpansion>>): void {
    scope.plannedChangedFiles = expansion.plannedChangedFiles;
    // Explicit replays retain the old path list. Include only additions already edited.
    if (!scope.changedFiles) return;
    const dirty = readCurrentGitWorkspaceSnapshot(repoRoot, true)?.changed_files ?? [];
    const edited = expansion.approval.added_files.filter(file => dirty.includes(file));
    scope.changedFiles = [...new Set([...scope.changedFiles, ...edited])].sort();
}

/** Decides a fresh restart before any state change: either the reason it is refused or everything the replay needs. */
export function admitCoherentRestart(
    task: RestartedTask,
    options: RestartCoherentCycleCommandOptions,
    previousPreflight: ReturnType<typeof getPreflightContext>
): CoherentRestartAdmission | { refusal: string } | { continueAt: string } {
    const { repoRoot, resolvedTaskId: taskId, previousTaskMode, resolvedPreflightPath: preflightPath } = task;
    const requested = readRequestedScopeExpansion(task, options.plannedChangedFiles);
    if (requested?.addedFiles.length && !options.taskIntent && !options.allowPlanDriftReason
        && !previousTaskMode.orchestrator_work && !previousTaskMode.workflow_config_work) {
        const continueAt = unchangedDocumentationRoute(repoRoot, taskId, requested.addedFiles);
        if (continueAt) return { continueAt };
    }
    // Refuse before any state change: a write after REVIEW_GATE_PASSED reopens reviews only with the user's approval.
    const readReviewRestartApproval = () => resolveReviewRestartApproval({
        repoRoot,
        taskId,
        preflightPath,
        taskMode: previousTaskMode as unknown as Record<string, unknown>,
        approved: options.reviewRestartApproved,
        approvedAtUtc: options.reviewRestartApprovedAtUtc
    });
    let reviewRestartApproval: ReviewRestartApproval;
    try {
        reviewRestartApproval = readReviewRestartApproval();
    } catch (error: unknown) {
        return { refusal: error instanceof Error ? error.message : String(error) };
    }
    const staleIntentViolation = readRestartPreflightIntentViolation({
        repoRoot, taskId, preflight: previousPreflight.preflight as unknown as Record<string, unknown>, preflightPath
    });
    if (staleIntentViolation) return { refusal: staleIntentViolation };
    const previousTaskIntent = resolveRestartTaskIntent({
        repoRoot, taskId, preflight: previousPreflight.preflight, taskMode: previousTaskMode
    });
    const taskSummary = requireTaskSummary(String(options.taskIntent || previousTaskIntent || '').trim());
    const intentUpdate = options.taskIntent ? prepareOperatorTaskIntentUpdate({
        repoRoot, taskId, previousIntent: previousTaskIntent, taskIntent: taskSummary,
        operatorConfirmed: options.operatorConfirmed, operatorConfirmedAtUtc: options.operatorConfirmedAtUtc
    }) : null;
    const diagnosed = requested && readDiagnosedScopeExpansion(task, requested.addedFiles, options);
    const expandsImplementation = requested && !diagnosed && options.operatorConfirmed !== undefined
        && expandsOpenImplementation(repoRoot, taskId, requested.addedFiles, previousPreflight.authorized_files);
    // Refuse before any state change when the navigator does not route here: an agent that runs this gate
    // by mistake must not roll the task back and pay for a new review cycle.
    const unrequiredRestart = intentUpdate || diagnosed || expandsImplementation
        ? null : readUnrequiredCoherentRestart(repoRoot, taskId);
    if (unrequiredRestart) return { refusal: unrequiredRestart };
    // Read before any state change: a review whose recorded result was lost repeats in the new cycle instead of
    // coming back through historical reuse of its snapshot (review-context-flow-historical-reuse.ts).
    const lostReviewEvidenceTypes = collectLostRecordedReviewEvidenceTypes({
        repoRoot, taskId, reviewsRoot: path.dirname(resolveDefaultReviewsPath(repoRoot, `${taskId}-compile-gate.json`))
    });
    const replayScope = resolveReplayScope(options, previousPreflight, previousTaskMode);
    const expansion = requested && approveScopeExpansion({
        task, requested, diagnosed: diagnosed?.approval ?? null, options, taskSummary, plannedChangedFiles: replayScope.plannedChangedFiles
    });
    if (expansion) applyExpansion(repoRoot, replayScope, expansion);
    return {
        plan: {
            taskSummary,
            intentUpdate,
            replayScope,
            scopeApproval: expansion?.approval ?? null,
            restartDetails: {
                ...buildRestartDetails(reviewRestartApproval, lostReviewEvidenceTypes),
                ...(diagnosed?.deferred.length ? { deferred_scope_diagnostics: diagnosed.deferred } : {})
            }
        },
        previousPreflight,
        keepsTaskIntent: taskSummary === previousTaskIntent,
        allowedDirtyWorkflowConfigFiles: previousTaskMode.orchestrator_work === true && previousTaskMode.workflow_config_work === true
            ? resolveRestartAllowedDirtyWorkflowConfigFiles(repoRoot, previousPreflight, replayScope.plannedChangedFiles)
            : [],
        assertReviewRestartApproval: () => {
            if (!isDeepStrictEqual(reviewRestartApproval, readReviewRestartApproval()))
                throw new Error('Review restart approval no longer matches the current lifecycle boundary or workspace.');
        }
    };
}
