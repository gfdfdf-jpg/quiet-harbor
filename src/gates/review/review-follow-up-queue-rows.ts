import * as path from 'node:path';

import type { ReviewFollowUpTaskClosurePolicySnapshot } from '../../core/review-follow-up-task-closure-policy';
import { buildExactTaskIdReferencePattern } from '../../core/task-ids';
import type { CanonicalActiveTaskQueueRow } from '../../core/task-md-table';
import type { ReviewFollowUpMaterializationMode } from '../../policy/profile-resolver';
import { normalizePath } from '../shared/helpers';
import type { ReviewFindingsDispositionArtifactItem } from './review-findings-disposition-artifact';
import type { RetainedReviewReference } from './review-follow-up-history';
import { normalizeText } from './review-follow-up-input-files';
import { isParentFollowUpTaskId } from './review-follow-up-lineage';
import { normalizeSha256, sha256JsonPayload, type FollowUpObligation } from './review-follow-up-obligations';

const MATERIALIZED_PARENT_NOTE_SUFFIX_PATTERN =
    /(?:\s+Review follow-up tasks materialized: `[^`\r\n]+`(?:, `[^`\r\n]+`)*; artifact `[^`\r\n]+`\.)+$/u;

export interface FollowUpMaterializationContext {
    mode: ReviewFollowUpMaterializationMode;
    parent_profile: string | null;
    task_profile: string | null;
    task_profile_source: string;
    snapshot_hash: string | null;
    cycle_id: string | null;
    preflight_sha256: string | null;
    compile_gate_timestamp: string | null;
    group_fingerprint: string | null;
    review_follow_up_task_closure_policy: ReviewFollowUpTaskClosurePolicySnapshot;
    review_follow_up_task_closure_policy_source: 'preflight_profile_policy_snapshot' | 'legacy_default';
    diagnostics: string[];
}

export interface FollowUpQueueLane {
    reviewsRoot: string;
    reviewType: string;
    artifactPath: string;
    obligations: readonly FollowUpObligation[];
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
    receiptSha256: string;
    reusedReview: boolean;
    retainedReviews?: RetainedReviewReference[];
}

function sanitizeTaskCell(value: unknown, fallback: string, maxLength = 180): string {
    const text = String(value || '').trim() || fallback;
    const compact = text
        .replace(/[\u0000-\u001F\u007F]/gu, ' ')
        .replace(/\|/gu, '/')
        .replace(/\s+/gu, ' ')
        .trim();
    if (compact.length <= maxLength) {
        return compact;
    }
    return `${compact.slice(0, Math.max(0, maxLength - 3)).trimEnd()}...`;
}

function priorityForSeverity(severity: ReviewFindingsDispositionArtifactItem['severity'], fallback: string): string {
    if (severity === 'critical' || severity === 'high') {
        return 'P1';
    }
    if (severity === 'medium' || severity === 'residual_risk') {
        return 'P2';
    }
    if (severity === 'low') {
        return 'P3';
    }
    return fallback || 'P2';
}

/** Priorities sort as text, so the first one is the most urgent. */
/** A reviewer's minimum can raise the group profile. Unrated legacy findings keep full review. */
export function followUpFixProfile(obligations: readonly FollowUpObligation[]): 'free' | 'fast' | 'balanced' {
    const seen = new Set<string>();
    let medium = 0;
    let elevated = false;
    for (const { fingerprint, source_inventory: source } of obligations) {
        if (source.kind !== 'finding') return 'balanced';
        const { severity, minimum_fix_profile: minimum } = source.finding;
        if ((minimum !== 'free' && minimum !== 'fast') || (severity !== 'medium' && severity !== 'low')) return 'balanced';
        if (minimum === 'fast' && severity === 'low') elevated = true;
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        if (severity === 'medium') medium++;
    }
    if (!seen.size || medium > 2 || (elevated && seen.size >= 5)) return 'balanced';
    return medium || elevated ? 'fast' : 'free';
}

export function highestGroupedPriority(
    obligations: readonly FollowUpObligation[], parentPriority: string, currentPriority?: string
): string {
    const priorities = obligations.map((obligation) => (
        priorityForSeverity(obligation.disposition_item.severity, parentPriority)
    ));
    return (currentPriority === undefined ? priorities : [currentPriority, ...priorities]).sort()[0] || parentPriority;
}

function evidenceNote(evidenceLocations: readonly string[]): string {
    const firstLocations = evidenceLocations.slice(0, 3).map((entry) => sanitizeTaskCell(entry, 'unknown evidence', 80));
    if (firstLocations.length === 0) {
        return 'none recorded';
    }
    const suffix = evidenceLocations.length > firstLocations.length
        ? `, +${evidenceLocations.length - firstLocations.length} more`
        : '';
    return `${firstLocations.join(', ')}${suffix}`;
}

function buildTaskTitle(reviewType: string, obligation: FollowUpObligation): string {
    const severity = obligation.disposition_item.severity === 'residual_risk'
        ? 'residual risk'
        : obligation.disposition_item.severity;
    return sanitizeTaskCell(
        `[${reviewType}] Follow up ${severity} ${obligation.disposition_item.id}: ${obligation.title}`,
        `Follow up ${reviewType} review finding ${obligation.disposition_item.id}`,
        140
    );
}

function buildTaskNotes(params: {
    parentTaskId: string;
    reviewType: string;
    obligation: FollowUpObligation;
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
    receiptSha256: string;
    taskProfile: string;
    taskProfileSource: string;
}): string {
    const item = params.obligation.disposition_item;
    return sanitizeTaskCell([
        `Child of \`${params.parentTaskId}\`.`,
        `Follow-up from accepted \`${params.reviewType}\` ${item.kind} \`${item.id}\` severity \`${item.severity}\`.`,
        `Evidence: ${evidenceNote(params.obligation.evidence_locations)}.`,
        `Remediation: ${params.obligation.remediation}`,
        `validation_sha256=${params.validationArtifactSha256};`,
        `validation_result_sha256=${params.validationResultSha256};`,
        `receipt_sha256=${params.receiptSha256};`,
        `disposition_sha256=${params.dispositionArtifactSha256};`,
        `disposition_result_sha256=${params.dispositionResultSha256};`,
        `review_follow_up_task_profile=${params.taskProfile};`,
        `review_follow_up_task_profile_source=${params.taskProfileSource};`,
        `review_follow_up_fingerprint=${params.obligation.fingerprint}.`
    ].join(' '), 'Review follow-up task.', 1200);
}

