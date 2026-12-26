import { isPlainRecord } from '../../core/records';
import { hasExactKeys, normalizeCanonicalIds, normalizeCanonicalPaths, type ReviewRemediationReviewContract,
    type ReviewRemediationReviewMode } from './review-remediation-review-contract-model';

export interface ReviewerRemediationCoverageDeclaration {
    mode: ReviewRemediationReviewMode;
    contract_sha256: string;
    covered_delta_targets: string[];
    inspected_prior_finding_ids: string[];
}

export function buildReviewerRemediationCoverageDeclaration(
    contract: ReviewRemediationReviewContract
): ReviewerRemediationCoverageDeclaration {
    return {
        mode: contract.mode,
        contract_sha256: contract.contract_sha256,
        covered_delta_targets: contract.delta?.required_delta_targets ?? [],
        inspected_prior_finding_ids: contract.finding_reconciliation.resolvable_finding_ids
    };
}

/** The prior finding ids a DELTA report keeps for open findings, and the ids a new finding must not take. */
export function formatDeltaFindingIdExpectation(contract: ReviewRemediationReviewContract): string {
    const reconciliation = contract.finding_reconciliation;
    return `keep the prior id for each inspected prior finding that remains open (${reconciliation.resolvable_finding_ids.join(', ') || 'none'}) `
        + `and give each new finding an id that no prior finding uses (prior ids: ${reconciliation.baseline_finding_ids.join(', ') || 'none'}).`;
}

export function getReviewerRemediationCoverageViolations(
    declaration: unknown,
    contract: ReviewRemediationReviewContract,
    reportedFindingIds: readonly string[] = []
): string[] {
    if (!isPlainRecord(declaration)) {
        return ['review_execution evidence declaration is required.'];
    }
    const violations: string[] = [];
    const expected = buildReviewerRemediationCoverageDeclaration(contract);
    if (!hasExactKeys(declaration, Object.keys(expected))) {
        violations.push(
            'review_execution evidence declaration must contain exactly the canonical fields.'
        );
    }
    if (declaration.mode !== expected.mode) {
        violations.push(`review_execution evidence mode must be '${expected.mode}'.`);
    }
    if (declaration.contract_sha256 !== expected.contract_sha256) {
        violations.push('review_execution evidence contract_sha256 does not match the launch contract.');
    }
    const rawCoveredTargets = Array.isArray(declaration.covered_delta_targets)
        && declaration.covered_delta_targets.every((entry) => typeof entry === 'string')
        ? declaration.covered_delta_targets
        : null;
    const coveredTargets = normalizeCanonicalPaths(rawCoveredTargets ?? []);
    if (!rawCoveredTargets || JSON.stringify(rawCoveredTargets) !== JSON.stringify(coveredTargets)) {
        violations.push(
            'review_execution evidence covered_delta_targets must be a present, canonical, duplicate-free string array.'
        );
    }
    if (JSON.stringify(coveredTargets) !== JSON.stringify(expected.covered_delta_targets)) {
        violations.push('review_execution evidence must exhaust every assigned delta target exactly once.');
    }
    const rawInspectedFindingIds = Array.isArray(declaration.inspected_prior_finding_ids)
        && declaration.inspected_prior_finding_ids.every((entry) => typeof entry === 'string')
        ? declaration.inspected_prior_finding_ids
        : null;
    const inspectedFindingIds = normalizeCanonicalIds(rawInspectedFindingIds ?? []);
    if (
        !rawInspectedFindingIds
        || JSON.stringify(rawInspectedFindingIds) !== JSON.stringify(inspectedFindingIds)
    ) {
        violations.push(
            'review_execution evidence inspected_prior_finding_ids must be a present, canonical, duplicate-free string array.'
        );
    }
    if (JSON.stringify(inspectedFindingIds) !== JSON.stringify(expected.inspected_prior_finding_ids)) {
        violations.push(
            'review_execution evidence may inspect only, and must exhaust, prior findings covered by the current delta. '
            + `Expected inspected_prior_finding_ids: [${expected.inspected_prior_finding_ids.join(', ')}].`
        );
    }
    // A protected prior finding stays open outside this delta. Reporting another finding under its id would
    // rebind that id, so the report is refused before any verdict is derived from it.
    if (contract.mode === 'DELTA') {
        const protectedIds = new Set(contract.finding_reconciliation.protected_open_finding_ids);
        for (const findingId of reportedFindingIds.filter((entry) => protectedIds.has(entry))) {
            violations.push(
                `Finding id '${findingId}' belongs to a protected prior finding outside this DELTA; `
                + formatDeltaFindingIdExpectation(contract)
            );
        }
    }
    return violations;
}
