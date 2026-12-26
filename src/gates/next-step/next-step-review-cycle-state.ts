import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import type { ReviewLaunchPlan } from '../../core/review-execution-policy';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { selectVerifiedEvents, verifiedEventPosition } from '../../gate-runtime/timeline/task-verified-event-index';
import { isValidatedCompletionFinalizationFailure } from '../completion/completion-finalization-retry';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { readCloseoutLinkageRecovery } from '../completion/completion-linkage-recovery';
import { findClosedReviewCycleBoundary } from '../preflight/pre-preflight-cycle-anchor';
import { readImmutableOrderedTaskEvents } from '../task-audit/task-audit-summary-lifecycle';
import type { NextStepCloseoutTimelineSnapshot } from './next-step-doc-closeout-readiness';
import type { FullSuiteReadiness, FullSuiteScopeExemption, FullSuiteSettings } from './next-step-full-suite-readiness';
import type { RequiredReviewLanes } from './next-step-required-review-lanes';
import type { NextStepResolutionContext } from './next-step-resolution-context';
import type { ReviewArtifactState } from './next-step-review-artifact-readers';
import { reviewStateHasCurrentRecordedEvidence, reviewStateHasSatisfiedEvidence } from './next-step-review-evidence';
import { applyFullSuiteReadinessToReviewLaunchPlan, buildNextStepReviewLaunchPlan } from './next-step-review-launch-planner';
import type { ReviewGateSequences } from './next-step-review-reuse-decisions';

/** The required reviews of this cycle, which of them may start now and whether its review gate already passed. */
export interface ReviewCycleState {
    lanes: RequiredReviewLanes;
    launchPlan: ReviewLaunchPlan;
    gatePassed: boolean;
    gateSequences: ReviewGateSequences;
    /** The event that closed this task entry's reviews. A later compile does not reopen them for restart-review-cycle. */
    closedBoundary: TimelineEventEntry | null;
}

export function readReviewCycleState(
    context: NextStepResolutionContext,
    lanes: Omit<RequiredReviewLanes, 'isReviewSatisfied'>,
    evidence: {
        gatePassed: boolean;
        taskTests: { settings: FullSuiteSettings; exemption: FullSuiteScopeExemption; readiness: FullSuiteReadiness };
        timeline: NextStepCloseoutTimelineSnapshot;
    }
): ReviewCycleState {
    const { repoRoot, eventsRoot, taskId } = context;
    const { gatePassed, taskTests, timeline } = evidence;
    const gateSequences = readReviewGateSequences(context, gatePassed);
    const linkageCloseoutRecoveryActive = gatePassed && gateSequences.completionFailure != null
        && readCloseoutLinkageRecovery(repoRoot, taskId, context.preflightPath, path.join(eventsRoot, `${taskId}.jsonl`)) !== null;
    const isReviewSatisfied = (state: ReviewArtifactState): boolean => (
        reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, state)
        || Boolean(linkageCloseoutRecoveryActive && state.ready && state.contextExists && state.domainScopeCurrent && !state.failed)
    );
    const launchPlan = applyFullSuiteReadinessToReviewLaunchPlan(
        buildNextStepReviewLaunchPlan({
            requiredReviewTypes: lanes.requiredReviewTypes,
            policyMode: lanes.reviewPolicyMode,
            dependencyGraph: lanes.dependencyGraph,
            requiredReviews: lanes.requiredReviews,
            reviewStates: [...lanes.reviewStates],
            isSatisfied: (state) => isReviewSatisfied(state as ReviewArtifactState),
            isCurrentFailed: (state) => reviewStateHasCurrentRecordedEvidence(repoRoot, eventsRoot, taskId, state as ReviewArtifactState)
        }),
        taskTests.settings.config.enabled,
        taskTests.settings.config.placement,
        taskTests.exemption.applies,
        taskTests.readiness.gateStatus
    );
    return {
        lanes: { ...lanes, isReviewSatisfied }, launchPlan, gatePassed, gateSequences,
        closedBoundary: timeline.errors.length === 0 ? findClosedReviewCycleBoundary(timeline.events) : null
    };
}

function readReviewGateSequences({ eventsRoot, taskId }: NextStepResolutionContext, gatePassed: boolean): ReviewGateSequences {
    if (!gatePassed) {
        return { reviewGatePass: null, compilePass: null, completionFailure: null };
    }
    return {
        reviewGatePass: readLatestTaskEventSequence(eventsRoot, taskId, ['REVIEW_GATE_PASSED', 'REVIEW_GATE_PASSED_WITH_OVERRIDE']),
        compilePass: readLatestTaskEventSequence(eventsRoot, taskId, ['COMPILE_GATE_PASSED']),
        // A failed finalization after validation PASS keeps the review cycle current; the
        // exact completion-gate retry revalidates it.
        completionFailure: readLatestTaskEventSequence(eventsRoot, taskId, ['COMPLETION_GATE_FAILED'],
            isValidatedCompletionFinalizationFailure)
    };
}

function readLatestTaskEventSequence(
    eventsRoot: string,
    taskId: string,
    eventTypes: readonly string[],
    ignoreEvent?: (event: Readonly<Record<string, unknown>>) => boolean
): number | null {
    const expectedTypes = new Set(eventTypes.map((eventType) => String(eventType || '').trim().toUpperCase()));
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const indexed = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const orderedEvents = indexed ? selectVerifiedEvents(indexed, [...expectedTypes], { normalized: true, ordered: true })
        : readImmutableOrderedTaskEvents(timelinePath).events;
    for (let index = orderedEvents.length - 1; index >= 0; index -= 1) {
        countNextStepWork('visit:next-step:event:784');
        const event = orderedEvents[index];
        const eventType = String(event.event_type || '').trim().toUpperCase();
        if (!expectedTypes.has(eventType)) continue;
        if (ignoreEvent?.(event)) return null;
        const sequence = Number(event.sequence);
        return Number.isInteger(sequence) ? sequence : indexed
            ? indexed.ordered === indexed.events ? verifiedEventPosition(event)! : indexed.ordered.indexOf(event)
            : index;
    }
    return null;
}
