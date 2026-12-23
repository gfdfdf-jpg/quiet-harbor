import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { getReviewFollowUpTaskClosurePolicySnapshotViolations } from '../../core/review-follow-up-task-closure-policy';
import { isReviewFindingsFollowUpTaskId } from '../../core/task-ids';
import { normalizePath } from '../shared/helpers';
import {
    REVIEW_FINDINGS_DISPOSITION_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_DISPOSITION_ARTIFACT_TYPE,
    type ReviewFindingsDispositionArtifact,
    type ReviewFindingsDispositionArtifactItem
} from './review-findings-disposition-artifact';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import { normalizeText } from './review-follow-up-input-files';
import {
    normalizeSha256,
    REVIEW_FINDING_SEVERITIES,
    sha256JsonPayload,
    type ReviewFindingSeverity
} from './review-follow-up-obligations';

const EVIDENCE_ONLY_FINDING_ID = 'F-000';

export function parseDispositionArtifact(value: Record<string, unknown>): ReviewFindingsDispositionArtifact | null {
    if (
        value.schema_version !== REVIEW_FINDINGS_DISPOSITION_ARTIFACT_SCHEMA_VERSION
        || value.artifact_type !== REVIEW_FINDINGS_DISPOSITION_ARTIFACT_TYPE
        || !isPlainRecord(value.source_validation)
        || !Array.isArray(value.items)
        || !value.items.every((item) => isPlainRecord(item))
        || !isPlainRecord(value.policy)
        || !isPlainRecord(value.disposition_result)
        || typeof value.disposition_result_sha256 !== 'string'
    ) {
        return null;
    }
    return value as unknown as ReviewFindingsDispositionArtifact;
}

function isReviewFindingSeverity(value: unknown): value is ReviewFindingSeverity {
    return typeof value === 'string' && (REVIEW_FINDING_SEVERITIES as readonly string[]).includes(value);
}

function expectedSourceRuleForItem(
    artifact: ReviewFindingsDispositionArtifact,
    item: ReviewFindingsDispositionArtifactItem
): string | null {
    const policy = artifact.policy as unknown as Record<string, unknown>;
    const closurePolicy = isPlainRecord(policy.review_follow_up_task_closure_policy)
        ? policy.review_follow_up_task_closure_policy
        : null;
    const basePolicy = isPlainRecord(policy.base_review_finding_policy)
        ? policy.base_review_finding_policy
        : null;
    const baseFindings = basePolicy && isPlainRecord(basePolicy.findings)
        ? basePolicy.findings
        : null;
    const effectivePolicy = isPlainRecord(policy.review_finding_policy)
        ? policy.review_finding_policy
        : null;
    const effectiveFindings = effectivePolicy && isPlainRecord(effectivePolicy.findings)
        ? effectivePolicy.findings
        : null;
    if (
        isReviewFindingsFollowUpTaskId(artifact.task_id)
        && item.kind === 'finding'
        && item.severity === 'low'
        && closurePolicy?.skip_low_findings === true
        && baseFindings?.low !== effectiveFindings?.low
        && item.action === 'ignore'
    ) {
        return 'review_follow_up_task_closure_policy.skip_low_findings';
    }
    const baseAction = item.kind === 'residual_risk'
        ? basePolicy?.residual_risk
        : (isReviewFindingSeverity(item.severity) ? baseFindings?.[item.severity] : null);
    if (
        isReviewFindingsFollowUpTaskId(artifact.task_id)
        && closurePolicy?.forbid_child_tasks === true
        && baseAction === 'create_follow_up'
        && item.action === 'fix_now'
    ) {
        return 'review_follow_up_task_closure_policy.forbid_child_tasks';
    }
    if (item.kind === 'residual_risk') {
        return 'review_finding_policy.residual_risk';
    }
    if (isReviewFindingSeverity(item.severity)) {
        return `review_finding_policy.findings.${item.severity}`;
    }
    return null;
}

function expectedClosurePolicyActionForItem(
    artifact: ReviewFindingsDispositionArtifact,
    item: ReviewFindingsDispositionArtifactItem
): string | null {
    if (
        !isReviewFindingsFollowUpTaskId(artifact.task_id)
        || item.kind !== 'finding'
        || item.severity !== 'low'
    ) {
        return null;
    }
    const policy = artifact.policy as unknown as Record<string, unknown>;
    const closurePolicy = isPlainRecord(policy.review_follow_up_task_closure_policy)
        ? policy.review_follow_up_task_closure_policy
        : null;
    return closurePolicy?.eligible === true
        && closurePolicy.valid === true
        && closurePolicy.skip_low_findings === true
        ? 'ignore'
        : null;
}

