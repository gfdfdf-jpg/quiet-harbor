import * as fs from 'node:fs';
import * as path from 'node:path';

import { withTaskQueueStatusSyncLock } from '../../cli/commands/gate-flows/task/task-queue-sync';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { allocateParentDerivedTaskIds } from '../../core/task-id-allocation';
import { isReviewFindingsFollowUpTaskId } from '../../core/task-ids';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    replaceTaskMdTableCell,
    type CanonicalActiveTaskQueueRow
} from '../../core/task-md-table';
import { writeTaskQueueFile } from '../../core/task-queue/task-queue-repository';
import { normalizePath, stringSha256 } from '../shared/helpers';
import { getReviewFindingsFollowUpTasksArtifactPath } from './review-follow-up-artifact-identity';
import { resolveGroupedChildAdmission, type GroupedAdmissionRefusalCode } from './review-follow-up-grouped-admission';
import { resolveRetainedGroupedObligations } from './review-follow-up-history';
import { readJsonFile } from './review-follow-up-input-files';
import { prepareFollowUpLane, type PreparedFollowUpLane } from './review-follow-up-lane-preparation';
import { isParentFollowUpTaskId, type GroupedPublication } from './review-follow-up-lineage';
import type { MaterializedTaskReference } from './review-follow-up-materialization-result';
import { normalizeSha256, sha256JsonPayload, type FollowUpObligation } from './review-follow-up-obligations';
import {
    appendParentFollowUpNote,
    buildGroupedLaneNotes,
    buildGroupedSourceBindingSha256,
    buildGroupedTaskRow,
    buildPerFindingTaskRow,
    extractExistingFingerprint,
    extractGroupedLaneBindings,
    findInsertionLineIndex,
    followUpFixProfile,
    highestGroupedPriority,
    mergeRetainedReviewReferences,
    sourceParentNotes,
    type FollowUpMaterializationContext
} from './review-follow-up-queue-rows';
import { inspectGroupedRequiredReviews, type GroupedCompletionTimeline } from './review-follow-up-required-reviews';

export interface TaskQueueMaterializationResult {
    assignedProfile?: string;
    outcome:
        | 'updated'
        | 'already_materialized'
        | 'not_required'
        | 'task_file_missing'
        | 'task_not_found'
        | 'write_failed';
    task_path: string;
    created: MaterializedTaskReference[];
    reused: MaterializedTaskReference[];
    error_message: string | null;
    rollback_content: string | null;
    previous_publication?: GroupedPublication;
    prerequisite_failed?: boolean;
    // Set only for grouped-row registry and reuse admission refusals, which repeat
    // on unchanged inputs. Every other refusal and every failure leaves it unset.
    admission_refusal_code?: GroupedAdmissionRefusalCode;
}

interface FollowUpQueueRequest {
    repoRoot: string;
    lanes: readonly PreparedFollowUpLane[];
    materializationContext: FollowUpMaterializationContext;
    confirmedUnmaterializedReviewTypes?: readonly string[];
    stageFirstQueueWrite?: (content: string) => void;
}

/** TASK.md as read under the queue lock. Row changes go into lines and are rendered once. */
interface LockedTaskQueue {
    taskPath: string;
    original: string;
    lines: string[];
    rows: readonly CanonicalActiveTaskQueueRow[];
    parentRow: CanonicalActiveTaskQueueRow;
}

function queueResult(
    taskPath: string,
    outcome: TaskQueueMaterializationResult['outcome'],
    details: Partial<TaskQueueMaterializationResult> = {}
): TaskQueueMaterializationResult {
    return {
        outcome,
        task_path: normalizePath(taskPath),
        created: [],
        reused: [],
        error_message: null,
        rollback_content: null,
        ...details
    };
}

function writeFailed(
    taskPath: string, message: string, details: Partial<TaskQueueMaterializationResult> = {}
): TaskQueueMaterializationResult {
    return queueResult(taskPath, 'write_failed', { error_message: message, ...details });
}

function renderQueue(queue: LockedTaskQueue): string {
    return formatActiveTaskQueueTable(queue.lines.join(queue.original.includes('\r\n') ? '\r\n' : '\n'));
}

