import * as fs from 'node:fs';
import { getLaunchAttemptStanding, isCompletedReviewerLaunchAttemptConsumed } from '../../cli/commands/gate-review-handlers/launch/reviewer-handoff-support';
import { getReviewerLaunchLaneReservationPath } from '../../cli/commands/gate-review-handlers/launch/reviewer-launch-lane-transaction';
import { readDependencyTimelineEvents } from '../../cli/commands/gate-review-handlers/result/review-dependency-timeline';
import { countNextStepWork } from '../../core/next-step-measurement';
import type { TaskTimelineJsonlEntry } from '../../gate-runtime/timeline/task-events-helpers';
import { routeLaunchDiscoveryIndices, routeQueryForEntries } from '../../gate-runtime/timeline/task-route-query';
import { REVIEW_LANE_ARTIFACT_EVIDENCE_FIELDS } from '../review-context/review-context-lane';
import { resolveDefaultReviewScratchPath } from '../review/review-scratch-paths';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import { resolveReviewerLaunchArtifactPathFromTelemetry } from './next-step-reviewer-launch-evidence-telemetry';
import {
    PROVIDER_FAILED_ATTESTATION_STATES,
    getArtifactStringField,
    isPlainRecord
} from './next-step-reviewer-launch-evidence-shared';
import { SILENT_LAUNCH_ORPHANED_REASON } from './next-step-reviewer-launch-failures';
import type { DelegatedReviewLaunchArtifactState } from './next-step-review-readiness-routing';

export interface LaunchControlLane {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    timelinePath: string;
}

const RESERVED_LANE_FIELDS: readonly string[] = REVIEW_LANE_ARTIFACT_EVIDENCE_FIELDS;

/** The transition that is still ahead of each open state, so its event proves the artifact older than the attempt. */
const NEXT_TRANSITION_EVENTS: Partial<Record<DelegatedReviewLaunchArtifactState, string>> = {
    prepared: 'REVIEWER_DELEGATION_STARTED',
    delegation_start_recovery: 'REVIEWER_DELEGATION_STARTED',
    delegation_started: 'REVIEWER_LAUNCH_COMPLETED',
    completion_recovery: 'REVIEWER_LAUNCH_COMPLETED'
};

/** A file of another lane at a control path of this one is as lost as an unreadable file. */
function readControlFile({ reviewType }: LaunchControlLane, filePath: string | null): Record<string, unknown> | null {
    const value: unknown = filePath ? safeReadJson(filePath) : null;
    return isPlainRecord(value) && (value.review_type ?? reviewType) === reviewType ? value : null;
}

function isDamagedControlFile(lane: LaunchControlLane, filePath: string): boolean {
    return fs.existsSync(filePath) && !readControlFile(lane, filePath);
}

function getDefaultLaunchArtifactPath({ repoRoot, taskId, reviewType }: LaunchControlLane): string {
    return resolveDefaultReviewScratchPath(repoRoot, taskId, reviewType, 'reviewer-launch.json');
}

function getLaneReservationPath(lane: LaunchControlLane): string {
    return getReviewerLaunchLaneReservationPath(getDefaultLaunchArtifactPath(lane));
}

/** Details of the event that already recorded this transition of the attempt, whatever artifact bytes it names. */
function findAttemptEventDetails(
    lane: LaunchControlLane, eventType: string, attempt: Record<string, unknown>
): Record<string, unknown> | null {
    return readDependencyTimelineEvents(lane.timelinePath, { fromSnapshot: true }).find((event) => (
        event.event_type === eventType && attempt.reviewer_launch_attempt_id
        && event.details?.reviewer_launch_attempt_id === attempt.reviewer_launch_attempt_id
        && event.details.routing_event_sha256 === attempt.routing_event_sha256
    ))?.details ?? null;
}

function getStanding(lane: LaunchControlLane, artifact: Record<string, unknown>): ReturnType<typeof getLaunchAttemptStanding> {
    return getLaunchAttemptStanding({
        taskId: lane.taskId,
        reviewType: lane.reviewType,
        timelineEvents: readDependencyTimelineEvents(lane.timelinePath, { fromSnapshot: true })
    }, artifact);
}

