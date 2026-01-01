import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCompletedLaunchArtifactOutputOlderThanPrepared } from '../../cli/commands/gate-review-handlers/result/review-result-output-safety';
import { lstatFileIdentitySync } from '../../core/file-stat';
import { readInvocationFileContent, readInvocationTextFile } from '../../core/invocation-file-observation';
import { readReviewArtifactFileSha256, readReviewArtifactJsonSnapshot } from '../../gate-runtime/review-artifacts';
import { reviewerIdentityMatchesDelegatedLaunchCycle } from '../../gate-runtime/review/reviewer-identity-contract';
import { routeArtifactBindingIndices, routeQueryForEntries } from '../../gate-runtime/timeline/task-route-query';
import { resolveDefaultReviewScratchPath } from '../review/review-scratch-paths';
import { safeReadJson } from '../task-audit/task-audit-summary-collectors';
import {
    findReviewerRoutingEventIndexBySha,
    nativeReverseEntryIndices,
    timelineHasMatchingReviewerRoutingEventSha,
    type LaunchedReviewLane,
    type LaunchInvocationCandidate
} from './next-step-reviewer-launch-evidence-routing';
import { getArtifactStringField, isPlainRecord } from './next-step-reviewer-launch-evidence-shared';
import { resolveReviewerLaunchArtifactPathFromTelemetry } from './next-step-reviewer-launch-evidence-telemetry';

/** A launch whose control artifact is bound to its REVIEWER_LAUNCH_PREPARED event, its lane, context and routing. */
export interface PreparedReviewerLaunch {
    preparedEventIndex: number;
    preparedDetails: Record<string, unknown>;
    preparedLaunchEventSha256: string;
    artifactPath: string;
    artifact: Record<string, unknown>;
    artifactSha256: string;
    reviewerIdentity: string;
    reviewContextSha256: string;
    routingEventSha256: string;
    launchBindingSha256: string;
    reviewerLaunchAttemptId: string;
}

export function reviewerArtifactSha256(filePath: string): string | null {
    try {
        if (!lstatFileIdentitySync(filePath).isFile()) return null;
        return readReviewArtifactFileSha256(filePath);
    } catch { return null; }
}

function readLaunchArtifact(filePath: string): { artifact: Record<string, unknown>; sha256: string } | null {
    const snapshot = readReviewArtifactJsonSnapshot(filePath);
    if (snapshot.active) {
        return snapshot.valid && snapshot.sha256 && isPlainRecord(snapshot.value)
            ? { artifact: snapshot.value, sha256: snapshot.sha256 } : null;
    }
    const observed = readInvocationFileContent(filePath);
    if (observed) {
        const artifact: unknown = JSON.parse(readInvocationTextFile(filePath));
        return isPlainRecord(artifact) ? { artifact, sha256: observed.sha256 } : null;
    }
    if (!fs.statSync(filePath).isFile()) return null;
    const bytes = fs.readFileSync(filePath);
    const artifact: unknown = JSON.parse(bytes.toString('utf8'));
    return isPlainRecord(artifact) ? { artifact, sha256: createHash('sha256').update(bytes).digest('hex') } : null;
}

/** A completed launch whose output predates its own preparation, judged on the launch bytes this call already read. */
export function isCurrentLaunchOutputOlderThanPrepared(
    launchArtifactPath: string | null,
    timelineEvents: Parameters<typeof isCompletedLaunchArtifactOutputOlderThanPrepared>[2]
): boolean {
    let launch: ReturnType<typeof readLaunchArtifact> = null;
    try {
        launch = launchArtifactPath ? readLaunchArtifact(launchArtifactPath) : null;
    } catch {
        return false;
    }
    return isCompletedLaunchArtifactOutputOlderThanPrepared(launch?.artifact, launch?.sha256, timelineEvents);
}

export function reviewerLaunchEvidencePathsEqual(left: string, right: string): boolean {
    const normalizeForComparison = (value: string): string => {
        const normalizedPath = path.normalize(path.resolve(value));
        return process.platform === 'win32'
            ? normalizedPath.toLowerCase()
            : normalizedPath;
    };
    return normalizeForComparison(left) === normalizeForComparison(right);
}