function expectedMaterializationStatusForAction(action: unknown): string | null {
    if (action === 'fix_now') {
        return 'requires_fix_now';
    }
    if (action === 'create_follow_up') {
        return 'pending_follow_up_materialization';
    }
    if (action === 'ignore') {
        return 'audited_ignored';
    }
    return null;
}

function dispositionItemKey(kind: ReviewFindingsDispositionArtifactItem['kind'], severity: string, id: string): string {
    return `${kind}:${severity}:${id}`;
}

function dispositionResultItemKeys(artifact: ReviewFindingsDispositionArtifact): Array<{
    key: string;
    path: string;
    id: string;
    action: string | null;
}> {
    const result = artifact.disposition_result as unknown as Record<string, unknown>;
    const keys: Array<{ key: string; path: string; id: string; action: string | null }> = [];
    const findings = isPlainRecord(result.findings) ? result.findings : {};
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        const bucket = findings[severity];
        if (!isPlainRecord(bucket) || !Array.isArray(bucket.ids)) {
            continue;
        }
        const action = typeof bucket.action === 'string' ? bucket.action : null;
        for (const rawId of bucket.ids) {
            const id = normalizeText(rawId);
            if (!id) {
                continue;
            }
            keys.push({
                key: dispositionItemKey('finding', severity, id),
                path: `disposition_result.findings.${severity}`,
                id,
                action
            });
        }
    }

    const residualRiskBucket = result.residual_risks;
    if (isPlainRecord(residualRiskBucket) && Array.isArray(residualRiskBucket.ids)) {
        const action = typeof residualRiskBucket.action === 'string' ? residualRiskBucket.action : null;
        for (const rawId of residualRiskBucket.ids) {
            const id = normalizeText(rawId);
            if (!id) {
                continue;
            }
            keys.push({
                key: dispositionItemKey('residual_risk', 'residual_risk', id),
                path: 'disposition_result.residual_risks',
                id,
                action
            });
        }
    }

    return keys;
}

