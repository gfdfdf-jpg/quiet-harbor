import { collectImmutableTimelineEvents as collectOrderedTimelineEvents } from './next-step-timeline-readers';
import * as path from 'node:path';
import { readTaskTimelineJsonlEntries } from '../../gate-runtime/task-events';

import { buildTaskPlanDiagnostics } from '../diagnostics/task-plan-diagnostics';
import { getLatestPrePreflightCycleAnchor, isTaskEntryRulePackLoadedEvent } from '../preflight/pre-preflight-cycle-anchor';
import { readStartupEvidenceRecovery } from '../diagnostics/startup-evidence-recovery';
import type { TaskModeArtifact } from '../task-mode/task-mode-contracts';
import { getTaskModeEvidence } from '../task-mode/task-mode-evidence';
import {
    type TimelineEventEntry
} from '../completion/completion-evidence';
import {
    getRulePackEvidence,
    getRulePackEvidenceViolations
} from '../rule-pack/rule-pack';
import {
    findLatestTimelineEvent,
    getTimelineEventDetailString
} from './next-step-timeline-readers';

export interface StartupCycleReadiness {
    ready: boolean;
    nextGate: 'load-rule-pack' | 'handshake-diagnostics' | 'shell-smoke-preflight' | 'restart-coherent-cycle'
        | 'startup-evidence-recovery' | null;
    title: string;
    reason: string;
}

export interface StartupCycleReadinessOptions {
    enforceLateRulePackAfterReviewPhase?: boolean;
    staleClassifiedPreflight?: boolean;
}

export function readAttachedTaskPlanIntegrityFailure(
    repoRoot: string,
    taskId: string,
    taskMode: Record<string, unknown> | null
): string | null {
    const plan = taskMode?.plan;
    if (plan === undefined || plan === null) {
        return taskMode?.plan_guided === true ? 'The frozen attached JSON task plan metadata is missing.' : null;
    }
    const diagnostic = buildTaskPlanDiagnostics(repoRoot, taskId, {
        plan: plan as TaskModeArtifact['plan'],
        markdown_working_plan: null
    });
    if (diagnostic.evidence === 'current') return null;
    return `The frozen attached JSON task plan ${diagnostic.path} is ${diagnostic.evidence}. Restore its original approved bytes `
        + 'and rerun the navigator; changing the plan requires the existing operator task-reset/re-entry workflow.';
}

function isPassedStartupDiagnostic(entry: TimelineEventEntry): boolean {
    return entry.outcome === 'PASS' || entry.details?.passed === true;
}

function hasClassifiedStartupBeforeLateRules(
    timelinePath: string, events: readonly TimelineEventEntry[], rulePack: TimelineEventEntry
): boolean {
    // Use the handshake gate's cycle boundary. A review gate that closed after these rules keeps the
    // earlier shell smoke current. A later refused handshake cannot undo its acceptance before classification.
    if (!isTaskEntryRulePackLoadedEvent(rulePack)) return false;
    const anchor = getLatestPrePreflightCycleAnchor(events);
    const smoke = findLatestTimelineEvent(events, 'SHELL_SMOKE_PREFLIGHT_RECORDED');
    const preflight = findLatestTimelineEvent(events, 'PREFLIGHT_CLASSIFIED');
    if (!anchor || !smoke || !preflight?.integrity || smoke.outcome !== 'PASS' || !smoke.integrity
        || smoke.sequence <= anchor.sequence || smoke.sequence >= preflight.sequence || preflight.sequence >= rulePack.sequence) {
        return false;
    }
    const handshake = findLatestTimelineEvent(
        events,
        entry => entry.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED' && entry.sequence < rulePack.sequence,
        'HANDSHAKE_DIAGNOSTICS_RECORDED'
    );
    if (!handshake?.integrity || handshake.outcome !== 'PASS' || handshake.sequence <= anchor.sequence
        || handshake.sequence >= smoke.sequence) return false;
    // The indexed ordering view omits actors. Read them at the same positions in the canonical timeline.
    const records = readTaskTimelineJsonlEntries(timelinePath);
    return [handshake, smoke, preflight].every(event => records[event.sequence]?.record?.actor === 'gate');
}

