import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { withTaskQueueStatusSyncLock } from '../../cli/commands/gate-flows/task/task-queue-sync';
import { readTaskQueueStatusToken } from '../../core/active-task-state';
import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { withRecoverableFileTransaction } from '../../core/recoverable-file-transaction';
import { isPlainRecord } from '../../core/records';
import {
    formatActiveTaskQueueTable,
    parseCanonicalActiveTaskQueue,
    type CanonicalActiveTaskQueueParseResult,
    type CanonicalActiveTaskQueueRow
} from '../../core/task-md-table';
import { appendMandatoryTaskEvent } from '../../gate-runtime/task-events';
import { GROUPED_COMPLETION_QUEUE_STATUS, readFreshGroupedCompletion } from '../completion/grouped-completion-evidence';
import { joinOrchestratorPath, normalizePath, stringSha256 } from '../shared/helpers';
import { readPublishedFollowUpArtifactBytes } from './review-follow-up-artifact-files';
import { readJsonFile } from './review-follow-up-input-files';
import type { PreparedFollowUpLane } from './review-follow-up-lane-preparation';
import { publishPreparedFollowUpLanes, type CommitFollowUpLaneOptions } from './review-follow-up-lane-publication';
import { isReviewTypeToken } from './review-follow-up-lane-target';
import {
    checkGroupedPublicationRegistry, groupedPublicationMatchesQueue, groupedQueueHasUnambiguousRows,
    isGroupedChildIdCandidate, readGroupedCompletionForCloseout,
    GROUPED_PUBLICATION_EVENT, type GroupedPublication
} from './review-follow-up-lineage';
import {
    buildAlreadyPublishedResult,
    buildBlockedResult,
    type ReviewFindingsFollowUpTaskMaterializationResult
} from './review-follow-up-materialization-result';
import { sha256JsonPayload } from './review-follow-up-obligations';
import {
    buildGroupedSourceBindingSha256,
    extractGroupedFingerprint,
    findInsertionLineIndex
} from './review-follow-up-queue-rows';

function taskQueueContainsCommittedGroupedRows(
    taskId: string, before: Buffer | null, current: Buffer | null, expectedSha256: string
): boolean {
    if (!before || !current) return false;
    const original = before.toString('utf8');
    const originalQueue = parseCanonicalActiveTaskQueue(original);
    const currentQueue = parseCanonicalActiveTaskQueue(current.toString('utf8'));
    if (!groupedQueueHasUnambiguousRows(taskId, originalQueue) || !groupedQueueHasUnambiguousRows(taskId, currentQueue)) return false;
    const { rows: originalRows } = originalQueue;
    const { rows: currentRows } = currentQueue;
    const parents = originalRows.filter(row => row.taskId === taskId);
    const currentParents = currentRows.filter(row => row.taskId === taskId);
    const currentChildren = currentRows.filter(row => isGroupedChildIdCandidate(taskId, row.taskId));
    if (parents.length !== 1 || currentParents.length !== 1 || currentChildren.length !== 1
        || currentChildren[0].taskId !== taskId + '-F1'
        || originalRows.some(row => isGroupedChildIdCandidate(taskId, row.taskId))) return false;
    const parent = parents[0];
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const lines = original.split(/\r?\n/u);
    lines[parent.lineIndex] = currentParents[0].rawLine;
    lines.splice(findInsertionLineIndex(parent, originalRows) + 1, 0, currentChildren[0].rawLine);
    return stringSha256(formatActiveTaskQueueTable(lines.join(newline))) === expectedSha256;
}

function assertGroupedParentInReview(taskId: string, rows: readonly CanonicalActiveTaskQueueRow[]): void {
    const parents = rows.filter(row => row.taskId.toLowerCase() === taskId.toLowerCase());
    if (parents.length !== 1 || parents[0].taskId !== taskId
        || readTaskQueueStatusToken(parents[0].status) !== GROUPED_COMPLETION_QUEUE_STATUS) {
        throw new Error('Grouped follow-up publication requires a unique canonical parent in IN_REVIEW.');
    }
}

function assertGroupedLaneInputsUnchanged(lanes: readonly PreparedFollowUpLane[]): void {
    for (const lane of lanes) {
        const inputs = [
            ['receipt', lane.receiptPath, lane.receiptSha256],
            ['disposition', lane.dispositionArtifactPath, lane.dispositionArtifactSha256],
            ['validation', lane.validationArtifactPath, lane.validationArtifactSha256]
        ] as const;
        for (const [kind, filePath, expected] of inputs) {
            const bytes = filePath ? readPublishedFollowUpArtifactBytes(filePath) : null;
            if (!bytes || createHash('sha256').update(bytes).digest('hex') !== expected) {
                throw new Error(`Grouped follow-up lane '${lane.reviewType}' ${kind} changed before publication.`);
            }
        }
    }
}

