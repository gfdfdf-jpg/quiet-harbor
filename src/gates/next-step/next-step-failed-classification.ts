import {
    hasProtectedOrchestratorWorkRecoverySignal,
    hasWorkflowConfigWorkRecoverySignal
} from '../preflight/preflight-cause-witness';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import type { NextStepClassifyChangeArguments } from './next-step-command-execution';
import { readOrderedRouteEvents } from './next-step-recovery-timeline';
import { findLatestTimelineEvent, getTimelineEventDetailString } from './next-step-timeline-readers';

export interface FailedGateRecovery {
    nextGate: string;
    title: string;
    reason: string;
    decision?: 'operator';
    label?: string;
    command?: string;
    /** Typed arguments of a classify-change command. */
    classifyArguments?: NextStepClassifyChangeArguments | null;
    /** The recorded cause is gone in the current files; the caller re-offers the failed classification. */
    resolvedFailure?: boolean;
}

/** The latest PREFLIGHT_FAILED that nothing has superseded, and the recoveries its error names. */
export interface FailedClassification {
    event: TimelineEventEntry;
    errorText: string;
    taskModeSequence: number;
    needsOrchestratorWork: boolean;
    needsWorkflowConfigWork: boolean;
    hasDirtyBaseline: boolean;
    hasProtectedBaselineDrift: boolean;
}

/** Null without an unsuperseded failure, and for a failure this navigator has no recovery for. */
export function readFailedClassification(timelinePath: string): FailedClassification | null {
    const timelineErrors: string[] = [];
    const events = readOrderedRouteEvents(timelinePath, timelineErrors);
    if (timelineErrors.length > 0 || events.length === 0) {
        return null;
    }

    const event = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'PREFLIGHT_FAILED'
    );
    if (!event) {
        return null;
    }

    const latestPreflightSuccess = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'PREFLIGHT_CLASSIFIED'
    );
    if (latestPreflightSuccess && latestPreflightSuccess.sequence > event.sequence) {
        return null;
    }

    const latestTaskMode = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'TASK_MODE_ENTERED'
    );
    if (latestTaskMode && latestTaskMode.sequence > event.sequence) {
        return null;
    }

    const errorText = getTimelineEventDetailString(event, 'error');
    const failure: FailedClassification = {
        event,
        errorText,
        taskModeSequence: latestTaskMode?.sequence ?? 0,
        needsOrchestratorWork: hasProtectedOrchestratorWorkRecoverySignal(errorText),
        needsWorkflowConfigWork: hasWorkflowConfigWorkRecoverySignal(errorText),
        hasDirtyBaseline: hasDirtyBaselineRecoverySignal(event, errorText),
        hasProtectedBaselineDrift: hasProtectedBaselineDriftRecoverySignal(errorText)
    };
    return failure.needsOrchestratorWork || failure.needsWorkflowConfigWork
        || failure.hasDirtyBaseline || failure.hasProtectedBaselineDrift
        ? failure
        : null;
}

function hasDirtyBaselineRecoverySignal(event: TimelineEventEntry, message: string): boolean {
    const reasonCode = String(event.details?.preflight_failure_reason_code || '').trim();
    if (reasonCode === 'dirty_baseline_requires_explicit_scope') {
        return true;
    }
    const normalized = String(message || '').toLowerCase();
    return normalized.includes('workspace already contained modified files before task-mode entry')
        && normalized.includes('--use-staged')
        && normalized.includes('--changed-file');
}

function hasProtectedBaselineDriftRecoverySignal(message: string): boolean {
    const normalized = String(message || '').toLowerCase();
    return normalized.includes('protected pre-existing workspace edits changed outside task scope')
        && normalized.includes('restart task mode');
}
