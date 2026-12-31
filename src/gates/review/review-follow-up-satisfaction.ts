import * as fs from 'node:fs';
import * as path from 'node:path';

import { TASK_QUEUE_FILENAME } from '../../core/orchestration-constants';
import { parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { isPathRealpathInsideRoot, normalizePath, toPlainRecord } from '../shared/helpers';
import type { ReviewFindingsDispositionArtifact } from './review-findings-disposition-artifact';
import {
    assertEqual,
    normalizeNonEmptyPath,
    normalizeNonNegativeInteger,
    readJsonRecord
} from './review-findings-evidence-checks';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import {
    getReviewFindingsFollowUpTasksArtifactPath,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
} from './review-follow-up-artifact-identity';
import { resolveRetainedGroupedObligations } from './review-follow-up-history';
import {
    checkGroupedPublicationRegistry,
    isParentFollowUpTaskId,
    latestPublishedLanes,
    type PublishedLane
} from './review-follow-up-lineage';
import {
    normalizeSha256,
    retainedItemMatches,
    sha256JsonPayload,
    type FollowUpObligation
} from './review-follow-up-obligations';
import {
    followUpTaskNotesBindItem,
    isMaterializedFollowUpItem,
    resolveFollowUpTaskRowBinding,
    type FollowUpTaskRowBinding
} from './review-follow-up-task-binding';
import { hasAuthenticatedReusedReceiptSource } from './review-grouped-receipt-source';

export interface ReviewFindingsTaskQueueRow {
    taskId: string;
    notes?: string | null;
}

export function resolveReviewFindingsTaskQueueRows(options: {
    repoRoot: string;
    taskQueueRows?: readonly ReviewFindingsTaskQueueRow[];
}): ReviewFindingsTaskQueueRow[] {
    if (options.taskQueueRows !== undefined) {
        return [...options.taskQueueRows];
    }
    const taskPath = path.join(options.repoRoot, TASK_QUEUE_FILENAME);
    return fs.existsSync(taskPath)
        ? parseCanonicalActiveTaskQueue(fs.readFileSync(taskPath, 'utf8')).rows
        : [];
}

interface FollowUpSatisfactionOptions {
    repoRoot: string;
    receiptPath: string;
    recordedReceiptSha256?: string | null;
    receipt: Record<string, unknown>;
    reusedExistingReview: boolean;
    dispositionArtifactPath: string;
    dispositionArtifactSha256: string;
    dispositionArtifact: ReviewFindingsDispositionArtifact;
    validationArtifactPath: string;
    validationArtifactSha256: string;
    validationArtifact: ReviewFindingsValidationArtifact;
    taskId: string;
    reviewType: string;
    expectedReceiptPath?: string | null;
    expectedReceiptSha256?: string | null;
    taskQueueRows?: readonly {
        taskId: string;
        notes?: string | null;
    }[];
    allowPendingGroupedFollowUp?: boolean;
    authenticatedPreflight?: Record<string, unknown>;
}

type MaterializedItemsByFingerprint = ReadonlyMap<string, Record<string, unknown>[]>;

function receiptPathKey(value: unknown): string | null {
    const normalized = normalizeNonEmptyPath(value);
    return process.platform === 'win32' ? normalized?.toLowerCase() || null : normalized;
}

function buildExpectedFollowUpFingerprint(options: {
    taskId: string;
    reviewType: string;
    item: ReviewFindingsDispositionArtifact['items'][number];
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
}): string {
    return sha256JsonPayload({
        schema_version: 1,
        parent_task_id: options.taskId,
        review_type: options.reviewType,
        item_id: options.item.id,
        item_kind: options.item.kind,
        severity: options.item.severity,
        action: options.item.action,
        source_rule: options.item.source_rule,
        validation_artifact_sha256: options.validationArtifactSha256,
        validation_result_sha256: options.validationResultSha256,
        disposition_artifact_sha256: options.dispositionArtifactSha256,
        disposition_result_sha256: options.dispositionResultSha256
    });
}

export function readFollowUpMaterializationMode(preflight: Record<string, unknown> | undefined): 'grouped_by_parent' | 'per_finding' {
    const snapshot = toPlainRecord(preflight?.profile_policy_snapshot);
    const policy = toPlainRecord(snapshot?.review_follow_up_policy);
    return policy?.schema_version === 1 && policy.materialization_mode === 'grouped_by_parent'
        ? 'grouped_by_parent' : 'per_finding';
}

/** The lane published for this artifact path, or the refusal when the grouped lineage does not hold. */
function resolvePublishedLane(
    options: FollowUpSatisfactionOptions,
    artifactPath: string
): { published?: PublishedLane; refusal?: string } {
    if (readFollowUpMaterializationMode(options.authenticatedPreflight) !== 'grouped_by_parent') return {};
    const registry = checkGroupedPublicationRegistry(options.repoRoot, options.taskId, resolveReviewFindingsTaskQueueRows(options));
    if (!registry) return { refusal: 'Grouped follow-up registry or artifact does not match its publication lineage.' };
    const byPath = latestPublishedLanes(registry);
    const published = byPath.get(normalizePath(path.relative(options.repoRoot, artifactPath)));
    if (published ? published.review_type !== options.reviewType : [...byPath.values()].some(lane => lane.review_type === options.reviewType)) {
        return { refusal: 'Grouped follow-up lane path does not match its publication lineage.' };
    }
    return { published };
}

function checkArtifactIdentity(
    violations: string[],
    artifact: Record<string, unknown>,
    options: Pick<FollowUpSatisfactionOptions, 'taskId' | 'reviewType'>
): void {
    assertEqual(violations, 'Review findings follow-up artifact schema_version', artifact.schema_version, REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION);
    assertEqual(violations, 'Review findings follow-up artifact artifact_type', artifact.artifact_type, REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE);
    assertEqual(violations, 'Review findings follow-up artifact task_id', artifact.task_id, options.taskId);
    assertEqual(violations, 'Review findings follow-up artifact review_type', artifact.review_type, options.reviewType);
    if (artifact.status !== 'MATERIALIZED' && artifact.status !== 'ALREADY_MATERIALIZED') {
        violations.push(
            `Review findings follow-up artifact status must be MATERIALIZED or ALREADY_MATERIALIZED; ` +
            `found ${String(artifact.status || 'missing')}.`
        );
    }
    if (!Array.isArray(artifact.violations)) {
        violations.push('Review findings follow-up artifact violations must be an array.');
    } else if (artifact.violations.length > 0) {
        violations.push('Review findings follow-up artifact contains unresolved materialization violations.');
    }
}

/** The artifact was materialized from exactly this accepted validation and disposition. */
function checkArtifactSources(
    violations: string[],
    artifact: Record<string, unknown>,
    options: Pick<FollowUpSatisfactionOptions, 'dispositionArtifactPath' | 'dispositionArtifactSha256' | 'dispositionArtifact'
        | 'validationArtifactPath' | 'validationArtifactSha256' | 'validationArtifact'>
): void {
    const sourceDisposition = toPlainRecord(artifact.source_disposition);
    assertEqual(violations, 'Review findings follow-up source disposition path', normalizeNonEmptyPath(sourceDisposition?.artifact_path), normalizePath(options.dispositionArtifactPath));
    assertEqual(violations, 'Review findings follow-up source disposition sha256', normalizeSha256(sourceDisposition?.artifact_sha256), options.dispositionArtifactSha256);
    assertEqual(violations, 'Review findings follow-up source disposition result sha256', normalizeSha256(sourceDisposition?.disposition_result_sha256), options.dispositionArtifact.disposition_result_sha256);
    const sourceValidation = toPlainRecord(artifact.source_validation);
    assertEqual(violations, 'Review findings follow-up source validation path', normalizeNonEmptyPath(sourceValidation?.artifact_path), normalizePath(options.validationArtifactPath));
    assertEqual(violations, 'Review findings follow-up source validation sha256', normalizeSha256(sourceValidation?.artifact_sha256), options.validationArtifactSha256);
    assertEqual(violations, 'Review findings follow-up source validation result sha256', normalizeSha256(sourceValidation?.validation_result_sha256), options.validationArtifact.validation_result_sha256);
    assertEqual(violations, 'Review findings follow-up source validation status', sourceValidation?.status, 'accepted');
    assertEqual(violations, 'Review findings follow-up source validation accepted', sourceValidation?.accepted, true);
}

/**
 * A grouped publication already authenticates its current receipt. For an individual child
 * bound to a reused receipt, verify its recorded event and snapshot, even after another compile.
 */
function checkSourceReceipt(
    violations: string[],
    sourceReceipt: Record<string, unknown> | null,
    options: Pick<FollowUpSatisfactionOptions, 'repoRoot' | 'taskId' | 'reviewType' | 'receipt' | 'receiptPath'
        | 'reusedExistingReview' | 'expectedReceiptPath' | 'expectedReceiptSha256' | 'recordedReceiptSha256'>,
    authenticatedGroupedMode: boolean
): void {
    const expectedReceiptPath = receiptPathKey(options.expectedReceiptPath || options.receiptPath);
    // Historical reads keep the event's canonical path but use the verified snapshot bytes.
    const receiptHash = () => options.recordedReceiptSha256 || readReviewArtifactFileSha256(options.receiptPath);
    const expectedReceiptSha256 = normalizeSha256(options.expectedReceiptSha256) || receiptHash();
    const sourceHash = normalizeSha256(sourceReceipt?.receipt_sha256);
    const currentReusedReceiptMatches = authenticatedGroupedMode && options.reusedExistingReview && !!sourceHash
        && receiptPathKey(sourceReceipt?.receipt_path) === receiptPathKey(options.receiptPath)
        && sourceHash === receiptHash();
    const recordedReuse = !currentReusedReceiptMatches && sourceHash !== expectedReceiptSha256
        && (authenticatedGroupedMode || options.reusedExistingReview)
        && hasAuthenticatedReusedReceiptSource({
            repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType,
            receipt: options.receipt, receiptPath: options.receiptPath,
            receiptSha256: options.reusedExistingReview ? receiptHash() : expectedReceiptSha256,
            sourceReceiptPath: String(sourceReceipt?.receipt_path || ''), sourceReceiptSha256: sourceHash
        });
    if (!currentReusedReceiptMatches && !recordedReuse) {
        assertEqual(violations, 'Review findings follow-up source receipt path', receiptPathKey(sourceReceipt?.receipt_path), expectedReceiptPath);
        assertEqual(violations, 'Review findings follow-up source receipt sha256', normalizeSha256(sourceReceipt?.receipt_sha256), expectedReceiptSha256);
    }
}

function indexMaterializedItems(
    violations: string[],
    materializedItems: readonly (Record<string, unknown> | null)[]
): MaterializedItemsByFingerprint {
    const materializedByFingerprint = new Map<string, Record<string, unknown>[]>();
    for (const item of materializedItems) {
        const fingerprint = normalizeSha256(item?.fingerprint);
        if (!fingerprint) {
            violations.push('Review findings follow-up materialized item is missing a valid fingerprint.');
            continue;
        }
        const matches = materializedByFingerprint.get(fingerprint) || [];
        matches.push(item as Record<string, unknown>);
        materializedByFingerprint.set(fingerprint, matches);
    }
    return materializedByFingerprint;
}

/** Every follow-up of the disposition is materialized exactly once and unchanged. Returns the expected fingerprints. */
function checkDispositionItems(
    violations: string[],
    materializedByFingerprint: MaterializedItemsByFingerprint,
    options: Pick<FollowUpSatisfactionOptions, 'taskId' | 'reviewType' | 'dispositionArtifact' | 'dispositionArtifactSha256'
        | 'validationArtifact' | 'validationArtifactSha256'>
): string[] {
    const expectedItems = options.dispositionArtifact.items.filter((item) => item.action === 'create_follow_up');
    const expectedFingerprints: string[] = [];
    for (const expectedItem of expectedItems) {
        const expectedFingerprint = buildExpectedFollowUpFingerprint({
            taskId: options.taskId,
            reviewType: options.reviewType,
            item: expectedItem,
            validationArtifactSha256: options.validationArtifactSha256,
            validationResultSha256: options.validationArtifact.validation_result_sha256,
            dispositionArtifactSha256: options.dispositionArtifactSha256,
            dispositionResultSha256: options.dispositionArtifact.disposition_result_sha256
        });
        expectedFingerprints.push(expectedFingerprint);
        const matches = materializedByFingerprint.get(expectedFingerprint) || [];
        if (matches.length !== 1) {
            violations.push(
                `Review findings follow-up disposition item '${expectedItem.kind}:${expectedItem.id}' must have exactly one ` +
                `materialized item bound by fingerprint; found ${matches.length}.`
            );
            continue;
        }
        const materializedItem = matches[0];
        assertEqual(violations, 'Review findings follow-up source item id', materializedItem.source_item_id, expectedItem.id);
        assertEqual(violations, 'Review findings follow-up source item kind', materializedItem.source_item_kind, expectedItem.kind);
        assertEqual(violations, 'Review findings follow-up source item severity', materializedItem.severity, expectedItem.severity);
        assertEqual(violations, 'Review findings follow-up source item action', materializedItem.action, expectedItem.action);
        assertEqual(violations, 'Review findings follow-up source item rule', materializedItem.source_rule, expectedItem.source_rule);
        assertEqual(violations, 'Review findings follow-up source item policy', materializedItem.source_policy, expectedItem.policy_source);
        assertEqual(violations, 'Review findings follow-up source item blocking', materializedItem.blocking, expectedItem.blocking);
    }
    return expectedFingerprints;
}

/** Obligations retained from earlier reviews that this disposition does not repeat. Returns their fingerprints. */
function checkRetainedObligations(
    violations: string[],
    materializedByFingerprint: MaterializedItemsByFingerprint,
    obligations: ReadonlyMap<string, FollowUpObligation>,
    dispositionFingerprints: readonly string[]
): string[] {
    const retainedFingerprints: string[] = [];
    for (const [fingerprint, obligation] of obligations) {
        if (dispositionFingerprints.includes(fingerprint)) continue;
        const matches = materializedByFingerprint.get(fingerprint);
        if (matches?.length !== 1 || !retainedItemMatches(matches[0], obligation)) {
            violations.push(`Retained follow-up obligation '${fingerprint}' does not match its recorded review.`);
        }
        retainedFingerprints.push(fingerprint);
    }
    return retainedFingerprints;
}

function checkMaterializedTaskRows(
    violations: string[],
    materializedItems: readonly (Record<string, unknown> | null)[],
    parentTaskId: string,
    taskRows: readonly ReviewFindingsTaskQueueRow[],
    binding: FollowUpTaskRowBinding
): void {
    const taskRowsById = new Map(taskRows.map((row) => [row.taskId, row]));
    for (const item of materializedItems) {
        const taskId = String(item?.task_id || '').trim();
        if (!isParentFollowUpTaskId(parentTaskId, taskId)) {
            violations.push(
                `Review findings follow-up materialized task '${taskId || 'missing'}' is not a child of '${parentTaskId}'.`
            );
            continue;
        }
        const taskRow = taskRowsById.get(taskId);
        if (!taskRow) {
            violations.push(`Review findings follow-up materialized task '${taskId}' does not resolve in TASK.md.`);
            continue;
        }
        if (followUpTaskNotesBindItem(taskRow.notes || '', item, binding)) {
            continue;
        }
        violations.push(binding.mode === 'grouped_by_parent'
            ? `Review findings follow-up materialized task '${taskId}' is not bound to the expected grouped disposition lane.`
            : `Review findings follow-up materialized task '${taskId}' is not bound to fingerprint '${normalizeSha256(item?.fingerprint) || 'missing'}'.`);
    }
}

/** Checks that every follow-up of the disposition, and of retained reviews, is materialized and bound in TASK.md. */
export function validateFollowUpSatisfaction(
    options: FollowUpSatisfactionOptions
): { artifactPath: string | null; violations: string[] } {
    const followUpCount = options.dispositionArtifact.summary.follow_up_pending_count;
    const artifactPath = getReviewFindingsFollowUpTasksArtifactPath(options.dispositionArtifactPath);
    const { published, refusal } = resolvePublishedLane(options, artifactPath);
    if (refusal) return { artifactPath, violations: [refusal] };
    if (!published && followUpCount === 0) {
        return { artifactPath: null, violations: [] };
    }
    const violations: string[] = [];
    if (!isPathRealpathInsideRoot(artifactPath, options.repoRoot, { allowMissing: true })) {
        violations.push(
            `Review findings follow-up artifact path must resolve inside repo root without symlink or junction escape: ` +
            `${normalizePath(artifactPath)}.`
        );
        return { artifactPath, violations };
    }
    if (!published && options.allowPendingGroupedFollowUp
        && readFollowUpMaterializationMode(options.authenticatedPreflight) === 'grouped_by_parent'
        && !fs.lstatSync(artifactPath, { throwIfNoEntry: false })) {
        return { artifactPath: null, violations: [] };
    }
    const artifact = readJsonRecord(artifactPath, 'Review findings follow-up artifact', violations);
    if (!artifact) {
        return { artifactPath, violations };
    }
    if (published && sha256JsonPayload(artifact) !== published.artifact_sha256) {
        return { artifactPath, violations: ['Grouped follow-up artifact does not match its publication lineage.'] };
    }
    checkArtifactIdentity(violations, artifact, options);
    checkArtifactSources(violations, artifact, options);
    const materializationPolicy = toPlainRecord(artifact.materialization_policy);
    const expectedMaterializationMode = readFollowUpMaterializationMode(options.authenticatedPreflight);
    assertEqual(violations, 'Review findings follow-up materialization mode', materializationPolicy?.mode, expectedMaterializationMode);
    if (artifact.retained_reviews !== undefined && !published) {
        violations.push('Grouped follow-up lane has no authenticated publication lineage.');
    }
    checkSourceReceipt(violations, toPlainRecord(artifact.source_receipt), options,
        expectedMaterializationMode === 'grouped_by_parent' && materializationPolicy?.mode === expectedMaterializationMode);
    const retained = resolveRetainedGroupedObligations({ ...options, followUpArtifactPath: artifactPath, artifact });
    if (!retained) return { artifactPath, violations: [...violations, 'Grouped follow-up historical receipt evidence is invalid.'] };
    const summary = toPlainRecord(artifact.summary);
    assertEqual(violations, 'Review findings follow-up blocked task count', normalizeNonNegativeInteger(summary?.blocked_task_count), 0);
    const items = Array.isArray(artifact.items) ? artifact.items.map((item) => toPlainRecord(item)).filter(Boolean) : [];
    const materializedItems = items.filter(isMaterializedFollowUpItem);
    const materializedByFingerprint = indexMaterializedItems(violations, materializedItems);
    const dispositionFingerprints = checkDispositionItems(violations, materializedByFingerprint, options);
    const expectedFingerprints = [...dispositionFingerprints,
        ...checkRetainedObligations(violations, materializedByFingerprint, retained.obligations, dispositionFingerprints)];
    assertEqual(violations, 'Review findings follow-up obligation count', normalizeNonNegativeInteger(summary?.follow_up_obligation_count), expectedFingerprints.length);
    assertEqual(violations, 'Review findings follow-up materialized item count', materializedItems.length, expectedFingerprints.length);
    checkMaterializedTaskRows(violations, materializedItems, options.taskId, resolveReviewFindingsTaskQueueRows(options),
        resolveFollowUpTaskRowBinding(materializationPolicy, options.reviewType, expectedFingerprints));
    return { artifactPath, violations };
}