function itemFingerprintsSha256(lane: PreparedFollowUpLane): string {
    return sha256JsonPayload(lane.obligations.map(item => item.fingerprint).sort());
}

/** Every file one grouped publication may write: TASK.md and the canonical artifact of each configured or supplied lane. */
function groupedPublicationFiles(
    taskPath: string, reviewsRoot: string, taskId: string, lanes: readonly PreparedFollowUpLane[]
): Record<string, string> {
    const preflight = readJsonFile(path.join(reviewsRoot, taskId + '-preflight.json'), 'Preflight artifact').value;
    const reviewTypes = preflight && isPlainRecord(preflight.required_reviews) ? Object.keys(preflight.required_reviews) : [];
    const files: Record<string, string> = { queue: taskPath };
    for (const type of new Set([...reviewTypes, ...lanes.map(lane => lane.reviewType)])) {
        if (isReviewTypeToken(type)) files['lane-' + type] = path.join(reviewsRoot, taskId + '-' + type + '-findings-follow-ups.json');
    }
    return files;
}

function publicationCoversLane(
    repoRoot: string, reviewsRoot: string, publication: GroupedPublication, lane: PreparedFollowUpLane
): boolean {
    return publication.lanes.some(recorded =>
        recorded.review_type === lane.reviewType && recorded.receipt_sha256 === lane.receiptSha256
        && recorded.source_binding_sha256 === buildGroupedSourceBindingSha256(lane)
        && recorded.artifact_path === normalizePath(path.relative(repoRoot, lane.artifactPath))
        && lane.receiptPath === path.join(reviewsRoot, lane.taskId + '-' + lane.reviewType + '-receipt.json')
        && recorded.item_fingerprints_sha256 === itemFingerprintsSha256(lane));
}

/** Tells the operator which TASK.md rows prevent this parent from publishing its one grouped child. */
function describeConflictingChildren(
    taskId: string, queue: CanonicalActiveTaskQueueParseResult,
    children: readonly CanonicalActiveTaskQueueRow[], publishedId: string | undefined
): string {
    const isPublishedVariant = (rowTaskId: string) => !!publishedId && rowTaskId !== publishedId
        && rowTaskId.toLowerCase() === publishedId.toLowerCase();
    const foreign = children.filter(row => row.taskId !== publishedId && !isPublishedVariant(row.taskId))
        .map(row => row.taskId);
    const publishedVariants = children.filter(row => isPublishedVariant(row.taskId)).map(row => row.taskId);
    const unreadable = (queue.diagnostics || []).filter(diagnostic => diagnostic.taskId
        && (diagnostic.taskId.toLowerCase() === taskId.toLowerCase() || isGroupedChildIdCandidate(taskId, diagnostic.taskId)))
        .map(diagnostic => diagnostic.message);
    return 'Existing follow-up child does not match the current grouped publication cycle:'
        + (publishedId && children.some(row => row.taskId === publishedId)
            ? ` TASK.md row ${publishedId} is the follow-up task Garda published for this parent in an earlier review cycle`
                + ' and is not bound to the current grouped publication. Keep that row; how to proceed is the operator\'s decision.'
            : '')
        + (foreign.length
            ? ` TASK.md row(s) ${foreign.join(', ')} use this parent's follow-up id without a Garda grouped binding.`
                + ` Only the operator may remove or rename them (Garda writes ${taskId}-F1 itself), then rerun the materialization.`
            : '')
        + (publishedVariants.length || unreadable.length
            ? (publishedVariants.length
                ? ` TASK.md row(s) ${publishedVariants.join(', ')} write the id of the follow-up task Garda published for this`
                    + ` parent (${publishedId}) in another letter case.`
                : '')
                + (unreadable.length ? ` ${unreadable.join(' ')}` : '')
                + ' Only the operator may correct or remove those rows, then rerun the materialization.'
            : '')
        + ' Do not edit evidence or TASK.md registries yourself.';
}

