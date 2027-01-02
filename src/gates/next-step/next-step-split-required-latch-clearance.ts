import * as path from 'node:path';

import { withInvocationReadObservation } from '../../core/invocation-read-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import { readInvocationVerifiedTaskEventTimeline } from '../../gate-runtime/timeline/task-events-integrity';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { fileSha256, normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import {
    findLatestSplitEvent,
    matchLatchArtifact,
    readBoundPublishedLatch,
    readSplitTimeline,
    type SplitLatchPublicationBinding,
    type SplitRequiredLatchEvidence
} from './next-step-split-required-latch-evidence';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

function findLatchedEvent(
    timeline: TimelineEventEntry[], site: number, latchEvidence: SplitRequiredLatchEvidence
): TimelineEventEntry | undefined {
    const namesLatch = matchLatchArtifact(latchEvidence);
    return findLatestSplitEvent(timeline, site, (event) => {
        const details = event.details || {};
        return event.event_type === 'SPLIT_REQUIRED_LATCHED'
            && String(details.status || '') === SPLIT_REQUIRED_STATUS
            && namesLatch(details);
    });
}

function isChildrenLinkedClearance(event: TimelineEventEntry, latchEvent: TimelineEventEntry): boolean {
    const details = event.details || {};
    return event.sequence > latchEvent.sequence
        && event.event_type === 'SPLIT_REQUIRED_CLEARED'
        && String(details.previous_status || '') === SPLIT_REQUIRED_STATUS
        && String(details.new_status || '') === 'DECOMPOSED'
        && String(details.reason || '') === 'child_tasks_linked';
}

function isParentCompletedFromChildren(event: TimelineEventEntry): boolean {
    const details = event.details || {};
    return event.event_type === 'DECOMPOSED_PARENT_COMPLETED'
        && String(details.previous_status || '') === 'DECOMPOSED'
        && String(details.new_status || '') === 'DONE'
        && String(details.reason || '') === 'explicit_children_done';
}

export function hasSplitRequiredClearedEvidence(params: {
    eventsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): boolean {
    if (!params.latchEvidence.valid || !params.latchEvidence.artifact_sha256) {
        return false;
    }

    const timeline = readSplitTimeline(params.eventsRoot, params.taskId, []);
    const latchEvent = findLatchedEvent(timeline, 573, params.latchEvidence);
    if (!latchEvent) {
        return false;
    }

    return timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:585');
        return isChildrenLinkedClearance(event, latchEvent);
    });
}

export function hasCompletedDecomposedParentAfterSplitRequiredClear(params: {
    eventsRoot: string;
    taskId: string;
    latchEvidence: SplitRequiredLatchEvidence;
}): boolean {
    if (!params.latchEvidence.valid || !params.latchEvidence.artifact_sha256) {
        return false;
    }

    const timeline = readSplitTimeline(params.eventsRoot, params.taskId, []);
    const latchEvent = findLatchedEvent(timeline, 794, params.latchEvidence);
    if (!latchEvent) {
        return false;
    }

    const clearEvent = timeline.find((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:806');
        return isChildrenLinkedClearance(event, latchEvent);
    });
    if (!clearEvent) {
        return false;
    }

    return timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:818');
        return event.sequence > clearEvent.sequence && isParentCompletedFromChildren(event);
    });
}

export function hasGateOwnedDecomposedParentCompletionEvidence(params: {
    eventsRoot: string;
    taskId: string;
}): boolean {
    const timeline = readSplitTimeline(params.eventsRoot, params.taskId, []);
    const completionEvent = findLatestSplitEvent(timeline, 834, isParentCompletedFromChildren);
    if (!completionEvent) {
        return false;
    }
    return timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:844');
        const details = event.details || {};
        return event.sequence < completionEvent.sequence
            && event.event_type === 'STATUS_CHANGED'
            && String(details.previous_status || '') === 'DECOMPOSED'
            && String(details.new_status || '') === 'DONE'
            && String(details.reason || '') === 'decomposed_explicit_children_done';
    });
}

