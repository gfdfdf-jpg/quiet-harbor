import { createHash } from 'node:crypto';

import type {
    ReviewFindingsDispositionArtifact,
    ReviewFindingsDispositionArtifactItem
} from './review-findings-disposition-artifact';
import type {
    NormalizedReviewFindingInventoryEntry,
    NormalizedReviewResidualRiskInventoryEntry,
    ReviewFindingsValidationArtifact
} from './review-findings-validation-artifact';

export const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export type ReviewFindingFollowUpItemStatus =
    | 'created'
    | 'already_materialized'
    | 'not_required'
    | 'requires_fix_now'
    | 'blocked';

type SourceInventoryEntry =
    | {
        kind: 'finding';
        finding: NormalizedReviewFindingInventoryEntry;
    }
    | {
        kind: 'residual_risk';
        residual_risk: NormalizedReviewResidualRiskInventoryEntry;
    };

interface SourceInventoryIndex {
    findings: Map<string, NormalizedReviewFindingInventoryEntry>;
    residual_risks: Map<string, NormalizedReviewResidualRiskInventoryEntry>;
}

export type ReviewFindingSeverity = typeof REVIEW_FINDING_SEVERITIES[number];

export interface FollowUpObligation {
    disposition_item: ReviewFindingsDispositionArtifactItem;
    source_inventory: SourceInventoryEntry;
    title: string;
    description: string;
    evidence_locations: string[];
    remediation: string;
    fingerprint: string;
}

export interface ReviewFindingsFollowUpTaskMaterializationItem {
    source_item_id: string;
    source_item_kind: ReviewFindingsDispositionArtifactItem['kind'];
    severity: ReviewFindingsDispositionArtifactItem['severity'];
    action: ReviewFindingsDispositionArtifactItem['action'];
    source_rule: string;
    source_policy: string;
    blocking: boolean;
    fingerprint: string | null;
    materialization_status: ReviewFindingFollowUpItemStatus;
    task_id: string | null;
    title: string | null;
    description: string | null;
    evidence_locations: string[];
    remediation: string | null;
}

// Fingerprints built from this serialization are persisted in task notes and artifacts, so the format must not change.
export function sha256JsonPayload(value: unknown): string {
    return createHash('sha256')
        .update(`${JSON.stringify(value, null, 2)}\n`)
        .digest('hex');
}

export function normalizeSha256(value: unknown): string | null {
    const normalized = String(value || '').trim().toLowerCase();
    return /^[0-9a-f]{64}$/u.test(normalized) ? normalized : null;
}

function sourceFindingIndexKey(id: string, severity: string): string {
    return `${severity}\0${id}`;
}

function buildSourceInventoryIndex(artifact: ReviewFindingsValidationArtifact): SourceInventoryIndex {
    const findings = new Map<string, NormalizedReviewFindingInventoryEntry>();
    const findingsBySeverity = artifact.validation_result.normalized_inventory.findings_by_severity;
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        for (const finding of findingsBySeverity[severity]) {
            findings.set(sourceFindingIndexKey(finding.id, finding.severity), finding);
        }
    }

    const residualRisks = new Map<string, NormalizedReviewResidualRiskInventoryEntry>();
    for (const residualRisk of artifact.validation_result.normalized_inventory.residual_risks) {
        residualRisks.set(residualRisk.id, residualRisk);
    }

    return {
        findings,
        residual_risks: residualRisks
    };
}

function findSourceInventoryEntry(
    index: SourceInventoryIndex,
    item: ReviewFindingsDispositionArtifactItem
): SourceInventoryEntry | null {
    if (item.kind === 'finding') {
        const finding = index.findings.get(sourceFindingIndexKey(item.id, item.severity));
        return finding ? { kind: 'finding', finding } : null;
    }
    const residualRisk = index.residual_risks.get(item.id);
    return residualRisk ? { kind: 'residual_risk', residual_risk: residualRisk } : null;
}

function sourceTitle(entry: SourceInventoryEntry): string {
    if (entry.kind === 'finding') {
        return entry.finding.title;
    }
    return entry.residual_risk.description.split(/[.?!]\s/u)[0] || entry.residual_risk.description;
}

function sourceDescription(entry: SourceInventoryEntry): string {
    return entry.kind === 'finding'
        ? entry.finding.description
        : entry.residual_risk.description;
}

function sourceEvidenceLocations(entry: SourceInventoryEntry): string[] {
    return entry.kind === 'finding'
        ? [...entry.finding.evidence_locations]
        : [...entry.residual_risk.evidence_locations];
}

function buildRemediationText(item: ReviewFindingsDispositionArtifactItem): string {
    const severity = item.severity === 'residual_risk'
        ? 'residual risk'
        : `${item.severity} finding`;
    return `Address accepted ${severity} ${item.id} according to ${item.source_rule}; keep validation and receipt hashes in the follow-up notes.`;
}

