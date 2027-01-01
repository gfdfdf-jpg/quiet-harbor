import { readCurrentGitWorkspaceSnapshot } from '../scope/docs-only-delta-readiness';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readDeclaredTestRoleRefresh } from '../../core/declared-test-role-refresh';
import { pendingScopeEdits, readDeferredCompileFiles } from '../../core/deferred-compile';
import { isPlainRecord } from '../../core/records';
import { readPlanDriftOverrideReason } from '../../schemas/task-plan';
import { COHERENT_RED_PENDING_EVENT, readCoherentRedCheckpoint } from '../../cli/commands/gate-flows/recovery/recovery-flow-validation-checkpoint';
import type { TimelineEventEntry } from '../completion/completion-evidence';
import { fileSha256 } from '../shared/helpers';
import { PreflightSupersededError } from '../task-mode/no-op';
import {
    buildCompiledCycleRestartCommand,
    buildCycleRestartCommand,
    isSha256,
    needsOperatorConfirmation,
    readCompileEvidence,
    readInvalidRestartReadiness,
    resolveCompileConfigPaths,
    resolveEventPath,
    RESTART_COMPLETED_EVENT_TYPES,
    type CoherentCycleArtifacts,
    type CoherentCycleReadiness
} from './next-step-coherent-cycle-restart';
import {
    COHERENT_CYCLE_BOUNDARY_EVENTS,
    isOriginalEntryImplementationRefresh,
    readOrderedRouteEvents
} from './next-step-recovery-timeline';
import { readReviewedPreflightRefreshReadiness } from './next-step-reviewed-preflight-refresh';
import { findLatestTimelineEvent } from './next-step-timeline-readers';

const RESTART_SUPERSEDING_EVENTS = new Set([
    'TASK_MODE_ENTERED',
    'REVIEW_PHASE_STARTED',
    'REVIEW_GATE_PASSED',
    'REVIEW_GATE_PASSED_WITH_OVERRIDE',
    'COMPLETION_GATE_FAILED',
    'COMPLETION_GATE_PASSED'
]);

/** Whether the latest preflight, its diagnostics, compile and restart evidence belong to one ordered cycle. */
export function readCoherentCycleReadiness(
    repoRoot: string,
    eventsRoot: string,
    reviewsRoot: string,
    taskId: string,
    preflightPath: string,
    taskModePath: string | null,
    taskIntent: string | null = null
): CoherentCycleReadiness {
    const cycle: CoherentCycleArtifacts = { repoRoot, reviewsRoot, taskId, preflightPath, taskModePath, taskIntent };
    const timelinePath = path.join(eventsRoot, `${taskId}.jsonl`);
    const timelineErrors: string[] = [];
    const events = readOrderedRouteEvents(timelinePath, timelineErrors);
    if (timelineErrors.length > 0 || events.length === 0) {
        return {
            ready: true,
            reason: 'Timeline ordering could not be checked by next-step; downstream gates will report timeline integrity.',
            command: null
        };
    }

    const latestPreflight = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'PREFLIGHT_CLASSIFIED'
    );
    if (!latestPreflight) {
        return {
            ready: true,
            reason: 'No PREFLIGHT_CLASSIFIED event exists yet.',
            command: null
        };
    }

    const reviewRestartOrigin = readUnfinishedReviewRestartOrigin(cycle, events, latestPreflight);
    if (reviewRestartOrigin) {
        return {
            ready: false,
            reason: 'The current preflight belongs to an unfinished review remediation restart. '
                + 'Retry that restart so it can verify the original review and finish publishing the current review decisions.',
            command: null,
            reviewRestartOrigin
        };
    }

    const latestBoundary = findLatestTimelineEvent(
        events,
        (entry) => entry.sequence < latestPreflight.sequence && COHERENT_CYCLE_BOUNDARY_EVENTS.has(entry.event_type)
    );
    // A refresh of file roles alone keeps the startup prefix that the started implementation already had.
    const prefixBoundary = readDeclaredTestRoleRefresh(latestPreflight.details) ? findLatestTimelineEvent(events, entry =>
        entry.sequence < latestPreflight.sequence && entry.event_type !== 'IMPLEMENTATION_STARTED'
        && COHERENT_CYCLE_BOUNDARY_EVENTS.has(entry.event_type)) : latestBoundary;
    const violations = getDiagnosticPrefixViolations(events, latestPreflight, prefixBoundary);
    if (violations.length === 0) {
        return readPendingRedReadiness(repoRoot, taskId, events)
            ?? readDeferredCompileReadiness(cycle, events, latestPreflight)
            ?? readCompileOrderReadiness(cycle, events, latestPreflight, latestBoundary)
            ?? {
                ready: true,
                reason: 'Latest preflight has current-cycle handshake and shell-smoke evidence.',
                command: null
            };
    }

    const restartCompletedEvent = findLatestTimelineEvent(
        events,
        (entry) => RESTART_COMPLETED_EVENT_TYPES.has(entry.event_type) && entry.sequence > latestPreflight.sequence
    );
    if (restartCompletedEvent) {
        return readInvalidRestartReadiness(cycle, restartCompletedEvent) ?? {
            ready: true,
            reason:
                `Latest preflight is covered by valid persisted ${restartCompletedEvent.event_type} ` +
                `(seq ${restartCompletedEvent.sequence}).`,
            command: null
        };
    }

    const reviewedRefresh = readReviewedPreflightRefreshReadiness(
        cycle, timelinePath, events, latestPreflight, String(latestBoundary?.event_type || '').trim()
    );
    if (reviewedRefresh) {
        return reviewedRefresh;
    }

    const cycleAnchor = latestBoundary
        ? ` after latest ${latestBoundary.event_type} (seq ${latestBoundary.sequence})`
        : '';
    return {
        ready: false,
        reason: `Latest PREFLIGHT_CLASSIFIED (seq ${latestPreflight.sequence}) is not in a coherent preflight cycle${cycleAnchor}: ${violations.join('; ')}. Run restart-coherent-cycle before compile/review/completion so expensive review work is not launched against stage-sequence evidence that completion-gate will reject.`,
        command: buildCompiledCycleRestartCommand(cycle)
    };
}

