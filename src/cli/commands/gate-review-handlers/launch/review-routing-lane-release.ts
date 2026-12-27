import { LOST_LAUNCH_CONTROL_RECOVERY } from '../../../../gates/review/review-artifact-recovery';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { inspectTaskEventFile } from '../../../../gate-runtime/task-events-integrity';
import { isAuthenticatedTaskHistoryStatus } from '../../../../gate-runtime/task-events';
import { isAuthenticatedReviewRestartBoundary } from '../../../../gates/review/review-restart-boundary';
import {
    COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE,
    getStringField,
    PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE
} from './review-launch-artifact-fields';
import { fileSha256, normalizePath, type ReviewDependencyTimelineEvent } from './review-launch-entrypoints';
import {
    getLaunchAttemptStanding,
    isCompletedReviewerLaunchAttemptConsumed,
    isReviewerLaunchAttemptSupersededByAuthenticatedRestart
} from './reviewer-handoff-support';
import {
    getOpenLaunchWayOn,
    readLaneReservation,
    type ReviewerLaunchLane,
    type ReviewerLaunchLaneReservation
} from './reviewer-launch-lane-state';
import {
    getReviewerLaunchLaneReservationPath,
    getReviewerLaunchSemanticPathKey,
    reviewerLaunchPathsEqual
} from './reviewer-launch-lane-transaction';

export interface ReviewRoutingLaneReleaseDependencies {
    getStringField: typeof import('../index').getStringField;
    readJsonObjectIfPresent: typeof import('../index').readJsonObjectIfPresent;
    resolveReviewerLaunchArtifactPathForWrite: typeof import('../index').resolveReviewerLaunchArtifactPathForWrite;
}

interface RecordedLaunchEvent {
    readonly eventType: string;
    readonly attemptId: string;
    readonly sequence: number;
    /** Place in the signed task history; null for an event no launch gate of this task signed. */
    readonly taskSequence: number | null;
    readonly details: Record<string, unknown>;
}

const LAUNCH_ATTEMPT_EVENT_TYPES = [
    'REVIEWER_LAUNCH_PREPARED',
    'REVIEWER_DELEGATION_STARTED',
    'REVIEWER_LAUNCH_COMPLETED',
    'REVIEWER_LAUNCH_FAILED'
];

function isCleanedLaunchConsumptionAuthenticated(
    timelinePath: string,
    taskId: string,
    timelineEvents: readonly ReviewDependencyTimelineEvent[],
    completionSequence: number,
    launchDetails: Record<string, unknown>
): boolean {
    if (!inspectTaskEventFile(timelinePath, taskId).status.startsWith('PASS')) return false;
    const authenticatedHashes = new Set<string>();
    for (const line of fs.readFileSync(timelinePath, 'utf8').split('\n').filter((entry) => entry.trim())) {
        const event = JSON.parse(line);
        const expectedActor = event.event_type === 'REVIEW_RECORDED' ? 'gate' : 'orchestrator';
        if (event.task_id === taskId && event.actor === expectedActor && event.details?.task_id === taskId
            && event.integrity?.event_sha256) {
            authenticatedHashes.add(event.integrity.event_sha256);
        }
    }
    const authenticatedEvents = timelineEvents.filter((event) => event.sequence >= completionSequence
        && event.integrity?.event_sha256 && authenticatedHashes.has(event.integrity.event_sha256));
    return authenticatedEvents.some((event) => event.sequence === completionSequence)
        && isCompletedReviewerLaunchAttemptConsumed(authenticatedEvents, launchDetails);
}

/** An authenticated restart after the last launch retires every attempt of the lane: it may abandon them, never accept them. */
function isLaneRetiredByRestart(
    { taskId, reviewType, timelinePath, timelineEvents }: ReviewerLaunchLane,
    lastLaunch: RecordedLaunchEvent | undefined
): boolean {
    // An unsigned launch authenticates nothing, not even its place before the restart.
    if (lastLaunch && lastLaunch.taskSequence === null) return false;
    return timelineEvents.some((event) => event.integrity && isAuthenticatedReviewRestartBoundary(
        event as unknown as Record<string, unknown>, taskId, reviewType, lastLaunch?.taskSequence ?? 0
    )) && isAuthenticatedTaskHistoryStatus(inspectTaskEventFile(timelinePath, taskId).status);
}