function resolvePreparedLaunchArtifactPath(
    lane: LaunchedReviewLane,
    candidate: LaunchInvocationCandidate,
    prepared: { eventIndex: number; eventSha256: string; artifactPath: unknown }
): string {
    const candidates: string[] = [];
    const addCandidate = (rawPath: unknown): void => {
        const resolved = resolveReviewerLaunchArtifactPathFromTelemetry(lane.repoRoot, rawPath);
        if (resolved && !candidates.some((known) => reviewerLaunchEvidencePathsEqual(known, resolved))) {
            candidates.push(resolved);
        }
    };
    const route = routeQueryForEntries(lane.lines);
    const indices = route ? routeArtifactBindingIndices(route, lane.taskId, lane.reviewType,
        candidate.reviewContextSha256, candidate.routingEventSha256, prepared.eventIndex)
        : nativeReverseEntryIndices(lane.lines);
    for (const index of indices) {
        if (index <= prepared.eventIndex) break;
        try {
            const event = lane.lines[index].record;
            if (!event) {
                continue;
            }
            const details = isPlainRecord(event.details) ? event.details : {};
            if (
                getArtifactStringField(details, 'task_id', 'taskId') === lane.taskId
                && getArtifactStringField(details, 'review_type', 'reviewType') === lane.reviewType
                && getArtifactStringField(
                    details,
                    'review_context_sha256',
                    'reviewContextSha256'
                ).toLowerCase() === candidate.reviewContextSha256
                && getArtifactStringField(
                    details,
                    'routing_event_sha256',
                    'routingEventSha256'
                ).toLowerCase() === candidate.routingEventSha256
            ) {
                addCandidate(getArtifactStringField(
                    details,
                    'reviewer_launch_artifact_path',
                    'reviewerLaunchArtifactPath'
                ));
            }
        } catch {
            // Timeline integrity is verified before this helper is called.
        }
    }
    const defaultArtifactPath = resolveDefaultReviewScratchPath(
        lane.repoRoot,
        lane.taskId,
        lane.reviewType,
        'reviewer-launch.json'
    );
    addCandidate(prepared.artifactPath);
    addCandidate(defaultArtifactPath);
    return candidates.find((candidatePath) => {
        const artifact = safeReadJson(candidatePath);
        return artifact != null
            && getArtifactStringField(
                artifact,
                'prepared_launch_event_sha256',
                'preparedLaunchEventSha256'
            ).toLowerCase() === prepared.eventSha256;
    }) || candidates[0] || defaultArtifactPath;
}

function isLaunchArtifactOfLane(lane: LaunchedReviewLane, launch: PreparedReviewerLaunch): boolean {
    const { artifact } = launch;
    const artifactPlannedReviewerIdentity = getArtifactStringField(
        artifact,
        'planned_reviewer_identity',
        'plannedReviewerIdentity'
    );
    return /^[0-9a-f]{64}$/.test(launch.preparedLaunchEventSha256)
        && /^[0-9a-f]{64}$/.test(launch.launchBindingSha256)
        && getArtifactStringField(artifact, 'prepared_launch_event_sha256', 'preparedLaunchEventSha256').toLowerCase() === launch.preparedLaunchEventSha256
        && getArtifactStringField(artifact, 'task_id', 'taskId') === lane.taskId
        && getArtifactStringField(artifact, 'review_type', 'reviewType') === lane.reviewType
        && getArtifactStringField(artifact, 'reviewer_execution_mode', 'reviewerExecutionMode') === 'delegated_subagent'
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: launch.reviewerIdentity,
            expectedIdentity: lane.reviewerIdentity,
            taskId: lane.taskId,
            reviewType: lane.reviewType,
            plannedReviewerIdentity: lane.plannedReviewerIdentity,
            artifactPlannedReviewerIdentity,
            artifactResolvedReviewerIdentity: launch.reviewerIdentity
        });
}