/** The review whose restart wrote this preflight but has not finished; null once anything moved the task on. */
function readUnfinishedReviewRestartOrigin(
    { repoRoot, taskId, preflightPath, taskModePath }: CoherentCycleArtifacts,
    events: readonly TimelineEventEntry[],
    latestPreflight: TimelineEventEntry
): string | null {
    const restartOrigin = latestPreflight.details?.review_restart_origin;
    if (taskModePath && latestPreflight.actor === 'gate' && latestPreflight.outcome === 'INFO'
        && latestPreflight.task_id === taskId && latestPreflight.integrity
        && isPlainRecord(restartOrigin) && typeof restartOrigin.review_type === 'string'
        && /^[a-z][a-z0-9-]*$/u.test(restartOrigin.review_type)
        && isSha256(restartOrigin.task_mode_sha256)
        && isSha256(latestPreflight.details?.output_sha256)
        && resolveEventPath(repoRoot, latestPreflight.details?.output_path) === path.resolve(preflightPath)
        && !events.some(entry => entry.sequence > latestPreflight.sequence && (
            RESTART_COMPLETED_EVENT_TYPES.has(entry.event_type) || RESTART_SUPERSEDING_EVENTS.has(entry.event_type)
        ))
        && fileSha256(preflightPath) === latestPreflight.details?.output_sha256
        && fileSha256(taskModePath) === restartOrigin.task_mode_sha256) {
        return restartOrigin.review_type;
    }
    return null;
}

/** Handshake and shell smoke must be recorded, in this order, between the latest boundary and the preflight. */
function getDiagnosticPrefixViolations(
    events: readonly TimelineEventEntry[],
    latestPreflight: TimelineEventEntry,
    latestBoundary: TimelineEventEntry | null
): string[] {
    const lowerBoundExclusive = latestBoundary?.sequence ?? Number.NEGATIVE_INFINITY;
    const findInPrefix = (eventType: string) => findLatestTimelineEvent(
        events,
        (entry) => (
            entry.event_type === eventType
            && entry.sequence > lowerBoundExclusive
            && entry.sequence < latestPreflight.sequence
        )
    );
    const latestHandshake = findInPrefix('HANDSHAKE_DIAGNOSTICS_RECORDED');
    const latestShellSmoke = findInPrefix('SHELL_SMOKE_PREFLIGHT_RECORDED');

    const violations: string[] = [];
    if (!latestHandshake) {
        violations.push('HANDSHAKE_DIAGNOSTICS_RECORDED is missing before the latest PREFLIGHT_CLASSIFIED inside the latest execution cycle');
    }
    if (!latestShellSmoke) {
        violations.push('SHELL_SMOKE_PREFLIGHT_RECORDED is missing before the latest PREFLIGHT_CLASSIFIED inside the latest execution cycle');
    }
    if (latestHandshake && latestShellSmoke && latestShellSmoke.sequence < latestHandshake.sequence) {
        violations.push('SHELL_SMOKE_PREFLIGHT_RECORDED predates HANDSHAKE_DIAGNOSTICS_RECORDED inside the latest execution cycle');
    }
    return violations;
}