/** Every launch event of this lane in timeline order, with the resolved control artifact it names. */
function readRecordedLaunchEvents(
    { repoRoot, taskId, reviewType, timelineEvents }: ReviewerLaunchLane,
    deps: ReviewRoutingLaneReleaseDependencies
): { launchArtifactPath: string; event: RecordedLaunchEvent }[] {
    const recordedLaunches: { launchArtifactPath: string; event: RecordedLaunchEvent }[] = [];
    for (const timelineEvent of timelineEvents) {
        if (!LAUNCH_ATTEMPT_EVENT_TYPES.includes(timelineEvent.event_type)) {
            continue;
        }
        const details = timelineEvent.details || {};
        if (getStringField(details, 'review_type', 'reviewType').toLowerCase() !== reviewType) {
            continue;
        }
        if (getStringField(details, 'invocation_role', 'invocationRole') === 'review_output_correction') {
            continue;
        }
        const artifactPathValue = getStringField(
            details,
            'reviewer_launch_artifact_path',
            'reviewerLaunchArtifactPath'
        );
        if (!artifactPathValue) {
            continue;
        }
        recordedLaunches.push({
            launchArtifactPath: deps.resolveReviewerLaunchArtifactPathForWrite({
                repoRoot,
                taskId,
                reviewType,
                artifactPathValue
            }),
            event: {
                eventType: timelineEvent.event_type,
                sequence: timelineEvent.sequence,
                taskSequence: timelineEvent.actor === 'orchestrator' && timelineEvent.task_id === taskId
                    && getStringField(details, 'task_id', 'taskId') === taskId
                    ? timelineEvent.integrity?.task_sequence ?? null : null,
                details,
                attemptId: getStringField(
                    details,
                    'reviewer_launch_attempt_id',
                    'reviewerLaunchAttemptId'
                ) || 'legacy-unidentified'
            }
        });
    }
    return recordedLaunches;
}

/** No launch up to this one can still finish: a restart retired it, or its recorded result has consumed it. */
function isLaunchOver(lane: ReviewerLaunchLane, launchEvent: RecordedLaunchEvent | undefined): boolean {
    return isLaneRetiredByRestart(lane, launchEvent) || (launchEvent?.eventType === 'REVIEWER_LAUNCH_COMPLETED'
        && isCleanedLaunchConsumptionAuthenticated(
            lane.timelinePath, lane.taskId, lane.timelineEvents, launchEvent.sequence, launchEvent.details
        ));
}

/** Without a readable control artifact the lane is free only if its last attempt failed, was consumed or was restarted. */
function assertMissingLaunchControlReleased(
    lane: ReviewerLaunchLane,
    launchArtifactPath: string,
    launchArtifactExists: boolean,
    latestLaunchEvent: RecordedLaunchEvent | undefined
): void {
    // Terminal cleanup can remove control files after the result has consumed the launch.
    if (!launchArtifactExists && isLaunchOver(lane, latestLaunchEvent)) {
        return;
    }
    if (launchArtifactExists || (
        latestLaunchEvent
        && latestLaunchEvent.eventType !== 'REVIEWER_LAUNCH_FAILED'
    )) {
        throw new Error(
            `Reviewer launch control artifact is ${launchArtifactExists ? 'malformed' : 'missing'} for ` +
            `recorded ${latestLaunchEvent?.eventType || 'lane reservation'} attempt ` +
            `'${latestLaunchEvent?.attemptId || 'unknown'}': ${normalizePath(launchArtifactPath)}. ` +
            LOST_LAUNCH_CONTROL_RECOVERY
        );
    }
}

function assertLaunchAttemptReleased(
    lane: ReviewerLaunchLane,
    launchArtifactPath: string,
    currentLaunchArtifact: Record<string, unknown>,
    reservation: ReviewerLaunchLaneReservation | null
): void {
    const { taskId, reviewType, timelinePath, timelineEvents } = lane;
    const standing = getLaunchAttemptStanding(lane, currentLaunchArtifact, launchArtifactPath);
    if (standing === 'unrecorded' || isReviewerLaunchAttemptSupersededByAuthenticatedRestart(
        timelinePath,
        taskId,
        reviewType,
        launchArtifactPath,
        currentLaunchArtifact
    )) {
        return;
    }
    const launchState = getStringField(currentLaunchArtifact, 'attestation_state', 'attestationState');
    const completedAttemptIsConsumed = launchState === 'launched'
        && isCompletedReviewerLaunchAttemptConsumed(timelineEvents, currentLaunchArtifact);
    if (
        launchState === 'prepared'
        || launchState === 'delegation_started'
        || (launchState === 'launched' && !completedAttemptIsConsumed)
    ) {
        const attemptId = getStringField(
            currentLaunchArtifact,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        ) || 'legacy-unidentified';
        throw new Error(
            `The immutable reviewer launch attempt is already ${launchState} for '${reviewType}' ` +
            `(attempt '${attemptId}'). ` + getOpenLaunchWayOn(launchState, standing, reservation,
                'Complete the current attempt or record-reviewer-launch-failed before rerouting.')
        );
    }
}

type LaunchControlOwner = 'this lane' | 'another lane' | 'misplaced';

