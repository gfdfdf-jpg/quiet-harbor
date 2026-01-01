import * as fs from 'node:fs';
import * as path from 'node:path';

import { assertCanonicalTaskId } from '../../core/task-ids';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { buildOperatorNextActionBlock } from '../shared/operator-action-output';
import { tryWriteFollowUpArtifact } from './review-follow-up-artifact-files';
import {
    getReviewFindingsFollowUpTasksArtifactPath,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
} from './review-follow-up-artifact-identity';
import {
    buildReviewFollowUpAttemptInputSha256,
    buildReviewFollowUpBlockedAttemptRecord,
    getReviewFollowUpBlockedAttemptPath,
    type ReviewFollowUpAttemptBindingInput
} from './review-follow-up-attempt-binding';
import type { GroupedAdmissionRefusalCode } from './review-follow-up-grouped-admission';
import { commitPreparedFollowUpLanes } from './review-follow-up-grouped-publication';
import { normalizeText, resolveInputPathInsideRepo } from './review-follow-up-input-files';
import { prepareFollowUpLane, type PreparedFollowUpLane } from './review-follow-up-lane-preparation';
import {
    OPERATOR_CONFIRMED_UNMATERIALIZED_LANES_OPTION,
    recordUnmaterializedLaneRecovery,
    resolveUnmaterializedLaneRecovery,
    type UnmaterializedLaneConfirmation,
    type UnmaterializedLaneRecovery
} from './review-follow-up-lane-recovery';
import {
    assertReviewTypeToken,
    getFallbackArtifactPath,
    type MaterializeReviewFindingsFollowUpTasksOptions
} from './review-follow-up-lane-target';
import { REVIEW_FOLLOW_UP_LANES_RECOVERED_EVENT_TYPE } from './review-follow-up-lineage';
import {
    buildBlockedResult,
    formatMaterializationOutput,
    type ReviewFindingsFollowUpTaskMaterializationResult,
    type ReviewFindingsFollowUpTasksArtifact,
    type ReviewFollowUpMaterializationStatus
} from './review-follow-up-materialization-result';
import { buildObligations, type ReviewFindingsFollowUpTaskMaterializationItem } from './review-follow-up-obligations';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

export {
    buildObligations,
    getReviewFindingsFollowUpTasksArtifactPath,
    OPERATOR_CONFIRMED_UNMATERIALIZED_LANES_OPTION,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE,
    REVIEW_FOLLOW_UP_LANES_RECOVERED_EVENT_TYPE
};
export type {
    FollowUpMaterializationContext,
    GroupedAdmissionRefusalCode,
    MaterializeReviewFindingsFollowUpTasksOptions,
    ReviewFindingsFollowUpTaskMaterializationItem,
    ReviewFindingsFollowUpTaskMaterializationResult,
    ReviewFindingsFollowUpTasksArtifact
};

export interface MaterializeReviewFindingsFollowUpTaskBatchOptions extends UnmaterializedLaneConfirmation {
    repoRoot: string;
    taskId: string;
    reviewTypes: readonly string[];
    reviewsRoot?: string | null;
}

export interface ReviewFindingsFollowUpTaskBatchMaterializationResult {
    status: ReviewFollowUpMaterializationStatus;
    task_id: string;
    review_types: string[];
    artifact_paths: string[];
    created_task_ids: string[];
    reused_task_ids: string[];
    violations: string[];
    output_lines: string[];
    lane_results: ReviewFindingsFollowUpTaskMaterializationResult[];
    admission_refusal_code?: GroupedAdmissionRefusalCode;
}

export const REVIEW_FOLLOW_UP_BATCH_MAX_LANES = 64;

export function parseReviewFollowUpBatchReviewTypes(value: unknown): string[] {
    return [...new Set(String(value ?? '').split(',')
        .map((reviewType) => reviewType.trim().toLowerCase())
        .filter(Boolean))];
}

export function materializeReviewFindingsFollowUpTasks(
    options: MaterializeReviewFindingsFollowUpTasksOptions
): ReviewFindingsFollowUpTaskMaterializationResult {
    const prepared = prepareFollowUpLane(options);
    return prepared.blocked || commitPreparedFollowUpLanes(path.resolve(options.repoRoot || '.'), [prepared.lane])[0];
}

