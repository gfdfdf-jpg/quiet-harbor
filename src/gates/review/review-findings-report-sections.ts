import type { ReviewerRemediationCoverageDeclaration } from '../review-remediation/review-remediation-review-contract';
import type { NativeCaseResolution } from './native-case-semantics';
import { isRecord, normalizeSha256, normalizeString, parseEvidenceArray, parseStringArray, pushDuplicateViolations,
    pushUnknownKeyViolations } from './review-findings-parsing';
import { REVIEW_FINDINGS_ID_PATTERN, REVIEW_RESIDUAL_RISK_ID_PATTERN, reviewFindingsReportJsonSchema,
    type ReviewFindingsBySeverity, type ReviewFindingsCoverageLedger, type ReviewFindingsCoverageLedgerEntry,
    type ReviewResidualRisk } from './review-findings-report-contract';

const COVERAGE_LEDGER_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.coverage_ledger.properties));
const COVERAGE_ENTRY_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.coverage_entry.properties));
const REVIEW_EXECUTION_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.review_execution.properties));
const FINDINGS_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.findings_by_severity.properties));
const FINDING_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.finding.properties));
const RESIDUAL_RISK_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.definitions.residual_risk.properties));

export function parseCoverageLedger(value: unknown, violations: string[]): ReviewFindingsCoverageLedger | null {
    if (!isRecord(value)) {
        violations.push('coverage_ledger must be an object.');
        return null;
    }
    pushUnknownKeyViolations('coverage_ledger', value, COVERAGE_LEDGER_KEYS, violations);
    const coverageContractSha256 = normalizeSha256(value.coverage_contract_sha256);
    if (!coverageContractSha256) {
        violations.push('coverage_ledger.coverage_contract_sha256 must be a SHA-256 hex string.');
    }
    if (!Array.isArray(value.entries)) {
        violations.push('coverage_ledger.entries must be an array.');
        return coverageContractSha256 ? { coverage_contract_sha256: coverageContractSha256, entries: [] } : null;
    }
    const entries: ReviewFindingsCoverageLedgerEntry[] = [];
    const obligationIds: string[] = [];
    value.entries.forEach((entry, index) => {
        const subject = `coverage_ledger.entries[${index}]`;
        if (!isRecord(entry)) {
            violations.push(`${subject} must be an object.`);
            return;
        }
        pushUnknownKeyViolations(subject, entry, COVERAGE_ENTRY_KEYS, violations);
        const obligationId = normalizeString(entry.obligation_id);
        if (!obligationId) {
            violations.push(`${subject}.obligation_id is required.`);
        }
        const evidence = parseEvidenceArray(entry.evidence, subject, violations);
        const findingIds = parseStringArray(entry.finding_ids, `${subject}.finding_ids`, violations);
        findingIds
            .filter((findingId) => !REVIEW_FINDINGS_ID_PATTERN.test(findingId))
            .forEach((findingId) => violations.push(`${subject}.finding_ids contains invalid finding id '${findingId}'.`));
        if (obligationId) {
            obligationIds.push(obligationId);
        }
        if (obligationId && evidence.length > 0) {
            entries.push({
                obligation_id: obligationId,
                evidence,
                finding_ids: findingIds,
                ...(entry.case_resolution !== undefined ? { case_resolution: entry.case_resolution as NativeCaseResolution } : {})
            });
        }
    });
    pushDuplicateViolations('coverage obligation', obligationIds, violations);
    return coverageContractSha256 ? { coverage_contract_sha256: coverageContractSha256, entries } : null;
}

export function parseReviewExecutionDeclaration(
    value: unknown,
    violations: string[]
): ReviewerRemediationCoverageDeclaration | null {
    if (value === undefined) {
        violations.push('review_execution is required.');
        return null;
    }
    if (!isRecord(value)) {
        violations.push('review_execution must be an object.');
        return null;
    }
    pushUnknownKeyViolations('review_execution', value, REVIEW_EXECUTION_KEYS, violations);
    const mode = value.mode === 'FULL' || value.mode === 'DELTA' ? value.mode : null;
    if (!mode) {
        violations.push('review_execution.mode must be FULL or DELTA.');
    }
    const contractSha256 = normalizeSha256(value.contract_sha256);
    if (!contractSha256) {
        violations.push('review_execution.contract_sha256 must be a SHA-256 hex string.');
    }
    const coveredDeltaTargets = parseStringArray(
        value.covered_delta_targets,
        'review_execution.covered_delta_targets',
        violations
    );
    const inspectedPriorFindingIds = parseStringArray(
        value.inspected_prior_finding_ids,
        'review_execution.inspected_prior_finding_ids',
        violations
    );
    pushDuplicateViolations('review execution delta target', coveredDeltaTargets, violations);
    pushDuplicateViolations('review execution prior finding', inspectedPriorFindingIds, violations);
    inspectedPriorFindingIds
        .filter((findingId) => !REVIEW_FINDINGS_ID_PATTERN.test(findingId))
        .forEach((findingId) => violations.push(
            `review_execution.inspected_prior_finding_ids contains invalid finding id '${findingId}'.`
        ));
    return mode && contractSha256
        ? {
            mode,
            contract_sha256: contractSha256,
            covered_delta_targets: coveredDeltaTargets,
            inspected_prior_finding_ids: inspectedPriorFindingIds
        }
        : null;
}