/** The current task-mode cycle and the timeline its startup steps are read from. */
interface StartupCycle {
    repoRoot: string;
    taskId: string;
    taskModePath: string;
    timelinePath: string;
    events: readonly TimelineEventEntry[];
    taskMode: TimelineEventEntry;
}

function isStartupRulePackEvent(entry: TimelineEventEntry): boolean {
    if (entry.event_type !== 'RULE_PACK_LOADED') {
        return false;
    }
    const stage = String(entry.details?.stage || '').trim().toUpperCase();
    return stage !== 'POST_PREFLIGHT';
}

function readStartupRulePackViolations(
    { repoRoot, taskId, taskModePath }: StartupCycle,
    rulePack: TimelineEventEntry
): string[] {
    const rulePackArtifactPath = getTimelineEventDetailString(rulePack, 'artifact_path')
        || getTimelineEventDetailString(rulePack, 'artifactPath');
    const rulePackEvidence = getRulePackEvidence(repoRoot, taskId, 'TASK_ENTRY', {
        artifactPath: rulePackArtifactPath,
        taskModePath
    });
    return getRulePackEvidenceViolations(rulePackEvidence);
}

/** Whether this cycle loaded its rules, then recorded the handshake and shell smoke, before the review phase. */
function hasStartupCompletedBefore({ events, taskMode }: StartupCycle, reviewPhaseStarted: TimelineEventEntry): boolean {
    const latestPreReviewShellSmoke = findLatestTimelineEvent(
        events,
        (entry) =>
            entry.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED'
            && entry.sequence > taskMode.sequence
            && entry.sequence < reviewPhaseStarted.sequence,
        'SHELL_SMOKE_PREFLIGHT_RECORDED'
    );
    const latestPreReviewHandshake = latestPreReviewShellSmoke
        ? findLatestTimelineEvent(
            events,
            (entry) =>
                entry.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED'
                && entry.sequence > taskMode.sequence
                && entry.sequence < latestPreReviewShellSmoke.sequence,
            'HANDSHAKE_DIAGNOSTICS_RECORDED'
        )
        : null;
    const latestPreReviewRulePack = latestPreReviewHandshake
        ? findLatestTimelineEvent(
            events,
            (entry) =>
                isStartupRulePackEvent(entry)
                && entry.sequence > taskMode.sequence
                && entry.sequence < latestPreReviewHandshake.sequence,
            'RULE_PACK_LOADED'
        )
        : null;
    return latestPreReviewRulePack !== null;
}

/** The startup steps completed before the review phase; they stay current when only the rules were loaded again later. */
function readStartupBeforeReviewPhase(
    cycle: StartupCycle,
    rulePack: TimelineEventEntry | null,
    enforceLateRulePack: boolean
): StartupCycleReadiness | null {
    const { events, taskMode } = cycle;
    const latestReviewPhaseStarted = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'REVIEW_PHASE_STARTED' && entry.sequence > taskMode.sequence
            && rulePack !== null && entry.sequence < rulePack.sequence,
        'REVIEW_PHASE_STARTED'
    );
    const reviewPassedBeforeReload = latestReviewPhaseStarted && rulePack
        && rulePack.sequence > latestReviewPhaseStarted.sequence && findLatestTimelineEvent(events, entry =>
            entry.sequence > latestReviewPhaseStarted.sequence && entry.sequence < rulePack.sequence
            && (entry.event_type === 'REVIEW_GATE_PASSED' || entry.event_type === 'REVIEW_GATE_PASSED_WITH_OVERRIDE'));
    const latestPostPreflightRulePackFailureBeforeLateStartup = rulePack && latestReviewPhaseStarted
        ? findLatestTimelineEvent(
            events,
            (entry) =>
                entry.event_type === 'RULE_PACK_LOAD_FAILED'
                && String(entry.details?.stage || '').trim().toUpperCase() === 'POST_PREFLIGHT'
                && entry.sequence > latestReviewPhaseStarted.sequence
                && entry.sequence < rulePack.sequence,
            'RULE_PACK_LOAD_FAILED'
        )
        : null;

    if (
        !enforceLateRulePack
        && rulePack
        && latestReviewPhaseStarted
        && rulePack.sequence > latestReviewPhaseStarted.sequence
        // A load after the review gate can open a new diagnostics anchor. The earlier startup
        // sequence still proves the review order, but consumers need diagnostics after that anchor.
        && !(reviewPassedBeforeReload && getLatestPrePreflightCycleAnchor(events)?.sequence === rulePack.sequence)
        && !latestPostPreflightRulePackFailureBeforeLateStartup
        && hasStartupCompletedBefore(cycle, latestReviewPhaseStarted)
        && readStartupRulePackViolations(cycle, rulePack).length === 0
    ) {
        return {
            ready: true,
            nextGate: null,
            title: 'Startup cycle is current.',
            reason:
                `Existing startup cycle before REVIEW_PHASE_STARTED is current; ignoring late startup rule-pack event ` +
                `seq ${rulePack.sequence} recorded after review phase seq ${latestReviewPhaseStarted.sequence} ` +
                `so review/preflight bindings are not invalidated without explicit task-mode restart or scope change.`
        };
    }
    return null;
}