function referencesTo(taskId: string, obligations: readonly FollowUpObligation[]): MaterializedTaskReference[] {
    return obligations.map((obligation) => ({ task_id: taskId, fingerprint: obligation.fingerprint }));
}

function childTaskProfile(
    context: FollowUpMaterializationContext, parentRow: CanonicalActiveTaskQueueRow, obligations: readonly FollowUpObligation[]
): string {
    return context.task_profile_source === 'by_severity'
        ? followUpFixProfile(obligations) : context.task_profile || parentRow.profile;
}

function buildLinkedParentLine(
    parentRow: CanonicalActiveTaskQueueRow, lanes: readonly PreparedFollowUpLane[], childTaskIds: readonly string[]
): string | null {
    const notes = lanes.reduce(
        (current, lane) => appendParentFollowUpNote(current, childTaskIds, lane.artifactPath), parentRow.notes
    );
    return replaceTaskMdTableCell(parentRow.rawLine, 8, ` ${notes} `);
}

function frozenParentNotesViolation(
    parentRow: CanonicalActiveTaskQueueRow, context: FollowUpMaterializationContext
): string | null {
    const closurePolicy = context.review_follow_up_task_closure_policy;
    if (!isReviewFindingsFollowUpTaskId(parentRow.taskId) || !closurePolicy.eligible) return null;
    const expected = normalizeSha256(closurePolicy.source_notes_sha256);
    // The second form accepts an idempotent rerun after this parent already links its children.
    if (expected && (expected === stringSha256(parentRow.notes)
        || expected === stringSha256(sourceParentNotes(parentRow.notes)))) return null;
    return `Current TASK.md parent notes for '${parentRow.taskId}' do not match the frozen ` +
        'review follow-up closure-policy source_notes_sha256; descendant materialization is blocked.';
}

function canonicalLaneViolations(
    repoRoot: string, reviewsRoot: string, taskId: string,
    lanes: readonly PreparedFollowUpLane[], timeline: GroupedCompletionTimeline
): string[] {
    const obligationsSha256 = (lane: PreparedFollowUpLane) => sha256JsonPayload(lane.obligations.map(item => item.fingerprint).sort());
    return lanes.flatMap((lane) => {
        const receiptPath = path.join(reviewsRoot, `${taskId}-${lane.reviewType}-receipt.json`);
        const dispositionPath = path.join(reviewsRoot, `${taskId}-${lane.reviewType}-findings-disposition.json`);
        const canonical = prepareFollowUpLane({ repoRoot, taskId, reviewType: lane.reviewType, receiptPath }, true).lane;
        return !canonical || lane.receiptPath !== receiptPath || lane.dispositionArtifactPath !== dispositionPath
            || lane.artifactPath !== getReviewFindingsFollowUpTasksArtifactPath(dispositionPath)
            || (timeline.groupedCloseout && lane.receiptSha256 !== timeline.recordedReceipts.get(lane.reviewType))
            || buildGroupedSourceBindingSha256(lane) !== buildGroupedSourceBindingSha256(canonical)
            || lane.materializationContext.group_fingerprint !== canonical.materializationContext.group_fingerprint
            || obligationsSha256(lane) !== obligationsSha256(canonical)
            ? [`Grouped follow-up lane '${lane.reviewType}' does not match its canonical recorded receipt, disposition and obligations.`]
            : [];
    });
}

/**
 * Adds the obligations that bound lanes retain from earlier reviews to those lanes, activeLanes and obligations.
 * False means that a bound artifact cannot be authenticated at its registered path.
 */
function addRetainedObligations(
    repoRoot: string,
    lanes: readonly PreparedFollowUpLane[],
    bound: ReturnType<typeof extractGroupedLaneBindings>,
    activeLanes: PreparedFollowUpLane[],
    obligations: FollowUpObligation[]
): boolean {
    for (const lane of lanes.filter(candidate => bound.has(candidate.reviewType))) {
        const artifact = readJsonFile(lane.artifactPath, 'Bound grouped lane').value;
        const retained = artifact && resolveRetainedGroupedObligations({
            repoRoot, taskId: lane.taskId, reviewType: lane.reviewType, followUpArtifactPath: lane.artifactPath, artifact
        });
        if (!retained || path.resolve(repoRoot, bound.get(lane.reviewType)?.artifactPath || '') !== path.resolve(lane.artifactPath)) {
            return false;
        }
        if (retained.references.length) {
            lane.retainedReviews = mergeRetainedReviewReferences(lane.retainedReviews ?? [], retained.references);
            for (const item of lane.obligations) retained.obligations.delete(item.fingerprint);
            lane.obligations = [...lane.obligations, ...retained.obligations.values()];
            if (!activeLanes.includes(lane)) activeLanes.push(lane);
            obligations.push(...retained.obligations.values());
        }
    }
    return true;
}