function buildFingerprint(params: {
    taskId: string;
    reviewType: string;
    item: ReviewFindingsDispositionArtifactItem;
    validationArtifactSha256: string;
    validationResultSha256: string;
    dispositionArtifactSha256: string;
    dispositionResultSha256: string;
}): string {
    return sha256JsonPayload({
        schema_version: 1,
        parent_task_id: params.taskId,
        review_type: params.reviewType,
        item_id: params.item.id,
        item_kind: params.item.kind,
        severity: params.item.severity,
        action: params.item.action,
        source_rule: params.item.source_rule,
        validation_artifact_sha256: params.validationArtifactSha256,
        validation_result_sha256: params.validationResultSha256,
        disposition_artifact_sha256: params.dispositionArtifactSha256,
        disposition_result_sha256: params.dispositionResultSha256
    });
}

export function buildObligations(params: {
    taskId: string;
    reviewType: string;
    disposition: ReviewFindingsDispositionArtifact;
    validation: ReviewFindingsValidationArtifact;
    dispositionArtifactSha256: string;
}): { obligations: FollowUpObligation[]; items: ReviewFindingsFollowUpTaskMaterializationItem[]; violations: string[] } {
    const obligations: FollowUpObligation[] = [];
    const items: ReviewFindingsFollowUpTaskMaterializationItem[] = [];
    const violations: string[] = [];
    const validationArtifactSha256 = params.disposition.source_validation.artifact_sha256;
    const validationResultSha256 = params.disposition.source_validation.validation_result_sha256;
    const sourceInventoryIndex = buildSourceInventoryIndex(params.validation);

    for (const item of params.disposition.items) {
        const sourceInventory = findSourceInventoryEntry(sourceInventoryIndex, item);
        if (!sourceInventory) {
            violations.push(
                `Review findings disposition item '${item.id}' is not present in the accepted validation inventory.`
            );
            items.push(buildArtifactItem({
                item,
                status: blockedStatusForDispositionItem(item),
                taskId: null,
                fingerprint: null,
                title: null,
                description: null,
                evidenceLocations: [],
                remediation: null
            }));
            continue;
        }

        const title = sourceTitle(sourceInventory);
        const description = sourceDescription(sourceInventory);
        const evidenceLocations = sourceEvidenceLocations(sourceInventory);
        const remediation = buildRemediationText(item);
        const fingerprint = buildFingerprint({
            taskId: params.taskId,
            reviewType: params.reviewType,
            item,
            validationArtifactSha256,
            validationResultSha256,
            dispositionArtifactSha256: params.dispositionArtifactSha256,
            dispositionResultSha256: params.disposition.disposition_result_sha256
        });

        if (item.action === 'create_follow_up') {
            obligations.push({
                disposition_item: item,
                source_inventory: sourceInventory,
                title,
                description,
                evidence_locations: evidenceLocations,
                remediation,
                fingerprint
            });
            continue;
        }

        items.push(buildArtifactItem({
            item,
            status: materializationStatusForNonFollowUpItem(item),
            taskId: null,
            fingerprint,
            title,
            description,
            evidenceLocations,
            remediation
        }));
    }

    return { obligations, items, violations };
}

export function retainedItemMatches(item: Record<string, unknown>, obligation: FollowUpObligation): boolean {
    const source = obligation.disposition_item;
    return item.fingerprint === obligation.fingerprint
        && item.source_item_id === source.id && item.source_item_kind === source.kind && item.action === source.action
        && item.severity === source.severity && item.source_rule === source.source_rule && item.source_policy === source.policy_source
        && item.blocking === source.blocking && item.title === obligation.title && item.description === obligation.description
        && item.remediation === obligation.remediation
        && JSON.stringify(item.evidence_locations) === JSON.stringify(obligation.evidence_locations);
}

function materializationStatusForNonFollowUpItem(
    item: ReviewFindingsDispositionArtifactItem
): ReviewFindingFollowUpItemStatus {
    return item.action === 'fix_now' ? 'requires_fix_now' : 'not_required';
}

function blockedStatusForDispositionItem(
    item: ReviewFindingsDispositionArtifactItem
): ReviewFindingFollowUpItemStatus {
    return item.action === 'create_follow_up'
        ? 'blocked'
        : materializationStatusForNonFollowUpItem(item);
}

export function buildArtifactItem(params: {
    item: ReviewFindingsDispositionArtifactItem;
    status: ReviewFindingFollowUpItemStatus;
    taskId: string | null;
    fingerprint: string | null;
    title: string | null;
    description: string | null;
    evidenceLocations: readonly string[];
    remediation: string | null;
}): ReviewFindingsFollowUpTaskMaterializationItem {
    return {
        source_item_id: params.item.id,
        source_item_kind: params.item.kind,
        severity: params.item.severity,
        action: params.item.action,
        source_rule: params.item.source_rule,
        source_policy: params.item.policy_source,
        blocking: params.item.blocking,
        fingerprint: params.fingerprint,
        materialization_status: params.status,
        task_id: params.taskId,
        title: params.title,
        description: params.description,
        evidence_locations: [...params.evidenceLocations],
        remediation: params.remediation
    };
}