function resolveFollowUpAttemptBindingInput(params: {
    repoRoot: string;
    taskId: string;
    reviewTypes: readonly string[];
    reviewsRoot?: string | null;
}): ReviewFollowUpAttemptBindingInput | null {
    try {
        return {
            repoRoot: params.repoRoot,
            reviewsRoot: params.reviewsRoot
                ? resolveInputPathInsideRepo(params.repoRoot, params.reviewsRoot, 'ReviewsRoot')
                : joinOrchestratorPath(params.repoRoot, path.join('runtime', 'reviews')),
            taskId: assertCanonicalTaskId(normalizeText(params.taskId)),
            reviewTypes: params.reviewTypes.map((reviewType) => assertReviewTypeToken(normalizeText(reviewType).toLowerCase()))
        };
    } catch {
        return null;
    }
}

function recordFollowUpAttemptOutcome(params: {
    input: ReviewFollowUpAttemptBindingInput | null;
    inputSha256: string | null;
    result: ReviewFindingsFollowUpTaskBatchMaterializationResult;
    confirmedReviewTypes: readonly string[];
}): void {
    // Only the exact standard batch command that the navigator prescribes is ever
    // recorded, so explicit paths, another reviews root or the single-lane form can
    // never change what the navigator prescribes.
    if (!params.input || params.result.lane_results.some(lane => lane.prerequisite_failed)) return;
    const standardReviewsRoot = joinOrchestratorPath(params.input.repoRoot, path.join('runtime', 'reviews'));
    if (path.resolve(params.input.reviewsRoot) !== path.resolve(standardReviewsRoot)) return;
    const recordPath = getReviewFollowUpBlockedAttemptPath(params.input.reviewsRoot, params.input.taskId);
    const refusalCode = params.result.status === 'BLOCKED' ? params.result.admission_refusal_code : undefined;
    if (refusalCode && params.inputSha256) {
        // The record only lets the navigator stop repeating a command that grouped
        // registry or reuse admission already refused against the same inputs; it
        // never authorizes materialization.
        tryWriteFollowUpArtifact(recordPath, buildReviewFollowUpBlockedAttemptRecord({
            taskId: params.input.taskId,
            reviewTypes: params.input.reviewTypes,
            reviewsRoot: normalizePath(path.relative(params.input.repoRoot, params.input.reviewsRoot)),
            confirmedReviewTypes: params.confirmedReviewTypes,
            refusalCode,
            inputSha256: params.inputSha256,
            violations: params.result.violations
        }), params.input.repoRoot, 'Review follow-up blocked attempt record');
        return;
    }
    try {
        // Any other outcome clears an earlier record so the navigator keeps
        // prescribing the command, as it did before records existed.
        if (fs.existsSync(recordPath)) fs.unlinkSync(recordPath);
    } catch {
        // A stale record cannot match changed inputs, so a failed cleanup is harmless.
    }
}

