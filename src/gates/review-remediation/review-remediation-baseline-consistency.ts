import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { parseReviewEvidenceLocation } from '../review/review-coverage-contract';
import { buildPathLineInventory } from './review-remediation-baseline-inventory';
import {
    normalizeHash,
    SEVERITIES,
    type RemediationItemKind,
    type ReviewRemediationBaselineArtifact,
    type ReviewRemediationFixNowItem
} from './review-remediation-baseline-model';
import {
    validateAcceptedInventorySnapshotBinding,
    validateExpectedHash,
    validateFixNowDispositionCompleteness,
    validateSnapshotBinding
} from './review-remediation-baseline-snapshots';
import { getReviewRemediationDeltaBaseViolations } from './review-remediation-delta-contract';

interface AcceptedItemContract {
    kind: RemediationItemKind;
    severity: ReviewRemediationFixNowItem['severity'];
    source_rule: string;
    evidence_locations: string[];
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && Boolean(entry.trim()));
}

function validateEvidenceLocations(
    value: unknown,
    subject: string,
    violations: string[]
): value is string[] {
    if (!isStringArray(value) || value.length === 0) {
        violations.push(`${subject} must contain non-empty path-and-line strings.`);
        return false;
    }
    for (const location of value) {
        if (!parseReviewEvidenceLocation(location)) {
            violations.push(`${subject} contains invalid path-and-line location '${location}'.`);
        }
    }
    return true;
}

function buildAcceptedItemContracts(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): Map<string, AcceptedItemContract> {
    const contracts = new Map<string, AcceptedItemContract>();
    for (const [index, value] of (artifact.accepted_findings as unknown[]).entries()) {
        countNextStepWork('visit:review-remediation-baseline:event:669');
        const subject = `accepted_findings[${index}]`;
        if (!isPlainRecord(value)) {
            violations.push(`${subject} must be an object.`);
            continue;
        }
        const id = typeof value.id === 'string' ? value.id.trim() : '';
        const severity = typeof value.severity === 'string' && SEVERITIES.includes(value.severity as typeof SEVERITIES[number])
            ? value.severity as typeof SEVERITIES[number]
            : null;
        if (!id || id === 'F-000') {
            violations.push(`${subject}.id must identify an ordinary accepted finding.`);
        }
        if (!severity) {
            violations.push(`${subject}.severity is invalid.`);
        }
        if (typeof value.title !== 'string' || !value.title.trim()) {
            violations.push(`${subject}.title is required.`);
        }
        if (typeof value.description !== 'string' || !value.description.trim()) {
            violations.push(`${subject}.description is required.`);
        }
        const validEvidence = validateEvidenceLocations(value.evidence_locations, `${subject}.evidence_locations`, violations);
        if (!isStringArray(value.coverage_obligation_ids)) {
            violations.push(`${subject}.coverage_obligation_ids must contain non-empty strings.`);
        }
        if (id && severity && validEvidence) {
            if (contracts.has(id)) {
                violations.push(`Accepted remediation item id '${id}' is duplicated.`);
            } else {
                contracts.set(id, {
                    kind: 'finding',
                    severity,
                    source_rule: `review_finding_policy.findings.${severity}`,
                    evidence_locations: [...value.evidence_locations as string[]]
                });
            }
        }
    }
    for (const [index, value] of (artifact.accepted_residual_risks as unknown[]).entries()) {
        countNextStepWork('visit:review-remediation-baseline:event:708');
        const subject = `accepted_residual_risks[${index}]`;
        if (!isPlainRecord(value)) {
            violations.push(`${subject} must be an object.`);
            continue;
        }
        const id = typeof value.id === 'string' ? value.id.trim() : '';
        if (!id) {
            violations.push(`${subject}.id is required.`);
        }
        if (typeof value.description !== 'string' || !value.description.trim()) {
            violations.push(`${subject}.description is required.`);
        }
        const validEvidence = validateEvidenceLocations(value.evidence_locations, `${subject}.evidence_locations`, violations);
        if (id && validEvidence) {
            if (contracts.has(id)) {
                violations.push(`Accepted remediation item id '${id}' is duplicated.`);
            } else {
                contracts.set(id, {
                    kind: 'residual_risk',
                    severity: 'residual_risk',
                    source_rule: 'review_finding_policy.residual_risk',
                    evidence_locations: [...value.evidence_locations as string[]]
                });
            }
        }
    }
    return contracts;
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((entry, index) => entry === right[index]);
}

