import * as fs from 'node:fs';
import * as path from 'node:path';

import { readGroupedCompletionMarker } from '../review/review-follow-up-lineage';
import { planGroupedMarkdownRecovery } from '../task-audit/grouped-closeout-report';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import type { NextStepArtifactState } from './next-step';
import {
    resolveCoverageAuditRepair,
    resolveGroupedFollowUpAuditBlockedRoute,
    resolveTerminalGroupedFollowUpRoute
} from './next-step-closeout-routing';
import { readReadyFinalReportSummary } from './next-step-closeout-status-readers';
import { attachNextStepCommandExecution } from './next-step-command-execution';
import { buildCommand, toRepoDisplayPath } from './next-step-command-formatters';
import {
    resolveCompletedCloseoutDecisionRoute,
    type NextStepDecisionRoutePayload
} from './next-step-decision-route-groups';
import { resolveGroupedFollowUpMaterializationRoute } from './next-step-post-review-routes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { reviewStateHasSatisfiedEvidence } from './next-step-review-evidence';

/** What the audit and the timeline say about a task whose current completion gate passed. */
export interface CompletedCloseoutState {
    /** The audit waits only for the grouped follow-up publication. */
    publicationPending: boolean;
    /** Present only for a grouped completion; unauthorized until its prepublication audit finished. */
    groupedCompletion: ReturnType<typeof readGroupedCompletionMarker>;
}

export interface CompletedCloseoutRouteOptions {
    summary: TaskAuditSummaryResult;
    reviewStates: readonly ReviewArtifactState[];
    queueDone: boolean;
}

export function readCompletedCloseoutState(context: NextStepResolutionContext, summary: TaskAuditSummaryResult): CompletedCloseoutState {
    return {
        publicationPending: summary.blockers.length === 1
            && summary.blockers[0].gate === 'materialize-review-follow-up-tasks',
        groupedCompletion: readGroupedCompletionMarker(context.eventsRoot, context.taskId)
    };
}

/** The closeout step after an accepted completion: pending grouped follow-ups first, then the final audit and report. */
export function resolveCompletedTaskCloseoutRoute(
    context: NextStepResolutionContext,
    closeout: CompletedCloseoutState,
    options: CompletedCloseoutRouteOptions
): NextStepDecisionRoutePayload | null {
    return resolvePendingGroupedFollowUpRoute(context, closeout, options)
        ?? resolveFinalAuditRoute(context, closeout, options);
}

function resolvePendingGroupedFollowUpRoute(
    context: NextStepResolutionContext,
    closeout: CompletedCloseoutState,
    { summary, reviewStates }: CompletedCloseoutRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix } = context;
    return resolveTerminalGroupedFollowUpRoute(closeout.publicationPending, () => {
        const pendingLanes = summary.review_coverage_summary?.pending_grouped_follow_up_lanes;
        return resolveGroupedFollowUpMaterializationRoute({
            repoRoot, reviewsRoot, taskId, cliPrefix,
            reviewStates: reviewStates.map(state => pendingLanes?.includes(state.reviewType)
                ? { ...state, reviewFindingsFollowUpSatisfied: false } : state)
        }, reviewStates.every(state => reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, state)));
    });
}

function resolveFinalAuditRoute(
    context: NextStepResolutionContext,
    { publicationPending, groupedCompletion }: CompletedCloseoutState,
    { summary, queueDone }: CompletedCloseoutRouteOptions
): NextStepDecisionRoutePayload | null {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix } = context;
    const groupedCloseoutPending = !queueDone && (publicationPending || groupedCompletion !== null);
    const groupedAuditInterrupted = queueDone && groupedCompletion?.authorized === true
        && summary.status === 'INCOMPLETE' && summary.point_in_time_snapshot.owner_alive === false
        && summary.point_in_time_snapshot.stale_reason === 'owner_dead';
    const taskAuditCommand = `${cliPrefix} gate task-audit-summary --task-id "${taskId}" --repo-root "."`;
    const finalReport = groupedCloseoutPending || groupedAuditInterrupted ? null
        : readReadyFinalReportSummary(repoRoot, reviewsRoot, taskId, summary, eventsRoot, groupedCompletion?.eventSha256);
    if (queueDone && groupedCompletion?.authorized && !finalReport && !groupedAuditInterrupted) {
        try {
            planGroupedMarkdownRecovery(reviewsRoot, path.join(eventsRoot, taskId + '.jsonl'), taskId, groupedCompletion.eventSha256);
        } catch (error) {
            const cause = error instanceof Error ? error.message : String(error);
            const missing = readFinalCloseoutArtifacts(context).filter(item => !item.exists);
            return {
                status: 'BLOCKED', nextGate: 'task-audit-summary', decision: 'operator', commands: [],
                title: 'Check the original grouped closeout evidence.',
                reason: cause + (missing.length
                    ? ' Restore missing originals if needed: ' + missing.map(item => item.path).join(', ')
                    : ' Verify the DONE history and original report files before retrying.'),
                missingArtifacts: missing
            };
        }
    }
    // Coverage repair re-audits an existing closeout; a first closeout keeps its normal route.
    const coverageRepair = summary.status !== 'PASS'
        && fs.existsSync(context.readinessArtifacts.paths.finalCloseoutJsonPath)
        ? resolveCoverageAuditRepair(summary.blockers, taskAuditCommand) : null;
    if (coverageRepair) {
        return coverageRepair;
    }
    if (groupedCloseoutPending && summary.status !== 'PASS') {
        return resolveGroupedFollowUpAuditBlockedRoute(summary.final_report_contract.blocker);
    }
    if (groupedAuditInterrupted) {
        return {
            status: 'READY', nextGate: 'task-audit-summary', title: 'Resume the interrupted grouped final audit.',
            reason: 'The grouped final audit was interrupted. Rerun task-audit-summary to verify the committed report and reconcile the task ledger.',
            // Garda observed the interrupted audit itself (dead owner); rerunning it only verifies and reconciles.
            commands: [attachNextStepCommandExecution(buildCommand('Resume grouped final audit', taskAuditCommand), 'mechanical',
                { operation_id: 'task-audit-summary', arguments: { task_id: taskId } })]
        };
    }
    return resolveCompletedCloseoutDecisionRoute({
        completionGatePassed: true,
        latestCompletionCurrent: true,
        finalReportContractReady: summary.final_report_contract.status === 'READY',
        finalReportContractBlocker: summary.final_report_contract.blocker || '',
        finalReport,
        taskAuditCommand,
        taskAuditTaskId: taskId,
        missingArtifacts: readFinalCloseoutArtifacts(context)
    });
}

function readFinalCloseoutArtifacts(context: NextStepResolutionContext): NextStepArtifactState[] {
    const { finalCloseoutJsonPath, finalCloseoutMarkdownPath } = context.readinessArtifacts.paths;
    return [
        { key: 'final-closeout-json', path: finalCloseoutJsonPath },
        { key: 'final-closeout-markdown', path: finalCloseoutMarkdownPath },
        { key: 'final-user-report', path: path.join(context.reviewsRoot, `${context.taskId}-final-user-report.md`) }
    ].map((artifact) => ({
        key: artifact.key,
        path: toRepoDisplayPath(context.repoRoot, artifact.path),
        exists: fs.existsSync(artifact.path)
    }));
}
