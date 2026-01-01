import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    getBundleCliCommand,
    getSourceCliCommand,
    resolveBundleNameForTarget
} from '../../core/constants';
import { buildOperatorNextActionBlock } from '../shared/operator-action-output';
import { normalizePath } from '../shared/helpers';
import type { RetainedReviewReference } from './review-follow-up-history';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import { tryWriteFollowUpArtifact } from './review-follow-up-artifact-files';
import {
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE
} from './review-follow-up-artifact-identity';
import type { GroupedAdmissionRefusalCode } from './review-follow-up-grouped-admission';
import { resolveFollowUpMaterializationContext } from './review-follow-up-materialization-context';
import {
    buildArtifactItem,
    type FollowUpObligation,
    type ReviewFindingsFollowUpTaskMaterializationItem
} from './review-follow-up-obligations';
import type { FollowUpMaterializationContext } from './review-follow-up-queue-rows';

export type ReviewFollowUpMaterializationStatus =
    | 'MATERIALIZED'
    | 'ALREADY_MATERIALIZED'
    | 'NOT_REQUIRED'
    | 'BLOCKED';

export interface MaterializedTaskReference {
    task_id: string;
    fingerprint: string;
}

export interface ReviewFindingsFollowUpTasksArtifact {
    schema_version: typeof REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION;
    artifact_type: typeof REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE;
    task_id: string;
    review_type: string;
    status: ReviewFollowUpMaterializationStatus;
    created_at_utc: string;
    materialization_policy: FollowUpMaterializationContext;
    source_disposition: {
        artifact_path: string;
        artifact_sha256: string | null;
        disposition_result_sha256: string | null;
    };
    source_validation: {
        artifact_path: string | null;
        artifact_sha256: string | null;
        validation_result_sha256: string | null;
        status: 'accepted' | 'rejected' | 'unknown';
        accepted: boolean | null;
    };
    source_receipt: {
        receipt_path: string | null;
        receipt_sha256: string | null;
    };
    retained_reviews?: RetainedReviewReference[];
    items: ReviewFindingsFollowUpTaskMaterializationItem[];
    summary: {
        item_count: number;
        follow_up_obligation_count: number;
        created_task_count: number;
        reused_task_count: number;
        blocked_task_count: number;
        not_required_count: number;
    };
    violations: string[];
}

export interface ReviewFindingsFollowUpTaskMaterializationResult {
    prerequisite_failed?: boolean;
    status: ReviewFollowUpMaterializationStatus;
    task_id: string;
    review_type: string;
    artifact_path: string;
    created_task_ids: string[];
    reused_task_ids: string[];
    violations: string[];
    output_lines: string[];
    // Set on BLOCKED results refused by grouped-row registry or reuse admission.
    admission_refusal_code?: GroupedAdmissionRefusalCode;
}

/** One lane and the source evidence read for it so far. Evidence that was not reached stays null. */
export interface FollowUpLaneEvidence {
    suppressDiagnostic: boolean;
    taskId: string;
    reviewType: string;
    artifactPath: string;
    dispositionArtifactPath: string;
    dispositionArtifactSha256: string | null;
    dispositionResultSha256: string | null;
    validationArtifactPath: string | null;
    validationArtifactSha256: string | null;
    validationResultSha256: string | null;
    validationArtifact: ReviewFindingsValidationArtifact | null;
    receiptPath: string | null;
    receiptSha256: string | null;
}

function buildCliPrefix(repoRoot: string): string {
    return fs.existsSync(path.join(path.resolve(repoRoot), 'bin', 'garda.js'))
        ? getSourceCliCommand()
        : getBundleCliCommand(resolveBundleNameForTarget(repoRoot));
}

export function formatMaterializationOutput(params: {
    repoRoot: string;
    taskId: string;
    status: ReviewFollowUpMaterializationStatus;
    action: string;
    reason?: string | null;
    artifactPath: string;
    violations: readonly string[];
}): string[] {
    const blocked = params.status === 'BLOCKED';
    return [
        ...buildOperatorNextActionBlock({
            status: params.status,
            gate: 'review-findings-follow-up-tasks',
            action: params.action,
            reason: params.reason,
            command: blocked ? null : `${buildCliPrefix(params.repoRoot)} next-step "${params.taskId}" --repo-root "."`,
            commandReference: blocked ? 'resolve blockers listed in details before retrying materialization' : null,
            detailsPath: params.artifactPath,
            detailsHint: blocked && params.violations.length ? `${params.violations.length} blocker(s) recorded in the materialization artifact.` : null
        }),
        '',
        `REVIEW_FINDINGS_FOLLOW_UP_TASKS_${params.status}`,
        `ArtifactPath: ${normalizePath(params.artifactPath)}`,
        ...(params.violations.length > 0
            ? ['Violations:', ...params.violations.map((violation) => `- ${violation}`)]
            : [])
    ];
}

/** Obligations without a created or reused child stay blocked. */
export function buildMaterializationItems(
    baseItems: readonly ReviewFindingsFollowUpTaskMaterializationItem[],
    obligations: readonly FollowUpObligation[],
    children: { created: readonly MaterializedTaskReference[]; reused: readonly MaterializedTaskReference[] }
): ReviewFindingsFollowUpTaskMaterializationItem[] {
    const created = new Map(children.created.map((item) => [item.fingerprint, item.task_id]));
    const reused = new Map(children.reused.map((item) => [item.fingerprint, item.task_id]));
    const obligationItems = obligations.map((obligation) => buildArtifactItem({
        item: obligation.disposition_item,
        status: created.has(obligation.fingerprint)
            ? 'created'
            : (reused.has(obligation.fingerprint) ? 'already_materialized' : 'blocked'),
        taskId: created.get(obligation.fingerprint) || reused.get(obligation.fingerprint) || null,
        fingerprint: obligation.fingerprint,
        title: obligation.title,
        description: obligation.description,
        evidenceLocations: obligation.evidence_locations,
        remediation: obligation.remediation
    }));
    return [...baseItems, ...obligationItems].sort((left, right) => (
        `${left.source_item_kind}:${left.source_item_id}`.localeCompare(`${right.source_item_kind}:${right.source_item_id}`)
    ));
}