/** The severity-based profile of a child that already exists. */
function existingChildProfile(
    row: CanonicalActiveTaskQueueRow, published: boolean, partial: boolean, obligations: readonly FollowUpObligation[]
): string {
    const current = row.profile;
    if (published) return /\breview_follow_up_task_profile=([\w-]+)\./u.exec(row.notes)?.[1] ?? current;
    // Never lower an operator's profile or infer the missing lanes from a partial replay.
    if (!['free', 'fast'].includes(current)) return current;
    const profile = partial ? 'balanced' : followUpFixProfile(obligations);
    return current === 'fast' && profile === 'free' ? current : profile;
}

function updateGroupedChild(
    request: FollowUpQueueRequest,
    queue: LockedTaskQueue,
    groupedRow: CanonicalActiveTaskQueueRow,
    publication: GroupedPublication | undefined
): TaskQueueMaterializationResult {
    const { repoRoot, lanes, materializationContext: context } = request;
    const { taskPath, parentRow } = queue;
    if (!/^(?:🟦\s*)?TODO$/iu.test(groupedRow.status)) {
        return writeFailed(taskPath, `Grouped follow-up task '${groupedRow.taskId}' is no longer pending and must not be mutated.`);
    }
    const bound = extractGroupedLaneBindings(groupedRow.notes);
    const activeLanes = lanes.filter((lane) => lane.obligations.length > 0);
    const obligations = activeLanes.flatMap((lane) => [...lane.obligations]);
    if (!addRetainedObligations(repoRoot, lanes, bound, activeLanes, obligations)) {
        return writeFailed(taskPath, 'Bound grouped lane obligations cannot be authenticated at their registered path.');
    }
    const bySeverity = context.task_profile_source === 'by_severity';
    const partial = [...bound.keys()].some(id => !activeLanes.some(lane => lane.reviewType === id));
    const profile = bySeverity
        ? existingChildProfile(groupedRow, Boolean(publication), partial, obligations)
        : childTaskProfile(context, parentRow, obligations);
    const notes = buildGroupedLaneNotes({
        repoRoot, parentTaskId: parentRow.taskId, context: { ...context, task_profile: profile },
        lanes: activeLanes, existingNotes: groupedRow.notes
    });
    const priority = highestGroupedPriority(obligations, parentRow.priority, groupedRow.priority);
    const priorityLine = replaceTaskMdTableCell(groupedRow.rawLine, 2, ` ${priority} `);
    const profileLine = bySeverity && !publication && priorityLine
        ? replaceTaskMdTableCell(priorityLine, 7, ` ${profile} `)
        : priorityLine;
    const updatedLine = profileLine ? replaceTaskMdTableCell(profileLine, 8, ` ${notes} `) : null;
    if (!updatedLine) {
        return writeFailed(taskPath, 'Failed to update grouped TASK.md follow-up priority and notes.');
    }
    queue.lines[groupedRow.lineIndex] = updatedLine;
    const updatedParentLine = buildLinkedParentLine(parentRow, activeLanes, [groupedRow.taskId]);
    if (!updatedParentLine) {
        return writeFailed(taskPath, 'Failed to update grouped TASK.md parent artifact registry.');
    }
    queue.lines[parentRow.lineIndex] = updatedParentLine;
    const nextContent = renderQueue(queue);
    const changed = nextContent !== queue.original;
    if (changed && publication) {
        return writeFailed(taskPath, 'Published rebind evidence does not authorize changing the grouped child.');
    }
    if (changed) {
        writeTaskQueueFile(taskPath, nextContent);
    }
    return queueResult(taskPath, changed ? 'updated' : 'already_materialized', {
        previous_publication: publication,
        assignedProfile: profile,
        reused: referencesTo(groupedRow.taskId, obligations),
        rollback_content: changed ? queue.original : null
    });
}

