import * as path from 'node:path';

import { countNextStepWork } from '../../core/next-step-measurement';
import type { CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import { getReviewExecutionDependencies, type EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/timeline/task-events-helpers';
import { readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { routeHasBoundedEvents, routePreparedAfter, type TaskRouteQuery } from '../../gate-runtime/timeline/task-route-query';
import { normalizePath } from '../shared/helpers';
import { toRepoDisplayPath } from './next-step-command-formatters';
import type { ReviewArtifactState } from './next-step-review-artifact-types';
import {
    getIndexedLatestReviewEventSequence,
    getLatestReviewContextReuseAcceptedSequence,
    readReviewTimelineEvents,
    type ReviewTimelineEvents
} from './next-step-review-event-sequences';
import { reviewStateHasSatisfiedEvidence, timelineHasReviewReuseRecordedAfterCompile } from './next-step-review-state-evidence';
import {
    fileExists,
    getLatestTaskSequenceForEventTypes,
    isPlainRecord,
    withNextStepReviewEvidenceSnapshot
} from './next-step-review-timeline-evidence';
export { findReviewGateStaleUpstreamRecovery } from './next-step-review-gate-failure-recovery';
export {
    getHiddenReviewTimingTrustRemediation,
    isReviewResultRecordingInterrupted,
    readCompleteReviewTimelineEvidence,
    reviewStateHasCurrentRecordedEvidence
} from './next-step-review-state-evidence';
export { reviewStateHasSatisfiedEvidence, timelineHasReviewReuseRecordedAfterCompile };

export function buildReviewGateChainStatusSummary(options: {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    edgeId: string;
    reason: string;
}): string {
    const timelinePath = path.join(options.eventsRoot, `${options.taskId}.jsonl`);
    const evidence = toRepoDisplayPath(options.repoRoot, timelinePath).trim();
    return (
        `GateChain ${options.edgeId} pass: ${options.reason}. Evidence: ${evidence}. ` +
        'LaneScope=review_type; independent review lanes remain eligible when their own prerequisites are current.'
    );
}

export function timelineHasReviewContextPreparedAfterCompile(
    eventsRoot: string,
    taskId: string,
    reviewType: string,
    contextPath: string
): boolean {
    return withNextStepReviewEvidenceSnapshot(eventsRoot, taskId, () => {
        const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
        if (!fileExists(timelinePath)) {
            return false;
        }
        const latestCompileSequence = getLatestTaskSequenceForEventTypes(eventsRoot, taskId, ['COMPILE_GATE_PASSED']);
        if (latestCompileSequence == null) {
            return false;
        }
        const route = readTaskTimelineRouteQuery(timelinePath, taskId);
        if (route) return routePreparedAfter(route, reviewType, contextPath, latestCompileSequence);
        const expectedContextPath = normalizePath(contextPath).toLowerCase();
        for (const timelineEntry of readTaskTimelineJsonlEntries(timelinePath)) {
            countNextStepWork('visit:next-step-review-evidence:187');
            const event = timelineEntry.record;
            if (!event) {
                return false;
            }
            try {
                if (String(event.event_type || '').trim() !== 'REVIEW_PHASE_STARTED') {
                    continue;
                }
                const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
                const taskSequence = typeof integrity?.task_sequence === 'number'
                    ? integrity.task_sequence
                    : Number(integrity?.task_sequence);
                if (!Number.isInteger(taskSequence) || taskSequence <= latestCompileSequence) {
                    continue;
                }
                const details = isPlainRecord(event.details) ? event.details : {};
                const eventReviewType = String(details.review_type || details.reviewType || '').trim();
                const outputPath = normalizePath(details.output_path || details.outputPath || '').toLowerCase();
                if (eventReviewType === reviewType && outputPath === expectedContextPath) {
                    return true;
                }
            } catch {
                // Ignore malformed lines; timeline integrity is reported by task-audit-summary.
            }
        }
        return false;
    });
}

export function findStrictSequentialUpstreamNeedingCurrentCycleReuse(params: {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    targetReviewType: string;
    requiredReviews: Record<string, boolean>;
    policyMode: EffectiveReviewExecutionPolicyMode;
    reviewStates: readonly ReviewArtifactState[];
    latestCompileSequence?: number | null;
}): { upstreamState: ReviewArtifactState; upstreamReviewType: string; latestCompileSequence: number } | null {
    return withNextStepReviewEvidenceSnapshot(params.eventsRoot, params.taskId, () => {
    if (params.policyMode !== 'strict_sequential') {
        return null;
    }
    const latestCompileSequence = params.latestCompileSequence ?? getLatestTaskSequenceForEventTypes(
        params.eventsRoot,
        params.taskId,
        ['COMPILE_GATE_PASSED']
    );
    if (latestCompileSequence == null) {
        return null;
    }
    const timelineEvents = readReviewTimelineEvents(params.eventsRoot, params.taskId);
    const stateByReviewType = new Map(params.reviewStates.map((state) => (countNextStepWork('visit:next-step-review-evidence:400'), [state.reviewType, state])));
    const upstreamReviewTypes = getReviewExecutionDependencies(
        params.targetReviewType,
        params.requiredReviews,
        params.policyMode
    );
    for (const upstreamReviewType of upstreamReviewTypes) {
        countNextStepWork('visit:next-step-review-evidence:406');
        const upstreamState = stateByReviewType.get(upstreamReviewType);
        if (
            upstreamState
            && upstreamNeedsCurrentCycleReuse(params, upstreamState, timelineEvents, latestCompileSequence)
        ) {
            return { upstreamState, upstreamReviewType, latestCompileSequence };
        }
    }
    return null;
    });
}

/** A finished upstream review that still covers the current scope but that this cycle has neither recorded nor reused. */
function upstreamNeedsCurrentCycleReuse(
    { repoRoot, eventsRoot, taskId, targetReviewType }: {
        repoRoot: string; eventsRoot: string; taskId: string; targetReviewType: string;
    },
    upstreamState: ReviewArtifactState,
    timelineEvents: ReviewTimelineEvents,
    latestCompileSequence: number
): boolean {
    if (!upstreamState.ready || !upstreamState.domainScopeCurrent || upstreamState.failed) {
        return false;
    }
    const reused = upstreamState.reusedExistingReview;
    if (reused && timelineHasReviewReuseRecordedAfterCompile(eventsRoot, taskId, upstreamState)) {
        return false;
    }
    const satisfied = reviewStateHasSatisfiedEvidence(repoRoot, eventsRoot, taskId, upstreamState);
    if (targetReviewType === 'test' && satisfied) {
        return false;
    }
    const recordedSequence = getIndexedLatestReviewEventSequence(timelineEvents, 'REVIEW_RECORDED', upstreamState.reviewType);
    const recordedThisCycle = recordedSequence != null && recordedSequence > latestCompileSequence;
    return reused || (!recordedThisCycle && !upstreamState.contextCurrent && satisfied);
}

export function findReviewGateStaleContextPrecheckRecovery(params: {
    repoRoot: string;
    eventsRoot: string;
    taskId: string;
    requiredReviewTypes: string[];
    reviewStates: readonly ReviewArtifactState[];
}): { state: ReviewArtifactState; reviewType: string } | null {
    return withNextStepReviewEvidenceSnapshot(params.eventsRoot, params.taskId, () => {
    const stateByReviewType = new Map(params.reviewStates.map((state) => (countNextStepWork('visit:next-step-review-evidence:552'), [state.reviewType, state])));
    for (const reviewType of params.requiredReviewTypes) {
        countNextStepWork('visit:next-step-review-evidence:553');
        const state = stateByReviewType.get(reviewType);
        if (
            !state?.ready
            || !state.contextExists
            || !state.domainScopeCurrent
            || state.failed
        ) {
            continue;
        }
        if (reviewStateHasSatisfiedEvidence(params.repoRoot, params.eventsRoot, params.taskId, state)) {
            continue;
        }
        return { state, reviewType };
    }
    return null;
    });
}

export function findDownstreamReviewNeedingDependencyRebind(params: {
    eventsRoot: string;
    taskId: string;
    requiredReviewTypes: string[];
    requiredReviews: Record<string, boolean>;
    policyMode: EffectiveReviewExecutionPolicyMode;
    reviewStates: readonly ReviewArtifactState[];
    dependencyGraph?: CompiledReviewDependencyGraph | null;
}): { downstreamState: ReviewArtifactState; upstreamReviewType: string } | null {
    return withNextStepReviewEvidenceSnapshot(params.eventsRoot, params.taskId, () => {
    const timelineEvents = readReviewTimelineEvents(params.eventsRoot, params.taskId);
    if (Array.isArray(timelineEvents) ? timelineEvents.length === 0 : !routeHasBoundedEvents(timelineEvents as TaskRouteQuery)) {
        return null;
    }
    const stateByReviewType = new Map(params.reviewStates.map((state) => (countNextStepWork('visit:next-step-review-evidence:585'), [state.reviewType, state])));
    for (const reviewType of params.requiredReviewTypes) {
        countNextStepWork('visit:next-step-review-evidence:586');
        const downstreamState = stateByReviewType.get(reviewType);
        if (!downstreamState?.ready || !downstreamState.contextExists) {
            continue;
        }
        const downstreamRebindSequence = getLatestDownstreamReviewRebindSequence(timelineEvents, downstreamState);
        if (downstreamRebindSequence == null) {
            continue;
        }
        const upstreamReviewTypes = getReviewExecutionDependencies(
            reviewType,
            params.requiredReviews,
            params.policyMode,
            params.dependencyGraph
        );
        for (const upstreamReviewType of upstreamReviewTypes) {
            countNextStepWork('visit:next-step-review-evidence:600');
            const upstreamRecordedSequence = getIndexedLatestReviewEventSequence(timelineEvents, 'REVIEW_RECORDED', upstreamReviewType);
            if (upstreamRecordedSequence != null && upstreamRecordedSequence > downstreamRebindSequence) {
                return { downstreamState, upstreamReviewType };
            }
        }
    }
    return null;
    });
}

function getLatestDownstreamReviewRebindSequence(
    timelineEvents: ReviewTimelineEvents,
    state: ReviewArtifactState
): number | null {
    const reviewPhaseSequence = getIndexedLatestReviewEventSequence(timelineEvents, 'REVIEW_PHASE_STARTED', state.reviewType);
    const reuseAcceptedSequence = getLatestReviewContextReuseAcceptedSequence(timelineEvents, state);
    if (reviewPhaseSequence == null) {
        return reuseAcceptedSequence;
    }
    if (reuseAcceptedSequence == null) {
        return reviewPhaseSequence;
    }
    return Math.max(reviewPhaseSequence, reuseAcceptedSequence);
}
