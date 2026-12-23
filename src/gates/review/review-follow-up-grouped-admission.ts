import * as fs from 'node:fs';
import * as path from 'node:path';

import { isPlainRecord } from '../../core/records';
import type { CanonicalActiveTaskQueueRow } from '../../core/task-md-table';
import {
    discoverGroupedFollowUpArtifactPaths,
    resolveAuthenticatedReviewFollowUpSources,
    resolveAuthenticatedReviewReceiptSnapshot,
    type CurrentReviewFollowUpMaterializationBinding,
    type PriorGroupedPublication
} from '../next-step/next-step-review-artifact-readers';
import { fileSha256, normalizePath } from '../shared/helpers';
import { normalizeReviewReceiptEvidenceFields } from './review-evidence-contract';
import { validateReviewFindingsValidationArtifactForReceipt } from './review-findings-validation-artifact';
import { extractParentFollowUpArtifactPaths } from './review-follow-up-artifact-identity';
import { resolveFollowUpArtifactPath as resolveReviewFollowUpEvidencePath } from './review-follow-up-history';
import { normalizeText, readJsonFile, resolveInputPathInsideRepo } from './review-follow-up-input-files';
import {
    checkGroupedPublicationRegistry, isParentFollowUpTaskId, type GroupedPublication
} from './review-follow-up-lineage';
import { normalizeSha256 } from './review-follow-up-obligations';
import { publishedFollowUpArtifactMatchesCurrentTaskQueue } from './review-follow-up-queue';
import {
    extractGroupedFingerprint,
    extractGroupedLaneBindings,
    type FollowUpMaterializationContext,
    type FollowUpQueueLane
} from './review-follow-up-queue-rows';
import { hasAuthenticatedIntermediateGroupedReceiptSource } from './review-grouped-receipt-source';

export type GroupedAdmissionRefusalCode = 'current_registry' | 'reuse_ambiguous' | 'reuse_bindings' | 'confirmed_lane';

function currentGroupedBinding(params: {
    reviewsRoot: string;
    taskId: string;
    context: FollowUpMaterializationContext;
}): CurrentReviewFollowUpMaterializationBinding {
    return {
        mode: params.context.mode,
        snapshotHash: params.context.snapshot_hash || '',
        cycleId: params.context.cycle_id || '',
        groupFingerprint: params.context.group_fingerprint,
        preflightPath: path.join(params.reviewsRoot, `${params.taskId}-preflight.json`),
        preflightSha256: params.context.preflight_sha256 || '',
        compileTimestamp: params.context.compile_gate_timestamp || ''
    };
}

export function authenticatedGroupedReuse(params: {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    reviewType: string;
    context: FollowUpMaterializationContext;
    receiptPath: string;
}) {
    const receiptSha256 = fileSha256(params.receiptPath);
    const resolved = resolveAuthenticatedReviewReceiptSnapshot({
        repoRoot: params.repoRoot,
        taskId: params.taskId,
        reviewType: params.reviewType,
        followUpArtifact: {
            source_receipt: { receipt_path: params.receiptPath, receipt_sha256: receiptSha256 }
        },
        currentMaterializationBinding: currentGroupedBinding(params)
    });
    if (!resolved.evidence) return resolved;
    const evidence = resolved.evidence;
    const fields = normalizeReviewReceiptEvidenceFields(evidence.receipt);
    if (!fields.reusedExistingReview) {
        return { evidence: null, diagnostics: ['Grouped follow-up recovery requires authenticated reused review evidence.'] };
    }
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: evidence.receipt,
        reviewArtifactPath: evidence.reviewArtifactPath,
        expectedTaskId: params.taskId,
        expectedReviewType: params.reviewType,
        expectedReviewArtifactSha256: evidence.reviewArtifactSha256,
        expectedReviewContextSha256: fields.reusedFromReviewContextSha256,
        expectedReviewScopeSha256: fields.reusedFromReviewScopeSha256,
        expectedCodeScopeSha256: fields.reusedFromCodeScopeSha256,
        expectedReviewTreeStateSha256: fields.reusedFromReviewTreeStateSha256,
        requireAccepted: true,
        preferSnapshot: true
    });
    return validation.valid ? resolved : { evidence: null, diagnostics: validation.violations };
}