function createGroupedChild(request: FollowUpQueueRequest, queue: LockedTaskQueue): TaskQueueMaterializationResult {
    const { repoRoot, materializationContext: context } = request;
    const { taskPath, lines, rows, parentRow } = queue;
    const activeLanes = request.lanes.filter((lane) => lane.obligations.length > 0);
    const obligations = activeLanes.flatMap((lane) => [...lane.obligations]);
    if (!obligations.length) {
        return queueResult(taskPath, 'not_required');
    }
    // No child exists for the current group yet, so every incoming lane
    // is bound to one new child in this single TASK.md write.
    const [taskId] = allocateParentDerivedTaskIds({
        parentTaskId: parentRow.taskId,
        existingTaskIds: rows.map((row) => row.taskId),
        kind: 'followup',
        count: 1
    });
    const profile = childTaskProfile(context, parentRow, obligations);
    const childLine = buildGroupedTaskRow({
        taskId,
        priority: highestGroupedPriority(obligations, parentRow.priority),
        notes: buildGroupedLaneNotes({
            repoRoot, parentTaskId: parentRow.taskId, context: { ...context, task_profile: profile },
            lanes: activeLanes, existingNotes: undefined
        }),
        parentRow,
        taskProfile: profile,
        today: new Date().toISOString().slice(0, 10)
    });
    const updatedParentLine = buildLinkedParentLine(parentRow, activeLanes, [taskId]);
    if (!updatedParentLine) {
        return writeFailed(taskPath, 'Failed to replace TASK.md parent notes cell.');
    }
    lines[parentRow.lineIndex] = updatedParentLine;
    lines.splice(findInsertionLineIndex(parentRow, rows) + 1, 0, childLine);
    const nextContent = renderQueue(queue);
    if (request.stageFirstQueueWrite) request.stageFirstQueueWrite(nextContent);
    else writeTaskQueueFile(taskPath, nextContent);
    return queueResult(taskPath, 'updated', {
        created: referencesTo(taskId, obligations),
        assignedProfile: profile,
        rollback_content: queue.original
    });
}

function materializeGroupedRows(request: FollowUpQueueRequest, queue: LockedTaskQueue): TaskQueueMaterializationResult {
    const { repoRoot, lanes, materializationContext } = request;
    const { taskPath, parentRow } = queue;
    const admission = resolveGroupedChildAdmission({
        repoRoot, parentRow, rows: queue.rows, context: materializationContext, lanes,
        confirmedReviewTypes: request.confirmedUnmaterializedReviewTypes || []
    });
    if (admission.refusal) {
        const { message, code } = admission.refusal;
        return writeFailed(taskPath, message, code ? { admission_refusal_code: code } : {});
    }
    const { currentGroupedRow, groupedRow, publications } = admission;
    // A bound lane with an empty new disposition still publishes its retained obligations.
    const bound = extractGroupedLaneBindings(groupedRow?.notes || '');
    const finalLanes = lanes.filter(lane => lane.obligations.length || bound.has(lane.reviewType));
    if (finalLanes.length) {
        const { reviewsRoot } = finalLanes[0];
        const { violations, timeline } = inspectGroupedRequiredReviews({
            repoRoot, reviewsRoot, taskId: parentRow.taskId,
            reviewTypes: finalLanes.map(lane => lane.reviewType), materializationContext,
            requireWholeGroup: !currentGroupedRow || Boolean(request.stageFirstQueueWrite)
        });
        if (timeline) violations.push(...canonicalLaneViolations(repoRoot, reviewsRoot, parentRow.taskId, lanes, timeline));
        if (violations.length) return writeFailed(taskPath, violations.join(' '), { prerequisite_failed: true });
    }
    return groupedRow
        ? updateGroupedChild(request, queue, groupedRow, publications.get(groupedRow.taskId))
        : createGroupedChild(request, queue);
}