export function validateDispositionArtifactShape(params: {
    artifact: ReviewFindingsDispositionArtifact;
    artifactPath: string;
    taskId: string;
    reviewType: string;
}): string[] {
    const { artifact, artifactPath, taskId, reviewType } = params;
    const violations: string[] = [];
    if (artifact.task_id !== taskId) {
        violations.push(
            `Review findings disposition artifact task_id mismatch: expected ${taskId}, found ${artifact.task_id || 'missing'}.`
        );
    }
    if (artifact.review_type !== reviewType) {
        violations.push(
            `Review findings disposition artifact review_type mismatch: expected ${reviewType}, found ${artifact.review_type || 'missing'}.`
        );
    }
    if (artifact.derivation_source !== 'garda_locked_policy_evaluation') {
        violations.push('Review findings disposition artifact derivation_source must be garda_locked_policy_evaluation.');
    }
    const sourceValidation = artifact.source_validation;
    if (sourceValidation.status !== 'accepted' || sourceValidation.accepted !== true) {
        violations.push('Review findings disposition artifact must be bound to an accepted system validation artifact.');
    }
    if (!sourceValidation.artifact_path) {
        violations.push('Review findings disposition artifact source_validation.artifact_path is missing.');
    }
    if (!normalizeSha256(sourceValidation.artifact_sha256)) {
        violations.push('Review findings disposition artifact source_validation.artifact_sha256 is missing or invalid.');
    }
    if (!normalizeSha256(sourceValidation.validation_result_sha256)) {
        violations.push('Review findings disposition artifact source_validation.validation_result_sha256 is missing or invalid.');
    }
    const actualDispositionResultSha256 = sha256RedactedJsonPayload(artifact.disposition_result);
    if (artifact.disposition_result_sha256 !== actualDispositionResultSha256) {
        violations.push(
            `Review findings disposition artifact '${normalizePath(artifactPath)}' disposition_result_sha256 mismatch: ` +
            `expected ${actualDispositionResultSha256}, found ${artifact.disposition_result_sha256 || 'missing'}.`
        );
    }
    const artifactPolicySource = normalizeText(artifact.policy.policy_source);
    if (!artifactPolicySource) {
        violations.push('Review findings disposition artifact policy.policy_source is missing.');
    }
    const artifactPolicy = artifact.policy as unknown as Record<string, unknown>;
    const dispositionResult = artifact.disposition_result as unknown as Record<string, unknown>;
    const policyClosureValue = artifactPolicy.review_follow_up_task_closure_policy;
    const resultClosureValue = dispositionResult.review_follow_up_task_closure_policy;
    if (policyClosureValue !== undefined || resultClosureValue !== undefined) {
        const policyClosureViolations = getReviewFollowUpTaskClosurePolicySnapshotViolations(policyClosureValue);
        const resultClosureViolations = getReviewFollowUpTaskClosurePolicySnapshotViolations(resultClosureValue);
        violations.push(...policyClosureViolations.map((violation) => (
            `Review findings disposition artifact policy ${violation}`
        )));
        violations.push(...resultClosureViolations.map((violation) => (
            `Review findings disposition result ${violation}`
        )));
        if (
            policyClosureViolations.length === 0
            && resultClosureViolations.length === 0
            && sha256JsonPayload(policyClosureValue) !== sha256JsonPayload(resultClosureValue)
        ) {
            violations.push(
                'Review findings disposition policy and disposition_result closure-policy snapshots must match.'
            );
        }
    }
    const dispositionResultItems = dispositionResultItemKeys(artifact);
    const dispositionResultActionsByItemKey = new Map<string, string>();
    for (const resultItem of dispositionResultItems) {
        if (resultItem.action) {
            dispositionResultActionsByItemKey.set(resultItem.key, resultItem.action);
        }
    }
    const dispositionItemKeys = new Set<string>();
    for (const item of artifact.items) {
        const itemId = normalizeText(item.id);
        if (!itemId) {
            violations.push('Review findings disposition item is missing id.');
        }
        if (item.kind !== 'finding' && item.kind !== 'residual_risk') {
            violations.push(`Review findings disposition item '${item.id || 'missing'}' has invalid kind.`);
        }
        if (item.kind === 'finding' && !isReviewFindingSeverity(item.severity)) {
            violations.push(`Review findings disposition item '${item.id || 'missing'}' has invalid finding severity.`);
        }
        if (item.kind === 'residual_risk' && item.severity !== 'residual_risk') {
            violations.push(`Review findings disposition item '${item.id || 'missing'}' residual risk severity must be residual_risk.`);
        }
        if (item.action !== 'fix_now' && item.action !== 'create_follow_up' && item.action !== 'ignore') {
            violations.push(`Review findings disposition item '${item.id || 'missing'}' has invalid action.`);
        }
        const key = item.kind === 'residual_risk'
            ? dispositionItemKey('residual_risk', 'residual_risk', itemId)
            : isReviewFindingSeverity(item.severity)
                ? dispositionItemKey('finding', item.severity, itemId)
                : null;
        const dispositionResultAction = key
            ? dispositionResultActionsByItemKey.get(key) || null
            : null;
        if (!dispositionResultAction) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' is not present in disposition_result.`
            );
        } else if (item.action !== dispositionResultAction) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' action '${item.action}' does not match ` +
                `disposition_result action '${dispositionResultAction}'.`
            );
        }
        const expectedClosurePolicyAction = expectedClosurePolicyActionForItem(artifact, item);
        if (expectedClosurePolicyAction && item.action !== expectedClosurePolicyAction) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' must use action ` +
                `'${expectedClosurePolicyAction}' under frozen skip_low_findings closure policy.`
            );
        }
        const expectedSourceRule = expectedSourceRuleForItem(artifact, item);
        if (!expectedSourceRule || normalizeText(item.source_rule) !== expectedSourceRule) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' source_rule must be ` +
                `${expectedSourceRule || 'valid for its kind and severity'}.`
            );
        }
        if (normalizeText(item.policy_source) !== artifactPolicySource) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' policy_source must match the disposition artifact policy_source.`
            );
        }
        const expectedBlocking = item.action === 'fix_now';
        if (typeof item.blocking !== 'boolean') {
            violations.push(`Review findings disposition item '${item.id || 'missing'}' blocking flag must be boolean.`);
        } else if (item.blocking !== expectedBlocking) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' blocking flag does not match action '${item.action}'.`
            );
        }
        if (key) {
            if (dispositionItemKeys.has(key)) {
                violations.push(`Review findings disposition item '${item.id || 'missing'}' is duplicated.`);
            }
            dispositionItemKeys.add(key);
        }
        const expectedMaterializationStatus = expectedMaterializationStatusForAction(item.action);
        if (expectedMaterializationStatus && item.materialization_status !== expectedMaterializationStatus) {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' materialization_status must be ` +
                `${expectedMaterializationStatus} for action '${item.action}'.`
            );
        }
        if (item.audit_status !== 'retained_in_disposition_artifact') {
            violations.push(
                `Review findings disposition item '${item.id || 'missing'}' audit_status must be retained_in_disposition_artifact.`
            );
        }
    }
    for (const resultItem of dispositionResultItems) {
        if (!dispositionItemKeys.has(resultItem.key)) {
            violations.push(
                `Review findings ${resultItem.path} id '${resultItem.id}' is missing a matching disposition item.`
            );
        }
    }
    return violations;
}