function formatTaskRow(params: {
    taskId: string;
    priority: string;
    title: string;
    notes: string;
    parentRow: CanonicalActiveTaskQueueRow;
    taskProfile: string;
    today: string;
}): string {
    return `| ${[
        params.taskId,
        'TODO',
        params.priority,
        sanitizeTaskCell(params.parentRow.area, 'workflow/review-follow-up-tasks', 80),
        params.title,
        sanitizeTaskCell(params.parentRow.owner, 'gpt-5.5', 80),
        params.today,
        sanitizeTaskCell(params.taskProfile, params.parentRow.profile || 'balanced', 40),
        params.notes
    ].join(' | ')} |`;
}

export function buildPerFindingTaskRow(params: {
    taskId: string;
    obligation: FollowUpObligation;
    lane: FollowUpQueueLane;
    parentRow: CanonicalActiveTaskQueueRow;
    taskProfile: string;
    taskProfileSource: string;
    today: string;
}): string {
    const { obligation, lane, parentRow } = params;
    return formatTaskRow({
        taskId: params.taskId,
        priority: priorityForSeverity(obligation.disposition_item.severity, parentRow.priority),
        title: buildTaskTitle(lane.reviewType, obligation),
        notes: buildTaskNotes({
            parentTaskId: parentRow.taskId,
            reviewType: lane.reviewType,
            obligation,
            validationArtifactSha256: lane.validationArtifactSha256,
            validationResultSha256: lane.validationResultSha256,
            dispositionArtifactSha256: lane.dispositionArtifactSha256,
            dispositionResultSha256: lane.dispositionResultSha256,
            receiptSha256: lane.receiptSha256,
            taskProfile: params.taskProfile,
            taskProfileSource: params.taskProfileSource
        }),
        parentRow,
        taskProfile: params.taskProfile,
        today: params.today
    });
}

export function buildGroupedTaskRow(params: {
    taskId: string;
    priority: string;
    notes: string;
    parentRow: CanonicalActiveTaskQueueRow;
    taskProfile: string;
    today: string;
}): string {
    return formatTaskRow({ ...params, title: 'Address grouped deferred review findings and residual risks' });
}

