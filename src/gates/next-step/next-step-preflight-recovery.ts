import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readInvocationVerifiedEventIndex, readTaskTimelineRouteQuery } from '../../gate-runtime/timeline/task-events-integrity';
import { routeLatestNormalizedSequence } from '../../gate-runtime/timeline/task-route-query';
import { readVerifiedRecoverySequence } from '../../gate-runtime/timeline/task-verified-event-index';
import { collectOrderedTimelineEvents } from '../completion/completion-evidence';
import { isTaskEntryRulePackLoadedEvent } from '../preflight/pre-preflight-cycle-anchor';
import {
    getPostPreflightRulePackRebindDecision,
    getPostPreflightSequenceEvidence,
    getRulePackEvidence,
    getRulePackEvidenceViolations,
    type PostPreflightRulePackRebindDecision
} from '../rule-pack/rule-pack';
import { resolvePathInsideRepo } from '../shared/helpers';
import {
    COHERENT_CYCLE_BOUNDARY_EVENTS,
    isOriginalEntryImplementationRefresh,
    readOrderedRouteEvents
} from './next-step-recovery-timeline';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

export { readCoherentCycleReadiness } from './next-step-coherent-cycle-readiness';
export type { CoherentCycleReadiness } from './next-step-coherent-cycle-restart';
export type { FailedGateRecovery } from './next-step-failed-classification';
export {
    isProtectedPreflightFailureResolved,
    isResolvedRetryExhausted,
    readFailedGateRecovery
} from './next-step-failed-gate-recovery';
export {
    resolveCurrentProtectedScopeRestartRoute,
    type CurrentProtectedScopeRestartRouteOptions
} from './next-step-protected-scope-restart-route';

export interface RulePackReadiness {
    ready: boolean;
    reason: string;
    rebind: PostPreflightRulePackRebindDecision | null;
}

export function readPostPreflightRulePackReadiness(
    repoRoot: string,
    taskId: string,
    preflightPath: string,
    rulePackPath: string,
    taskModePath: string
): RulePackReadiness {
    const evidence = getRulePackEvidence(repoRoot, taskId, 'POST_PREFLIGHT', {
        preflightPath,
        artifactPath: rulePackPath,
        taskModePath
    });
    const sequenceEvidence = getPostPreflightSequenceEvidence(repoRoot, taskId, preflightPath, {
        artifactPath: rulePackPath,
        taskModePath
    });
    const violations = [
        ...getRulePackEvidenceViolations(evidence),
        ...sequenceEvidence.violations
    ];
    if (violations.length === 0 && evidence.binding_equivalent_to_current_preflight && sequenceEvidence.binding_equivalent_to_current_preflight) {
        return {
            ready: true,
            reason: 'POST_PREFLIGHT rule-pack evidence is current for the latest preflight.',
            rebind: null
        };
    }
    if (violations.length === 0) {
        violations.push('POST_PREFLIGHT rule-pack evidence is not bound to the latest preflight.');
    }
    return {
        ready: false,
        reason: violations.join(' '),
        rebind: getPostPreflightRulePackRebindDecision(repoRoot, taskId, preflightPath, {
            artifactPath: rulePackPath,
            taskModePath
        })
    };
}

