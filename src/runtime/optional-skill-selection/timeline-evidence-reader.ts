import * as path from 'node:path';
import {
    taskTimelineAwareFileExists
} from '../../gate-runtime/task-events';
import { readImmutableTaskTimelineBoundedJsonlTail } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import { BASELINE_SKILL_DIRECTORIES, isRetiredBaselineSkillDirectory } from '../skill-manifest';

import {
    type OptionalSkillSelectionTimelineEvidence,
    type OptionalSkillSelectionActivationEvidence,
    type OptionalSkillSelectionReferenceLoadEvidence,
    resolvePortableRepoPath,
    selectLatestTimestamp
} from './types';

interface TimelinePoint {
    timestampUtc: string | null;
    taskSequence: number | null;
}

interface LatestTimelinePoints {
    taskModeEntered: TimelinePoint;
    cycleBoundary: TimelinePoint;
    implementationStarted: TimelinePoint;
    coherentCycleRestarted: TimelinePoint;
}

type OptionalSkillEvents = Required<Pick<
    OptionalSkillSelectionTimelineEvidence,
    'optionalSkillActivations' | 'optionalSkillDeclines' | 'optionalSkillReferenceLoads'
>>;

export const OPTIONAL_SKILL_TIMELINE_READ_LIMITS = Object.freeze({
    maxBytes: 1024 * 1024,
    maxLines: 4096,
    maxEvents: 2048,
    maxParseAttempts: 4096
});

function readTaskEventSequence(event: Record<string, unknown>): number | null {
    const integrity = event.integrity;
    if (!integrity || typeof integrity !== 'object' || Array.isArray(integrity)) {
        return null;
    }
    const value = Number((integrity as Record<string, unknown>).task_sequence);
    return Number.isFinite(value) ? value : null;
}

function selectLatestTimelinePoint(current: TimelinePoint, next: TimelinePoint): TimelinePoint {
    if (next.taskSequence !== null && current.taskSequence !== null) {
        return next.taskSequence >= current.taskSequence ? next : current;
    }
    if (next.taskSequence !== null && current.taskSequence === null) {
        return next;
    }
    if (next.taskSequence === null && current.taskSequence !== null) {
        return current;
    }
    return selectLatestTimestamp(current.timestampUtc, next.timestampUtc) === next.timestampUtc
        ? next
        : current;
}

export function normalizeSha256Fingerprint(value: unknown): string | null {
    const fingerprint = String(value || '').trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(fingerprint) ? fingerprint : null;
}

function recordLatestTimelinePoint(latest: LatestTimelinePoints, eventType: string, point: TimelinePoint): void {
    if (eventType === 'TASK_MODE_ENTERED') {
        latest.taskModeEntered = selectLatestTimelinePoint(latest.taskModeEntered, point);
    }
    if (eventType === 'TASK_MODE_ENTERED' || eventType === 'PREFLIGHT_STARTED' || eventType === 'PREFLIGHT_CLASSIFIED') {
        latest.cycleBoundary = selectLatestTimelinePoint(latest.cycleBoundary, point);
    }
    if (eventType === 'IMPLEMENTATION_STARTED') {
        latest.implementationStarted = selectLatestTimelinePoint(latest.implementationStarted, point);
    }
    if (eventType === 'COHERENT_CYCLE_RESTARTED') {
        latest.coherentCycleRestarted = selectLatestTimelinePoint(latest.coherentCycleRestarted, point);
    }
}

function describeLatestTimelinePoints(latest: LatestTimelinePoints) {
    return {
        latestTaskModeEnteredTimestampUtc: latest.taskModeEntered.timestampUtc,
        latestTaskModeEnteredTaskSequence: latest.taskModeEntered.taskSequence,
        latestCycleBoundaryTimestampUtc: latest.cycleBoundary.timestampUtc,
        latestCycleBoundaryTaskSequence: latest.cycleBoundary.taskSequence,
        latestImplementationStartedTimestampUtc: latest.implementationStarted.timestampUtc,
        latestImplementationStartedTaskSequence: latest.implementationStarted.taskSequence,
        latestCoherentCycleRestartedTimestampUtc: latest.coherentCycleRestarted.timestampUtc,
        latestCoherentCycleRestartedTaskSequence: latest.coherentCycleRestarted.taskSequence
    };
}