export function hasFixNowMaterializationItems(
    items: readonly ReviewFindingsFollowUpTaskMaterializationItem[]
): boolean {
    return items.some((item) => item.materialization_status === 'requires_fix_now');
}

function countTasks(
    items: readonly ReviewFindingsFollowUpTaskMaterializationItem[], status: 'created' | 'already_materialized'
): number {
    return new Set(items
        .filter((item) => item.materialization_status === status)
        .map((item) => item.task_id)
        .filter(Boolean)).size;
}

export function buildFollowUpArtifact(
    repoRoot: string,
    lane: FollowUpLaneEvidence,
    status: ReviewFollowUpMaterializationStatus,
    items: readonly ReviewFindingsFollowUpTaskMaterializationItem[],
    violations: readonly string[]
): ReviewFindingsFollowUpTasksArtifact {
    return {
        schema_version: REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_SCHEMA_VERSION,
        artifact_type: REVIEW_FINDINGS_FOLLOW_UP_TASKS_ARTIFACT_TYPE,
        task_id: lane.taskId,
        review_type: lane.reviewType,
        status,
        created_at_utc: new Date().toISOString(),
        materialization_policy: resolveFollowUpMaterializationContext(
            repoRoot,
            path.dirname(lane.dispositionArtifactPath),
            lane.taskId
        ),
        source_disposition: {
            artifact_path: normalizePath(lane.dispositionArtifactPath),
            artifact_sha256: lane.dispositionArtifactSha256,
            disposition_result_sha256: lane.dispositionResultSha256
        },
        source_validation: {
            artifact_path: lane.validationArtifactPath ? normalizePath(lane.validationArtifactPath) : null,
            artifact_sha256: lane.validationArtifactSha256,
            validation_result_sha256: lane.validationResultSha256,
            status: lane.validationArtifact ? lane.validationArtifact.validation_result.status : 'unknown',
            accepted: lane.validationArtifact ? lane.validationArtifact.validation_result.accepted : null
        },
        source_receipt: {
            receipt_path: lane.receiptPath ? normalizePath(lane.receiptPath) : null,
            receipt_sha256: lane.receiptSha256
        },
        items: [...items],
        summary: {
            item_count: items.length,
            follow_up_obligation_count: items.filter((item) => item.action === 'create_follow_up').length,
            created_task_count: countTasks(items, 'created'),
            reused_task_count: countTasks(items, 'already_materialized'),
            blocked_task_count: items.filter((item) => (
                item.materialization_status === 'blocked'
                || item.materialization_status === 'requires_fix_now'
            )).length,
            not_required_count: items.filter((item) => item.materialization_status === 'not_required').length
        },
        violations: [...violations]
    };
}

export function buildBlockedResult(
    repoRoot: string,
    lane: FollowUpLaneEvidence,
    items: readonly ReviewFindingsFollowUpTaskMaterializationItem[],
    laneViolations: readonly string[]
): ReviewFindingsFollowUpTaskMaterializationResult {
    const violations = [...laneViolations];
    const artifact = buildFollowUpArtifact(repoRoot, lane, 'BLOCKED', items, violations);
    // Rejected mutable evidence cannot decide whether prior provenance survives.
    // Diagnostics always use a separate path and never authorize recovery.
    const diagnosticPath = lane.artifactPath.replace(/\.json$/iu, '') + '-blocked.json';
    const writeViolation = lane.suppressDiagnostic ? null : tryWriteFollowUpArtifact(
        diagnosticPath, artifact, repoRoot, 'Review findings follow-up blocked diagnostic'
    );
    if (writeViolation) {
        violations.push(writeViolation);
    }
    return {
        status: 'BLOCKED',
        task_id: lane.taskId,
        review_type: lane.reviewType,
        artifact_path: normalizePath(diagnosticPath),
        created_task_ids: [],
        reused_task_ids: [],
        violations,
        output_lines: formatMaterializationOutput({
            repoRoot,
            taskId: lane.taskId,
            status: 'BLOCKED',
            action: 'Resolve review findings follow-up materialization blockers, then rerun this gate.',
            reason: violations.join(' ') || (hasFixNowMaterializationItems(items)
                ? 'Resolve fix_now items from this review before creating follow-up tasks.' : null),
            artifactPath: diagnosticPath,
            violations
        })
    };
}

export function buildAlreadyPublishedResult(
    lane: Pick<FollowUpLaneEvidence, 'taskId' | 'reviewType' | 'artifactPath'>, childTaskId: string
): ReviewFindingsFollowUpTaskMaterializationResult {
    return {
        status: 'ALREADY_MATERIALIZED', task_id: lane.taskId, review_type: lane.reviewType,
        artifact_path: normalizePath(lane.artifactPath), created_task_ids: [], reused_task_ids: [childTaskId],
        violations: [], output_lines: ['REVIEW_FINDINGS_FOLLOW_UP_TASKS_ALREADY_MATERIALIZED']
    };
}