export function extractExistingFingerprint(notes: string): string | null {
    return normalizeSha256(String(notes || '').match(/review_follow_up_fingerprint=([0-9a-f]{64})/iu)?.[1] || null);
}

export function extractGroupedFingerprint(notes: string): string | null {
    return normalizeSha256(String(notes || '').match(/review_follow_up_group_fingerprint=([0-9a-f]{64})/iu)?.[1] || null);
}

interface GroupedLaneBinding {
    reviewType: string;
    itemCount: number;
    itemFingerprintsSha256: string;
    sourceBindingSha256: string;
    artifactPath: string | null;
}

export function mergeRetainedReviewReferences(
    existing: readonly RetainedReviewReference[], retained: readonly RetainedReviewReference[]
): RetainedReviewReference[] {
    const references = new Map(existing.map(ref => [ref.receipt_sha256, ref]));
    for (const ref of retained) {
        const current = references.get(ref.receipt_sha256);
        const fingerprints = current?.item_fingerprints && ref.item_fingerprints
            ? [...new Set([...current.item_fingerprints, ...ref.item_fingerprints])].sort()
            : undefined;
        references.set(ref.receipt_sha256, current
            ? { receipt_sha256: ref.receipt_sha256, cycle_id: ref.cycle_id,
                ...(fingerprints ? { item_fingerprints: fingerprints } : {}) }
            : ref);
    }
    return [...references.values()];
}

export function buildGroupedSourceBindingSha256(params: {
    reviewType: string;
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
    receiptSha256: string;
    retainedReviews?: RetainedReviewReference[];
}): string {
    return sha256JsonPayload({
        schema_version: 1,
        review_type: params.reviewType,
        validation_artifact_sha256: params.validationArtifactSha256,
        validation_result_sha256: params.validationResultSha256,
        receipt_sha256: params.receiptSha256,
        disposition_artifact_sha256: params.dispositionArtifactSha256,
        disposition_result_sha256: params.dispositionResultSha256,
        ...(params.retainedReviews?.length ? { retained_reviews: params.retainedReviews } : {})
    });
}

export function extractGroupedLaneBindings(notes: string): Map<string, GroupedLaneBinding> {
    const bindings = new Map<string, GroupedLaneBinding>();
    const artifactPaths = new Map<string, string>();
    const artifactMatcher = /review_follow_up_lane_artifact=([a-z0-9_-]+):`([^`\r\n]+)`\./giu;
    for (const match of String(notes || '').matchAll(artifactMatcher)) {
        artifactPaths.set(match[1].toLowerCase(), normalizePath(match[2]));
    }
    const matcher = /review_follow_up_lane_binding=([a-z0-9_-]+):([0-9]+):([0-9a-f]{64}):([0-9a-f]{64})\./giu;
    for (const match of String(notes || '').matchAll(matcher)) {
        const itemCount = Number.parseInt(match[2], 10);
        const itemFingerprintsSha256 = normalizeSha256(match[3]);
        const sourceBindingSha256 = normalizeSha256(match[4]);
        if (Number.isSafeInteger(itemCount) && itemCount >= 0 && itemFingerprintsSha256 && sourceBindingSha256) {
            bindings.set(match[1].toLowerCase(), {
                reviewType: match[1].toLowerCase(),
                itemCount,
                itemFingerprintsSha256,
                sourceBindingSha256,
                artifactPath: artifactPaths.get(match[1].toLowerCase()) || null
            });
        }
    }
    return bindings;
}

function buildGroupedTaskNotes(params: {
    parentTaskId: string;
    context: FollowUpMaterializationContext;
    reviewType: string;
    obligations: readonly FollowUpObligation[];
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
    receiptSha256: string;
    artifactPath: string;
    retainedReviews?: RetainedReviewReference[];
    existingNotes?: string;
}): string {
    const bindings = extractGroupedLaneBindings(normalizeText(params.existingNotes));
    const reviewType = params.reviewType.toLowerCase();
    const itemFingerprints = [...new Set(params.obligations.map((obligation) => obligation.fingerprint))].sort();
    bindings.set(reviewType, {
        reviewType,
        itemCount: itemFingerprints.length,
        itemFingerprintsSha256: sha256JsonPayload(itemFingerprints),
        sourceBindingSha256: buildGroupedSourceBindingSha256(params),
        artifactPath: normalizePath(params.artifactPath)
    });
    const base = [
        `Child of \`${params.parentTaskId}\`.`,
        'Grouped deferred review findings and residual risks for one task-owned review cycle.',
        `review_follow_up_group_fingerprint=${params.context.group_fingerprint}.`,
        `review_follow_up_snapshot_sha256=${params.context.snapshot_hash}.`,
        `review_follow_up_cycle=${params.context.cycle_id}.`,
        `review_follow_up_task_profile=${params.context.task_profile}.`,
        `review_follow_up_task_profile_source=${params.context.task_profile_source}.`
    ].join(' ');
    const laneBindings = [...bindings.values()]
        .sort((left, right) => left.reviewType.localeCompare(right.reviewType))
        .flatMap((binding) => [
            `review_follow_up_lane_binding=${binding.reviewType}:${binding.itemCount}:` +
            `${binding.itemFingerprintsSha256}:${binding.sourceBindingSha256}.`,
            ...(binding.artifactPath
                ? [`review_follow_up_lane_artifact=${binding.reviewType}:\`${binding.artifactPath}\`.`]
                : [])
        ]);
    // Full per-item evidence remains in the hash-bound follow-up artifact. TASK.md
    // stores one fixed-size digest per review lane, so queue navigation cost is
    // bounded by the configured lane set instead of the number of findings.
    return sanitizeTaskCell([
        base,
        ...laneBindings
    ].join(' '), 'Grouped review follow-up task.', 4096);
}

