import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import {
    getReviewFollowUpTaskClosurePolicySnapshotViolations,
    resolveReviewFollowUpTaskClosurePolicy,
    type ReviewFollowUpTaskClosurePolicySnapshot
} from '../../core/review-follow-up-task-closure-policy';
import { confirmReviewFollowUpTaskClosurePolicy } from '../../gates/review/review-findings-disposition-evidence';
import { joinOrchestratorPath } from '../../gates/shared/helpers';
import type { getTaskModeEvidence } from '../../gates/task-mode';
import type { ReportTaskDetail, ReportTaskQueueRow } from './types';

function readFrozenTaskClosurePolicy(
    taskModeEvidence: ReturnType<typeof getTaskModeEvidence>
): ReviewFollowUpTaskClosurePolicySnapshot | null {
    if (
        taskModeEvidence.evidence_status !== 'PASS'
        || taskModeEvidence.profile_policy_snapshot_status !== 'PASS'
    ) {
        return null;
    }
    const profilePolicySnapshot = taskModeEvidence.profile_policy_snapshot;
    if (!profilePolicySnapshot || typeof profilePolicySnapshot !== 'object' || Array.isArray(profilePolicySnapshot)) {
        return null;
    }
    const candidate = profilePolicySnapshot.review_follow_up_task_closure_policy;
    if (getReviewFollowUpTaskClosurePolicySnapshotViolations(candidate).length > 0) {
        return null;
    }
    const policy = candidate as ReviewFollowUpTaskClosurePolicySnapshot;
    return {
        ...policy,
        diagnostics: [...policy.diagnostics]
    };
}

export function buildTaskClosurePolicyDetail(
    repoRoot: string,
    taskRow: ReportTaskQueueRow | null,
    taskRows: readonly ReportTaskQueueRow[],
    taskModeEvidence: ReturnType<typeof getTaskModeEvidence>
): ReportTaskDetail['review_follow_up_task_closure_policy'] {
    // Read as task-mode entry reads it, so an unconfirmed row shows no drift against its fail-closed snapshot.
    const parsed = resolveReviewFollowUpTaskClosurePolicy(
        taskRow?.notes,
        taskRow
            ? {
                taskId: taskRow.task_id,
                taskRows: taskRows.map((candidate) => ({
                    taskId: candidate.task_id,
                    notes: candidate.notes || null
                }))
            }
            : undefined
    );
    const stored = taskRow ? confirmReviewFollowUpTaskClosurePolicy(parsed, {
        repoRoot, orchestratorRoot: joinOrchestratorPath(repoRoot, ''), taskId: taskRow.task_id,
        readTaskNotes: (rowTaskId) => taskRows.find((candidate) => candidate.task_id === rowTaskId)?.notes || null
    }) : parsed;
    const frozen = readFrozenTaskClosurePolicy(taskModeEvidence);
    const effective = frozen || stored;
    const driftDetected = Boolean(
        frozen
        && (
            frozen.eligible !== stored.eligible
            || frozen.configured !== stored.configured
            || frozen.valid !== stored.valid
            || frozen.provenance !== stored.provenance
            || frozen.skip_low_findings !== stored.skip_low_findings
            || frozen.forbid_child_tasks !== stored.forbid_child_tasks
        )
    );
    const completed = taskRow?.status_token === 'DONE';
    const state: ReportTaskDetail['review_follow_up_task_closure_policy']['state'] = !stored.eligible
        ? 'inapplicable'
        : !stored.valid
            ? 'invalid'
            : completed
                ? 'completed'
                : driftDetected
                    ? 'pending_next_cycle'
                    : 'editable';
    const editable = stored.eligible && stored.valid && !completed;
    const editableReason = editable
        ? null
        : completed
            ? 'Completed tasks cannot be changed retroactively.'
            : stored.diagnostics.join(' ') || 'Closure policy metadata is unavailable.';
    const diagnostics = [...new Set([
        ...stored.diagnostics,
        ...(frozen?.diagnostics || []),
        ...(driftDetected
            ? ['Stored task metadata differs from the frozen current-cycle policy; the persisted values apply on the next task-mode entry.']
            : [])
    ])];
    return {
        stored,
        effective,
        effective_source: frozen ? 'task_mode_profile_policy_snapshot' : 'task_metadata',
        state,
        editable,
        editable_reason: editableReason,
        metadata_path: TASK_QUEUE_FILENAME,
        drift_detected: driftDetected,
        diagnostics
    };
}
