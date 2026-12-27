import * as path from 'node:path';

import { isTaskQueueActiveStatus } from '../../core/active-task-state';
import { isPlainRecord } from '../../core/records';
import {
    isTaskQueueTerminalStatus,
    readTaskQueueDraftStartRefusal,
    readTaskQueueStatusToken
} from '../../core/task-queue/task-queue-status';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { readTaskEntryInitializationRefusal } from '../../validators/status';
import { readGroupedFollowUpEntryRefusal } from '../review/review-follow-up-lineage';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import { resolveEventsRoot } from '../task-audit/task-audit-summary-collectors';
import type { NextStepArtifactState } from './next-step';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import {
    resolveFullSuiteRepairChildDecisionRoute,
    resolveTaskIdCaseMismatchDecisionRoute,
    type NextStepDecisionRoutePayload
} from './next-step-decision-route-groups';
import { getTaskModePlannedChangedFiles } from './next-step-lifecycle-command-builders';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed } from './next-step-navigation-audit';
import { resolvePendingCoherentScopeRoute } from './next-step-pending-coherent-scope';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { readTaskTimelineIntegrityRoute } from './next-step-startup-routing';
import { getPreflightChangedFilesForReviewRemediation } from './next-step-workspace-scope';

type RouteReader = () => NextStepDecisionRoutePayload | null;

/** Why a grouped follow-up or linked repair may not enter task mode yet; read once unless a repair handoff blocks it. */
export function createGroupedEntryBlockReader(
    context: NextStepResolutionContext,
    { taskEntries, taskEntry }: NavigatedTask
): RouteReader {
    const { repoRoot, eventsRoot, taskId } = context;
    let groupedEntryBlock: NextStepDecisionRoutePayload | null | undefined;
    return () => {
        if (groupedEntryBlock === undefined) {
            const reason = readGroupedFollowUpEntryRefusal(repoRoot, taskId, taskEntry?.notes);
            // A linked repair and a review follow-up share the same suffix. An alternate
            // timeline can explain a blocked handoff, but cannot grant entry.
            if (reason && path.relative(resolveEventsRoot(repoRoot), eventsRoot)) {
                const repair = resolveRepairChildRoute(context, taskEntries);
                if (repair?.status === 'BLOCKED') return repair;
            }
            groupedEntryBlock = reason ? { status: 'BLOCKED', nextGate: 'follow-up-scope-evidence',
                title: 'Restore authenticated grouped review reports before task entry.', reason, commands: [] } : null;
        }
        return groupedEntryBlock;
    };
}

/** Refuses a task whose history, queue row or entry evidence allows no lifecycle step, before any planned effect runs. */
export function resolveTaskAdmissionRoute(
    context: NextStepResolutionContext,
    { taskEntry }: NavigatedTask,
    summary: TaskAuditSummaryResult,
    { readGroupedEntryBlock, buildEntryRefusalRoute }: {
        readGroupedEntryBlock: RouteReader;
        /** The refusal of a draft waits for the operator; any other one waits for workspace initialization. */
        buildEntryRefusalRoute: (reason: string, draft: boolean) => NextStepDecisionRoutePayload;
    }
): NextStepDecisionRoutePayload | null {
    const { repoRoot, taskId, taskMode } = context;
    // No gate can append to a timeline that fails integrity, so every later route (effects included) would repeat.
    const timelineIntegrityRoute = summary.integrity_status === 'FAILED'
        ? readTaskTimelineIntegrityRoute(context) : null;
    if (timelineIntegrityRoute) return timelineIntegrityRoute;
    const draftRefusal = readTaskQueueDraftStartRefusal(taskId, taskEntry?.status ?? null);
    const entryRefusal = draftRefusal ?? (taskEntry && !isTaskQueueTerminalStatus(taskEntry.status)
        && !(taskMode && isGatePassed(summary, 'enter-task-mode') && isTaskQueueActiveStatus(taskEntry.status))
        ? readTaskEntryInitializationRefusal(repoRoot) : null);
    if (entryRefusal) return buildEntryRefusalRoute(entryRefusal, draftRefusal !== null);
    const navigatingVerifiedEntry = taskEntry && taskMode && isGatePassed(summary, 'enter-task-mode')
        && readTaskQueueStatusToken(taskEntry.status) !== 'BLOCKED'
        && (isTaskQueueActiveStatus(taskEntry.status) || isTaskQueueTerminalStatus(taskEntry.status));
    const initialGroupedEntryBlock = navigatingVerifiedEntry ? null : readGroupedEntryBlock();
    return initialGroupedEntryBlock ?? resolvePendingScopeRoute(context);
}

function resolvePendingScopeRoute(
    { repoRoot, taskId, cliPrefix, taskMode, taskModePath, taskEventsPath }: NextStepResolutionContext
): NextStepDecisionRoutePayload | null {
    const entries = taskMode ? readInvocationVerifiedEventIndex(taskEventsPath, taskId)?.byType.TASK_MODE_ENTERED : null;
    if (!entries?.length) {
        return null;
    }
    const details = entries.at(-1)?.details;
    const pendingScopeHint = isPlainRecord(details) ? details.pending_coherent_scope : null;
    return resolvePendingCoherentScopeRoute({ repoRoot, taskId, taskModePath, timelinePath: taskEventsPath,
        plannedFiles: () => getTaskModePlannedChangedFiles(taskMode), hasPendingHint: isPlainRecord(pendingScopeHint), cliPrefix });
}

/** Refuses a task whose required reviews, spelling or repair handoff must be corrected before its lifecycle is read. */
export function resolveTaskIdentityRoute(
    context: NextStepResolutionContext,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    { taskEntries, idCaseMismatch, requiredReviews }: NavigatedTask,
    { metadataRoute, presentArtifacts }: {
        /** An omitted lane waits for the ordered classify checkpoint instead. */
        metadataRoute: NextStepDecisionRoutePayload | null;
        presentArtifacts: NextStepArtifactState[];
    }
): NextStepDecisionRoutePayload | null {
    return select('task-metadata-validation', 'normal', requiredReviews.selectionStale ? null : metadataRoute)
        ?? select('task-id-casing', 'normal', resolveTaskIdCaseMismatchDecisionRoute({
            requestedTaskId: context.taskId, taskIdCaseMismatch: idCaseMismatch, cliPrefix: context.cliPrefix, presentArtifacts
        }))
        ?? select('full-suite-repair-child', 'normal', resolveRepairChildRoute(context, taskEntries));
}

function resolveRepairChildRoute(
    { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix, preflight }: NextStepResolutionContext,
    taskEntries: NavigatedTask['taskEntries']
): NextStepDecisionRoutePayload | null {
    return resolveFullSuiteRepairChildDecisionRoute({
        repoRoot, taskId, reviewsRoot, eventsRoot, taskEntries, cliPrefix,
        readPreflightChangedFiles: () => getPreflightChangedFilesForReviewRemediation(preflight)
    });
}