/** A coherent restart that waits for its RED validation; null when none is pending. */
function readPendingRedReadiness(
    repoRoot: string,
    taskId: string,
    events: readonly TimelineEventEntry[]
): CoherentCycleReadiness | null {
    if (!events.some(event => event.event_type === 'COHERENT_CYCLE_RED_PENDING')) {
        return null;
    }
    try {
        const checkpoint = readCoherentRedCheckpoint(repoRoot, taskId);
        return checkpoint && !checkpoint.completedArtifactPath ? { ready: true,
            reason: 'Authenticated coherent recovery awaits current RED and validation; normal gates remain mandatory.',
            command: null } : null;
    } catch (error) {
        const pendingRedPreflightSuperseded = error instanceof PreflightSupersededError
            && findLatestTimelineEvent(events, entry => entry.event_type === COHERENT_RED_PENDING_EVENT
                || entry.event_type === 'COHERENT_CYCLE_RESTARTED')?.event_type === COHERENT_RED_PENDING_EVENT;
        return { ready: false, reason: `Coherent RED checkpoint rejected: ${String(error)}`, command: null,
            pendingRedPreflightSuperseded };
    }
}

/**
 * A restart that added files before they exist is complete without a compile: the compile gate follows once they are
 * written. Null for every other cycle.
 */
function readDeferredCompileReadiness(
    cycle: CoherentCycleArtifacts,
    events: readonly TimelineEventEntry[],
    latestPreflight: TimelineEventEntry
): CoherentCycleReadiness | null {
    const restart = findLatestTimelineEvent(events, entry => entry.sequence > latestPreflight.sequence
        && RESTART_COMPLETED_EVENT_TYPES.has(entry.event_type));
    const added = readDeferredCompileFiles(restart?.details);
    if (!restart || !added.length) return null;
    const compiled = findLatestTimelineEvent(events, entry =>
        entry.event_type === 'COMPILE_GATE_PASSED' && entry.sequence > restart.sequence);
    const edits = compiled ? null : readCurrentGitWorkspaceSnapshot(cycle.repoRoot, true);
    const awaitedFiles = edits ? pendingScopeEdits(cycle.repoRoot, added, edits.changed_files) : [];
    return readInvalidRestartReadiness(cycle, restart) ?? {
        ready: true,
        reason: `The restart (seq ${restart.sequence}) deferred compilation until the task edits are ready.`,
        command: null,
        ...(awaitedFiles.length ? { awaitedFiles } : {})
    };
}

/** Whether the compile and the restart receipt follow the refreshed preflight; null when nothing is owed. */
function readCompileOrderReadiness(
    cycle: CoherentCycleArtifacts,
    events: TimelineEventEntry[],
    latestPreflight: TimelineEventEntry,
    latestBoundary: TimelineEventEntry | null
): CoherentCycleReadiness | null {
    const latestCompilePass = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED' && entry.sequence > latestPreflight.sequence
    );
    if (!latestBoundary) {
        return null;
    }
    if (!latestCompilePass) {
        return latestBoundary.event_type === 'IMPLEMENTATION_STARTED'
            ? readUncompiledPreflightReadiness(cycle, events, latestPreflight, latestBoundary)
            : null;
    }
    if (isOriginalEntryImplementationRefresh(events, latestPreflight.sequence)) {
        return null;
    }
    const restartCompletedEvent = findLatestTimelineEvent(
        events,
        (entry) => RESTART_COMPLETED_EVENT_TYPES.has(entry.event_type) && entry.sequence > latestCompilePass.sequence
    );
    return restartCompletedEvent
        ? readInvalidRestartReadiness(cycle, restartCompletedEvent)
        : buildMissingRestartReadiness(cycle, latestPreflight, latestBoundary, latestCompilePass);
}