/** A coherent restart carries earlier decisions forward only under a valid selection fingerprint. */
function readReboundDecisions(
    skillIds: unknown,
    selectionFingerprint: unknown,
    point: TimelinePoint
): OptionalSkillSelectionActivationEvidence[] {
    const selectionFingerprintSha256 = normalizeSha256Fingerprint(selectionFingerprint);
    if (!selectionFingerprintSha256 || !Array.isArray(skillIds)) {
        return [];
    }
    return skillIds
        .map((skillId) => String(skillId || '').trim())
        .filter(Boolean)
        .map((skillId) => ({
            skillId,
            triggerReason: 'coherent_cycle_restart_rebind',
            timestampUtc: point.timestampUtc,
            eventSequence: point.taskSequence,
            selectionFingerprintSha256
        }));
}

function readOptionalSkillDecision(
    details: Record<string, unknown>,
    point: TimelinePoint
): OptionalSkillSelectionActivationEvidence | null {
    const triggerReason = String(details.trigger_reason || '').trim();
    if (triggerReason !== 'optional_skill_selection') {
        return null;
    }
    return {
        skillId: String(details.skill_id || '').trim() || null,
        triggerReason,
        timestampUtc: point.timestampUtc,
        eventSequence: point.taskSequence,
        selectionFingerprintSha256: String(details.optional_skill_selection_fingerprint_sha256 || '').trim() || null
    };
}

/** Returns null for review skills, baseline skills and paths outside the live skills directory. */
function readOptionalSkillReferenceLoad(
    bundleRoot: string,
    details: Record<string, unknown>,
    point: TimelinePoint
): OptionalSkillSelectionReferenceLoadEvidence | null {
    const triggerReason = String(details.trigger_reason || '').trim();
    const referencePath = String(details.reference_path || '').trim();
    if (triggerReason === 'review_skill' || !referencePath) {
        return null;
    }
    const resolvedReferencePath = resolvePortableRepoPath(bundleRoot, referencePath);
    const relativeReferencePath = path.relative(path.join(bundleRoot, 'live', 'skills'), resolvedReferencePath).replace(/\\/g, '/');
    if (!relativeReferencePath || relativeReferencePath === '..' || relativeReferencePath.startsWith('../') || path.isAbsolute(relativeReferencePath)) {
        return null;
    }
    const skillDirectory = relativeReferencePath.split('/').filter(Boolean)[0] || '';
    if (BASELINE_SKILL_DIRECTORIES.includes(skillDirectory) || isRetiredBaselineSkillDirectory(skillDirectory)) {
        return null;
    }
    return {
        skillId: String(details.skill_id || '').trim() || null,
        referencePath,
        resolvedReferencePath,
        triggerReason: triggerReason || null,
        timestampUtc: point.timestampUtc,
        eventSequence: point.taskSequence
    };
}

