import * as path from 'node:path';

import { isTaskQueueDoneStatus, isTaskQueueSplitRequiredStatus } from '../../core/active-task-state';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';
import type { TaskAuditSummaryResult } from '../task-audit/task-audit-summary';
import { getCurrentNoOpEventSha256, getNoOpEvidence } from '../task-mode/no-op';
import type { NextStepArtifactState } from './next-step';
import { buildCommand, buildGatePathCommandParts } from './next-step-command-formatters';
import { readCompletedCloseoutState, resolveCompletedTaskCloseoutRoute } from './next-step-completed-closeout';
import { readSuspendedReviewCycleContinuation } from './next-step-cycle-guards';
import type { createNextStepDecisionRouteCoordinator } from './next-step-decision-engine';
import { resolveTaskQueueTerminalDecisionRoute, type NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import type { NextStepEffectController } from './next-step-effects';
import type { NavigatedTask } from './next-step-navigated-task';
import { isGatePassed } from './next-step-navigation-audit';
import { buildPendingNextStepEffectRoute } from './next-step-pending-effect-route';
import { preflightRequiresAuditedNoOp } from './next-step-pre-implementation-routing';
import { isCompletionFinalizationInterrupted, isLatestCompletionCurrent } from './next-step-preflight-recovery';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';

interface FinishedTaskInputs {
    task: NavigatedTask;
    summary: TaskAuditSummaryResult;
    reviews: RequiredReviewLanes;
    auditedNoOpCommand: string;
    missingArtifacts: NextStepArtifactState[];
    presentArtifacts: NextStepArtifactState[];
    buildGroupedCompletionResumeRoute: (preflightPath: string) => NextStepDecisionRoutePayload;
}

export function buildAuditedNoOpCommand(
    { cliPrefix, taskId, preflightCommandPath, rulePackCommandPath }: NextStepResolutionContext,
    taskModeCommandPath: string | null,
    previousNoOpHash?: string
): string {
    const noOpPathFlags = buildGatePathCommandParts({
        preflight_path: preflightCommandPath, task_mode_path: taskModeCommandPath, rule_pack_path: rulePackCommandPath
    }).join(' ');
    const rationale = previousNoOpHash ? `--rebind-no-op "${previousNoOpHash}"` : '--reason "<operator-approved no-op rationale>"';
    return `${cliPrefix} gate record-no-op --task-id "${taskId}" --classification "AUDIT_ONLY"`
        + ` ${rationale} ${noOpPathFlags} --repo-root "."`;
}

/** Routes a task its queue status or its completion already closed, split or handed to child tasks. */
export function resolveFinishedTaskPhase(
    context: NextStepResolutionContext,
    effects: NextStepEffectController,
    select: ReturnType<typeof createNextStepDecisionRouteCoordinator>,
    inputs: FinishedTaskInputs
): {
    route: NextStepDecisionRoutePayload | null;
    /** An accepted no-op without its current event is recorded again in the validation phase. */
    auditedNoOpRebindRoute: NextStepDecisionRoutePayload | null;
} {
    const { repoRoot, reviewsRoot, eventsRoot, taskId, cliPrefix } = context;
    const { task: { taskEntries, taskEntry }, summary } = inputs;
    const splitRequired = isTaskQueueSplitRequiredStatus(taskEntry?.status || null);
    const suspendedReviewCycleContinuation = splitRequired
        ? readSuspendedReviewCycleContinuation(context, inputs.reviews) : null;
    const noOp = readCurrentNoOpBinding(context);
    const allowAuditedNoOpRecovery = !!noOp.eventSha256
        && hasPassedCompletionBeforeNoOpEvent(eventsRoot, taskId, noOp.eventSha256);
    const terminalRoute = resolveTaskQueueTerminalDecisionRoute({
        repoRoot,
        reviewsRoot,
        eventsRoot,
        taskId,
        cliPrefix,
        taskEntries,
        taskEntry,
        completionGatePassed: isGatePassed(summary, 'completion-gate'),
        latestCompletionCurrent: isLatestCompletionCurrent(eventsRoot, taskId),
        allowAuditedNoOpRecovery,
        get completionFinalizationInterrupted() { return isCompletionFinalizationInterrupted(eventsRoot, taskId); },
        get finalReportContractReady() { return summary.final_report_contract.status === 'READY'; },
        get finalReportContractBlocker() { return summary.final_report_contract.blocker || null; },
        get summaryBlockers() { return summary.blockers.map((blocker) => `${blocker.gate}: ${blocker.reason}`); },
        filteredMissingArtifacts: inputs.missingArtifacts,
        corePresentArtifacts: inputs.presentArtifacts,
        fullSuiteArtifactPath: context.readinessArtifacts.paths.fullSuiteValidationPath,
        reviewCycleContinuationAssessment: suspendedReviewCycleContinuation,
        effects
    });
    const terminalEffectRoute = buildPendingNextStepEffectRoute(context, effects);
    const terminalDecision = select('task-queue-terminal', splitRequired ? 'split' : 'normal', terminalEffectRoute ?? terminalRoute);
    if (terminalDecision) {
        return { route: terminalDecision, auditedNoOpRebindRoute: null };
    }
    const auditedNoOpRebindRoute = noOp.passed && !noOp.eventSha256 ? buildNoOpRebindRoute(inputs.auditedNoOpCommand) : null;
    const closeoutRoute = !auditedNoOpRebindRoute
        && isGatePassed(summary, 'completion-gate')
        && isLatestCompletionCurrent(eventsRoot, taskId) ? resolveAcceptedCompletionRoute(context, inputs) : null;
    return {
        route: select('completed-closeout', closeoutRoute?.nextGate === 'record-no-op' ? 'audited-no-op' : 'normal', closeoutRoute),
        auditedNoOpRebindRoute
    };
}

function readCurrentNoOpBinding(
    { repoRoot, eventsRoot, taskId, preflight, preflightCommandPath }: NextStepResolutionContext
): { passed: boolean; eventSha256: string | null } {
    const evidence = preflight && preflightRequiresAuditedNoOp(preflight)
        ? getNoOpEvidence(repoRoot, taskId, '', preflightCommandPath)
        : null;
    return evidence?.evidence_status === 'PASS'
        ? { passed: true, eventSha256: getCurrentNoOpEventSha256(repoRoot, taskId, evidence, eventsRoot) }
        : { passed: false, eventSha256: null };
}

function hasPassedCompletionBeforeNoOpEvent(eventsRoot: string, taskId: string, noOpEventSha256: string): boolean {
    const events = readTaskTimelineJsonlEntries(path.join(eventsRoot, `${taskId}.jsonl`))
        .map((entry) => (countNextStepWork('visit:next-step:event:796'), entry.record))
        .filter((record): record is Readonly<Record<string, unknown>> => (countNextStepWork('visit:next-step:event:796'), record !== null));
    const noOpIndex = events.findIndex((event) => (countNextStepWork('visit:next-step:event:799'), event.event_type === 'NO_OP_RECORDED'
        && isPlainRecord(event.integrity)
        && event.integrity.event_sha256 === noOpEventSha256));
    if (noOpIndex < 0) {
        return false;
    }
    let taskEntryIndex = -1;
    for (let index = 0; index < noOpIndex; index += 1) {
        if (events[index].event_type === 'TASK_MODE_ENTERED') {
            taskEntryIndex = index;
        }
    }
    let latestCompletion: string | null = null;
    for (let index = taskEntryIndex + 1; index < noOpIndex; index += 1) {
        const eventType = String(events[index].event_type || '');
        if (eventType === 'COMPLETION_GATE_PASSED' || eventType === 'COMPLETION_GATE_FAILED') {
            latestCompletion = eventType;
        }
    }
    return taskEntryIndex >= 0 && latestCompletion === 'COMPLETION_GATE_PASSED';
}

function buildNoOpRebindRoute(auditedNoOpCommand: string): NextStepDecisionRoutePayload {
    return {
        status: 'BLOCKED',
        nextGate: 'record-no-op',
        title: 'Record current audited no-op event.',
        reason: 'The no-op artifact has no current integrity-bound NO_OP_RECORDED event. Record it again, then rerun the downstream gates through next-step.',
        commands: [buildCommand(
            'Record current audited no-op event',
            auditedNoOpCommand
        )]
    };
}

function resolveAcceptedCompletionRoute(
    context: NextStepResolutionContext,
    { task: { taskEntry }, summary, reviews, buildGroupedCompletionResumeRoute }: FinishedTaskInputs
): NextStepDecisionRoutePayload | null {
    const closeout = readCompletedCloseoutState(context, summary);
    const { groupedCompletion } = closeout;
    // An unauthorized grouped completion resumes completion itself; only an accepted one has a closeout step.
    return groupedCompletion && !groupedCompletion.authorized
        ? buildGroupedCompletionResumeRoute(groupedCompletion.preflightPath)
        : resolveCompletedTaskCloseoutRoute(context, closeout, {
            summary, reviewStates: reviews.reviewStates, queueDone: isTaskQueueDoneStatus(taskEntry?.status ?? null)
        });
}