function groupedRowHasCompleteRegistry(params: {
    repoRoot: string;
    parentTaskId: string;
    parentNotes: string;
    row: CanonicalActiveTaskQueueRow;
    priorPublication?: PriorGroupedPublication;
    allowUnmaterializedReviewType?: string;
    allowUnmaterializedFreshLanes?: boolean;
    confirmedUnmaterializedReviewTypes?: readonly string[];
}): boolean {
    const bindings = extractGroupedLaneBindings(params.row.notes);
    const lanePaths = [...bindings.values()].map((binding) => resolveReviewFollowUpEvidencePath(params.repoRoot, binding.artifactPath));
    if (lanePaths.length === 0 || lanePaths.some((artifactPath) => !artifactPath)) return false;
    const parentPaths = extractParentFollowUpArtifactPaths(params.parentNotes, params.row.taskId)
        .map((artifactPath) => resolveReviewFollowUpEvidencePath(params.repoRoot, artifactPath));
    if (parentPaths.some((artifactPath) => !artifactPath)) return false;
    const discovered = discoverGroupedFollowUpArtifactPaths({
        repoRoot: params.repoRoot, reviewsRoot: path.dirname(lanePaths[0] as string),
        parentTaskId: params.parentTaskId, childTaskId: params.row.taskId,
        snapshotHash: normalizeSha256(params.row.notes.match(/review_follow_up_snapshot_sha256=([0-9a-f]{64})/iu)?.[1]) || '',
        priorPublication: params.priorPublication,
        allowUnmaterializedReviewType: params.allowUnmaterializedReviewType,
        allowUnmaterializedFreshLanes: params.allowUnmaterializedFreshLanes,
        allowConfirmedUnmaterializedReviewTypes: params.confirmedUnmaterializedReviewTypes
    });
    return discovered.diagnostics.length === 0
        && JSON.stringify([...new Set([...parentPaths, ...discovered.paths])].sort()) === JSON.stringify(lanePaths.sort());
}

