import type { RecoverableFileTransaction } from '../../core/recoverable-file-transaction';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import { normalizePath, stringSha256 } from '../shared/helpers';
import {
    readPublishedFollowUpArtifactBytes,
    restorePublishedFollowUpArtifact,
    tryWriteFollowUpArtifact
} from './review-follow-up-artifact-files';
import type { PreparedFollowUpLane } from './review-follow-up-lane-preparation';
import {
    buildAlreadyPublishedResult,
    buildBlockedResult,
    buildFollowUpArtifact,
    buildMaterializationItems,
    formatMaterializationOutput,
    type MaterializedTaskReference,
    type ReviewFindingsFollowUpTaskMaterializationResult,
    type ReviewFindingsFollowUpTasksArtifact,
    type ReviewFollowUpMaterializationStatus
} from './review-follow-up-materialization-result';
import { materializeTaskQueueRows, type TaskQueueMaterializationResult } from './review-follow-up-queue-materialization';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

export interface CommitFollowUpLaneOptions {
    confirmedUnmaterializedReviewTypes?: readonly string[];
    // Runs after every lane artifact is published; a returned violation rolls the
    // whole commit back like a publication failure.
    afterPublish?: (childTaskId: string | null) => string | null;
}

interface JournaledGroupedPublication {
    transaction: RecoverableFileTransaction;
    stageQueue: (content: string) => void;
    recovering: boolean;
    createdAtUtc: string;
    artifactHashes: Map<string, string | null>;
}

interface PublishedArtifact {
    artifactPath: string;
    previousBytes: Buffer | null;
}

interface LaneOutcome {
    lane: PreparedFollowUpLane;
    status: ReviewFollowUpMaterializationStatus;
    created: MaterializedTaskReference[];
    reused: MaterializedTaskReference[];
}

/** Results for lanes that publish nothing because the queue step refused, failed or found an earlier publication. */
function unpublishedLaneResults(
    repoRoot: string, lanes: readonly PreparedFollowUpLane[], queueResult: TaskQueueMaterializationResult
): ReviewFindingsFollowUpTaskMaterializationResult[] | null {
    const { previous_publication: previous, outcome, error_message: error } = queueResult;
    if (previous && outcome === 'already_materialized') {
        return lanes.map(lane => buildAlreadyPublishedResult(lane, previous.child_task_id));
    }
    if (queueResult.prerequisite_failed) {
        return lanes.map(lane => ({
            status: 'BLOCKED', task_id: lane.taskId, review_type: lane.reviewType, artifact_path: normalizePath(lane.artifactPath),
            created_task_ids: [], reused_task_ids: [], violations: [error!],
            prerequisite_failed: true, output_lines: [error!]
        }));
    }
    if (!['task_file_missing', 'task_not_found', 'write_failed'].includes(outcome)) return null;
    const violation = `TASK.md follow-up task materialization failed: ${outcome}${error ? ` (${error})` : ''}.`;
    return lanes.map((lane) => ({
        ...buildBlockedResult(repoRoot, lane, buildMaterializationItems(lane.baseItems, lane.obligations, queueResult), [violation]),
        ...(queueResult.admission_refusal_code ? { admission_refusal_code: queueResult.admission_refusal_code } : {})
    }));
}

function rollbackTaskQueueRows(taskPath: string, rollbackContent: string | null): string | null {
    if (rollbackContent === null) {
        return null;
    }
    try {
        writeTaskQueueFile(taskPath, rollbackContent);
        return null;
    } catch (error) {
        return `TASK.md rollback failed after follow-up artifact write failure: ${error instanceof Error ? error.message : String(error)}.`;
    }
}

function rollBackPublication(
    repoRoot: string,
    lanes: readonly PreparedFollowUpLane[],
    queueResult: TaskQueueMaterializationResult,
    published: PublishedArtifact[],
    failureViolation: string
): ReviewFindingsFollowUpTaskMaterializationResult[] {
    // Restore lanes already published by this run so no lane artifact keeps
    // claiming a TASK.md binding that the rollback below removes.
    const restoreViolations = published.reverse()
        .map((entry) => restorePublishedFollowUpArtifact(entry.artifactPath, entry.previousBytes, repoRoot))
        .filter((violation): violation is string => Boolean(violation));
    const rollbackViolation = rollbackTaskQueueRows(queueResult.task_path, queueResult.rollback_content);
    const rollbackNote = rollbackViolation
        || (queueResult.rollback_content === null
            ? 'No TASK.md rollback was required after follow-up artifact write failure.'
            : 'TASK.md changes were rolled back after follow-up artifact write failure.');
    // Rows removed by the rollback no longer count as created children.
    const children = rollbackViolation ? queueResult : { created: [], reused: queueResult.reused };
    const restoreNotes = published.length > 0 && restoreViolations.length === 0
        ? [`${published.length} lane follow-up artifact(s) published by this run were restored.`]
        : [];
    return lanes.map((lane) => buildBlockedResult(
        repoRoot, lane, buildMaterializationItems(lane.baseItems, lane.obligations, children),
        [failureViolation, rollbackNote, ...restoreViolations, ...restoreNotes]
    ));
}

function resolveLaneOutcome(lane: PreparedFollowUpLane, queueResult: TaskQueueMaterializationResult): LaneOutcome {
    const fingerprints = new Set(lane.obligations.map((obligation) => obligation.fingerprint));
    const created = queueResult.created.filter((item) => fingerprints.has(item.fingerprint));
    const reused = queueResult.reused.filter((item) => fingerprints.has(item.fingerprint));
    return {
        lane,
        status: lane.obligations.length === 0
            ? 'NOT_REQUIRED'
            : (created.length > 0 ? 'MATERIALIZED' : 'ALREADY_MATERIALIZED'),
        created,
        reused
    };
}

