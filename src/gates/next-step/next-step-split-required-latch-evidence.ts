import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { countNextStepArrayCopy, countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { readTaskQueueStatusToken } from '../../core/task-queue/task-queue-status';
import { inspectTaskEventFile, isAuthenticatedTaskHistoryStatus } from '../../gate-runtime/task-events';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { fileSha256, normalizePath } from '../shared/helpers';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { readContainedBoundedBytes } from '../task-mode/strict-decomposition-plan';
import { readRouteOrderedWitnesses } from './next-step-route-query-readers';
import { SPLIT_REQUIRED_STATUS } from './next-step-task-queue';

/** Limits a latch read to the artifact bytes that one publication event names. */
export interface SplitLatchPublicationBinding {
    repoRoot: string;
    eventSha256: string;
    artifactSha256: string;
}

export interface SplitRequiredLatchEvidence {
    valid: boolean;
    reason: string;
    artifact_path: string;
    artifact_sha256: string | null;
    guard_kind: string | null;
}

export function resolveSplitRequiredArtifactPath(reviewsRoot: string, taskId: string): string {
    return path.join(reviewsRoot, `${taskId}-split-required.json`);
}

function fileExists(filePath: string): boolean {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
}

export function readSplitTimeline(eventsRoot: string, taskId: string, errors: string[]): TimelineEventEntry[] {
    return readRouteOrderedWitnesses(path.join(eventsRoot, `${taskId}.jsonl`), errors, 'split');
}

/** The status an artifact recorded; a missing or unknown status is null. */
export function readRecordedStatusToken(value: unknown): string | null {
    return readTaskQueueStatusToken(value == null ? null : String(value));
}

/** Recognizes event details that name exactly this latch artifact. */
export function matchLatchArtifact(
    latch: Pick<SplitRequiredLatchEvidence, 'artifact_path' | 'artifact_sha256' | 'guard_kind'>
): (details: Record<string, unknown>) => boolean {
    const artifactPath = normalizePath(latch.artifact_path);
    return (details) => String(details.guard_kind || '') === String(latch.guard_kind || '')
        && String(details.artifact_sha256 || '').toLowerCase() === latch.artifact_sha256
        && normalizePath(String(details.artifact_path || '')) === artifactPath;
}

/** The latest accepted event. Each reader keeps its own `site`, which names its work counters. */
export function findLatestSplitEvent(
    timeline: TimelineEventEntry[],
    site: number,
    matches: (event: TimelineEventEntry) => boolean
): TimelineEventEntry | undefined {
    const copyCounter = `visit:next-step-split-required-latch:copy:${site}`;
    const eventCounter = `visit:next-step-split-required-latch:event:${site}`;
    return countNextStepArrayCopy(copyCounter, countNextStepArrayCopy(copyCounter, [...timeline]).reverse()).find((event) => {
        countNextStepWork(eventCounter);
        return matches(event);
    });
}

export function readBoundPublishedLatch(artifactPath: string, publicationSource: SplitLatchPublicationBinding): Record<string, unknown> | null {
    const root = publicationSource.repoRoot;
    const input = readContainedBoundedBytes(root, path.relative(root, artifactPath), 1024 * 1024);
    if (input.status !== 'read' || createHash('sha256').update(input.bytes).digest('hex') !== publicationSource.artifactSha256) return null;
    try {
        const artifact: unknown = JSON.parse(input.bytes.toString('utf8'));
        return isPlainRecord(artifact) ? artifact : null;
    } catch {
        return null;
    }
}

interface LatchedStatusSync {
    outcome: string;
    previousStatus: string | null;
    nextStatus: string;
}

function readLatchedStatusSync(artifact: Record<string, unknown>): LatchedStatusSync {
    const statusSync = isPlainRecord(artifact.status_sync) ? artifact.status_sync : null;
    return {
        outcome: String(statusSync?.outcome || '').trim(),
        previousStatus: readRecordedStatusToken(statusSync?.previous_status),
        nextStatus: String(statusSync?.next_status || '')
    };
}

/** The first reason why the artifact alone does not show a completed latch of this task. */
function findLatchArtifactDefect(
    artifact: Record<string, unknown>,
    taskId: string,
    guardKind: string,
    statusSync: LatchedStatusSync
): string | null {
    const materializationPhase = String(artifact.materialization_phase || '').trim();
    if (artifact.task_id !== taskId) {
        return 'split-required latch artifact task_id does not match the requested task';
    }
    if (artifact.status !== SPLIT_REQUIRED_STATUS) {
        return 'split-required latch artifact status is not SPLIT_REQUIRED';
    }
    if (guardKind !== 'scope_budget' && guardKind !== 'review_cycle' && guardKind !== 'full_suite_repair') {
        return 'split-required latch artifact guard_kind is not recognized';
    }
    if (materializationPhase && materializationPhase !== 'complete') {
        return `split-required latch artifact is not complete (phase=${materializationPhase})`;
    }
    if (statusSync.nextStatus !== SPLIT_REQUIRED_STATUS) {
        return 'split-required latch artifact status_sync.next_status is not SPLIT_REQUIRED';
    }
    if (statusSync.outcome !== 'updated' && statusSync.outcome !== 'already_synced') {
        return `split-required latch artifact status sync is not successful (outcome=${statusSync.outcome || 'missing'})`;
    }
    if (
        statusSync.outcome === 'updated'
        && statusSync.previousStatus !== 'IN_PROGRESS'
        && statusSync.previousStatus !== 'IN_REVIEW'
    ) {
        return 'split-required latch artifact status_sync.previous_status is not an active task status';
    }
    return null;
}

function resolveLatchStatusChangeReason(artifact: Record<string, unknown>, guardKind: string): string {
    const guardDetails = isPlainRecord(artifact.guard_details) ? artifact.guard_details : null;
    return guardKind === 'review_cycle'
        && String(guardDetails?.event_source || '') === 'record-review-cycle-split-decision'
        ? 'manual_review_cycle_split_decision'
        : 'auto_split_guard_latched';
}

export function readSplitRequiredLatchEvidence(params: {
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    publicationSource?: SplitLatchPublicationBinding;
}): SplitRequiredLatchEvidence {
    const { eventsRoot, taskId, publicationSource } = params;
    const artifactPath = resolveSplitRequiredArtifactPath(params.reviewsRoot, taskId);
    const normalizedArtifactPath = normalizePath(artifactPath);
    const refuse = (reason: string, artifactSha256: string | null, guardKind: string | null): SplitRequiredLatchEvidence => ({
        valid: false,
        reason,
        artifact_path: normalizedArtifactPath,
        artifact_sha256: artifactSha256,
        guard_kind: guardKind
    });
    if (!fileExists(artifactPath)) {
        return refuse(`split-required latch artifact is missing at ${normalizedArtifactPath}`, null, null);
    }

    const artifact = publicationSource ? readBoundPublishedLatch(artifactPath, publicationSource) : safeReadJson(artifactPath);
    if (!isPlainRecord(artifact)) {
        return refuse(publicationSource ? 'split-required latch artifact does not match the contained, bounded publication evidence'
            : `split-required latch artifact is not a JSON object at ${normalizedArtifactPath}`,
        publicationSource ? null : fileSha256(artifactPath), null);
    }

    const artifactSha256 = publicationSource?.artifactSha256 ?? fileSha256(artifactPath);
    const guardKind = typeof artifact.guard_kind === 'string' ? artifact.guard_kind.trim() : '';
    const statusSync = readLatchedStatusSync(artifact);
    const artifactDefect = findLatchArtifactDefect(artifact, taskId, guardKind, statusSync);
    if (artifactDefect) {
        return refuse(artifactDefect, artifactSha256, guardKind || null);
    }

    const timelineErrors: string[] = [];
    const timeline = readSplitTimeline(eventsRoot, taskId, timelineErrors);
    const latch = { artifact_path: normalizedArtifactPath, artifact_sha256: artifactSha256, guard_kind: guardKind };
    const namesLatch = matchLatchArtifact(latch);
    const hasLatchEvent = timeline.some((event) => {
        countNextStepWork('visit:next-step-split-required-latch:event:511');
        const details = event.details || {};
        return event.event_type === 'SPLIT_REQUIRED_LATCHED'
            && String(details.status || '') === SPLIT_REQUIRED_STATUS
            && namesLatch(details);
    });
    if (!hasLatchEvent) {
        return refuse(timelineErrors.length > 0
            ? `split-required latch event is missing or unreadable (${timelineErrors.join('; ')})`
            : 'split-required latch event is missing for the artifact', artifactSha256, guardKind);
    }
    const statusChangeReason = resolveLatchStatusChangeReason(artifact, guardKind);
    const matchesStatus = (details: Record<string, unknown>) => String(details.previous_status || '') === statusSync.previousStatus
        && String(details.new_status || '') === SPLIT_REQUIRED_STATUS
        && String(details.reason || '') === statusChangeReason
        && namesLatch(details);
    const hasStatusEvent = statusSync.outcome !== 'updated' || (
        publicationSource
            ? hasAuthenticatedLatchStatusChange(eventsRoot, taskId, publicationSource.eventSha256, matchesStatus)
            : timeline.some((event) => {
                countNextStepWork('visit:next-step-split-required-latch:event:530');
                return event.event_type === 'STATUS_CHANGED' && matchesStatus(event.details || {});
            })
    );
    if (!hasStatusEvent) {
        return refuse(timelineErrors.length > 0
            ? `split-required status transition event is missing or unreadable (${timelineErrors.join('; ')})`
            : 'split-required status transition event is missing for the artifact', artifactSha256, guardKind);
    }

    return { valid: true, reason: 'split-required latch artifact and mandatory events are valid', ...latch };
}

function hasAuthenticatedLatchStatusChange(eventsRoot: string, taskId: string, latchEventSha256: string,
    matchesStatus: (details: Record<string, unknown>) => boolean): boolean {
    let sawLatch = false;
    let sawStatus = false;
    const inspection = inspectTaskEventFile(path.join(eventsRoot, `${taskId}.jsonl`), taskId, {
        onIntegrityEvent: event => {
            if (sawLatch && event.event_type === 'STATUS_CHANGED' && event.actor === 'orchestrator' && event.outcome === 'INFO'
                && isPlainRecord(event.details) && matchesStatus(event.details)) sawStatus = true;
            if (isPlainRecord(event.integrity) && event.integrity.event_sha256 === latchEventSha256) sawLatch = true;
        }
    });
    return sawStatus && isAuthenticatedTaskHistoryStatus(inspection.status) && inspection.violations.length === 0;
}