function groupedRowMatchesAuthenticatedReuse(params: {
    repoRoot: string;
    parentTaskId: string;
    context: FollowUpMaterializationContext;
    row: CanonicalActiveTaskQueueRow;
    parentNotes: string;
    priorPublication?: PriorGroupedPublication;
    confirmedUnmaterializedReviewTypes?: readonly string[];
}): boolean {
    const snapshotHash = normalizeSha256(params.row.notes.match(/review_follow_up_snapshot_sha256=([0-9a-f]{64})/iu)?.[1]);
    if (snapshotHash !== params.context.snapshot_hash) return false;
    const bindings = extractGroupedLaneBindings(params.row.notes);
    if (!groupedRowHasCompleteRegistry(params)) return false;
    return [...bindings.values()].every((binding) => {
        if (!binding.artifactPath) return false;
        let artifactPath: string;
        try {
            artifactPath = resolveInputPathInsideRepo(params.repoRoot, binding.artifactPath, 'FollowUpArtifactPath');
        } catch { return false; }
        const artifact = readJsonFile(artifactPath, 'Follow-up artifact').value;
        const sourceReceipt = isPlainRecord(artifact?.source_receipt) ? artifact.source_receipt : null;
        const receiptPathText = normalizeText(sourceReceipt?.receipt_path);
        if (!artifact || !receiptPathText) return false;
        let receiptPath: string;
        try {
            receiptPath = resolveInputPathInsideRepo(params.repoRoot, receiptPathText, 'ReceiptPath');
        } catch { return false; }
        const sourceReceiptSha256 = normalizeSha256(sourceReceipt?.receipt_sha256);
        const currentReceipt = resolveAuthenticatedReviewReceiptSnapshot({
            repoRoot: params.repoRoot, taskId: params.parentTaskId, reviewType: binding.reviewType,
            followUpArtifact: { source_receipt: { receipt_path: receiptPath, receipt_sha256: fileSha256(receiptPath) } },
            currentMaterializationBinding: currentGroupedBinding({
                reviewsRoot: path.dirname(artifactPath), taskId: params.parentTaskId, context: params.context
            })
        });
        if (!currentReceipt.evidence) return false;
        if (!normalizeReviewReceiptEvidenceFields(currentReceipt.evidence.receipt).reusedExistingReview) {
            // A lane reviewed freshly in this cycle carries no reuse evidence. Its
            // binding must belong to the current group and to the exact current
            // authenticated receipt, then pass the same source and queue checks.
            const canonicalReceiptPath = path.join(
                path.dirname(artifactPath), `${params.parentTaskId}-${binding.reviewType}-receipt.json`
            );
            if (params.priorPublication) {
                // Discovery authenticated the historical publication and the current review, including strict reuse.
                return params.priorPublication.historicalLanes.has(binding.reviewType)
                    && path.resolve(receiptPath) === path.resolve(canonicalReceiptPath)
                    && path.basename(artifactPath) === params.parentTaskId + '-' + binding.reviewType + '-findings-follow-ups.json';
            }
            if (extractGroupedFingerprint(params.row.notes) !== params.context.group_fingerprint
                || path.resolve(receiptPath) !== path.resolve(canonicalReceiptPath)
                || sourceReceiptSha256 !== currentReceipt.evidence.receiptSha256) return false;
            const freshSources = resolveAuthenticatedReviewFollowUpSources({
                repoRoot: params.repoRoot, parentTaskId: params.parentTaskId, reviewType: binding.reviewType,
                followUpArtifact: artifact, followUpArtifactPath: artifactPath, receiptEvidence: currentReceipt.evidence,
                currentMaterializationBinding: currentGroupedBinding({
                    reviewsRoot: path.dirname(artifactPath), taskId: params.parentTaskId, context: params.context
                })
            });
            if (!freshSources.dispositionArtifact || !freshSources.dispositionArtifactSha256) return false;
            return publishedFollowUpArtifactMatchesCurrentTaskQueue({
                artifact, dispositionArtifact: freshSources.dispositionArtifact as unknown as Record<string, unknown>,
                dispositionArtifactSha256: freshSources.dispositionArtifactSha256,
                repoRoot: params.repoRoot, taskId: params.parentTaskId, reviewType: binding.reviewType,
                expectedFollowUpCount: binding.itemCount, materializationMode: 'grouped_by_parent',
                followUpArtifactPath: artifactPath,
                expectedGroupedChildTaskId: params.row.taskId,
                queueGroupFingerprint: params.context.group_fingerprint || undefined
            });
        }
        const reused = authenticatedGroupedReuse({
            repoRoot: params.repoRoot, reviewsRoot: path.dirname(artifactPath), taskId: params.parentTaskId,
            reviewType: binding.reviewType, context: params.context, receiptPath
        });
        if (!reused.evidence) return false;
        if (sourceReceiptSha256 !== reused.evidence.receiptSha256
            && sourceReceiptSha256 !== normalizeReviewReceiptEvidenceFields(reused.evidence.receipt).reusedFromReceiptSha256
            && !hasAuthenticatedIntermediateGroupedReceiptSource({
                repoRoot: params.repoRoot, taskId: params.parentTaskId, reviewType: binding.reviewType,
                receipt: reused.evidence.receipt, receiptPath: reused.evidence.canonicalReceiptPath,
                receiptSha256: reused.evidence.receiptSha256, sourceReceiptPath: receiptPath, sourceReceiptSha256
            })) return false;
        const sources = resolveAuthenticatedReviewFollowUpSources({
            repoRoot: params.repoRoot, parentTaskId: params.parentTaskId, reviewType: binding.reviewType,
            followUpArtifact: artifact, followUpArtifactPath: artifactPath, receiptEvidence: reused.evidence,
            currentMaterializationBinding: currentGroupedBinding({
                reviewsRoot: path.dirname(artifactPath), taskId: params.parentTaskId, context: params.context
            })
        });
        if (!sources.dispositionArtifact || !sources.dispositionArtifactSha256) return false;
        return publishedFollowUpArtifactMatchesCurrentTaskQueue({
                artifact, dispositionArtifact: sources.dispositionArtifact as unknown as Record<string, unknown>,
                dispositionArtifactSha256: sources.dispositionArtifactSha256,
                repoRoot: params.repoRoot, taskId: params.parentTaskId, reviewType: binding.reviewType,
                expectedFollowUpCount: binding.itemCount, materializationMode: 'grouped_by_parent',
                followUpArtifactPath: artifactPath,
                expectedGroupedChildTaskId: params.row.taskId,
                // During lane-by-lane recovery, the child can already have the new
                // group while a validated lane artifact still retains its old cycle.
                queueGroupFingerprint: extractGroupedFingerprint(params.row.notes) === params.context.group_fingerprint
                    ? params.context.group_fingerprint || undefined : undefined
            });
    });
}

