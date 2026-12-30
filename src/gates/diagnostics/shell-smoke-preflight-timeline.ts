import * as path from 'node:path';
import { resolveGardaCliPrefix } from '../../core/garda-cli-prefix';
import { taskTimelineAwareFileExists } from '../../gate-runtime/task-events';
import { withTaskTimelineFileReadSnapshot } from '../../gate-runtime/timeline/task-timeline-read-snapshot';
import {
    describePrePreflightCycleAnchor,
    getLatestPrePreflightCycleAnchor
} from '../preflight/pre-preflight-cycle-anchor';
import { buildNavigatorCommand } from '../next-step/next-step-command-parts';
import { normalizePath } from '../shared/helpers';
import { findLatestTimelineEvent, readTimelineEvents } from './handshake-diagnostics-timeline';
import type { TimelineEventEntry } from './handshake-diagnostics-types';

function readTimelineEventsIfPresent(timelinePath: string): TimelineEventEntry[] | null {
    return withTaskTimelineFileReadSnapshot(timelinePath, () => (
        taskTimelineAwareFileExists(timelinePath) ? readTimelineEvents(timelinePath) : null
    ));
}

/** Entry, handshake and shell smoke of one task cycle must be recorded in that order. */
function findStartupOrderViolation({ repoRoot, taskId, timelinePath, cycleAnchor, handshake, shellSmoke }: {
    repoRoot: string;
    taskId: string;
    timelinePath: string;
    cycleAnchor: TimelineEventEntry;
    handshake: TimelineEventEntry;
    shellSmoke: TimelineEventEntry;
}): string | null {
    if (handshake.sequence < cycleAnchor.sequence) {
        return (
            `Latest HANDSHAKE_DIAGNOSTICS_RECORDED evidence in '${normalizePath(timelinePath)}' predates the ` +
            `${describePrePreflightCycleAnchor(cycleAnchor)} ` +
            `(handshake seq ${handshake.sequence}). ` +
            'Re-run handshake-diagnostics for the current task cycle before shell-smoke-preflight. ' +
            'Do not parallelize enter-task-mode, handshake-diagnostics, and shell-smoke-preflight for the same task cycle.'
        );
    }

    if (shellSmoke.sequence < cycleAnchor.sequence) {
        return (
            `Latest SHELL_SMOKE_PREFLIGHT_RECORDED evidence in '${normalizePath(timelinePath)}' predates the ` +
            `${describePrePreflightCycleAnchor(cycleAnchor)} ` +
            `(shell-smoke seq ${shellSmoke.sequence}). ` +
            'Re-run handshake-diagnostics and shell-smoke-preflight for the current task cycle before classify-change or compile-gate.'
        );
    }

    if (shellSmoke.sequence < handshake.sequence) {
        return (
            `Unsafe same-task overlap detected in '${normalizePath(timelinePath)}': latest HANDSHAKE_DIAGNOSTICS_RECORDED ` +
            `(seq ${handshake.sequence}) is newer than latest SHELL_SMOKE_PREFLIGHT_RECORDED (seq ${shellSmoke.sequence}). ` +
            'Do not parallelize handshake-diagnostics, shell-smoke-preflight, and classify-change for the same task cycle. ' +
            `Run ${buildNavigatorCommand(resolveGardaCliPrefix(repoRoot), taskId)}.`
        );
    }

    return null;
}

export function verifyShellSmokeTimelineBinding(
    repoRoot: string,
    taskId: string,
    artifactHash: string | null,
    timelinePath?: string
): string[] {
    if (!timelinePath) return [];

    const resolvedTimeline = path.resolve(timelinePath);
    const events = readTimelineEventsIfPresent(resolvedTimeline);
    if (!events) {
        return [];
    }

    const latestCycleAnchor = getLatestPrePreflightCycleAnchor(events);
    const latestHandshake = findLatestTimelineEvent(events, 'HANDSHAKE_DIAGNOSTICS_RECORDED');
    const latestShellSmoke = findLatestTimelineEvent(events, 'SHELL_SMOKE_PREFLIGHT_RECORDED');

    if (!latestCycleAnchor) {
        return [
            `Shell smoke preflight evidence is not bound to an active task cycle for '${taskId}'. ` +
            `Task timeline '${normalizePath(resolvedTimeline)}' is missing TASK_MODE_ENTERED. ` +
            'Run enter-task-mode, then rerun handshake-diagnostics and shell-smoke-preflight sequentially.'
        ];
    }

    if (!latestHandshake) {
        return [
            `Shell smoke preflight evidence is not bound to a handshake for '${taskId}'. ` +
            `Task timeline '${normalizePath(resolvedTimeline)}' is missing HANDSHAKE_DIAGNOSTICS_RECORDED. ` +
            'Run handshake-diagnostics before shell-smoke-preflight.'
        ];
    }

    if (!latestShellSmoke) {
        return [
            `Shell smoke preflight evidence is not bound to task timeline for '${taskId}'. ` +
            `SHELL_SMOKE_PREFLIGHT_RECORDED event is missing from '${normalizePath(resolvedTimeline)}'. ` +
            'Run shell-smoke-preflight gate to emit proper lifecycle evidence.'
        ];
    }

    const orderViolation = findStartupOrderViolation({
        repoRoot, taskId, timelinePath: resolvedTimeline,
        cycleAnchor: latestCycleAnchor, handshake: latestHandshake, shellSmoke: latestShellSmoke
    });
    if (orderViolation) return [orderViolation];

    const recordedHash = latestShellSmoke.details && typeof latestShellSmoke.details.artifact_hash === 'string'
        ? latestShellSmoke.details.artifact_hash
        : null;
    if (artifactHash && recordedHash && artifactHash !== recordedHash) {
        return [
            `Shell smoke preflight artifact hash mismatch: file hash '${artifactHash}' ` +
            `does not match timeline-recorded hash '${recordedHash}'. ` +
            'The artifact may have been modified after the shell-smoke-preflight gate ran.'
        ];
    }

    return [];
}