export function parseFindings(value: unknown, violations: string[]): ReviewFindingsBySeverity | null {
    if (!isRecord(value)) {
        violations.push('findings must be an object.');
        return null;
    }
    pushUnknownKeyViolations('findings', value, FINDINGS_KEYS, violations);
    const result: ReviewFindingsBySeverity = { critical: [], high: [], medium: [], low: [] };
    const ids: string[] = [];
    for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
        if (!Array.isArray(value[severity])) {
            violations.push(`findings.${severity} must be an array.`);
            continue;
        }
        (value[severity] as unknown[]).forEach((entry, index) => {
            const subject = `findings.${severity}[${index}]`;
            if (!isRecord(entry)) {
                violations.push(`${subject} must be an object.`);
                return;
            }
            pushUnknownKeyViolations(subject, entry, FINDING_KEYS, violations);
            const minimum = entry.minimum_fix_profile;
            if (minimum !== undefined && minimum !== 'free' && minimum !== 'fast' && minimum !== 'balanced') {
                violations.push(`${subject}.minimum_fix_profile must be free, fast or balanced.`);
            }
            const id = normalizeString(entry.id);
            const title = normalizeString(entry.title);
            const description = normalizeString(entry.description);
            const evidence = parseEvidenceArray(entry.evidence, subject, violations);
            const coverageObligationIds = parseStringArray(
                entry.coverage_obligation_ids,
                `${subject}.coverage_obligation_ids`,
                violations
            );
            if (!id || !REVIEW_FINDINGS_ID_PATTERN.test(id)) {
                violations.push(`${subject}.id must match F-###.`);
            }
            if (!title) {
                violations.push(`${subject}.title is required.`);
            }
            if (!description) {
                violations.push(`${subject}.description is required.`);
            }
            if (coverageObligationIds.length === 0) {
                violations.push(`${subject}.coverage_obligation_ids must contain at least one obligation id.`);
            }
            if (id && REVIEW_FINDINGS_ID_PATTERN.test(id)) {
                ids.push(id);
            }
            if (id && title && description && evidence.length > 0 && coverageObligationIds.length > 0) {
                result[severity].push({ id, title, description, evidence, coverage_obligation_ids: coverageObligationIds,
                    ...(minimum === 'free' || minimum === 'fast' || minimum === 'balanced'
                        ? { minimum_fix_profile: minimum } : {}) });
            }
        });
    }
    pushDuplicateViolations('finding', ids, violations);
    return result;
}

export function parseResidualRisks(value: unknown, violations: string[]): ReviewResidualRisk[] {
    if (!Array.isArray(value)) {
        violations.push('residual_risks must be an array.');
        return [];
    }
    const risks: ReviewResidualRisk[] = [];
    const ids: string[] = [];
    value.forEach((entry, index) => {
        const subject = `residual_risks[${index}]`;
        if (!isRecord(entry)) {
            violations.push(`${subject} must be an object.`);
            return;
        }
        pushUnknownKeyViolations(subject, entry, RESIDUAL_RISK_KEYS, violations);
        const id = normalizeString(entry.id);
        const description = normalizeString(entry.description);
        const evidence = parseEvidenceArray(entry.evidence, subject, violations);
        if (!id || !REVIEW_RESIDUAL_RISK_ID_PATTERN.test(id)) {
            violations.push(`${subject}.id must match R-###.`);
        }
        if (!description) {
            violations.push(`${subject}.description is required.`);
        }
        if (id && REVIEW_RESIDUAL_RISK_ID_PATTERN.test(id)) {
            ids.push(id);
        }
        if (id && description && evidence.length > 0) {
            const minimum = entry.minimum_fix_profile;
            if (minimum === undefined) risks.push({ id, description, evidence });
            else if (minimum === 'free' || minimum === 'fast' || minimum === 'balanced') {
                risks.push({ id, description, evidence, minimum_fix_profile: minimum });
            } else violations.push(subject + '.minimum_fix_profile must be free, fast or balanced.');
        }
    });
    pushDuplicateViolations('residual risk', ids, violations);
    return risks;
}