export function readPendingPreflightRefresh(eventsRoot: string, taskId: string): {
    nextGate: 'load-rule-pack' | 'handshake-diagnostics' | 'shell-smoke-preflight' | 'classify-change' | 'restart-coherent-cycle';
    reason: string;
    /** The latest coherent-cycle boundary; REVIEW_PHASE_STARTED means reviews of this cycle are under way. */
    boundaryEventType?: string;
} | null {
    const errors: string[] = [];
    const events = readOrderedRouteEvents(path.join(eventsRoot, `${taskId}.jsonl`), errors);
    if (errors.length > 0 || events.length === 0) return null;
    const boundary = findLatestTimelineEvent(events, entry => COHERENT_CYCLE_BOUNDARY_EVENTS.has(entry.event_type));
    if (!boundary) return null;
    if (!isOriginalEntryImplementationRefresh(events, events[events.length - 1].sequence + 1, true)) {
        return {
            boundaryEventType: boundary.event_type,
            nextGate: 'restart-coherent-cycle',
            reason: 'The pending workspace refresh follows a review, completion or re-entry boundary. Rebuild its diagnostic prefix and durable restart evidence together before reclassification.'
        };
    }
    const taskEntryRules = findLatestTimelineEvent(events, isTaskEntryRulePackLoadedEvent);
    if (!taskEntryRules || taskEntryRules.sequence <= boundary.sequence) {
        return {
            nextGate: 'load-rule-pack',
            reason: 'Refresh TASK_ENTRY rules after IMPLEMENTATION_STARTED so the new diagnostic prefix can supersede the previous shell-smoke evidence without resetting task mode.'
        };
    }
    const handshake = findLatestTimelineEvent(events, entry =>
        entry.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED' && entry.sequence > boundary.sequence);
    if (!handshake || handshake.outcome !== 'PASS') {
        return {
            nextGate: 'handshake-diagnostics',
            reason: 'Refresh handshake after IMPLEMENTATION_STARTED before classifying the changed workspace in the original task entry.'
        };
    }
    const shellSmoke = findLatestTimelineEvent(events, entry =>
        entry.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED' && entry.sequence > handshake.sequence);
    if (!shellSmoke || shellSmoke.outcome !== 'PASS') {
        return {
            nextGate: 'shell-smoke-preflight',
            reason: 'Refresh shell smoke after the current implementation handshake before reclassifying workspace scope.'
        };
    }
    return {
        nextGate: 'classify-change',
        reason: 'Current implementation handshake and shell smoke cover the pending preflight refresh; retain the original task entry.'
    };
}

export function resolveActiveTaskModeArtifactPath(
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string,
    taskId: string
): string {
    const defaultTaskModePath = path.join(reviewsRoot, `${taskId}-task-mode.json`);
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const timelineErrors: string[] = [];
    const events = readOrderedRouteEvents(timelinePath, timelineErrors);
    if (timelineErrors.length > 0 || events.length === 0) {
        return defaultTaskModePath;
    }

    const latestTaskMode = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'TASK_MODE_ENTERED'
    );
    const rawArtifactPath = latestTaskMode?.details?.artifact_path ?? latestTaskMode?.details?.artifactPath;
    const artifactPath = typeof rawArtifactPath === 'string' ? rawArtifactPath.trim() : '';
    if (!artifactPath) {
        return defaultTaskModePath;
    }
    return resolvePathInsideRepo(artifactPath, repoRoot, { allowMissing: true }) || defaultTaskModePath;
}

function getLatestTimelineSequence(eventsRoot: string, taskId: string, eventType: string): number | null {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    // The fused verified-pass fact answers compatible native streams; the bounded route query covers the rest.
    const index = readInvocationVerifiedEventIndex(timelinePath, taskId);
    const captured = index ? readVerifiedRecoverySequence(index, eventType) : null;
    if (captured) return captured.sequence;
    const query = readTaskTimelineRouteQuery(timelinePath, taskId);
    if (query) return routeLatestNormalizedSequence(query, eventType);
    const errors: string[] = [];
    const events = readOrderedRouteEvents(timelinePath, errors);
    let latestSequence: number | null = null;
    for (const event of events) {
        countNextStepWork('visit:next-step-preflight-recovery:event:1163');
        if (event.event_type !== eventType) {
            continue;
        }
        const sequence = event.integrity?.task_sequence ?? event.sequence;
        if (!Number.isFinite(sequence)) {
            continue;
        }
        latestSequence = latestSequence == null ? sequence : Math.max(latestSequence, sequence);
    }
    return latestSequence;
}

export function isLatestCompletionCurrent(eventsRoot: string, taskId: string): boolean {
    const latestCompletionSequence = getLatestTimelineSequence(eventsRoot, taskId, 'COMPLETION_GATE_PASSED');
    if (latestCompletionSequence == null) {
        return false;
    }
    const latestTaskModeSequence = getLatestTimelineSequence(eventsRoot, taskId, 'TASK_MODE_ENTERED');
    return latestTaskModeSequence == null || latestCompletionSequence >= latestTaskModeSequence;
}

/**
 * The completion gate validated the task and recorded DONE, but stopped before its own pass. Nothing was recorded
 * since, so the same command finishes the closeout. A row marked DONE by hand has no such event.
 */
export function isCompletionFinalizationInterrupted(eventsRoot: string, taskId: string): boolean {
    const errors: string[] = [];
    const last = collectOrderedTimelineEvents(path.join(eventsRoot, `${taskId}.jsonl`), errors).at(-1);
    return errors.length === 0 && last?.event_type === 'STATUS_CHANGED' && isPlainRecord(last.details)
        && last.details.new_status === 'DONE' && last.details.previous_status !== 'DECOMPOSED';
}