function readHandshakeReadiness(
    cycle: StartupCycle,
    rulePack: TimelineEventEntry,
    staleClassifiedPreflight: boolean
): StartupCycleReadiness {
    const { timelinePath, events, taskMode } = cycle;
    const latestHandshake = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'HANDSHAKE_DIAGNOSTICS_RECORDED' && entry.sequence > rulePack.sequence,
        'HANDSHAKE_DIAGNOSTICS_RECORDED'
    );
    if (staleClassifiedPreflight && (!latestHandshake || !isPassedStartupDiagnostic(latestHandshake))
        && hasClassifiedStartupBeforeLateRules(timelinePath, events, rulePack)) {
        return {
            ready: false,
            nextGate: 'restart-coherent-cycle',
            title: 'Restart the reviewed cycle to refresh its stale preflight.',
            reason: 'The current task cycle passed handshake and shell smoke before classification. '
                + 'The later TASK_ENTRY rules did not open a new cycle before reviews closed. '
                + 'Run restart-coherent-cycle to rebuild startup and preflight in order.'
        };
    }
    if (!latestHandshake) {
        return {
            ready: false,
            nextGate: 'handshake-diagnostics',
            title: 'Run handshake diagnostics for the current task-mode cycle.',
            reason: `The latest TASK_MODE_ENTERED event is seq ${taskMode.sequence}, and the latest startup rule-pack event is seq ${rulePack.sequence}, but no HANDSHAKE_DIAGNOSTICS_RECORDED event exists after them.`
        };
    }
    if (!isPassedStartupDiagnostic(latestHandshake)) {
        return {
            ready: false,
            nextGate: 'handshake-diagnostics',
            title: 'Retry failed handshake diagnostics for the current task-mode cycle.',
            reason: `The latest HANDSHAKE_DIAGNOSTICS_RECORDED event after startup rules is seq ${latestHandshake.sequence}, but it did not pass. Retry handshake diagnostics before shell-smoke, preflight, compile, review, or completion.`
        };
    }
    return readShellSmokeReadiness(cycle, latestHandshake);
}

function readShellSmokeReadiness(
    { repoRoot, taskId, timelinePath, events }: StartupCycle,
    handshake: TimelineEventEntry
): StartupCycleReadiness {
    const latestShellSmoke = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'SHELL_SMOKE_PREFLIGHT_RECORDED' && entry.sequence > handshake.sequence,
        'SHELL_SMOKE_PREFLIGHT_RECORDED'
    );
    if (!latestShellSmoke) {
        return {
            ready: false,
            nextGate: 'shell-smoke-preflight',
            title: 'Run shell smoke preflight for the current task-mode cycle.',
            reason: `The latest HANDSHAKE_DIAGNOSTICS_RECORDED event is seq ${handshake.sequence}, but no SHELL_SMOKE_PREFLIGHT_RECORDED event exists after it.`
        };
    }
    if (!isPassedStartupDiagnostic(latestShellSmoke)) {
        // A shell-smoke failure caused by lost handshake bytes cannot be fixed by retrying shell-smoke:
        // Garda rebuilds the startup chain itself (or hands off when the timeline cannot prove it).
        const recovery = readStartupEvidenceRecovery({ repoRoot, taskId, timelinePath });
        if (recovery?.lostEvidence.includes('handshake')) {
            return {
                ready: false,
                nextGate: recovery.nextGate,
                title: recovery.recoverable
                    ? 'Rebuild lost or corrupt startup evidence.'
                    : 'Recover lost or corrupt startup evidence with the operator.',
                reason: `${recovery.violations.join(' ')} ${recovery.guidance}`
            };
        }
        return {
            ready: false,
            nextGate: 'shell-smoke-preflight',
            title: 'Retry failed shell smoke preflight for the current task-mode cycle.',
            reason: `The latest SHELL_SMOKE_PREFLIGHT_RECORDED event after handshake is seq ${latestShellSmoke.sequence}, but it did not pass. Retry shell-smoke before classify-change instead of advancing a partial restart cycle.`
        };
    }

    return {
        ready: true,
        nextGate: null,
        title: 'Startup cycle is current.',
        reason: 'TASK_ENTRY rule-pack, handshake, and shell-smoke evidence are current for the latest task-mode cycle.'
    };
}