function buildGroupedPublication(
    repoRoot: string, lanes: readonly PreparedFollowUpLane[], childTaskId: string,
    artifactHashes: ReadonlyMap<string, string | null>
): GroupedPublication {
    const context = lanes[0].materializationContext;
    return {
        child_task_id: childTaskId, group_fingerprint: context.group_fingerprint!,
        snapshot_hash: context.snapshot_hash!, cycle_id: context.cycle_id!,
        lanes: lanes.filter(lane => lane.obligations.length).map(lane => ({
            review_type: lane.reviewType, receipt_sha256: lane.receiptSha256, retained_reviews: lane.retainedReviews ?? [],
            item_count: lane.obligations.length,
            item_fingerprints_sha256: itemFingerprintsSha256(lane),
            source_binding_sha256: buildGroupedSourceBindingSha256(lane),
            artifact_path: normalizePath(path.relative(repoRoot, lane.artifactPath)),
            artifact_sha256: artifactHashes.get(lane.reviewType) || ''
        }))
    };
}

function publishCurrentGroupedFollowUp(
    repoRoot: string, lanes: readonly PreparedFollowUpLane[], options: CommitFollowUpLaneOptions
): { results: ReviewFindingsFollowUpTaskMaterializationResult[]; committed: GroupedPublication | undefined } {
    const { taskId, materializationContext } = lanes[0];
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const reviewsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
    const journalBase = path.join(reviewsRoot, taskId + '-grouped-publication');
    let committed: GroupedPublication | undefined;
    const results = withRecoverableFileTransaction({
        root: repoRoot, lockPath: journalBase + '.lock', journalPath: journalBase + '-journal.json',
        files: groupedPublicationFiles(taskPath, reviewsRoot, taskId, lanes),
        recoverCommitPoint: {
            id: 'queue',
            matchesPublishedBytes: (before, current, expectedSha256) =>
                taskQueueContainsCommittedGroupedRows(taskId, before, current, expectedSha256)
        }
    }, transaction => {
        const completion = readFreshGroupedCompletion(repoRoot, taskId);
        if (!completion?.authorizedAtUtc) throw new Error('Grouped follow-up publication requires unchanged canonical completion evidence.');
        const registry = checkGroupedPublicationRegistry(repoRoot, taskId);
        if (!registry) throw new Error('Grouped follow-up publication conflicts with its authenticated registry.');
        const [existing] = registry.values();
        if (existing?.completion_event_sha256 === completion.eventSha256) {
            if (!lanes.every(lane => publicationCoversLane(repoRoot, reviewsRoot, existing, lane))) {
                throw new Error('Grouped follow-up retry differs from authenticated publication.');
            }
            return lanes.map(lane => buildAlreadyPublishedResult(lane, existing.child_task_id));
        }
        const currentQueue = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8'));
        const children = currentQueue.rows.filter(row => isGroupedChildIdCandidate(taskId, row.taskId));
        const child = children.find(row => row.taskId === taskId + '-F1'
            && extractGroupedFingerprint(row.notes) === materializationContext.group_fingerprint);
        if (child && options.confirmedUnmaterializedReviewTypes?.length) {
            return publishPreparedFollowUpLanes(repoRoot, lanes, options);
        }
        assertGroupedParentInReview(taskId, currentQueue.rows);
        const ambiguous = !groupedQueueHasUnambiguousRows(taskId, currentQueue) || children.length > 1;
        if (ambiguous || (!child && children.length)) {
            // The same rows refuse every rerun: the admission code records the attempt, so the navigator hands the rows
            // to the operator instead of prescribing this command again. The attempt fingerprint also reads malformed and
            // case-mismatched rows, so removing or correcting one prescribes the command again.
            const violation = describeConflictingChildren(taskId, currentQueue, children, existing?.child_task_id);
            return lanes.map(lane => ({
                ...buildBlockedResult(repoRoot, { ...lane, suppressDiagnostic: true }, lane.baseItems, [violation]),
                admission_refusal_code: ambiguous ? 'reuse_ambiguous' as const : 'reuse_bindings' as const
            }));
        }
        let stagedQueue: string | undefined;
        const artifactHashes = new Map<string, string | null>();
        const results = publishPreparedFollowUpLanes(repoRoot, lanes, options, {
            transaction, stageQueue: content => { stagedQueue = content; }, recovering: Boolean(child),
            createdAtUtc: completion.authorizedAtUtc, artifactHashes
        });
        if (results.some(result => result.status === 'BLOCKED')) return results;

        const childId = results.flatMap(result => [...result.created_task_ids, ...result.reused_task_ids])[0];
        if (!childId) return results;
        const publication = buildGroupedPublication(repoRoot, lanes, childId, artifactHashes);
        const liveQueue = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8'));
        assertGroupedParentInReview(taskId, liveQueue.rows);
        const publishedQueue = stagedQueue === undefined ? liveQueue : parseCanonicalActiveTaskQueue(stagedQueue);
        if (!groupedQueueHasUnambiguousRows(taskId, liveQueue)
            || !groupedPublicationMatchesQueue(repoRoot, taskId, publication, publishedQueue)
            || readFreshGroupedCompletion(repoRoot, taskId)?.eventSha256 !== completion.eventSha256) {
            throw new Error('Grouped child publication or its completion evidence changed before commit.');
        }
        assertGroupedLaneInputsUnchanged(lanes);
        if (stagedQueue !== undefined) transaction.write(taskPath, stagedQueue);
        committed = { ...publication, completion_event_sha256: completion.eventSha256 };
        return results;
    });
    return { results, committed };
}