function combineBatchLaneResults(params: {
    repoRoot: string;
    taskId: string;
    reviewTypes: readonly string[];
    laneResults: readonly ReviewFindingsFollowUpTaskMaterializationResult[];
}): ReviewFindingsFollowUpTaskBatchMaterializationResult {
    const { laneResults } = params;
    const blockedLanes = laneResults.filter((result) => result.status === 'BLOCKED');
    const violations = blockedLanes.flatMap((result) => result.violations.map((violation) => `[${result.review_type}] ${violation}`));
    const status: ReviewFollowUpMaterializationStatus = (['BLOCKED', 'MATERIALIZED', 'ALREADY_MATERIALIZED'] as const)
        .find((candidate) => laneResults.some((result) => result.status === candidate)) || 'NOT_REQUIRED';
    const createdTaskIds = [...new Set(laneResults.flatMap((result) => result.created_task_ids))];
    const reusedTaskIds = [...new Set(laneResults.flatMap((result) => result.reused_task_ids))];
    const detailsPath = (blockedLanes[0] || laneResults[0])?.artifact_path
        || getFallbackArtifactPath(params.repoRoot, params.taskId, params.reviewTypes[0] || 'unknown-review');
    const profileLines = status === 'BLOCKED'
        ? []
        : (laneResults[0]?.output_lines || []).filter((line) => (
            line.startsWith('FollowUpTaskProfile: ') || line.startsWith('FollowUpTaskProfileDiagnostic: ')
        ));
    const refusalCode = blockedLanes[0]?.admission_refusal_code;
    return {
        status,
        task_id: params.taskId,
        review_types: [...params.reviewTypes],
        artifact_paths: laneResults.map((result) => result.artifact_path),
        created_task_ids: createdTaskIds,
        reused_task_ids: reusedTaskIds,
        violations,
        ...(refusalCode && blockedLanes.every((result) => result.admission_refusal_code === refusalCode)
            ? { admission_refusal_code: refusalCode }
            : {}),
        output_lines: [
            ...formatMaterializationOutput({
                repoRoot: params.repoRoot,
                taskId: params.taskId,
                status,
                action: status === 'BLOCKED'
                    ? 'Resolve review findings follow-up materialization blockers, then rerun this gate for the same review lanes.'
                    : 'Continue through the navigator with review follow-up tasks linked in TASK.md.',
                reason: status === 'BLOCKED'
                    ? violations.join(' ')
                    : `${laneResults.length} review lane(s) bound to grouped follow-up task(s) ` +
                        `${[...createdTaskIds, ...reusedTaskIds.filter((taskId) => !createdTaskIds.includes(taskId))]
                            .join(', ') || '<none>'}.`,
                artifactPath: detailsPath,
                violations
            }),
            `ReviewTypes: ${params.reviewTypes.join(', ')}`,
            ...laneResults.map((result) => (
                `LaneResult: ${result.review_type} ${result.status} ${normalizePath(result.artifact_path)}`
            )),
            ...profileLines
        ],
        lane_results: [...laneResults]
    };
}

function buildRejectedBatchInputResult(params: {
    taskId: string;
    reviewTypes: readonly string[];
    violations: readonly string[];
}): ReviewFindingsFollowUpTaskBatchMaterializationResult {
    return {
        status: 'BLOCKED',
        task_id: params.taskId,
        review_types: [...params.reviewTypes],
        artifact_paths: [],
        created_task_ids: [],
        reused_task_ids: [],
        violations: [...params.violations],
        output_lines: [
            ...buildOperatorNextActionBlock({
                status: 'BLOCKED',
                gate: 'review-findings-follow-up-tasks',
                action: 'Correct the --review-types lane list, then rerun this gate.',
                reason: params.violations.join(' '),
                command: null,
                commandReference: 'fix the lane list before retrying materialization'
            }),
            '',
            'REVIEW_FINDINGS_FOLLOW_UP_TASKS_BLOCKED',
            'Violations:',
            ...params.violations.map((violation) => `- ${violation}`)
        ],
        lane_results: []
    };
}

/**
 * Materializes the deferred items of several review lanes into one grouped child
 * in one TASK.md transaction. Each lane passes the same source, receipt, cycle and
 * required-review checks as a single-lane run before anything is written. An
 * existing current child keeps the strict per-lane registry and reuse checks.
 */
export function materializeReviewFindingsFollowUpTaskBatch(
    options: MaterializeReviewFindingsFollowUpTaskBatchOptions
): ReviewFindingsFollowUpTaskBatchMaterializationResult {
    const repoRoot = path.resolve(options.repoRoot || '.');
    const taskId = normalizeText(options.taskId);
    const reviewTypes = [...new Set(options.reviewTypes.map((reviewType) => normalizeText(reviewType).toLowerCase()))]
        .filter(Boolean)
        .sort();
    const inputViolations = [
        ...(reviewTypes.length === 0 ? ['At least one review type is required for follow-up materialization.'] : []),
        ...(reviewTypes.length > REVIEW_FOLLOW_UP_BATCH_MAX_LANES
            ? [`At most ${REVIEW_FOLLOW_UP_BATCH_MAX_LANES} review lanes can be materialized together.`]
            : []),
        ...(reviewTypes.includes('recorded-out-of-scope')
            ? ['recorded-out-of-scope follow-ups are materialized separately with --review-type recorded-out-of-scope.']
            : [])
    ];
    if (inputViolations.length > 0) {
        return buildRejectedBatchInputResult({ taskId, reviewTypes, violations: inputViolations });
    }
    const recovery = resolveUnmaterializedLaneRecovery(options, reviewTypes);
    if (recovery.violations.length > 0) {
        // A missing, stale or invalid confirmation writes nothing and records no attempt.
        return buildRejectedBatchInputResult({ taskId, reviewTypes, violations: recovery.violations });
    }
    const attemptInput = resolveFollowUpAttemptBindingInput({
        repoRoot, taskId, reviewTypes, reviewsRoot: options.reviewsRoot
    });
    const attemptInputSha256 = attemptInput ? buildReviewFollowUpAttemptInputSha256(attemptInput) : null;
    const result = materializePreparedFollowUpTaskBatch({
        repoRoot, taskId, reviewTypes, reviewsRoot: options.reviewsRoot, attemptInput, recovery
    });
    recordFollowUpAttemptOutcome({
        input: attemptInput, inputSha256: attemptInputSha256, result, confirmedReviewTypes: recovery.reviewTypes
    });
    return result;
}

