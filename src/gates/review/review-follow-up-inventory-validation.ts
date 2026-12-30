import { isPlainRecord } from '../../core/records';
import type { ReviewFindingsValidationArtifact } from './review-findings-validation-artifact';
import { normalizeText } from './review-follow-up-input-files';
import { REVIEW_FINDING_SEVERITIES, type ReviewFindingSeverity } from './review-follow-up-obligations';

function validateFindingInventoryEntry(
    entry: unknown,
    severity: ReviewFindingSeverity,
    index: number,
    seenFindingIds: Set<string>
): string[] {
    if (!isPlainRecord(entry)) {
        return [`Review findings validation artifact ${severity} finding inventory entry ${index} must be an object.`];
    }
    const violations: string[] = [];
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
    return violations;
}

function validateResidualRiskInventoryEntry(
    entry: unknown,
    index: number,
    seenResidualRiskIds: Set<string>
): string[] {
    if (!isPlainRecord(entry)) {
        return [`Review findings validation artifact residual risk inventory entry ${index} must be an object.`];
    }
    const violations: string[] = [];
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
                violations.push(...validateFindingInventoryEntry(entry, severity, index, seenFindingIds));
            });
        }
    }
    if (!Array.isArray(inventory.residual_risks)) {
        violations.push('Review findings validation artifact normalized_inventory.residual_risks must be an array.');
    } else {
        const seenResidualRiskIds = new Set<string>();
        inventory.residual_risks.forEach((entry, index) => {
            violations.push(...validateResidualRiskInventoryEntry(entry, index, seenResidualRiskIds));
        });
    }
    return violations;
}