export function validateValidationInventoryShape(artifact: ReviewFindingsValidationArtifact): string[] {
    const violations: string[] = [];
    const inventory = artifact.validation_result.normalized_inventory as unknown;
    if (!isPlainRecord(inventory)) {
        return ['Review findings validation artifact normalized_inventory must be an object.'];
    }
    if (!isPlainRecord(inventory.findings_by_severity)) {
        violations.push('Review findings validation artifact normalized_inventory.findings_by_severity must be an object.');
    } else {
        const seenFindingIds = new Set<string>();
        for (const severity of REVIEW_FINDING_SEVERITIES) {
            const bucket = inventory.findings_by_severity[severity];
            if (!Array.isArray(bucket)) {
                violations.push(
                    `Review findings validation artifact normalized_inventory.findings_by_severity.${severity} must be an array.`
                );
                continue;
            }
            bucket.forEach((entry, index) => {
                if (!isPlainRecord(entry)) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} must be an object.`
                    );
                    return;
                }
                const id = normalizeText(entry.id);
                if (!id) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} is missing id.`
                    );
                } else {
                    if (seenFindingIds.has(id)) {
                        violations.push(
                            `Review findings validation artifact duplicate finding inventory id '${id}' for severity '${severity}'.`
                        );
                    }
                    seenFindingIds.add(id);
                }
                if (entry.severity !== severity) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} has mismatched severity.`
                    );
                }
                if (!normalizeText(entry.title)) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} is missing title.`
                    );
                }
                if (!normalizeText(entry.description)) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} is missing description.`
                    );
                }
                if (!Array.isArray(entry.evidence_locations)) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} evidence_locations must be an array.`
                    );
                }
                if (!Array.isArray(entry.coverage_obligation_ids)) {
                    violations.push(
                        `Review findings validation artifact ${severity} finding inventory entry ${index} coverage_obligation_ids must be an array.`
                    );
                }
            });
        }
    }
    if (!Array.isArray(inventory.residual_risks)) {
        violations.push('Review findings validation artifact normalized_inventory.residual_risks must be an array.');
    } else {
        const seenResidualRiskIds = new Set<string>();
        inventory.residual_risks.forEach((entry, index) => {
            if (!isPlainRecord(entry)) {
                violations.push(
                    `Review findings validation artifact residual risk inventory entry ${index} must be an object.`
                );
                return;
            }
            const id = normalizeText(entry.id);
            if (!id) {
                violations.push(`Review findings validation artifact residual risk inventory entry ${index} is missing id.`);
            } else {
                if (seenResidualRiskIds.has(id)) {
                    violations.push(
                        `Review findings validation artifact duplicate residual risk inventory id '${id}'.`
                    );
                }
                seenResidualRiskIds.add(id);
            }
            if (!normalizeText(entry.description)) {
                violations.push(
                    `Review findings validation artifact residual risk inventory entry ${index} is missing description.`
                );
            }
            if (!Array.isArray(entry.evidence_locations)) {
                violations.push(
                    `Review findings validation artifact residual risk inventory entry ${index} evidence_locations must be an array.`
                );
            }
        });
    }
    return violations;
}

export function validateDispositionInventoryCompleteness(params: {
    disposition: ReviewFindingsDispositionArtifact;
    validation: ReviewFindingsValidationArtifact;
}): string[] {
    const violations: string[] = [];
    const resultKeys = new Set(
        dispositionResultItemKeys(params.disposition).map((item) => item.key)
    );
    const dispositionItemKeys = new Set(
        params.disposition.items.map((item) => dispositionItemKey(item.kind, item.severity, item.id))
    );
    const inventory = params.validation.validation_result.normalized_inventory;

    for (const severity of REVIEW_FINDING_SEVERITIES) {
        for (const finding of inventory.findings_by_severity[severity]) {
            if (finding.id === EVIDENCE_ONLY_FINDING_ID) {
                continue;
            }
            const key = dispositionItemKey('finding', severity, finding.id);
            if (!resultKeys.has(key)) {
                violations.push(
                    `Accepted validation inventory finding '${finding.id}' at severity '${severity}' is missing from disposition_result.`
                );
            }
            if (!dispositionItemKeys.has(key)) {
                violations.push(
                    `Accepted validation inventory finding '${finding.id}' at severity '${severity}' is missing a disposition item.`
                );
            }
        }
    }

    for (const residualRisk of inventory.residual_risks) {
        const key = dispositionItemKey('residual_risk', 'residual_risk', residualRisk.id);
        if (!resultKeys.has(key)) {
            violations.push(
                `Accepted validation inventory residual risk '${residualRisk.id}' is missing from disposition_result.`
            );
        }
        if (!dispositionItemKeys.has(key)) {
            violations.push(
                `Accepted validation inventory residual risk '${residualRisk.id}' is missing a disposition item.`
            );
        }
    }

    return violations;
}