/** Binds every lane into the notes of one grouped child, keeping the lanes already bound there. */
export function buildGroupedLaneNotes(params: {
    repoRoot: string;
    parentTaskId: string;
    context: FollowUpMaterializationContext;
    lanes: readonly FollowUpQueueLane[];
    existingNotes: string | undefined;
}): string {
    return params.lanes.reduce<string | undefined>(
        (notes, lane) => buildGroupedTaskNotes({
            parentTaskId: params.parentTaskId,
            context: params.context,
            reviewType: lane.reviewType,
            obligations: lane.obligations,
            validationArtifactSha256: lane.validationArtifactSha256,
            validationResultSha256: lane.validationResultSha256,
            dispositionArtifactSha256: lane.dispositionArtifactSha256,
            dispositionResultSha256: lane.dispositionResultSha256,
            receiptSha256: lane.receiptSha256,
            retainedReviews: lane.retainedReviews,
            artifactPath: normalizePath(path.relative(params.repoRoot, lane.artifactPath)),
            existingNotes: notes
        }),
        params.existingNotes
    ) as string;
}

export function appendParentFollowUpNote(existingNotes: string, childTaskIds: readonly string[], artifactPath: string): string {
    const newTaskIds = childTaskIds.filter((taskId) => !buildExactTaskIdReferencePattern(taskId).test(existingNotes));
    const normalizedArtifactPath = normalizePath(artifactPath);
    const artifactAlreadyLinked = existingNotes.includes(`artifact \`${normalizedArtifactPath}\`.`);
    if (newTaskIds.length === 0 && artifactAlreadyLinked) {
        return existingNotes;
    }
    const linkedTaskIds = newTaskIds.length > 0 ? newTaskIds : [...new Set(childTaskIds)];
    if (linkedTaskIds.length === 0) {
        return existingNotes;
    }
    const suffix = `Review follow-up tasks materialized: ${linkedTaskIds.map((taskId) => `\`${taskId}\``).join(', ')}; artifact \`${normalizedArtifactPath}\`.`;
    return existingNotes.trim() ? `${existingNotes.trim()} ${suffix}` : suffix;
}

export function sourceParentNotes(notes: string): string {
    return String(notes || '').replace(MATERIALIZED_PARENT_NOTE_SUFFIX_PATTERN, '').trim();
}

export function findInsertionLineIndex(parentRow: CanonicalActiveTaskQueueRow, rows: readonly CanonicalActiveTaskQueueRow[]): number {
    return rows.reduce((lineIndex, row) => {
        if (isParentFollowUpTaskId(parentRow.taskId, row.taskId)) {
            return Math.max(lineIndex, row.lineIndex);
        }
        return lineIndex;
    }, parentRow.lineIndex);
}
