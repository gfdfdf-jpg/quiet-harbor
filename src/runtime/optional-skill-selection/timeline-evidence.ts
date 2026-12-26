import {
    type OptionalSkillSelectionTimelineEvidence,
    type OptionalSkillSelectionActivationEvidence,
    type OptionalSkillSelectionDeclineEvidence,
    type OptionalSkillSelectionReferenceLoadEvidence,
    type OptionalSkillSelectionArtifact,
    OPTIONAL_SKILL_PATH_EVIDENCE_SOURCES,
    computeOptionalSkillSelectionFingerprint,
    toTimestampMs
} from './types';
import { normalizeSha256Fingerprint } from './timeline-evidence-reader';

export {
    OPTIONAL_SKILL_TIMELINE_READ_LIMITS,
    readOptionalSkillSelectionTimelineEvidence
} from './timeline-evidence-reader';

export interface OptionalSkillActivationPoint {
    timestampMs: number;
    eventSequence: number | null;
}

export function compareOptionalSkillEvidencePoints(
    left: OptionalSkillActivationPoint,
    right: OptionalSkillActivationPoint
): number {
    if (left.eventSequence !== null && right.eventSequence !== null) {
        return left.eventSequence - right.eventSequence;
    }
    if (left.eventSequence !== null) {
        return 1;
    }
    if (right.eventSequence !== null) {
        return -1;
    }
    return left.timestampMs - right.timestampMs;
}

function isCurrentCycleOptionalSkillDecision(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence,
    entry: {
        timestampUtc: string | null;
        selectionFingerprintSha256?: string | null;
        triggerReason?: string | null;
        eventSequence?: number | null;
    }
): boolean {
    const taskModeLowerBoundTimestampMs = toTimestampMs(
        timelineEvidence.latestTaskModeEnteredTimestampUtc
        || payload.timestamp_utc
    );
    const cycleLowerBoundTimestampMs = toTimestampMs(
        timelineEvidence.latestCycleBoundaryTimestampUtc
        || timelineEvidence.latestTaskModeEnteredTimestampUtc
        || payload.timestamp_utc
    );
    const eventTimestampMs = toTimestampMs(entry.timestampUtc);
    if (eventTimestampMs === null) {
        return false;
    }
    const coherentRestartBoundary = getLatestCoherentCycleRestartPoint(timelineEvidence);
    if (coherentRestartBoundary && didActivationOccurBeforeCycleBoundary({
        timestampMs: eventTimestampMs,
        eventSequence: entry.eventSequence ?? null
    }, coherentRestartBoundary)) {
        return false;
    }
    const entryFingerprint = normalizeSha256Fingerprint(entry.selectionFingerprintSha256);
    // Older signed decisions include the path evidence source in their fingerprint.
    const matchesSelection = !!entryFingerprint && (
        entryFingerprint === computeOptionalSkillSelectionFingerprint(payload)
        || OPTIONAL_SKILL_PATH_EVIDENCE_SOURCES.some(source =>
            entryFingerprint === computeOptionalSkillSelectionFingerprint(payload, source))
    );
    if (entry.triggerReason === 'coherent_cycle_restart_rebind') {
        return matchesSelection;
    }
    if (String(entry.selectionFingerprintSha256 || '').trim() && !matchesSelection) {
        return false;
    }
    if (taskModeLowerBoundTimestampMs !== null && eventTimestampMs < taskModeLowerBoundTimestampMs) {
        return matchesSelection;
    }
    if (cycleLowerBoundTimestampMs === null || eventTimestampMs >= cycleLowerBoundTimestampMs) {
        return true;
    }
    return matchesSelection;
}

