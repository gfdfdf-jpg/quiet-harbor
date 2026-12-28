import { normalizePath } from '../shared/helpers';
import { parseSplitCheckpointDetectionSource } from '../split-required/split-checkpoint-scope';
import { getNativeCaseResolutionViolations } from './native-case-semantics';
import {
    describeMissingCategory,
    getReviewCoverageContractViolations,
    parseReviewEvidenceLocation,
    type ReviewCoverageContract,
    type ReviewCoverageObligation
} from './review-coverage-contract';
import {
    collectFindingIds,
    FINDING_ID_PATTERN,
    parseCoverageLedgerEntries,
    type ReviewCoverageLedgerEntry
} from './review-coverage-ledger-report';
import {
    formatReviewEvidenceDomainViolation,
    normalizeReviewEvidenceDomainPaths
} from './review-evidence-domain';
import {
    createChangedFileLineCountResolver,
    type ReviewEvidenceLineOptions,
    formatReviewEvidenceLineCountSource
} from './review-evidence-line-count';
import { describeGenericObservation } from './review-generic-observation';

export {
    alignReviewCategoryNames,
    buildReviewCoverageContract,
    getPreparedReviewCoverageContractViolations,
    getReviewCoverageContractViolations,
    parseReviewEvidenceLocation
} from './review-coverage-contract';
export type {
    ReviewCoverageContract,
    ReviewCoverageObligation,
    ReviewCoverageObligationKind,
    TaskAcceptanceCriterion
} from './review-coverage-contract';

export {
    createChangedFileLineCountResolver,
    formatReviewEvidenceLineCountSource
} from './review-evidence-line-count';
export type { ReviewEvidenceLineCount } from './review-evidence-line-count';

export interface ReviewCoverageValidationSummary {
    status: 'PASS' | 'FAIL';
    required: boolean;
    contract_sha256: string | null;
    obligation_count: number;
    completed_obligation_count: number;
    omitted_obligation_ids: string[];
    duplicate_obligation_ids: string[];
    unknown_obligation_ids: string[];
    finding_ids: string[];
    violations: string[];
}

export function resolveReviewCoverageEvidenceSnapshotCommit(
    preflight: Record<string, unknown> | null | undefined
): string | undefined {
    return parseSplitCheckpointDetectionSource(preflight?.detection_source)?.base_commit;
}

export function isEmptyReviewCoverageContract(contract: ReviewCoverageContract | null | undefined): boolean {
    return !!contract
        && contract.required === false
        && contract.obligation_count === 0
        && Array.isArray(contract.obligations)
        && contract.obligations.length === 0
        && getReviewCoverageContractViolations(contract, {
            reviewType: contract.review_type,
            changedFiles: []
        }).length === 0;
}

function coverageSummaryStringArray(value: unknown): string[] | null {
    return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
        ? value as string[]
        : null;
}

export function getReviewCoverageValidationSummaryContractViolations(
    value: unknown,
    contract: ReviewCoverageContract
): string[] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return ['coverage validation summary is missing'];
    }
    const summary = value as Partial<ReviewCoverageValidationSummary>;
    const violations: string[] = [];
    const expectedCompletedObligationCount = contract.required ? contract.obligation_count : 0;
    const omittedObligationIds = coverageSummaryStringArray(summary.omitted_obligation_ids);
    const duplicateObligationIds = coverageSummaryStringArray(summary.duplicate_obligation_ids);
    const unknownObligationIds = coverageSummaryStringArray(summary.unknown_obligation_ids);
    if (summary.status !== 'PASS') violations.push('coverage status is not PASS');
    if (String(summary.contract_sha256 || '').trim().toLowerCase() !== contract.contract_sha256) {
        violations.push('coverage contract hash mismatch');
    }
    if (summary.obligation_count !== contract.obligation_count) {
        violations.push('coverage obligation count mismatch');
    }
    if (summary.completed_obligation_count !== expectedCompletedObligationCount) {
        violations.push('coverage completed obligation count mismatch');
    }
    if (!omittedObligationIds || omittedObligationIds.length > 0) {
        violations.push('coverage contains omitted obligations');
    }
    if (!duplicateObligationIds || duplicateObligationIds.length > 0) {
        violations.push('coverage contains duplicate obligations');
    }
    if (!unknownObligationIds || unknownObligationIds.length > 0) {
        violations.push('coverage contains unknown obligations');
    }
    return violations;
}