/** Whose launch this file controls at this path. A copy that strayed here from elsewhere controls none. */
function getLaunchControlOwner(
    { taskId, reviewType }: ReviewerLaunchLane,
    launchArtifactPath: string,
    launchArtifact: Record<string, unknown>
): LaunchControlOwner {
    const evidenceType = getStringField(launchArtifact, 'evidence_type', 'artifact_type');
    if ((evidenceType !== PREPARED_REVIEWER_LAUNCH_EVIDENCE_TYPE && evidenceType !== COMPLETED_REVIEWER_LAUNCH_EVIDENCE_TYPE)
        || getStringField(launchArtifact, 'task_id', 'taskId') !== taskId) {
        return 'misplaced';
    }
    if (getStringField(launchArtifact, 'review_type', 'reviewType').toLowerCase() === reviewType) {
        return 'this lane';
    }
    const ownPath = getStringField(launchArtifact, 'reviewer_launch_artifact_path', 'reviewerLaunchArtifactPath');
    return ownPath && reviewerLaunchPathsEqual(ownPath, launchArtifactPath) ? 'another lane' : 'misplaced';
}

/**
 * Once no attempt of the lane can still finish, a control file that keeps refusing the lane authenticates nothing.
 * Move it out of the way of the next attempt; its bytes stay beside the original path and are never read as evidence.
 */
export function setAsideLostLaunchControl(
    lane: ReviewerLaunchLane,
    laneReservationPath: string,
    deps: ReviewRoutingLaneReleaseDependencies
): void {
    const recordedLaunches = readRecordedLaunchEvents(lane, deps);
    if (!isLaunchOver(lane, recordedLaunches.at(-1)?.event)) {
        return;
    }
    const setAside = (filePath: string): void => {
        const { dir, name, ext } = path.parse(filePath);
        fs.renameSync(filePath, path.join(dir, `${name}-lost-${fileSha256(filePath) || 'unreadable'}${ext}`));
    };
    const launchArtifactPaths = new Set([lane.launchArtifactPath]);
    let reservation: ReviewerLaunchLaneReservation | null = null;
    try {
        reservation = readLaneReservation(lane, laneReservationPath, deps);
        if (reservation) launchArtifactPaths.add(reservation.launchArtifactPath);
    } catch {
        setAside(laneReservationPath);
    }
    recordedLaunches.forEach(({ launchArtifactPath }) => launchArtifactPaths.add(launchArtifactPath));
    for (const launchArtifactPath of launchArtifactPaths) {
        if (!fs.existsSync(launchArtifactPath)) {
            continue;
        }
        const launchArtifact = deps.readJsonObjectIfPresent(launchArtifactPath);
        const owner = launchArtifact ? getLaunchControlOwner(lane, launchArtifactPath, launchArtifact) : 'misplaced';
        // A launch of another lane that really lives at this path may still finish.
        if (owner === 'another lane') continue;
        try {
            if (launchArtifact && owner === 'this lane') {
                assertLaunchAttemptReleased(lane, launchArtifactPath, launchArtifact, reservation);
                continue;
            }
        } catch {
            // The artifact still claims an open attempt that the signed history does not know.
        }
        setAside(launchArtifactPath);
    }
}

/** Refuse new routing while any control artifact of this lane still holds an unfinished launch attempt. */
export function assertReviewerLaunchLaneReleased(
    lane: ReviewerLaunchLane,
    deps: ReviewRoutingLaneReleaseDependencies
): void {
    const laneReservationPath = getReviewerLaunchLaneReservationPath(lane.launchArtifactPath);
    setAsideLostLaunchControl(lane, laneReservationPath, deps);
    const launchArtifactPaths = new Set<string>([lane.launchArtifactPath]);
    const reservation = readLaneReservation(lane, laneReservationPath, deps);
    if (reservation) {
        launchArtifactPaths.add(reservation.launchArtifactPath);
    }
    const latestLaunchEventByArtifactPath = new Map<string, RecordedLaunchEvent>();
    for (const { launchArtifactPath, event } of readRecordedLaunchEvents(lane, deps)) {
        launchArtifactPaths.add(launchArtifactPath);
        latestLaunchEventByArtifactPath.set(getReviewerLaunchSemanticPathKey(launchArtifactPath), event);
    }
    for (const launchArtifactPath of launchArtifactPaths) {
        const launchArtifactExists = fs.existsSync(launchArtifactPath);
        const currentLaunchArtifact = deps.readJsonObjectIfPresent(launchArtifactPath);
        if (currentLaunchArtifact) {
            assertLaunchAttemptReleased(lane, launchArtifactPath, currentLaunchArtifact, reservation);
        } else {
            assertMissingLaunchControlReleased(
                lane,
                launchArtifactPath,
                launchArtifactExists,
                latestLaunchEventByArtifactPath.get(getReviewerLaunchSemanticPathKey(launchArtifactPath))
            );
        }
    }
}