function groupedRowAdmitsLane(params: {
    repoRoot: string;
    parentTaskId: string;
    parentNotes: string;
    row: CanonicalActiveTaskQueueRow;
    context: FollowUpMaterializationContext;
    lane: FollowUpQueueLane;
    confirmedUnmaterializedReviewTypes?: readonly string[];
}): boolean {
    // Each incoming lane is checked against the unchanged current child exactly
    // as a single-lane run would check it: a reused lane keeps the strict
    // registry and authenticated-reuse checks, a fresh lane keeps only its own
    // fresh-lane allowance. Operator-confirmed never-materialized lanes are the
    // only extra allowance, and every lane already bound is still checked.
    return groupedRowHasCompleteRegistry({
        repoRoot: params.repoRoot, parentTaskId: params.parentTaskId,
        parentNotes: params.parentNotes, row: params.row,
        allowUnmaterializedReviewType: params.lane.reusedReview ? undefined : params.lane.reviewType,
        allowUnmaterializedFreshLanes: !params.lane.reusedReview,
        confirmedUnmaterializedReviewTypes: params.confirmedUnmaterializedReviewTypes
    }) && (!params.lane.reusedReview || groupedRowMatchesAuthenticatedReuse({
        repoRoot: params.repoRoot, parentTaskId: params.parentTaskId,
        parentNotes: params.parentNotes, row: params.row, context: params.context,
        confirmedUnmaterializedReviewTypes: params.confirmedUnmaterializedReviewTypes
    }));
}