export function getCurrentCycleOptionalSkillReferenceLoads(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillSelectionReferenceLoadEvidence[] {
    const lowerBound = selectLatestOptionalSkillPoint(
        getCurrentCycleBoundaryPoint(payload, timelineEvidence),
        getLatestCoherentCycleRestartPoint(timelineEvidence)
    );
    return timelineEvidence.optionalSkillReferenceLoads.filter((entry) => {
        if (!lowerBound) {
            return true;
        }
        const eventTimestampMs = toTimestampMs(entry.timestampUtc);
        if (eventTimestampMs === null) {
            return false;
        }
        return !didActivationOccurBeforeCycleBoundary({
            timestampMs: eventTimestampMs,
            eventSequence: entry.eventSequence ?? null
        }, lowerBound);
    });
}

export function getCurrentCycleOptionalSkillActivations(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillSelectionActivationEvidence[] {
    return timelineEvidence.optionalSkillActivations.filter((entry) => (
        isCurrentCycleOptionalSkillDecision(payload, timelineEvidence, entry)
    ));
}

export function getCurrentCycleOptionalSkillDeclines(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillSelectionDeclineEvidence[] {
    return (timelineEvidence.optionalSkillDeclines || []).filter((entry) => (
        isCurrentCycleOptionalSkillDecision(payload, timelineEvidence, entry)
    ));
}

export function buildCurrentCycleOptionalSkillActivationIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, number> {
    const activationPointIndex = buildCurrentCycleOptionalSkillActivationPointIndex(payload, timelineEvidence);
    const activationIndex = new Map<string, number>();
    for (const [skillId, activation] of activationPointIndex) {
        activationIndex.set(skillId, activation.timestampMs);
    }
    return activationIndex;
}

function buildCurrentCycleOptionalSkillActivationPointIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, OptionalSkillActivationPoint> {
    const activationIndex = new Map<string, OptionalSkillActivationPoint>();
    for (const activation of getCurrentCycleOptionalSkillActivations(payload, timelineEvidence)) {
        const skillId = String(activation.skillId || '').trim();
        const timestampMs = toTimestampMs(activation.timestampUtc);
        if (!skillId || timestampMs === null) {
            continue;
        }
        const activationPoint = {
            timestampMs,
            eventSequence: activation.eventSequence ?? null
        };
        const previous = activationIndex.get(skillId);
        if (!previous || compareOptionalSkillEvidencePoints(activationPoint, previous) > 0) {
            activationIndex.set(skillId, activationPoint);
        }
    }
    return activationIndex;
}

export function buildCurrentCycleOptionalSkillDeclineIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, number> {
    const declinePointIndex = new Map<string, OptionalSkillActivationPoint>();
    for (const decline of getCurrentCycleOptionalSkillDeclines(payload, timelineEvidence)) {
        const skillId = String(decline.skillId || '').trim();
        const timestampMs = toTimestampMs(decline.timestampUtc);
        if (!skillId || timestampMs === null) {
            continue;
        }
        const declinePoint = {
            timestampMs,
            eventSequence: decline.eventSequence ?? null
        };
        const previous = declinePointIndex.get(skillId);
        if (!previous || compareOptionalSkillEvidencePoints(declinePoint, previous) > 0) {
            declinePointIndex.set(skillId, declinePoint);
        }
    }
    const declineIndex = new Map<string, number>();
    for (const [skillId, decline] of declinePointIndex) {
        declineIndex.set(skillId, decline.timestampMs);
    }
    return declineIndex;
}

function getCurrentCycleBoundaryPoint(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillActivationPoint | null {
    const cycleBoundaryTimestampMs = toTimestampMs(
        timelineEvidence.latestCycleBoundaryTimestampUtc
        || timelineEvidence.latestTaskModeEnteredTimestampUtc
        || payload.timestamp_utc
    );
    if (cycleBoundaryTimestampMs === null) {
        return null;
    }
    return {
        timestampMs: cycleBoundaryTimestampMs,
        eventSequence: timelineEvidence.latestCycleBoundaryTaskSequence
            ?? timelineEvidence.latestTaskModeEnteredTaskSequence
            ?? null
    };
}

function getLatestCoherentCycleRestartPoint(
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillActivationPoint | null {
    const timestampMs = toTimestampMs(timelineEvidence.latestCoherentCycleRestartedTimestampUtc || null);
    if (timestampMs === null) {
        return null;
    }
    return {
        timestampMs,
        eventSequence: timelineEvidence.latestCoherentCycleRestartedTaskSequence ?? null
    };
}

function selectLatestOptionalSkillPoint(
    current: OptionalSkillActivationPoint | null,
    next: OptionalSkillActivationPoint | null
): OptionalSkillActivationPoint | null {
    if (!current) {
        return next;
    }
    if (!next) {
        return current;
    }
    return compareOptionalSkillEvidencePoints(next, current) >= 0 ? next : current;
}

function didActivationOccurBeforeCycleBoundary(
    activation: OptionalSkillActivationPoint,
    cycleBoundary: OptionalSkillActivationPoint
): boolean {
    return compareOptionalSkillEvidencePoints(activation, cycleBoundary) < 0;
}

export function getCurrentImplementationStartPoint(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillActivationPoint | null {
    const implementationTimestampMs = toTimestampMs(timelineEvidence.latestImplementationStartedTimestampUtc);
    if (implementationTimestampMs === null) {
        return null;
    }
    const implementationPoint = {
        timestampMs: implementationTimestampMs,
        eventSequence: timelineEvidence.latestImplementationStartedTaskSequence ?? null
    };
    const coherentRestart = getLatestCoherentCycleRestartPoint(timelineEvidence);
    if (
        coherentRestart
        && compareOptionalSkillEvidencePoints(implementationPoint, coherentRestart) < 0
    ) {
        return null;
    }
    const cycleBoundary = getCurrentCycleBoundaryPoint(payload, timelineEvidence);
    if (
        cycleBoundary
        && compareOptionalSkillEvidencePoints(implementationPoint, cycleBoundary) < 0
    ) {
        return null;
    }
    return implementationPoint;
}

export function didActivationOccurAfterImplementationStart(
    activation: OptionalSkillActivationPoint,
    implementationStart: OptionalSkillActivationPoint
): boolean {
    if (activation.eventSequence === null && implementationStart.eventSequence === null) {
        return activation.timestampMs > implementationStart.timestampMs;
    }
    return compareOptionalSkillEvidencePoints(activation, implementationStart) >= 0;
}

export function buildFreshCurrentCycleOptionalSkillActivationPointIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, OptionalSkillActivationPoint> {
    const activationIndex = new Map<string, OptionalSkillActivationPoint>();
    const cycleBoundary = getCurrentCycleBoundaryPoint(payload, timelineEvidence);
    for (const activation of getCurrentCycleOptionalSkillActivations(payload, timelineEvidence)) {
        const skillId = String(activation.skillId || '').trim();
        const timestampMs = toTimestampMs(activation.timestampUtc);
        if (!skillId || timestampMs === null) {
            continue;
        }
        const eventSequence = activation.eventSequence ?? null;
        const activationPoint = { timestampMs, eventSequence };
        if (cycleBoundary && didActivationOccurBeforeCycleBoundary(activationPoint, cycleBoundary)) {
            continue;
        }
        const previous = activationIndex.get(skillId);
        if (!previous) {
            activationIndex.set(skillId, activationPoint);
            continue;
        }
        if (compareOptionalSkillEvidencePoints(activationPoint, previous) > 0) {
            activationIndex.set(skillId, activationPoint);
        }
    }
    return activationIndex;
}

export function buildFreshCurrentCycleOptionalSkillDeclinePointIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, OptionalSkillActivationPoint> {
    const declineIndex = new Map<string, OptionalSkillActivationPoint>();
    const cycleBoundary = getCurrentCycleBoundaryPoint(payload, timelineEvidence);
    for (const decline of getCurrentCycleOptionalSkillDeclines(payload, timelineEvidence)) {
        const skillId = String(decline.skillId || '').trim();
        const timestampMs = toTimestampMs(decline.timestampUtc);
        if (!skillId || timestampMs === null) {
            continue;
        }
        const eventSequence = decline.eventSequence ?? null;
        const declinePoint = { timestampMs, eventSequence };
        if (cycleBoundary && didActivationOccurBeforeCycleBoundary(declinePoint, cycleBoundary)) {
            continue;
        }
        const previous = declineIndex.get(skillId);
        if (!previous) {
            declineIndex.set(skillId, declinePoint);
            continue;
        }
        if (compareOptionalSkillEvidencePoints(declinePoint, previous) > 0) {
            declineIndex.set(skillId, declinePoint);
        }
    }
    return declineIndex;
}

export function buildMandatoryCurrentCycleOptionalSkillActivationIndex(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): Map<string, number> {
    const implementationStart = getCurrentImplementationStartPoint(payload, timelineEvidence);
    const cycleBoundary = getCurrentCycleBoundaryPoint(payload, timelineEvidence);
    const activationIndex = new Map<string, OptionalSkillActivationPoint>();
    for (const activation of getCurrentCycleOptionalSkillActivations(payload, timelineEvidence)) {
        const skillId = String(activation.skillId || '').trim();
        const timestampMs = toTimestampMs(activation.timestampUtc);
        if (!skillId || timestampMs === null) {
            continue;
        }
        const activationPoint = {
            timestampMs,
            eventSequence: activation.eventSequence ?? null
        };
        if (cycleBoundary && didActivationOccurBeforeCycleBoundary(activationPoint, cycleBoundary)) {
            continue;
        }
        if (implementationStart && didActivationOccurAfterImplementationStart(activationPoint, implementationStart)) {
            continue;
        }
        const previous = activationIndex.get(skillId);
        if (!previous) {
            activationIndex.set(skillId, activationPoint);
            continue;
        }
        if (compareOptionalSkillEvidencePoints(activationPoint, previous) > 0) {
            activationIndex.set(skillId, activationPoint);
        }
    }
    const timestampIndex = new Map<string, number>();
    for (const [skillId, activation] of activationIndex) {
        if (implementationStart && didActivationOccurAfterImplementationStart(activation, implementationStart)) {
            continue;
        }
        timestampIndex.set(skillId, activation.timestampMs);
    }
    return timestampIndex;
}

export function getActivatedCurrentCycleOptionalSkillReferenceLoads(
    payload: OptionalSkillSelectionArtifact,
    timelineEvidence: OptionalSkillSelectionTimelineEvidence
): OptionalSkillSelectionReferenceLoadEvidence[] {
    if (timelineEvidence.invalidJson) {
        return [];
    }
    const activationIndex = buildCurrentCycleOptionalSkillActivationPointIndex(payload, timelineEvidence);
    return getCurrentCycleOptionalSkillReferenceLoads(payload, timelineEvidence).filter((entry) => {
        const skillId = String(entry.skillId || '').trim();
        const activation = activationIndex.get(skillId);
        if (!skillId || !activation) {
            return false;
        }
        const eventTimestampMs = toTimestampMs(entry.timestampUtc);
        if (eventTimestampMs === null) {
            return false;
        }
        return !didActivationOccurBeforeCycleBoundary({
            timestampMs: eventTimestampMs,
            eventSequence: entry.eventSequence ?? null
        }, activation);
    });
}