interface LedgerEvidenceDomain {
    reviewType: string;
    changedFiles: readonly string[];
    getChangedFileLineCount: ReturnType<typeof createChangedFileLineCountResolver> | null;
}

function compareObligationIds(
    entries: readonly ReviewCoverageLedgerEntry[],
    expectedIds: readonly string[]
): { duplicate: string[]; unknown: string[]; omitted: string[] } {
    const counts = new Map<string, number>();
    for (const entry of entries) {
        counts.set(entry.id, (counts.get(entry.id) || 0) + 1);
    }
    return {
        duplicate: [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id).sort(),
        unknown: [...counts.keys()].filter((id) => !expectedIds.includes(id)).sort(),
        omitted: expectedIds.filter((id) => !counts.has(id)).sort()
    };
}

function validateEntryEvidence(
    entry: ReviewCoverageLedgerEntry,
    obligation: ReviewCoverageObligation,
    { reviewType, changedFiles, getChangedFileLineCount }: LedgerEvidenceDomain,
    violations: string[]
): void {
    if (entry.evidence.length === 0) {
        violations.push(`Coverage obligation '${entry.id}' has no concrete evidence.${describeMissingCategory(entry.id)}`);
    }
    const targetSource = obligation.kind === 'file' ? obligation.target
        : obligation.kind === 'validation' ? obligation.source : undefined;
    const admissiblePaths = normalizeReviewEvidenceDomainPaths([
        ...changedFiles, ...(obligation.kind === 'validation' && targetSource ? [targetSource] : [])
    ]);
    let hasTargetFileEvidence = !targetSource;
    for (const evidence of entry.evidence) {
        const location = parseReviewEvidenceLocation(evidence.location);
        if (!location || !admissiblePaths.includes(location.filePath)) {
            violations.push(formatReviewEvidenceDomainViolation({
                subject: `Coverage obligation '${entry.id}' evidence`,
                location: evidence.location,
                reviewType,
                admissiblePaths
            }));
        } else if (targetSource && location.filePath === normalizePath(targetSource)) {
            hasTargetFileEvidence = true;
        }
        if (location && admissiblePaths.includes(location.filePath) && getChangedFileLineCount) {
            const lineEvidence = getChangedFileLineCount(location.filePath);
            if (lineEvidence == null) {
                violations.push(
                    `Coverage obligation '${entry.id}' evidence file '${location.filePath}' is unreadable in both the current repository and HEAD snapshot.`
                );
            } else if (location.line > lineEvidence.count) {
                violations.push(
                    `Coverage obligation '${entry.id}' evidence location '${evidence.location}' exceeds ` +
                    `${formatReviewEvidenceLineCountSource(lineEvidence.source)} line count ${lineEvidence.count}.`
                );
            }
        }
        const genericReason = describeGenericObservation(evidence.observation);
        if (genericReason) {
            violations.push(
                `Coverage obligation '${entry.id}' contains generic evidence because ${genericReason}: '${evidence.observation}'.`
            );
        }
    }
    if (!hasTargetFileEvidence) {
        violations.push(
            `${obligation.kind === 'file' ? 'File' : 'Validation'} coverage obligation '${entry.id}' must cite its own target '${targetSource}:line'; `
            + 'a different admissible review-domain path cannot satisfy this target obligation.'
        );
    }
}