function readUncompiledPreflightReadiness(
    cycle: CoherentCycleArtifacts,
    events: TimelineEventEntry[],
    latestPreflight: TimelineEventEntry,
    latestBoundary: TimelineEventEntry
): CoherentCycleReadiness | null {
    if (!isOriginalEntryImplementationRefresh(events, latestPreflight.sequence)) {
        // Re-entry still owes its durable restart receipt after the next compile, so compiling first would
        // only be repeated by the restart. Recover through the real restart flow right away.
        const compileEvidence = readCompileEvidence(cycle);
        const requiresOperatorConfirmation = needsOperatorConfirmation(cycle.taskModePath);
        return {
            ready: false,
            reason: `Latest PREFLIGHT_CLASSIFIED (seq ${latestPreflight.sequence}) follows IMPLEMENTATION_STARTED ` +
                `(seq ${latestBoundary.sequence}), but no compile pass belongs to the refreshed preflight cycle. ` +
                'Run restart-coherent-cycle to rebuild ordered implementation and compile evidence before reviews or completion.',
            command: buildCycleRestartCommand(cycle, resolveCompileConfigPaths(cycle.repoRoot, compileEvidence),
                { requiresOperatorConfirmation })
        };
    }
    // The original task entry refreshed its preflight (for example after a failed compile or an edit
    // before any review). No restart is owed: compile-gate runs again after the new preflight and
    // records a fresh, correctly ordered pass. A compile artifact that still binds the same preflight
    // bytes is the one thing that could hide this, so report the older pass for the compile route.
    const compilePassBeforePreflight = findLatestTimelineEvent(
        events,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
    );
    return compilePassBeforePreflight
        ? {
            ready: true,
            reason: 'Latest preflight has current-cycle handshake and shell-smoke evidence; compile must run again after it.',
            command: null,
            compilePassBeforePreflight: {
                compileSequence: compilePassBeforePreflight.sequence,
                preflightSequence: latestPreflight.sequence
            }
        }
        : null;
}

function buildMissingRestartReadiness(
    cycle: CoherentCycleArtifacts,
    latestPreflight: TimelineEventEntry,
    latestBoundary: TimelineEventEntry,
    latestCompilePass: TimelineEventEntry
): CoherentCycleReadiness {
    const compileAnchor = ` after COMPILE_GATE_PASSED (seq ${latestCompilePass.sequence})`;
    const cycleAnchor = ` after latest ${latestBoundary.event_type} (seq ${latestBoundary.sequence})`;
    const compileEvidence = readCompileEvidence(cycle);
    const configPaths = resolveCompileConfigPaths(cycle.repoRoot, compileEvidence);
    const requiresOperatorConfirmation = needsOperatorConfirmation(cycle.taskModePath);
    return {
        ready: false,
        reason:
            `Latest restarted compile cycle${cycleAnchor} has no persisted restart-completed event${compileAnchor}. ` +
            'Rerun restart-coherent-cycle so long compile recovery cannot advance from stdout-only success.',
        command: buildCycleRestartCommand(cycle, configPaths, {
            requiresOperatorConfirmation,
            // The restart verifies the original override and scope before reusing compile evidence.
            preservePreflightScope: hasBoundPlanDriftOverride(cycle, compileEvidence, latestPreflight, latestCompilePass)
        })
    };
}

/** The compile passed with a plan-drift override that still binds the current preflight and task mode. */
function hasBoundPlanDriftOverride(
    { taskId, preflightPath, taskModePath }: CoherentCycleArtifacts,
    compileEvidence: ReturnType<typeof readCompileEvidence>,
    latestPreflight: TimelineEventEntry,
    latestCompilePass: TimelineEventEntry
): boolean {
    const recordedDrift = latestCompilePass.details?.plan_drift;
    const allowPlanDriftReason = latestCompilePass.actor === 'gate' && latestCompilePass.outcome === 'PASS'
        && latestCompilePass.integrity && compileEvidence?.status === 'PASSED'
        && compileEvidence.task_id === taskId && isDeepStrictEqual(compileEvidence.plan_drift, recordedDrift)
        ? readPlanDriftOverrideReason(recordedDrift) : null;
    return !!allowPlanDriftReason && !!taskModePath
        && latestCompilePass.details?.preflight_hash_sha256 === latestPreflight.details?.output_sha256
        && latestCompilePass.details?.preflight_hash_sha256 === fileSha256(preflightPath)
        && isPlainRecord(latestCompilePass.details?.task_mode)
        && latestCompilePass.details.task_mode.evidence_hash === fileSha256(taskModePath);
}