/** The latest prepared launch of the lane that no later review restart has retired. */
function findLatestPreparedLaunchDetails(
    lane: LaunchControlLane, lines: readonly TaskTimelineJsonlEntry[], restartBoundaryIndex: number
): Record<string, unknown> | null {
    const route = routeQueryForEntries(lines);
    const indices = route ? routeLaunchDiscoveryIndices(route, restartBoundaryIndex) : lines.keys();
    let latest: Record<string, unknown> | null = null;
    for (const index of indices) {
        countNextStepWork('visit:lost_launch_control_candidate');
        const event = index > restartBoundaryIndex ? lines[index].record : null;
        if (event?.event_type === 'REVIEWER_LAUNCH_PREPARED' && isPlainRecord(event.details)
            && event.details.review_type === lane.reviewType) {
            latest = event.details;
            // The route query yields the newest event first, the plain history the oldest.
            if (route) break;
        }
    }
    return latest;
}

/** The control files of an attempt that can still go on, but that its next launch gate would refuse every time. */
export function isOpenLaunchControlLost(
    lane: LaunchControlLane,
    launch: {
        artifact: Record<string, unknown>;
        state: DelegatedReviewLaunchArtifactState;
        orphanedReason: string | null;
    }
): boolean {
    const { artifact, state } = launch;
    if (getStanding(lane, artifact) === 'contradicted') {
        return true;
    }
    const nextEvent = NEXT_TRANSITION_EVENTS[state];
    if (!nextEvent && launch.orphanedReason !== SILENT_LAUNCH_ORPHANED_REASON) {
        return false;
    }
    const reservation = readControlFile(lane, getLaneReservationPath(lane));
    if (!reservation || Object.keys(artifact).some((field) => (
        (field.startsWith('review_execution_') || RESERVED_LANE_FIELDS.includes(field))
        && reservation[field] !== artifact[field]
    ))) {
        return true;
    }
    // With that event present, the artifact was rewritten after the transition or an earlier copy of it came back.
    return nextEvent !== undefined && findAttemptEventDetails(lane, nextEvent, artifact) !== null;
}

/**
 * Without usable launch evidence, tells a lane that may simply prepare its launch from one whose last attempt left
 * control files prepare-reviewer-launch refuses. Only the task history decides whether that attempt has a result.
 * A recorded result frees the lane only for another review context or routing: for the same ones preparation refuses
 * as long as the control file of the recorded attempt is damaged.
 */
export function isLastLaunchControlLost(
    lane: LaunchControlLane, lines: readonly TaskTimelineJsonlEntry[], restartBoundaryIndex: number,
    currentBinding: { reviewContextSha256: readonly string[]; routingEventSha256: string | null }
): boolean {
    const prepared = findLatestPreparedLaunchDetails(lane, lines, restartBoundaryIndex);
    if (!prepared) {
        // After a restart the next routing and preparation put such files of retired attempts aside.
        return restartBoundaryIndex < 0
            && [getLaneReservationPath(lane), getDefaultLaunchArtifactPath(lane)].some((file) => isDamagedControlFile(lane, file));
    }
    const readLaunchArtifact = (): Record<string, unknown> | null => readControlFile(
        lane, resolveReviewerLaunchArtifactPathFromTelemetry(
            lane.repoRoot, getArtifactStringField(prepared, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath')
        )
    );
    const completed = findAttemptEventDetails(lane, 'REVIEWER_LAUNCH_COMPLETED', prepared);
    if (completed && isCompletedReviewerLaunchAttemptConsumed(
        readDependencyTimelineEvents(lane.timelinePath, { fromSnapshot: true }), completed
    )) {
        if (prepared.routing_event_sha256 !== currentBinding.routingEventSha256
            || !currentBinding.reviewContextSha256.includes(String(prepared.review_context_sha256))) {
            return false;
        }
        const recordedArtifact = readLaunchArtifact();
        return !recordedArtifact || getStanding(lane, recordedArtifact) === 'contradicted';
    }
    const launchArtifact = readLaunchArtifact();
    if (!launchArtifact || isDamagedControlFile(lane, getLaneReservationPath(lane))) {
        return true;
    }
    const standing = getStanding(lane, launchArtifact);
    if (standing !== 'recorded') {
        // prepare-reviewer-launch resumes or replaces an interrupted preparation that the history never saw.
        return standing === 'contradicted';
    }
    const attestationState = getArtifactStringField(launchArtifact, 'attestation_state', 'attestationState');
    return attestationState === 'prepared'
        ? readControlFile(lane, getLaneReservationPath(lane))?.reviewer_launch_attempt_id !== launchArtifact.reviewer_launch_attempt_id
            || findAttemptEventDetails(lane, 'REVIEWER_DELEGATION_STARTED', prepared) !== null
        : !PROVIDER_FAILED_ATTESTATION_STATES.has(attestationState);
}