function materializePerFindingRows(request: FollowUpQueueRequest, queue: LockedTaskQueue): TaskQueueMaterializationResult {
    const { taskPath, original, lines, rows, parentRow } = queue;
    const activeLanes = request.lanes.filter((lane) => lane.obligations.length > 0);
    if (activeLanes.length !== 1) {
        return writeFailed(taskPath, 'Several review lanes can be materialized together only in grouped_by_parent mode.');
    }
    const [lane] = activeLanes;
    const profile = childTaskProfile(request.materializationContext, parentRow, lane.obligations);
    const existingByFingerprint = new Map<string, string>();
    for (const row of rows) {
        const fingerprint = isParentFollowUpTaskId(parentRow.taskId, row.taskId) ? extractExistingFingerprint(row.notes) : null;
        if (fingerprint) {
            existingByFingerprint.set(fingerprint, row.taskId);
        }
    }
    const reused: MaterializedTaskReference[] = [];
    const toCreate: FollowUpObligation[] = [];
    for (const obligation of lane.obligations) {
        const existingTaskId = existingByFingerprint.get(obligation.fingerprint);
        if (existingTaskId) reused.push({ task_id: existingTaskId, fingerprint: obligation.fingerprint });
        else toCreate.push(obligation);
    }
    const allocatedTaskIds = allocateParentDerivedTaskIds({
        parentTaskId: parentRow.taskId,
        existingTaskIds: rows.map((row) => row.taskId),
        kind: 'followup',
        count: toCreate.length
    });
    const today = new Date().toISOString().slice(0, 10);
    const insertedRows = toCreate.map((obligation, index) => buildPerFindingTaskRow({
        taskId: allocatedTaskIds[index],
        obligation,
        lane,
        parentRow,
        taskProfile: profile,
        taskProfileSource: request.materializationContext.task_profile_source,
        today
    }));
    if (toCreate.length > 0) {
        const updatedParentLine = buildLinkedParentLine(parentRow, [lane], allocatedTaskIds);
        if (!updatedParentLine) {
            return writeFailed(taskPath, 'Failed to replace TASK.md parent notes cell.', { reused });
        }
        lines[parentRow.lineIndex] = updatedParentLine;
        lines.splice(findInsertionLineIndex(parentRow, rows) + 1, 0, ...insertedRows);
    }
    const nextContent = renderQueue(queue);
    if (nextContent !== original) {
        writeTaskQueueFile(taskPath, nextContent);
    }
    return queueResult(taskPath, toCreate.length > 0 ? 'updated' : 'already_materialized', {
        assignedProfile: profile,
        created: toCreate.map((obligation, index) => ({
            task_id: allocatedTaskIds[index], fingerprint: obligation.fingerprint
        })),
        reused,
        rollback_content: nextContent !== original ? original : null
    });
}

export function materializeTaskQueueRows(request: FollowUpQueueRequest): TaskQueueMaterializationResult {
    const { lanes, materializationContext } = request;
    const taskPath = path.join(request.repoRoot, TASK_QUEUE_FILENAME);
    const grouped = materializationContext.mode === 'grouped_by_parent';
    // An empty fresh review can still own earlier obligations in a grouped child.
    if (lanes.every((lane) => lane.obligations.length === 0) && (!grouped || !fs.existsSync(taskPath))) {
        return queueResult(taskPath, 'not_required');
    }
    if (!fs.existsSync(taskPath) || !fs.statSync(taskPath).isFile()) {
        return queueResult(taskPath, 'task_file_missing');
    }
    return withTaskQueueStatusSyncLock<TaskQueueMaterializationResult>(
        taskPath,
        (message) => writeFailed(taskPath, message),
        () => {
            const original = fs.readFileSync(taskPath, 'utf8');
            const parsed = parseCanonicalActiveTaskQueue(original);
            if (!parsed.found) {
                return writeFailed(taskPath, parsed.unavailableReason || 'Canonical Active Queue table not found.');
            }
            const parentRow = parsed.rows.find((row) => row.taskId === lanes[0].taskId);
            if (!parentRow) {
                return queueResult(taskPath, 'task_not_found');
            }
            const notesViolation = frozenParentNotesViolation(parentRow, materializationContext);
            if (notesViolation) {
                return writeFailed(taskPath, notesViolation);
            }
            const queue: LockedTaskQueue = {
                taskPath, original, lines: original.split(/\r?\n/), rows: parsed.rows, parentRow
            };
            return grouped ? materializeGroupedRows(request, queue) : materializePerFindingRows(request, queue);
        }
    );
}