function materializePreparedFollowUpTaskBatch(params: {
    repoRoot: string;
    taskId: string;
    reviewTypes: readonly string[];
    reviewsRoot?: string | null;
    attemptInput: ReviewFollowUpAttemptBindingInput | null;
    recovery: UnmaterializedLaneRecovery;
}): ReviewFindingsFollowUpTaskBatchMaterializationResult {
    const { repoRoot, taskId, reviewTypes, attemptInput, recovery } = params;
    const combine = (laneResults: readonly ReviewFindingsFollowUpTaskMaterializationResult[]) => (
        combineBatchLaneResults({ repoRoot, taskId, reviewTypes, laneResults })
    );
    // Each lane uses its standard receipt path, exactly as the navigator checks
    // before it prescribes the batch.
    const preparations = reviewTypes.map((reviewType) => prepareFollowUpLane({
        repoRoot, taskId, reviewType, reviewsRoot: params.reviewsRoot,
        receiptPath: attemptInput
            ? path.join(attemptInput.reviewsRoot, `${attemptInput.taskId}-${reviewType}-receipt.json`)
            : null
    }));
    const blockedResults = preparations
        .map((preparation) => preparation.blocked)
        .filter((result): result is ReviewFindingsFollowUpTaskMaterializationResult => Boolean(result));
    if (blockedResults.length > 0) {
        return combine(blockedResults);
    }
    const lanes = preparations
        .map((preparation) => preparation.lane)
        .filter((lane): lane is PreparedFollowUpLane => Boolean(lane));
    const first = lanes[0].materializationContext;
    const recovering = recovery.reviewTypes.length > 0;
    if ((lanes.length > 1 || recovering) && (
        first.mode !== 'grouped_by_parent'
        || lanes.some(({ materializationContext }) => (
            materializationContext.mode !== first.mode
            || materializationContext.group_fingerprint !== first.group_fingerprint
            || materializationContext.snapshot_hash !== first.snapshot_hash
        ))
    )) {
        return combine(lanes.map((lane) => buildBlockedResult(repoRoot, lane, lane.baseItems, [
            'Several review lanes can be materialized together only in grouped_by_parent mode with one current group binding.'
        ])));
    }
    if (!recovering) {
        return combine(commitPreparedFollowUpLanes(repoRoot, lanes));
    }
    let recoveredChildTaskId: string | null = null;
    const combined = combine(commitPreparedFollowUpLanes(repoRoot, lanes, {
        confirmedUnmaterializedReviewTypes: recovery.reviewTypes,
        afterPublish: (childTaskId) => {
            recoveredChildTaskId = childTaskId;
            return recordUnmaterializedLaneRecovery(repoRoot, lanes, recovery, childTaskId);
        }
    }));
    if (combined.status === 'BLOCKED') {
        return combined;
    }
    return {
        ...combined,
        output_lines: [
            ...combined.output_lines,
            `OperatorConfirmedLaneRecovery: lanes=${recovery.reviewTypes.join(',')} child=${recoveredChildTaskId || '<unknown>'} ` +
            `confirmed_at_utc=${recovery.confirmedAtUtc} event=${REVIEW_FOLLOW_UP_LANES_RECOVERED_EVENT_TYPE}`
        ]
    };
}