function isPreparedEventOfLaunch(lane: LaunchedReviewLane, launch: PreparedReviewerLaunch, preparedAttemptId: string): boolean {
    const details = launch.preparedDetails;
    return String(details.review_type || '').trim() === lane.reviewType
        && String(details.reviewer_execution_mode || '').trim() === 'delegated_subagent'
        && reviewerIdentityMatchesDelegatedLaunchCycle({
            observedIdentity: String(details.reviewer_session_id || details.reviewer_identity || '').trim(),
            expectedIdentity: lane.reviewerIdentity,
            taskId: lane.taskId,
            reviewType: lane.reviewType,
            plannedReviewerIdentity: lane.plannedReviewerIdentity
        })
        && String(details.routing_event_sha256 || '').trim().toLowerCase() === launch.routingEventSha256
        && String(details.launch_binding_sha256 || '').trim().toLowerCase() === launch.launchBindingSha256
        && (
            !launch.reviewerLaunchAttemptId
            || !preparedAttemptId
            || preparedAttemptId === launch.reviewerLaunchAttemptId
        );
}

/** The launch prepared at this timeline entry, or null when its control artifact is absent or bound to something else. */
export function readPreparedReviewerLaunch(
    lane: LaunchedReviewLane,
    candidate: LaunchInvocationCandidate,
    preparedEventIndex: number
): PreparedReviewerLaunch | null {
    const event = lane.lines[preparedEventIndex].record;
    if (!event || String(event.event_type || '').trim() !== 'REVIEWER_LAUNCH_PREPARED') {
        return null;
    }
    const { reviewContextSha256, routingEventSha256 } = candidate;
    const integrity = isPlainRecord(event.integrity) ? event.integrity : null;
    const details = isPlainRecord(event.details) ? event.details : {};
    const preparedLaunchEventSha256 = String(integrity?.event_sha256 || '').trim().toLowerCase();
    const artifactPath = resolvePreparedLaunchArtifactPath(lane, candidate, {
        eventIndex: preparedEventIndex,
        eventSha256: preparedLaunchEventSha256,
        artifactPath: details.reviewer_launch_artifact_path
    });
    const publication = readLaunchArtifact(artifactPath);
    if (!publication) {
        return null;
    }
    const { artifact, sha256: artifactSha256 } = publication;
    const artifactReviewContextSha256 = getArtifactStringField(
        artifact,
        'review_context_sha256',
        'reviewContextSha256'
    ).toLowerCase();
    const preparedEventReviewContextSha256 = String(
        details.review_context_sha256 || details.reviewContextSha256 || ''
    ).trim().toLowerCase();
    const launch: PreparedReviewerLaunch = {
        preparedEventIndex,
        preparedDetails: details,
        preparedLaunchEventSha256,
        artifactPath,
        artifact,
        artifactSha256,
        reviewerIdentity: getArtifactStringField(
            artifact,
            'reviewer_identity',
            'reviewerIdentity',
            'reviewer_session_id',
            'reviewerSessionId'
        ),
        reviewContextSha256,
        routingEventSha256,
        launchBindingSha256: getArtifactStringField(
            artifact,
            'launch_binding_sha256',
            'launchBindingSha256'
        ).toLowerCase(),
        reviewerLaunchAttemptId: getArtifactStringField(
            artifact,
            'reviewer_launch_attempt_id',
            'reviewerLaunchAttemptId'
        )
    };
    const preparedAttemptId = getArtifactStringField(
        details,
        'reviewer_launch_attempt_id',
        'reviewerLaunchAttemptId'
    );
    const bound = isLaunchArtifactOfLane(lane, launch)
        && timelineHasMatchingReviewerRoutingEventSha({
            lines: lane.lines,
            taskId: lane.taskId,
            reviewType: lane.reviewType,
            reviewerIdentity: launch.reviewerIdentity,
            plannedReviewerIdentity: lane.plannedReviewerIdentity,
            routingEventSha256
        })
        && findReviewerRoutingEventIndexBySha(lane.lines, lane.reviewType, routingEventSha256) > lane.restartBoundaryIndex
        && artifactReviewContextSha256 === reviewContextSha256
        && preparedEventReviewContextSha256 === reviewContextSha256
        && getArtifactStringField(artifact, 'routing_event_sha256', 'routingEventSha256').toLowerCase() === routingEventSha256
        && isPreparedEventOfLaunch(lane, launch, preparedAttemptId);
    return bound ? launch : null;
}
