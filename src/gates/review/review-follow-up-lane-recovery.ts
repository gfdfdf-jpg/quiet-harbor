import * as path from 'node:path';

import { parseOperatorConfirmationYes, validateFreshOperatorConfirmation } from '../../core/operator-confirmation';
import { appendMandatoryTaskEvent } from '../../gate-runtime/task-events';
import { joinOrchestratorPath, normalizePath } from '../shared/helpers';
import { normalizeText } from './review-follow-up-input-files';
import type { PreparedFollowUpLane } from './review-follow-up-lane-preparation';
import { isReviewTypeToken } from './review-follow-up-lane-target';
import { REVIEW_FOLLOW_UP_LANES_RECOVERED_EVENT_TYPE } from './review-follow-up-lineage';

export const OPERATOR_CONFIRMED_UNMATERIALIZED_LANES_OPTION = '--operator-confirmed-unmaterialized-lanes';
const UNMATERIALIZED_LANE_RECOVERY_CONFIRMATION_MAX_AGE_MS = 10 * 60 * 1000;
const UNMATERIALIZED_LANE_RECOVERY_INSTRUCTION =
    'Ask the operator to confirm that the listed lanes never had a follow-up artifact in this review cycle ' +
    '(it was never published, not deleted). Only after that approval rerun with --operator-confirmed yes and ' +
    '--operator-confirmed-at-utc "<ISO-8601 timestamp of the approval>". Do not edit evidence or TASK.md registries.';

/** Operator confirmation as supplied on the command line. */
export interface UnmaterializedLaneConfirmation {
    // Operator-confirmed recovery for lanes that were never materialized into the
    // existing current-group child. Requires genuine, fresh operator confirmation.
    operatorConfirmedUnmaterializedLanes?: readonly string[];
    operatorConfirmed?: unknown;
    operatorConfirmedAtUtc?: unknown;
}

export interface UnmaterializedLaneRecovery {
    reviewTypes: string[];
    confirmedAtUtc: string | null;
    violations: string[];
}

export function resolveUnmaterializedLaneRecovery(
    options: UnmaterializedLaneConfirmation,
    batchReviewTypes: readonly string[]
): UnmaterializedLaneRecovery {
    const reviewTypes = [...new Set((options.operatorConfirmedUnmaterializedLanes || [])
        .map((reviewType) => normalizeText(reviewType).toLowerCase())
        .filter(Boolean))].sort();
    const instruction = UNMATERIALIZED_LANE_RECOVERY_INSTRUCTION;
    const confirmationSupplied = options.operatorConfirmed !== undefined || options.operatorConfirmedAtUtc !== undefined;
    if (reviewTypes.length === 0) {
        return {
            reviewTypes,
            confirmedAtUtc: null,
            violations: confirmationSupplied
                ? [`--operator-confirmed applies to follow-up materialization only with ${OPERATOR_CONFIRMED_UNMATERIALIZED_LANES_OPTION}.`]
                : []
        };
    }
    const violations = reviewTypes.flatMap((reviewType) => (
        !isReviewTypeToken(reviewType)
            ? [`Operator-confirmed lane '${reviewType}' is not a valid review type.`]
            : (batchReviewTypes.includes(reviewType)
                ? []
                : [`Operator-confirmed lane '${reviewType}' is not part of this --review-types batch.`])
    ));
    const actionLabel = 'Grouped review follow-up lane recovery';
    try {
        const rawConfirmed = String(options.operatorConfirmed ?? '').trim();
        const confirmed = rawConfirmed ? parseOperatorConfirmationYes(rawConfirmed) : false;
        const confirmedAtUtc = String(options.operatorConfirmedAtUtc ?? '').trim();
        if (confirmed && confirmedAtUtc && Number.isFinite(Date.parse(confirmedAtUtc))
            && Date.now() - Date.parse(confirmedAtUtc) > UNMATERIALIZED_LANE_RECOVERY_CONFIRMATION_MAX_AGE_MS) {
            throw new Error(
                `${actionLabel} operator confirmation is stale (older than ten minutes); ask the user for fresh approval. ` +
                instruction
            );
        }
        validateFreshOperatorConfirmation({
            actionLabel,
            confirmed,
            confirmedAtUtc,
            requireConfirmedAtUtc: true,
            instruction
        });
        return { reviewTypes, confirmedAtUtc, violations };
    } catch (error) {
        return {
            reviewTypes, confirmedAtUtc: null,
            violations: [...violations, error instanceof Error ? error.message : String(error)]
        };
    }
}

/** Records the confirmed recovery after its artifacts are published. A returned violation rolls that publication back. */
export function recordUnmaterializedLaneRecovery(
    repoRoot: string, lanes: readonly PreparedFollowUpLane[], recovery: UnmaterializedLaneRecovery, childTaskId: string | null
): string | null {
    const { taskId, materializationContext: context } = lanes[0];
    try {
        appendMandatoryTaskEvent(
            joinOrchestratorPath(repoRoot, ''),
            taskId,
            REVIEW_FOLLOW_UP_LANES_RECOVERED_EVENT_TYPE,
            'PASS',
            'Operator-confirmed never-materialized review lanes were bound to the current grouped follow-up task.',
            {
                task_id: taskId,
                child_task_id: childTaskId,
                recovered_review_types: recovery.reviewTypes,
                batch_review_types: lanes.map((lane) => lane.reviewType),
                recovered_artifact_paths: lanes
                    .filter((lane) => recovery.reviewTypes.includes(lane.reviewType))
                    .map((lane) => normalizePath(path.relative(repoRoot, lane.artifactPath))),
                materialization_mode: context.mode,
                snapshot_hash: context.snapshot_hash,
                cycle_id: context.cycle_id,
                group_fingerprint: context.group_fingerprint,
                preflight_sha256: context.preflight_sha256,
                compile_gate_timestamp: context.compile_gate_timestamp,
                operator_confirmed_at_utc: recovery.confirmedAtUtc
            },
            { actor: 'orchestrator' }
        );
        return null;
    } catch (error) {
        return `Operator-confirmed lane recovery event could not be recorded: ${error instanceof Error ? error.message : String(error)}`;
    }
}
