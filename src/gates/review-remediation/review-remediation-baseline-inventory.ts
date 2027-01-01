import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import { parseReviewEvidenceLocation } from '../review/review-coverage-contract';
import type {
    ReviewFindingsDispositionArtifact,
    ReviewFindingsDispositionArtifactItem
} from '../review/review-findings-disposition-artifact';
import type {
    NormalizedReviewFindingInventoryEntry,
    NormalizedReviewResidualRiskInventoryEntry,
    ReviewFindingsValidationArtifact
} from '../review/review-findings-validation-artifact';
import {
    SEVERITIES,
    type ReviewRemediationAcceptedFinding,
    type ReviewRemediationAcceptedResidualRisk,
    type ReviewRemediationFixNowItem,
    type ReviewRemediationPathLineInventoryEntry
} from './review-remediation-baseline-model';

function cloneFinding(finding: NormalizedReviewFindingInventoryEntry): ReviewRemediationAcceptedFinding {
    return {
        id: finding.id,
        severity: finding.severity,
        title: finding.title,
        description: finding.description,
        evidence_locations: [...finding.evidence_locations],
        coverage_obligation_ids: [...finding.coverage_obligation_ids]
    };
}

function cloneRisk(risk: NormalizedReviewResidualRiskInventoryEntry): ReviewRemediationAcceptedResidualRisk {
    return {
        id: risk.id,
        description: risk.description,
        evidence_locations: [...risk.evidence_locations]
    };
}

export function acceptedInventory(validationArtifact: ReviewFindingsValidationArtifact): {
    findings: ReviewRemediationAcceptedFinding[];
    residualRisks: ReviewRemediationAcceptedResidualRisk[];
} {
    const inventory = validationArtifact.validation_result.normalized_inventory;
    return {
        findings: SEVERITIES.flatMap((severity) => inventory.findings_by_severity[severity])
            .filter((finding) => finding.id !== 'F-000')
            .map(cloneFinding),
        residualRisks: inventory.residual_risks.map(cloneRisk)
    };
}

function evidenceLocationsForItem(
    item: ReviewFindingsDispositionArtifactItem,
    findings: readonly ReviewRemediationAcceptedFinding[],
    residualRisks: readonly ReviewRemediationAcceptedResidualRisk[]
): string[] {
    const source = item.kind === 'finding'
        ? findings.find((candidate) => candidate.id === item.id)
        : residualRisks.find((candidate) => candidate.id === item.id);
    if (!source) {
        throw new Error(
            `Review remediation baseline fix_now item '${item.id}' is missing from the accepted validation inventory.`
        );
    }
    return [...source.evidence_locations];
}

export function buildFixNowItems(
    dispositionArtifact: ReviewFindingsDispositionArtifact,
    findings: readonly ReviewRemediationAcceptedFinding[],
    residualRisks: readonly ReviewRemediationAcceptedResidualRisk[]
): ReviewRemediationFixNowItem[] {
    return dispositionArtifact.items
        .filter((item) => item.action === 'fix_now')
        .map((item) => ({
            id: item.id,
            kind: item.kind,
            severity: item.severity,
            action: 'fix_now' as const,
            source_rule: item.source_rule,
            evidence_locations: evidenceLocationsForItem(item, findings, residualRisks)
        }));
}

export function buildPathLineInventory(
    items: readonly ReviewRemediationFixNowItem[]
): ReviewRemediationPathLineInventoryEntry[] {
    const entries = new Map<string, ReviewRemediationPathLineInventoryEntry>();
    for (const item of items) {
        for (const location of item.evidence_locations) {
            const parsed = parseReviewEvidenceLocation(location);
            if (!parsed) {
                throw new Error(
                    `Review remediation baseline fix_now item '${item.id}' has an invalid path-and-line location '${location}'.`
                );
            }
            const key = `${parsed.filePath}:${parsed.line}`;
            const existing = entries.get(key);
            if (existing) {
                if (!existing.item_ids.includes(item.id)) {
                    existing.item_ids.push(item.id);
                    existing.item_ids.sort();
                }
            } else {
                entries.set(key, {
                    path: parsed.filePath,
                    line: parsed.line,
                    item_ids: [item.id]
                });
            }
        }
    }
    return countNextStepArrayCopy('visit:review-remediation-baseline:copy:294', [...entries.values()]).sort((left, right) =>
        (countNextStepWork('visit:review-remediation-baseline:event:294'), left.path.localeCompare(right.path) || left.line - right.line)
    );
}