function buildLaneArtifact(
    repoRoot: string, { lane, status }: LaneOutcome, context: FollowUpMaterializationContext,
    queueResult: TaskQueueMaterializationResult, recovering: boolean
): ReviewFindingsFollowUpTasksArtifact {
    // Recovery repeats the first publication, whose child was created rather than reused.
    const recoveringCreatedLane = recovering && lane.obligations.length > 0;
    const artifact = buildFollowUpArtifact(
        repoRoot,
        lane,
        recoveringCreatedLane ? 'MATERIALIZED' : status,
        buildMaterializationItems(lane.baseItems, lane.obligations,
            recoveringCreatedLane ? { created: queueResult.reused, reused: [] } : queueResult),
        []
    );
    if (context.task_profile_source === 'by_severity' && queueResult.assignedProfile) {
        artifact.materialization_policy.task_profile = queueResult.assignedProfile;
    }
    if (lane.retainedReviews?.length) artifact.retained_reviews = lane.retainedReviews;
    return artifact;
}

function publishJournaledArtifact(
    journal: JournaledGroupedPublication, lane: PreparedFollowUpLane, artifact: ReviewFindingsFollowUpTasksArtifact
): void {
    const bytes = JSON.stringify({ ...artifact, created_at_utc: journal.createdAtUtc }, null, 2) + '\n';
    if (!journal.recovering) {
        journal.transaction.write(lane.artifactPath, bytes);
    } else if (!readPublishedFollowUpArtifactBytes(lane.artifactPath)?.equals(Buffer.from(bytes, 'utf8'))) {
        throw new Error('Existing grouped artifact differs from the canonical first publication: ' + normalizePath(lane.artifactPath));
    }
    journal.artifactHashes.set(lane.reviewType, stringSha256(bytes));
}

function buildPublishedLaneResult(
    repoRoot: string, { lane, status, created, reused }: LaneOutcome, context: FollowUpMaterializationContext,
    assignedProfile: string | undefined
): ReviewFindingsFollowUpTaskMaterializationResult {
    return {
        status,
        task_id: lane.taskId,
        review_type: lane.reviewType,
        artifact_path: normalizePath(lane.artifactPath),
        created_task_ids: [...new Set(created.map((item) => item.task_id))],
        reused_task_ids: [...new Set(reused.map((item) => item.task_id))],
        violations: [],
        output_lines: [
            ...formatMaterializationOutput({
                repoRoot,
                taskId: lane.taskId,
                status,
                action: status === 'NOT_REQUIRED'
                    ? 'Continue through the navigator; no deferred review findings required follow-up tasks.'
                    : 'Continue through the navigator with review follow-up tasks linked in TASK.md.',
                reason: status === 'MATERIALIZED'
                    ? `${created.length} follow-up task(s) created.`
                    : (status === 'ALREADY_MATERIALIZED'
                        ? `${reused.length} follow-up task(s) already linked.`
                        : 'Disposition artifact contained no create_follow_up obligations.'),
                artifactPath: lane.artifactPath,
                violations: []
            }),
            `FollowUpTaskProfile: ${assignedProfile || context.task_profile || '<unavailable>'} ` +
            `(source=${context.task_profile_source}, ` +
            `parent=${context.parent_profile || '<unavailable>'})`,
            ...context.diagnostics.map((diagnostic) => `FollowUpTaskProfileDiagnostic: ${diagnostic}`)
        ]
    };
}

/** Writes the queue rows, then one artifact per lane. Without a journal a failed artifact rolls the whole commit back. */
export function publishPreparedFollowUpLanes(
    repoRoot: string,
    lanes: readonly PreparedFollowUpLane[],
    commitOptions: CommitFollowUpLaneOptions,
    journal?: JournaledGroupedPublication
): ReviewFindingsFollowUpTaskMaterializationResult[] {
    const { materializationContext } = lanes[0];
    const queueResult = materializeTaskQueueRows({
        repoRoot,
        lanes,
        materializationContext,
        confirmedUnmaterializedReviewTypes: commitOptions.confirmedUnmaterializedReviewTypes,
        stageFirstQueueWrite: journal?.stageQueue
    });
    const unpublished = unpublishedLaneResults(repoRoot, lanes, queueResult);
    if (unpublished) return unpublished;

    const outcomes = lanes.map((lane) => resolveLaneOutcome(lane, queueResult));
    const published: PublishedArtifact[] = [];
    const rollBack = (violation: string) => rollBackPublication(repoRoot, lanes, queueResult, published, violation);
    for (const outcome of outcomes) {
        const { lane } = outcome;
        const artifact = buildLaneArtifact(
            repoRoot, outcome, materializationContext, queueResult, Boolean(journal?.recovering)
        );
        if (journal) {
            publishJournaledArtifact(journal, lane, artifact);
            continue;
        }
        const previousBytes = readPublishedFollowUpArtifactBytes(lane.artifactPath);
        const writeViolation = tryWriteFollowUpArtifact(
            lane.artifactPath, artifact, repoRoot, 'Review findings follow-up materialization artifact'
        );
        if (writeViolation) {
            return rollBack(writeViolation);
        }
        published.push({ artifactPath: lane.artifactPath, previousBytes });
    }
    const afterPublishViolation = commitOptions.afterPublish?.(queueResult.reused[0]?.task_id || null);
    if (afterPublishViolation) return rollBack(afterPublishViolation);
    return outcomes.map((outcome) => buildPublishedLaneResult(
        repoRoot, outcome, materializationContext, queueResult.assignedProfile
    ));
}
