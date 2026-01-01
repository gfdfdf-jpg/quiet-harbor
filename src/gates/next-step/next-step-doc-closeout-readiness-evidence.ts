import * as path from 'node:path';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { collectImmutableTimelineEvents as collectOrderedTimelineEvents } from './next-step-timeline-readers';

export interface NextStepCloseoutTimelineSnapshot {
    timelinePath: string;
    events: readonly TimelineEventEntry[];
    errors: string[];
}

export function readPassedDocImpactArtifact(
    docImpactPath: string | null | undefined
): Record<string, unknown> | null {
    if (!docImpactPath) {
        return null;
    }
    const docImpact = safeReadJson(docImpactPath);
    return docImpact
        && String(docImpact.status || '').trim().toUpperCase() === 'PASSED'
        && String(docImpact.outcome || '').trim().toUpperCase() === 'PASS'
        ? docImpact
        : null;
}

export function readNextStepCloseoutTimelineSnapshot(
    eventsRoot: string,
    taskId: string
): NextStepCloseoutTimelineSnapshot {
    const timelinePath = path.resolve(eventsRoot, `${taskId}.jsonl`);
    const errors: string[] = [];
    const events = collectOrderedTimelineEvents(timelinePath, errors);
    return {
        timelinePath,
        events,
        errors
    };
}

export function collectCloseoutTimelineEvents(
    eventsRoot: string,
    taskId: string,
    snapshot?: NextStepCloseoutTimelineSnapshot
): readonly TimelineEventEntry[] {
    const expectedTimelinePath = path.resolve(eventsRoot, `${taskId}.jsonl`);
    const resolvedSnapshotPath = snapshot
        ? path.resolve(snapshot.timelinePath)
        : null;
    if (snapshot && resolvedSnapshotPath === expectedTimelinePath) {
        return snapshot.errors.length === 0 ? snapshot.events : [];
    }
    const currentSnapshot = readNextStepCloseoutTimelineSnapshot(eventsRoot, taskId);
    return currentSnapshot.errors.length === 0 ? currentSnapshot.events : [];
}