function recordOptionalSkillEvent(
    events: OptionalSkillEvents,
    bundleRoot: string,
    eventType: string,
    details: Record<string, unknown>,
    point: TimelinePoint
): void {
    if (eventType === 'COHERENT_CYCLE_RESTARTED') {
        for (const activation of readReboundDecisions(
            details.optional_skill_activation_rebound_skill_ids,
            details.optional_skill_activation_rebind_fingerprint_sha256,
            point
        )) {
            events.optionalSkillActivations.push(activation);
        }
        for (const decline of readReboundDecisions(
            details.optional_skill_decline_rebound_skill_ids,
            details.optional_skill_decline_rebind_fingerprint_sha256,
            point
        )) {
            events.optionalSkillDeclines.push({ ...decline, reason: null });
        }
    } else if (eventType === 'SKILL_SELECTED') {
        const activation = readOptionalSkillDecision(details, point);
        if (activation) {
            events.optionalSkillActivations.push(activation);
        }
    } else if (eventType === 'SKILL_DECLINED') {
        const decline = readOptionalSkillDecision(details, point);
        if (decline) {
            events.optionalSkillDeclines.push({ ...decline, reason: String(details.reason || '').trim() || null });
        }
    } else if (eventType === 'SKILL_REFERENCE_LOADED') {
        const referenceLoad = readOptionalSkillReferenceLoad(bundleRoot, details, point);
        if (referenceLoad) {
            events.optionalSkillReferenceLoads.push(referenceLoad);
        }
    }
}

export function readOptionalSkillSelectionTimelineEvidence(
    bundleRoot: string,
    taskId: string,
    taskEventsPath?: string | null
): OptionalSkillSelectionTimelineEvidence {
    const resolvedTaskEventsPath = taskEventsPath
        ? path.resolve(taskEventsPath)
        : path.join(bundleRoot, 'runtime', 'task-events', `${taskId}.jsonl`);
    const eventTypes = new Set<string>();
    const events: OptionalSkillEvents = {
        optionalSkillActivations: [],
        optionalSkillDeclines: [],
        optionalSkillReferenceLoads: []
    };
    const latest: LatestTimelinePoints = {
        taskModeEntered: { timestampUtc: null, taskSequence: null },
        cycleBoundary: { timestampUtc: null, taskSequence: null },
        implementationStarted: { timestampUtc: null, taskSequence: null },
        coherentCycleRestarted: { timestampUtc: null, taskSequence: null }
    };

    if (!taskTimelineAwareFileExists(resolvedTaskEventsPath)) {
        return {
            timelinePath: resolvedTaskEventsPath,
            exists: false,
            invalidJson: false,
            eventTypes,
            ...describeLatestTimelinePoints(latest),
            ...events
        };
    }

    const boundedRead = readImmutableTaskTimelineBoundedJsonlTail<Record<string, unknown>>(
        resolvedTaskEventsPath,
        OPTIONAL_SKILL_TIMELINE_READ_LIMITS
    );
    for (const parsedLine of boundedRead.records) {
        const eventTaskId = String(parsedLine.task_id || '').trim();
        if (eventTaskId && eventTaskId !== taskId) {
            continue;
        }
        const eventType = String(parsedLine.event_type || '').trim().toUpperCase();
        const point = {
            timestampUtc: String(parsedLine.timestamp_utc || '').trim() || null,
            taskSequence: readTaskEventSequence(parsedLine)
        };
        if (eventType) {
            eventTypes.add(eventType);
        }
        recordLatestTimelinePoint(latest, eventType, point);
        const details = parsedLine.details;
        if (details && typeof details === 'object' && !Array.isArray(details)) {
            recordOptionalSkillEvent(events, bundleRoot, eventType, details as Record<string, unknown>, point);
        }
    }

    return {
        timelinePath: resolvedTaskEventsPath,
        exists: true,
        invalidJson: boundedRead.invalidJson,
        boundedRead: {
            truncated: boundedRead.truncated,
            bytesRead: boundedRead.bytesRead,
            retainedLineCount: boundedRead.retainedLineCount,
            parsedEventCount: boundedRead.records.length,
            parseAttempts: boundedRead.parseAttempts,
            maxBytes: boundedRead.limits.maxBytes,
            maxLines: boundedRead.limits.maxLines,
            maxEvents: boundedRead.limits.maxEvents,
            maxParseAttempts: boundedRead.limits.maxParseAttempts
        },
        eventTypes,
        ...describeLatestTimelinePoints(latest),
        ...events
    };
}