function recordCurrentGroupedPublication(
    repoRoot: string, lanes: readonly PreparedFollowUpLane[], committed: GroupedPublication
): void {
    const { taskId } = lanes[0];
    const taskPath = path.join(repoRoot, TASK_QUEUE_FILENAME);
    const { completion_event_sha256, ...publication } = committed;
    const publicationSha256 = sha256JsonPayload(publication);
    appendMandatoryTaskEvent(joinOrchestratorPath(repoRoot, ''), taskId, GROUPED_PUBLICATION_EVENT, 'PASS',
        'Published the grouped review follow-up after validated completion.', {
            task_id: taskId, child_task_id: publication.child_task_id, completion_event_sha256,
            publication, publication_sha256: publicationSha256
        }, {
            actor: 'orchestrator',
            emitOnce: true,
            withCanonicalAppend: append => withTaskQueueStatusSyncLock(taskPath, message => { throw new Error(message); }, () => {
                if (readFreshGroupedCompletion(repoRoot, taskId)?.eventSha256 !== completion_event_sha256) {
                    throw new Error('Grouped completion evidence changed before recording publication.');
                }
                const queue = parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8'));
                assertGroupedParentInReview(taskId, queue.rows);
                if (!groupedPublicationMatchesQueue(repoRoot, taskId, publication, queue)) {
                    throw new Error('Grouped follow-up bytes or queue bindings changed before recording publication.');
                }
                const registry = checkGroupedPublicationRegistry(repoRoot, taskId, queue.rows);
                const existing = registry?.get(publication.child_task_id);
                if (!registry || (existing && (existing.completion_event_sha256 !== completion_event_sha256
                    || sha256JsonPayload({
                        child_task_id: existing.child_task_id, group_fingerprint: existing.group_fingerprint,
                        snapshot_hash: existing.snapshot_hash, cycle_id: existing.cycle_id, lanes: existing.lanes
                    }) !== publicationSha256))) {
                    throw new Error('Concurrent grouped publication differs from the authenticated publication.');
                }
                assertGroupedLaneInputsUnchanged(lanes);
                append();
            })
        });
}

/** Publishes prepared lanes under the queue lock and records a grouped publication only after that lock is released. */
export function commitPreparedFollowUpLanes(
    repoRoot: string,
    lanes: readonly PreparedFollowUpLane[],
    commitOptions: CommitFollowUpLaneOptions = {}
): ReviewFindingsFollowUpTaskMaterializationResult[] {
    let publication: GroupedPublication | undefined;
    const eventsRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events'));
    try {
        const results = withTaskQueueStatusSyncLock(path.join(repoRoot, TASK_QUEUE_FILENAME),
            message => lanes.map(lane => buildBlockedResult(repoRoot, lane, lane.baseItems, [message])),
            () => {
                if (!readGroupedCompletionForCloseout(eventsRoot, lanes[0].taskId)) {
                    if (lanes.some(lane => lane.retainedReviews?.length)) {
                        throw new Error('Pending DELTA follow-ups require authenticated grouped completion before publication.');
                    }
                    return publishPreparedFollowUpLanes(repoRoot, lanes, commitOptions);
                }
                if (lanes.some(lane => lane.materializationContext.mode !== 'grouped_by_parent')) {
                    throw new Error('Current follow-up mode differs from the authenticated grouped completion.');
                }
                const prepared = publishCurrentGroupedFollowUp(repoRoot, lanes, commitOptions);
                publication = prepared.committed;
                return prepared.results;
            });
        if (publication) recordCurrentGroupedPublication(repoRoot, lanes, publication);
        return results;
    } catch (error) {
        return lanes.map(lane => buildBlockedResult(repoRoot, { ...lane, suppressDiagnostic: true },
            lane.baseItems, [error instanceof Error ? error.message : String(error)]));
    }
}