function validateFixNowItems(
    artifact: ReviewRemediationBaselineArtifact,
    acceptedItems: ReadonlyMap<string, AcceptedItemContract>,
    violations: string[]
): void {
    const seenIds = new Set<string>();
    for (const [index, value] of (artifact.fix_now_items as unknown[]).entries()) {
        countNextStepWork('visit:review-remediation-baseline:event:748');
        const subject = `fix_now_items[${index}]`;
        if (!isPlainRecord(value)) {
            violations.push(`${subject} must be an object.`);
            continue;
        }
        const id = typeof value.id === 'string' ? value.id.trim() : '';
        const accepted = acceptedItems.get(id);
        if (!id || value.action !== 'fix_now') {
            violations.push(`${subject} must have a non-empty id and action fix_now.`);
            continue;
        }
        if (seenIds.has(id)) {
            violations.push(`fix_now item '${id}' is duplicated.`);
        }
        seenIds.add(id);
        if (!accepted) {
            violations.push(`fix_now item '${id}' is missing from the accepted inventory.`);
            continue;
        }
        if (value.kind !== accepted.kind) {
            violations.push(`fix_now item '${id}' kind does not match its accepted inventory entry.`);
        }
        if (value.severity !== accepted.severity) {
            violations.push(`fix_now item '${id}' severity does not match its accepted inventory entry.`);
        }
        if (value.source_rule !== accepted.source_rule) {
            violations.push(`fix_now item '${id}' source_rule does not match its accepted inventory entry.`);
        }
        if (!validateEvidenceLocations(value.evidence_locations, `${subject}.evidence_locations`, violations)) {
            continue;
        }
        if (!sameStringArray(value.evidence_locations, accepted.evidence_locations)) {
            violations.push(`fix_now item '${id}' evidence does not match its accepted inventory entry.`);
        }
    }
}

function validateBaselineBindings(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): void {
    const bindings = artifact.bindings;
    validateSnapshotBinding(bindings.receipt, 'bindings.receipt', violations);
    validateSnapshotBinding(bindings.review_artifact, 'bindings.review_artifact', violations);
    validateSnapshotBinding(bindings.findings_validation, 'bindings.findings_validation', violations);
    validateSnapshotBinding(bindings.findings_disposition, 'bindings.findings_disposition', violations);
    validateAcceptedInventorySnapshotBinding(artifact, violations);
    validateFixNowDispositionCompleteness(artifact, violations);
    validateExpectedHash(
        violations,
        'findings disposition source validation artifact hash',
        isPlainRecord(bindings.findings_disposition)
            ? bindings.findings_disposition.source_validation_artifact_sha256
            : null,
        isPlainRecord(bindings.findings_validation)
            ? bindings.findings_validation.artifact_sha256
            : null
    );
    validateExpectedHash(
        violations,
        'findings disposition source validation result hash',
        isPlainRecord(bindings.findings_disposition)
            ? bindings.findings_disposition.source_validation_result_sha256
            : null,
        isPlainRecord(bindings.findings_validation)
            ? bindings.findings_validation.validation_result_sha256
            : null
    );
    if (!isPlainRecord(bindings.policy)) {
        violations.push('bindings.policy must be an object.');
    } else {
        validateExpectedHash(
            violations,
            'review_finding_policy_sha256',
            bindings.policy.review_finding_policy_sha256,
            sha256RedactedJsonPayload(bindings.policy.review_finding_policy)
        );
    }
    const requiredHashes = [
        ['bindings.context.review_context_sha256', bindings.context?.review_context_sha256],
        ['bindings.scope.preflight_sha256', bindings.scope?.preflight_sha256],
        ['bindings.scope.scope_sha256', bindings.scope?.scope_sha256],
        ['bindings.scope.review_scope_sha256', bindings.scope?.review_scope_sha256],
        ['bindings.tree.review_tree_state_sha256', bindings.tree?.review_tree_state_sha256],
        ['bindings.policy.profile_policy_snapshot_sha256', bindings.policy?.profile_policy_snapshot_sha256],
        ['bindings.findings_report_sha256', bindings.findings_report_sha256]
    ] as const;
    for (const [subject, value] of requiredHashes) {
        if (!normalizeHash(value)) {
            violations.push(`${subject} must be a SHA-256 hash.`);
        }
    }
}

export function validateBaselineConsistency(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): void {
    const inventory = {
        findings: artifact.accepted_findings,
        residualRisks: artifact.accepted_residual_risks
    };
    validateExpectedHash(
        violations,
        'accepted_inventory_sha256',
        artifact.accepted_inventory_sha256,
        sha256RedactedJsonPayload(inventory)
    );
    validateExpectedHash(
        violations,
        'fix_now_items_sha256',
        artifact.fix_now_items_sha256,
        sha256RedactedJsonPayload(artifact.fix_now_items)
    );
    validateExpectedHash(
        violations,
        'path_line_inventory_sha256',
        artifact.path_line_inventory_sha256,
        sha256RedactedJsonPayload(artifact.path_line_inventory)
    );
    if (artifact.delta_base) {
        violations.push(...getReviewRemediationDeltaBaseViolations(artifact.delta_base, {
            taskId: artifact.task_id,
            reviewType: artifact.review_type,
            reviewTreeStateSha256: artifact.bindings.tree?.review_tree_state_sha256
        }));
    }
    // A review without fix-now findings binds its delta base only; its disposition must agree (checked below).
    if (artifact.fix_now_items.length === 0 && !artifact.delta_base) {
        violations.push('fix_now_items must contain at least one item.');
    }
    const acceptedItems = buildAcceptedItemContracts(artifact, violations);
    validateFixNowItems(artifact, acceptedItems, violations);
    try {
        const expectedPathLines = buildPathLineInventory(artifact.fix_now_items);
        if (JSON.stringify(expectedPathLines) !== JSON.stringify(artifact.path_line_inventory)) {
            violations.push('path_line_inventory does not match fix_now item evidence.');
        }
    } catch (error: unknown) {
        violations.push(error instanceof Error ? error.message : String(error));
    }
    validateBaselineBindings(artifact, violations);
}