export function readStartupCycleReadiness(
    repoRoot: string,
    eventsRoot: string,
    taskId: string,
    taskModePath: string,
    options: StartupCycleReadinessOptions = {}
): StartupCycleReadiness {
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const timelineErrors: string[] = [];
    const events = collectOrderedTimelineEvents(timelinePath, timelineErrors);
    if (timelineErrors.length > 0 || events.length === 0) {
        return {
            ready: true,
            nextGate: null,
            title: 'Startup cycle ordering was not checked.',
            reason: 'Timeline ordering could not be checked by next-step; downstream gates will report timeline integrity.'
        };
    }

    const taskMode = findLatestTimelineEvent(
        events,
        'TASK_MODE_ENTERED'
    );
    if (!taskMode) {
        return {
            ready: true,
            nextGate: null,
            title: 'No task-mode cycle exists yet.',
            reason: 'No TASK_MODE_ENTERED event exists yet.'
        };
    }
    if (getTaskModeEvidence(repoRoot, taskId, taskModePath).evidence_status === 'EVIDENCE_CANONICAL_SOURCE_OF_TRUTH_INVALID') {
        return {
            ready: false,
            nextGate: 'startup-evidence-recovery',
            title: 'Ask the operator to reset the task: its task-mode entry records no runtime identity.',
            reason: 'The task-mode entry is damaged or was written by an older Garda version, so this task cannot continue. '
                + 'Ask the operator to preserve the task evidence and source work, reset the task (garda gate task-reset), then enter it again.'
        };
    }

    const cycle = { repoRoot, taskId, taskModePath, timelinePath, events, taskMode };
    const latestRulePack = findLatestTimelineEvent(
        events,
        (entry) => isStartupRulePackEvent(entry) && entry.sequence > taskMode.sequence,
        'RULE_PACK_LOADED'
    );
    const beforeReviewPhase = readStartupBeforeReviewPhase(cycle, latestRulePack, options.enforceLateRulePackAfterReviewPhase === true);
    if (beforeReviewPhase) return beforeReviewPhase;

    if (!latestRulePack) {
        return {
            ready: false,
            nextGate: 'load-rule-pack',
            title: 'Record TASK_ENTRY rule files for the current task-mode cycle.',
            reason: `The latest TASK_MODE_ENTERED event is seq ${taskMode.sequence}, but no RULE_PACK_LOADED event exists after it. Load TASK_ENTRY rules before handshake, preflight, compile, review, or completion.`
        };
    }

    const rulePackViolations = readStartupRulePackViolations(cycle, latestRulePack);
    if (rulePackViolations.length > 0) {
        return {
            ready: false,
            nextGate: 'load-rule-pack',
            title: 'Refresh TASK_ENTRY rule files for the current task-mode cycle.',
            reason:
                `The latest TASK_ENTRY rule-pack evidence after TASK_MODE_ENTERED seq ${taskMode.sequence} is stale or invalid: ` +
                `${rulePackViolations.join(' ')} Load TASK_ENTRY rules again before handshake, preflight, compile, review, or completion.`
        };
    }

    return readHandshakeReadiness(cycle, latestRulePack, options.staleClassifiedPreflight === true);
}