function validateEntryFindingIds(
    entry: ReviewCoverageLedgerEntry,
    expectedFindingIds: readonly string[],
    violations: string[]
): void {
    const invalidFindingIds = entry.finding_ids.filter((id) => !FINDING_ID_PATTERN.test(id));
    invalidFindingIds.forEach((id) => violations.push(`Coverage obligation '${entry.id}' has invalid finding id '${id}'.`));
    if (entry.result === 'finding' && entry.finding_ids.length === 0) {
        violations.push(`Coverage obligation '${entry.id}' reports finding without finding_ids.`);
    }
    if (entry.result === 'no-finding' && entry.finding_ids.length > 0) {
        violations.push(`Coverage obligation '${entry.id}' reports no-finding but references finding_ids.`);
    }
    for (const expectedFindingId of expectedFindingIds) {
        if (!entry.finding_ids.includes(expectedFindingId)) {
            violations.push(`Coverage obligation '${entry.id}' is missing expected finding id '${expectedFindingId}'.`);
        }
    }
}

export function validateReviewCoverageLedger(
    reviewContent: string,
    contract: ReviewCoverageContract,
    options: ReviewEvidenceLineOptions = {}
): ReviewCoverageValidationSummary {
    if (!contract?.required) {
        return {
            status: 'PASS',
            required: false,
            contract_sha256: contract?.contract_sha256 || null,
            obligation_count: contract?.obligations?.length || 0,
            completed_obligation_count: 0,
            omitted_obligation_ids: [],
            duplicate_obligation_ids: [],
            unknown_obligation_ids: [],
            finding_ids: [],
            violations: []
        };
    }
    const parsed = parseCoverageLedgerEntries(reviewContent);
    const findingEvidence = collectFindingIds(reviewContent);
    const violations = [...parsed.violations, ...findingEvidence.violations];
    violations.push(...getNativeCaseResolutionViolations({
        obligations: contract.obligations.flatMap(item => item.validation_binding ? [item.validation_binding] : []),
        entries: parsed.entries.map(item => ({ obligation_id: item.id, case_resolution: item.case_resolution })),
        repoRoot: options.repoRoot, reviewType: contract.review_type
    }));
    const expectedById = new Map(contract.obligations.map((entry) => [entry.id, entry]));
    const obligationIds = compareObligationIds(parsed.entries, contract.obligations.map((entry) => entry.id));
    obligationIds.duplicate.forEach((id) => violations.push(`Coverage obligation '${id}' is duplicated.`));
    obligationIds.unknown.forEach((id) => violations.push(`Coverage obligation '${id}' is not part of the current contract.`));
    obligationIds.omitted.forEach((id) => violations.push(`Coverage obligation '${id}' is omitted.${describeMissingCategory(id)}`));

    const evidenceDomain: LedgerEvidenceDomain = {
        reviewType: contract.review_type,
        changedFiles: normalizeReviewEvidenceDomainPaths(
            contract.obligations.filter((entry) => entry.kind === 'file').map((entry) => entry.target)
        ),
        getChangedFileLineCount: options.repoRoot ? createChangedFileLineCountResolver(options) : null
    };
    const ledgerFindingIds = new Set<string>();
    for (const entry of parsed.entries) {
        const obligation = expectedById.get(entry.id);
        if (!obligation) {
            continue;
        }
        validateEntryEvidence(entry, obligation, evidenceDomain, violations);
        validateEntryFindingIds(entry, obligation.expected_finding_ids || [], violations);
        entry.finding_ids.forEach((id) => ledgerFindingIds.add(id));
    }
    for (const findingId of findingEvidence.ids) {
        if (!ledgerFindingIds.has(findingId)) {
            violations.push(`Active finding '${findingId}' is not referenced by any coverage obligation.`);
        }
    }
    for (const findingId of ledgerFindingIds) {
        if (!findingEvidence.ids.includes(findingId)) {
            violations.push(`Coverage ledger references unknown active finding '${findingId}'.`);
        }
    }
    return {
        status: violations.length === 0 ? 'PASS' : 'FAIL',
        required: true,
        contract_sha256: contract.contract_sha256,
        obligation_count: contract.obligations.length,
        completed_obligation_count: contract.obligations.length - obligationIds.omitted.length,
        omitted_obligation_ids: obligationIds.omitted,
        duplicate_obligation_ids: obligationIds.duplicate,
        unknown_obligation_ids: obligationIds.unknown,
        finding_ids: findingEvidence.ids,
        violations
    };
}