function confirmedUnmaterializedLaneViolation(params: {
    repoRoot: string;
    parentTaskId: string;
    parentNotes: string;
    row: CanonicalActiveTaskQueueRow | undefined;
    activeLanes: readonly FollowUpQueueLane[];
    confirmedReviewTypes: readonly string[];
    rows: readonly CanonicalActiveTaskQueueRow[];
}): string | null {
    if (!params.row) {
        return 'Operator-confirmed lane recovery requires an existing current-group grouped child.';
    }
    if (!/TODO/iu.test(params.row.status)) {
        return `Grouped follow-up task '${params.row.taskId}' is no longer pending and must not be mutated.`;
    }
    const childRows = params.rows.filter((row) => isParentFollowUpTaskId(params.parentTaskId, row.taskId));
    // A parent artifact link to any child, current or not, means the lane was
    // published at some point, so it cannot be confirmed as never materialized.
    const parentLinkedPaths = new Map<string, string>();
    for (const match of String(params.parentNotes || '').matchAll(
        /Review follow-up tasks materialized:\s*([^;\r\n]+);\s*artifact\s+`([^`\r\n]+)`\./giu
    )) {
        const resolved = resolveReviewFollowUpEvidencePath(params.repoRoot, normalizePath(match[2]));
        parentLinkedPaths.set(path.resolve(resolved || path.resolve(params.repoRoot, match[2])), match[1].trim());
    }
    for (const reviewType of params.confirmedReviewTypes) {
        const lane = params.activeLanes.find((candidate) => candidate.reviewType === reviewType);
        if (!lane) {
            return `Operator-confirmed lane '${reviewType}' has no authenticated pending obligations in this batch.`;
        }
        const bindingRow = childRows.find((row) => extractGroupedLaneBindings(row.notes).has(reviewType));
        if (bindingRow) {
            return `Operator-confirmed lane '${reviewType}' is already bound to '${bindingRow.taskId}'.`;
        }
        const linkedChildren = parentLinkedPaths.get(path.resolve(lane.artifactPath));
        if (linkedChildren) {
            return `Operator-confirmed lane '${reviewType}' artifact is already linked from the parent to ${linkedChildren}.`;
        }
        let artifactEntryExists = true;
        try {
            fs.lstatSync(lane.artifactPath);
        } catch (error) {
            artifactEntryExists = !(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
        }
        if (artifactEntryExists) {
            return `Operator-confirmed lane '${reviewType}' has a follow-up artifact entry; confirmation covers only ` +
                'lanes whose follow-up artifact was never published.';
        }
    }
    return null;
}

type GroupedChildAdmission =
    | { refusal: { message: string; code?: GroupedAdmissionRefusalCode } }
    | {
        refusal: null;
        /** The child already bound to the current group. */
        currentGroupedRow: CanonicalActiveTaskQueueRow | undefined;
        /** The child to update: the current one or the single authenticated reuse. Undefined means a new child. */
        groupedRow: CanonicalActiveTaskQueueRow | undefined;
        publications: ReadonlyMap<string, GroupedPublication>;
    };

/** Finds the one grouped child this batch may update, or the reason why the queue must stay unchanged. */
export function resolveGroupedChildAdmission(params: {
    repoRoot: string;
    parentRow: CanonicalActiveTaskQueueRow;
    rows: readonly CanonicalActiveTaskQueueRow[];
    context: FollowUpMaterializationContext;
    lanes: readonly FollowUpQueueLane[];
    confirmedReviewTypes: readonly string[];
}): GroupedChildAdmission {
    const { repoRoot, parentRow, rows, context, lanes, confirmedReviewTypes } = params;
    const parentTaskId = parentRow.taskId;
    const parentNotes = parentRow.notes;
    const groupFingerprint = context.group_fingerprint;
    if (!groupFingerprint) {
        return { refusal: { message: 'Grouped materialization context is missing its deterministic group fingerprint.' } };
    }
    const children = rows.filter(row => isParentFollowUpTaskId(parentTaskId, row.taskId));
    const currentGroupedRows = children.filter(row => extractGroupedFingerprint(row.notes) === groupFingerprint);
    if (currentGroupedRows.length > 1) {
        return { refusal: { message: 'Multiple children claim the current grouped materialization; recovery is ambiguous.' } };
    }
    const currentGroupedRow = currentGroupedRows[0];
    const confirmationViolation = confirmedReviewTypes.length > 0
        ? confirmedUnmaterializedLaneViolation({
            repoRoot, parentTaskId, parentNotes, row: currentGroupedRow,
            activeLanes: lanes.filter((lane) => lane.obligations.length > 0), confirmedReviewTypes, rows
        })
        : null;
    if (confirmationViolation) {
        return { refusal: { message: confirmationViolation, code: 'confirmed_lane' } };
    }
    const publications = checkGroupedPublicationRegistry(repoRoot, parentTaskId, rows);
    if (!publications) {
        return { refusal: {
            message: 'Existing grouped child has incomplete or inconsistent authenticated lane registry (publication lineage).',
            code: currentGroupedRow ? 'current_registry' : 'reuse_bindings'
        } };
    }
    const registered = extractGroupedLaneBindings(currentGroupedRow?.notes || '');
    const incoming = lanes.filter(lane => lane.obligations.length || registered.has(lane.reviewType));
    if (currentGroupedRow && incoming.some((lane) => !groupedRowAdmitsLane({
        repoRoot, parentTaskId, parentNotes, row: currentGroupedRow, context, lane,
        confirmedUnmaterializedReviewTypes: confirmedReviewTypes
    }))) {
        return { refusal: {
            message: 'Current grouped child has incomplete or inconsistent authenticated lane registry.',
            code: 'current_registry'
        } };
    }
    const priorRows = currentGroupedRow ? [] : children.filter(row => extractGroupedFingerprint(row.notes));
    const reusableRows = priorRows.filter(row => groupedRowMatchesAuthenticatedReuse({
        repoRoot, parentTaskId, context, row, parentNotes
    }));
    if (children.length > 1 || reusableRows.length > 1) {
        return { refusal: {
            message: 'Authenticated grouped reuse matches multiple child tasks; recovery is ambiguous.',
            code: 'reuse_ambiguous'
        } };
    }
    const groupedRow = currentGroupedRow || reusableRows[0];
    if (!groupedRow && children.length > 0) {
        return { refusal: {
            message: 'Existing grouped child has incomplete or inconsistent authenticated reuse bindings.',
            code: 'reuse_bindings'
        } };
    }
    return { refusal: null, currentGroupedRow, groupedRow, publications };
}