/** A completed native WIP restore clears only its own timeout-repair latch. It does not
 * accept the parent: classify, compile, task test validation and reviews remain required. */
export function hasFullSuiteRepairRestoreClearedEvidence(params: {
    eventsRoot: string; taskId: string; latchEvidence: SplitRequiredLatchEvidence; publicationSource?: SplitLatchPublicationBinding;
}): boolean {
    const latch = params.latchEvidence;
    if (!latch.valid || latch.guard_kind !== 'full_suite_repair' || !latch.artifact_sha256) return false;
    return withInvocationReadObservation(() => {
        const publicationSource = params.publicationSource;
        const artifact = publicationSource ? readBoundPublishedLatch(latch.artifact_path, publicationSource) : safeReadJson(latch.artifact_path);
        if (!isPlainRecord(artifact) || (!publicationSource && fileSha256(latch.artifact_path) !== latch.artifact_sha256)) return false;
        const guard = isPlainRecord(artifact.guard_details) ? artifact.guard_details : null;
        const manifestPath = typeof guard?.wip_manifest_path === 'string' ? normalizePath(guard.wip_manifest_path) : '';
        const children = Array.isArray(guard?.repair_child_task_ids) ? guard.repair_child_task_ids : [];
        if (!manifestPath || children.length < 1 || children.some(id => typeof id !== 'string')
            || new Set(children).size !== children.length) return false;
        const sameChildren = (value: unknown): boolean => Array.isArray(value) && value.length === children.length
            && new Set(value).size === children.length && children.every(id => value.includes(id));
        // Never fall back to unauthenticated parsed JSON: legacy prefixes cannot authorize clearance.
        // The canonical verified capture also exists during effect execution. The optional indexed
        // projection may have been omitted by an earlier reader outside an invocation observation.
        const verified = readInvocationVerifiedTaskEventTimeline(path.join(params.eventsRoot, params.taskId + '.jsonl'), params.taskId);
        if (!verified || !isAuthenticatedTaskHistoryStatus(verified.result.status) || verified.result.violations.length > 0) return false;
        const timeline = verified.events.map(({ event, lineNumber }) => ({
            event_type: event.event_type, sequence: lineNumber, outcome: event.outcome, actor: event.actor,
            sha256: isPlainRecord(event.integrity) ? event.integrity.event_sha256 : null,
            details: isPlainRecord(event.details) ? event.details : null
        }));
        const latchPath = normalizePath(latch.artifact_path);
        const latched = [...timeline].reverse().find(event => event.event_type === 'SPLIT_REQUIRED_LATCHED'
            && (!publicationSource || event.sha256 === publicationSource.eventSha256)
            && event.details?.guard_kind === 'full_suite_repair' && event.details?.artifact_sha256 === latch.artifact_sha256
            && normalizePath(String(event.details?.artifact_path || '')) === latchPath);
        if (!latched) return false;
        const materialized = timeline.find(event => event.sequence > latched.sequence
            && event.event_type === 'FULL_SUITE_REPAIR_TASK_MATERIALIZED'
            && event.actor === 'orchestrator' && event.outcome === 'BLOCKED'
            && normalizePath(String(event.details?.split_required_artifact_path || '')) === latchPath
            && normalizePath(String(event.details?.wip_manifest_path || '')) === manifestPath
            && sameChildren(event.details?.child_task_ids));
        if (!materialized) return false;
        return timeline.some(event => {
            const details = event.details;
            const resumed = isPlainRecord(details?.parent_status_sync) ? details.parent_status_sync : null;
            return event.sequence > materialized.sequence && event.event_type === 'FULL_SUITE_REPAIR_WIP_RESTORED'
                && event.actor === 'orchestrator' && event.outcome === 'PASS'
                && normalizePath(String(details?.manifest_path || '')) === manifestPath
                && sameChildren(details?.child_task_ids) && resumed?.task_id === params.taskId
                && resumed.next_status === 'IN_PROGRESS' && ['updated', 'already_synced'].includes(String(resumed.outcome));
        });
    });
}
