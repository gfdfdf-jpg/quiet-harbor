import { isPlainRecord } from '../../core/records';
import { isConfirmedReviewFollowUpTaskSnapshot } from '../../core/review-follow-up-task-closure-policy';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { recordedOutOfScopeNotice } from '../full-suite/recorded-out-of-scope-failures';
import type { NextStepResult } from './next-step';
import type { NextStepDecisionRoutePayload } from './next-step-decision-route-groups';
import { buildNextStepHintInputs } from './next-step-hints';
import type { NavigatedCycle } from './next-step-navigated-cycle';
import type { NavigatedTask } from './next-step-navigated-task';
import type { NavigationAudit } from './next-step-navigation-audit';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import { buildResult, type NextStepResultParams } from './next-step-result-builder';
import { readLaneValidationEntryBlock } from './next-step-startup-entry';
import { resolveUnfinishedPrerequisitesRoute } from './next-step-task-prerequisites';

/**
 * Early refusals that hand the agent away from this task's lifecycle. Like the pre-config workflow-config refusal,
 * they defer the audit verdict and carry no project-memory summary.
 */
const PROJECT_MEMORY_SUMMARY_FREE_GATES: ReadonlySet<string> = new Set([
    'task-id-casing', 'workflow-config-validation', 'split-required-latch', 'child-task', 'task-prerequisites'
]);

type RouteResultOverrides = Partial<Pick<NextStepResultParams,
    'missingArtifacts' | 'presentArtifacts' | 'review' | 'qualityChecklist' | 'reviewCycleBlock' | 'finalReport'>>;

const MAX_FAILED_RESTARTS = 3;

/** A restart that keeps failing before its first step changes nothing, so offering it again is no way on. */
function endFailingRestart(
    { taskId, taskEventsPath }: NextStepResolutionContext, route: NextStepDecisionRoutePayload
): NextStepDecisionRoutePayload {
    if (route.nextGate !== 'restart-coherent-cycle') return route;
    const recorded = readInvocationVerifiedEventIndex(taskEventsPath, taskId)?.byTrimmedType;
    const latestCycle = Math.max(-1, ...[recorded?.TASK_MODE_ENTERED, recorded?.COHERENT_CYCLE_RESTARTED]
        .map(events => events?.length ? verifiedEventPosition(events[events.length - 1]) ?? -1 : -1));
    const failures = (recorded?.COHERENT_CYCLE_RESTART_FAILED ?? []).filter(event => (verifiedEventPosition(event) ?? -1) > latestCycle);
    if (failures.length < MAX_FAILED_RESTARTS) return route;
    const details = failures[failures.length - 1].details;
    return {
        ...route,
        status: 'BLOCKED',
        decision: 'operator',
        title: 'Fix what stops the coherent restart before running it again.',
        reason: `restart-coherent-cycle failed ${failures.length} times before its first step. Last cause: `
            + `${isPlainRecord(details) ? String(details.reason) : 'unknown'} `
            + 'Do not repeat it unchanged. Report this cause to the operator; once it is fixed, run the command below again. '
            + `The restart is needed because: ${route.reason}`
    };
}

/** Show the selection at an existing stop before the first review, including when advance reuses the loaded rules. */
function reviewSelectionAdvice(context: NextStepResolutionContext,
    step: Pick<NextStepResultParams, 'nextGate' | 'commands' | 'review' | 'missingArtifacts'>): string {
    const { nextGate, commands, review } = step;
    const rules = nextGate === 'load-rule-pack';
    const answers = nextGate === 'quality-checklist' && commands.length === 0;
    if ((!rules && !answers) || !context.preflight || isConfirmedReviewFollowUpTaskSnapshot(context.taskMode?.profile_policy_snapshot)) return '';
    if (!step.missingArtifacts.some(artifact => artifact.key === 'compile-gate')
        || !buildNextStepHintInputs(context).preflightChangedFileCount) return '';
    return `Selected reviews: ${review.required_reviews.join(', ') || 'none'}. Compare with the task diff before the first review. `
        + 'If a review is missing, append it to TASK.md Notes as "Required reviews: <type> (<reason>)." and rerun next-step '
        + 'to get the updated selection. Otherwise continue without editing Notes. ';
}

export interface RouteResultBuilder {
    /** The step a route names, with the facts every answer of this invocation shows. */
    fromRoute: (route: NextStepDecisionRoutePayload, overrides?: RouteResultOverrides) => NextStepResult;
    /** The same for a route that states its own artifacts, review-cycle block or final report. */
    fromDecision: (route: NextStepDecisionRoutePayload, overrides?: RouteResultOverrides) => NextStepResult;
}

export function createRouteResultBuilder(
    context: NextStepResolutionContext,
    base: Omit<NextStepResultParams, 'status' | 'nextGate' | 'title' | 'reason' | 'commands' | 'auditStatus' | 'projectMemory'>,
    { task, summary, projectMemory, readGroupedEntryBlock }: {
        task: Pick<NavigatedTask, 'taskEntries' | 'taskEntry'>;
        summary: NavigationAudit['summary'];
        projectMemory: NavigatedCycle['projectMemory'];
        readGroupedEntryBlock: () => NextStepDecisionRoutePayload | null;
    }
): RouteResultBuilder {
    const { repoRoot, taskId, cliPrefix } = context;
    const fromRoute: RouteResultBuilder['fromRoute'] = (offered, overrides) => {
        const route = endFailingRestart(context, offered);
        const reason = route.reason + (route.status === 'DONE' ? ' ' + recordedOutOfScopeNotice(repoRoot, taskId) : '');
        const admissionBlock = route.nextGate === 'enter-task-mode'
            ? resolveUnfinishedPrerequisitesRoute(context, task) ?? readGroupedEntryBlock()
                ?? readLaneValidationEntryBlock(repoRoot, taskId, task.taskEntry, route.commands, cliPrefix) : null;
        const params = {
            ...base,
            status: route.status,
            nextGate: route.nextGate,
            title: route.title,
            reason,
            commands: route.commands,
            decision: route.decision ?? null,
            ...overrides,
            ...(admissionBlock ? { ...admissionBlock, decision: null } : {})
        };
        const earlyRefusal = params.nextGate !== null && PROJECT_MEMORY_SUMMARY_FREE_GATES.has(params.nextGate);
        return buildResult({
            ...params,
            reason: reviewSelectionAdvice(context, params) + params.reason,
            auditStatus: earlyRefusal ? 'INCOMPLETE' : summary.status,
            projectMemory: earlyRefusal ? null : projectMemory.readSummary()
        });
    };
    return {
        fromRoute,
        fromDecision: (route, overrides) => fromRoute(route, {
            missingArtifacts: route.missingArtifacts ?? base.missingArtifacts,
            presentArtifacts: route.presentArtifacts ?? base.presentArtifacts,
            reviewCycleBlock: route.reviewCycleBlock ?? null,
            finalReport: route.finalReport ?? null,
            ...overrides
        })
    };
}
