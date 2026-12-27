import * as fs from 'node:fs';
import * as path from 'node:path';

import { isTaskQueueDoneStatus } from '../../core/active-task-state';
import { ProjectValidationAuthorityError } from '../../core/project-validation-errors';
import type { ResolvedReviewExecutionPolicyConfig } from '../../core/review-execution-policy';
import { isTaskHistoryLedgerVerifiedPass } from '../../gate-runtime/timeline/task-history-ledger';
import { buildNavigationTaskAuditSummary, type TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import { resolveWorkspaceSnapshotRequest, type WorkspaceSnapshotRequest } from '../workspace/workspace-snapshot-cache';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import type { NavigatedTask } from './next-step-navigated-task';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { resolveReviewExecutionPolicyForNextStep } from './next-step-review-policy';
import { resolveLostTimelineRoute, resolveUnfinishedAppendRoute, resolveUnwrittenQueueStatusRoute } from './next-step-timeline-recovery';
import { resolveCoherentRecoveryAuthorityRoute } from './next-step-validation-routes';
import { buildWorkflowConfigValidationRoute, readWorkflowConfigRecordForNextStep } from './next-step-workflow-guard-config';

/** The workflow configuration and the task audit every later decision reads. */
export interface NavigationAudit {
    workflowConfig: Record<string, unknown> | null;
    workflowReviewPolicy: ResolvedReviewExecutionPolicyConfig;
    workspaceSnapshotRequest: WorkspaceSnapshotRequest;
    summary: TaskAuditSummaryResult;
}

/** The answer when the audit cannot be built, and what has to happen before task facts are available again. */
export interface UnavailableNavigationAudit {
    route: NextStepDecisionRoutePayload;
    until: string;
}

export function isGatePassed(summary: TaskAuditSummaryResult, gateName: string): boolean {
    return summary.gates.find((gate) => gate.gate === gateName)?.status === 'PASS';
}

/** An unreadable validation authority is routed to its recovery; any other failure propagates. */
export function resolveWorkspaceAuthorityRejection(cliPrefix: string, error: unknown): NextStepDecisionRoutePayload {
    if (!(error instanceof ProjectValidationAuthorityError) || error.issue === 'readmitted') throw error;
    return resolveCoherentRecoveryAuthorityRoute({
        reason: error.message, authorityIssue: error.issue, implementationStarted: false, cliPrefix
    });
}

export function readNavigationAudit(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    { taskEntries, taskEntry }: NavigatedTask,
    workspaceRequest: WorkspaceSnapshotRequest | undefined
): NavigationAudit | { unavailable: UnavailableNavigationAudit } {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix } = context;
    let workflowConfig: Record<string, unknown> | null;
    let workflowReviewPolicy: ResolvedReviewExecutionPolicyConfig;
    try {
        workflowConfig = readWorkflowConfigRecordForNextStep(repoRoot);
        workflowReviewPolicy = resolveReviewExecutionPolicyForNextStep(workflowConfig);
    } catch (error: unknown) {
        return { unavailable: { until: 'workflow config validation passes',
            route: buildWorkflowConfigValidationRoute(repoRoot, cliPrefix, error) } };
    }
    const unavailable = readUnavailableTimeline(context, effects, taskEntry?.status ?? null);
    if (unavailable) return { unavailable };
    const workspaceSnapshotRequest = resolveWorkspaceSnapshotRequest(repoRoot, workspaceRequest);
    try {
        const summary = buildNavigationTaskAuditSummary({
            taskId, repoRoot, eventsRoot, reviewsRoot, taskQueueEntries: taskEntries, workspaceSnapshotRequest
        });
        const repair = summary.integrity_status === 'FAILED' ? resolveUnfinishedAppendRoute(context, effects)
            : resolveUnwrittenQueueStatusRoute(context, effects, taskEntry?.status ?? null);
        if (repair) return { unavailable: { until: 'the task record is repaired', route: repair } };
        return { workflowConfig, workflowReviewPolicy, workspaceSnapshotRequest, summary };
    } catch (error) {
        return { unavailable: { until: 'validation authority is restored', route: resolveWorkspaceAuthorityRejection(cliPrefix, error) } };
    }
}

function readUnavailableTimeline(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    queueStatus: string | null
): UnavailableNavigationAudit | null {
    const { reviewsRoot, eventsRoot, taskId } = context;
    // Cleanup compaction keeps only the verified ledger of a DONE task; its deleted timeline cannot be routed again.
    // This status-only answer authorizes nothing. The ledger sits where the closeout reader finds it: <runtime>/task-ledger.
    if (isTaskQueueDoneStatus(queueStatus) && !fs.existsSync(path.join(eventsRoot, `${taskId}.jsonl`))
        && isTaskHistoryLedgerVerifiedPass(path.dirname(path.dirname(reviewsRoot)), taskId)) {
        return { until: 'the compacted task timeline is restored', route: {
            status: 'DONE', nextGate: null, title: 'Task is complete.',
            reason: 'Task history was compacted into the verified task ledger. No further gate runs for this task.',
            commands: []
        } };
    }
    // Lost history cannot bind the recorded preflight, so no later route can be resolved.
    const route = resolveLostTimelineRoute(context, effects, queueStatus);
    return route && { until: 'the task history is restored', route };
}
