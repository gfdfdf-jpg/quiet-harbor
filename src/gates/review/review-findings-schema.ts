import {
    getReviewRemediationReviewContractViolations,
    getReviewerRemediationCoverageViolations,
    type ReviewRemediationReviewContract,
    type ReviewerRemediationCoverageDeclaration
} from '../review-remediation/review-remediation-review-contract';
import { getNativeCaseResolutionViolations } from './native-case-semantics';
import { isEmptyReviewCoverageContract, type ReviewCoverageContract } from './review-coverage-ledger';
import { validateConcreteReviewEvidenceLocations } from './review-findings-evidence-locations';
import { isRecord, normalizeSha256, normalizeString, parseStringArray, pushUnknownKeyViolations } from './review-findings-parsing';
import { getAllFindings, REVIEW_FINDINGS_SCHEMA_VERSION, reviewFindingsReportJsonSchema, type ReviewFindingsBySeverity,
    type ReviewFindingsCoverageLedger, type ReviewFindingsReport } from './review-findings-report-contract';
import { parseCoverageLedger, parseFindings, parseResidualRisks, parseReviewExecutionDeclaration } from './review-findings-report-sections';
import { parseValidationNotes } from './review-findings-validation-notes';
import { validateMissingFocusedValidationPostAttemptEvidence } from './review-missing-focused-validation';

export {
    REVIEW_FINDINGS_ID_PATTERN,
    REVIEW_FINDINGS_SCHEMA_VERSION,
    REVIEW_RESIDUAL_RISK_ID_PATTERN,
    REVIEW_VALIDATION_NOTE_ID_PATTERN,
    reviewFindingsReportJsonSchema,
    type ReviewFinding,
    type ReviewFindingsBySeverity,
    type ReviewFindingsCoverageLedger,
    type ReviewFindingsCoverageLedgerEntry,
    type ReviewFindingsEvidence,
    type ReviewFindingsReport,
    type ReviewFindingsSeverity,
    type ReviewFindingsValidationNote,
    type ReviewFocusedCommandOutcome,
    type ReviewResidualRisk
} from './review-findings-report-contract';
export { inspectReviewerFocusedValidationCommand } from './review-focused-command-inspection';

const REVIEW_FINDINGS_FORBIDDEN_DECISION_KEYS = new Set([
    'action',
    'decision',
    'fail',
    'failed',
    'fix_now',
    'ignore',
    'outcome',
    'pass',
    'passed',
    'policy',
    'remediation',
    'result',
    'status',
    'verdict'
]);

export interface ReviewFindingsValidationOptions {
    expectedTaskId: string;
    expectedReviewType: string;
    expectedCoverageObligationIds?: readonly string[];
    expectedCoverageContract?: ReviewCoverageContract;
    expectedChangedFilePaths?: readonly string[];
    expectedReviewContextSha256?: string;
    expectedTreeStateSha256?: string;
    repoRoot?: string;
    evidenceSnapshotCommit?: string;
    reviewedText?: ReadonlyMap<string, string>;
    expectedReviewExecutionContract?: ReviewRemediationReviewContract;
    /** Diagnostic parsing only; never use this mode to authorize a review receipt or completion. */
    allowStructuralOnlyReviewExecution?: boolean;
}

export interface ReviewFindingsValidationResult {
    valid: boolean;
    report: (ReviewFindingsReport & { review_execution: ReviewerRemediationCoverageDeclaration }) | null;
    review_execution_authentication: 'authenticated' | 'structural_only';
    violations: string[];
}

type NativeCaseBindings = Parameters<typeof getNativeCaseResolutionViolations>[0]['obligations'];

const REPORT_KEYS = new Set(Object.keys(reviewFindingsReportJsonSchema.properties));

function collectForbiddenDecisionKeys(value: unknown, path: string, violations: string[],
    nativeOutcomePaths: ReadonlySet<string>): void {
    if (Array.isArray(value)) {
        value.forEach((entry, index) => collectForbiddenDecisionKeys(entry, `${path}[${index}]`, violations, nativeOutcomePaths));
        return;
    }
    if (!isRecord(value)) {
        return;
    }
    for (const [key, nestedValue] of Object.entries(value)) {
        if (REVIEW_FINDINGS_FORBIDDEN_DECISION_KEYS.has(key.toLowerCase())
            && !(key === 'outcome' && nativeOutcomePaths.has(`${path}.${key}`))) {
            violations.push(`${path}.${key} is a reviewer-owned verdict/remediation decision field and is forbidden.`);
        }
        collectForbiddenDecisionKeys(nestedValue, `${path}.${key}`, violations, nativeOutcomePaths);
    }
}

function nativeCaseOutcomePaths(value: unknown, nativeIds: ReadonlySet<string>): ReadonlySet<string> {
    const entries = isRecord(value) && isRecord(value.coverage_ledger) && Array.isArray(value.coverage_ledger.entries)
        ? value.coverage_ledger.entries : [];
    return new Set(entries.flatMap((entry, index) => isRecord(entry) && typeof entry.obligation_id === 'string'
        && nativeIds.has(entry.obligation_id)
        ? [`$.coverage_ledger.entries[${index}].case_resolution.outcome`] : []));
}

function validateCrossReferences(
    report: Pick<ReviewFindingsReport, 'coverage_ledger' | 'findings'>,
    expectedCoverageObligationIds: readonly string[] | undefined,
    violations: string[],
    emptyReviewScope = false
): void {
    const coverageIds = report.coverage_ledger.entries.map((entry) => entry.obligation_id);
    if (expectedCoverageObligationIds) {
        const expected = [...new Set(expectedCoverageObligationIds)].sort();
        const actual = [...new Set(coverageIds)].sort();
        expected
            .filter((id) => !actual.includes(id))
            .forEach((id) => violations.push(`Expected coverage obligation '${id}' is missing from coverage_ledger.entries.`));
        actual
            .filter((id) => !expected.includes(id))
            .forEach((id) => violations.push(`Coverage obligation '${id}' is not part of the expected coverage contract.`));
    }

    const findings = getAllFindings(report.findings);
    const findingIds = findings.map((finding) => finding.id);
    const findingIdsReferencedByCoverage = new Set(report.coverage_ledger.entries.flatMap((entry) => entry.finding_ids));
    const coverageIdsSet = new Set(coverageIds);
    const coverageEntriesById = new Map(report.coverage_ledger.entries.map((entry) => [entry.obligation_id, entry]));
    const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
    if (findings.length === 0 && !expectedCoverageObligationIds) {
        violations.push('Empty findings require expected coverage obligation ids to prove complete coverage.');
    }
    for (const finding of findings) {
        for (const obligationId of finding.coverage_obligation_ids) {
            const coverageEntry = coverageEntriesById.get(obligationId);
            if (!coverageIdsSet.has(obligationId) || !coverageEntry) {
                violations.push(`Finding '${finding.id}' references unknown coverage obligation '${obligationId}'.`);
                continue;
            }
            if (!coverageEntry.finding_ids.includes(finding.id)) {
                violations.push(`Finding '${finding.id}' references coverage obligation '${obligationId}' but that coverage ledger entry does not reference the finding.`);
            }
        }
        if (!findingIdsReferencedByCoverage.has(finding.id)) {
            violations.push(`Finding '${finding.id}' is not referenced by any coverage ledger entry.`);
        }
    }
    for (const findingId of findingIdsReferencedByCoverage) {
        if (!findingIds.includes(findingId)) {
            violations.push(`Coverage ledger references unknown finding '${findingId}'.`);
        }
    }
    for (const entry of report.coverage_ledger.entries) {
        for (const findingId of entry.finding_ids) {
            const finding = findingsById.get(findingId);
            if (finding && !finding.coverage_obligation_ids.includes(entry.obligation_id)) {
                violations.push(`Coverage ledger entry '${entry.obligation_id}' references finding '${findingId}' but that finding does not reference the coverage obligation.`);
            }
        }
    }
    if (findings.length === 0 && report.coverage_ledger.entries.length === 0 && !emptyReviewScope) {
        violations.push('Empty findings are valid only with complete coverage ledger evidence.');
    }
}

function hasAuthenticatedEmptyReviewScope(options: ReviewFindingsValidationOptions): boolean {
    const execution = options.expectedReviewExecutionContract;
    return options.allowStructuralOnlyReviewExecution !== true
        && !!normalizeSha256(options.expectedReviewContextSha256)
        && !!normalizeSha256(options.expectedTreeStateSha256)
        && isEmptyReviewCoverageContract(options.expectedCoverageContract)
        && options.expectedCoverageContract?.review_type === options.expectedReviewType.trim().toLowerCase()
        && options.expectedCoverageObligationIds?.length === 0
        && options.expectedChangedFilePaths?.length === 0
        && (execution?.source === 'initial_full' || execution?.source === 'remediation_full')
        && execution.mode === 'FULL'
        && Array.isArray(execution.full_review_scope)
        && execution.full_review_scope.length === 0;
}

interface ReportBindings {
    taskId: string | null;
    reviewType: string | null;
    reviewContextSha256: string | null;
    treeStateSha256: string | null;
}

function readReportBindings(value: Record<string, unknown>, options: ReviewFindingsValidationOptions, violations: string[]): ReportBindings {
    const taskId = normalizeString(value.task_id);
    const reviewType = normalizeString(value.review_type)?.toLowerCase() || null;
    const reviewContextSha256 = normalizeSha256(value.review_context_sha256);
    const treeStateSha256 = normalizeSha256(value.tree_state_sha256);
    if (!taskId) {
        violations.push('task_id is required.');
    } else if (taskId !== options.expectedTaskId) {
        violations.push(`task_id '${taskId}' does not match expected task '${options.expectedTaskId}'.`);
    }
    const expectedReviewType = options.expectedReviewType.trim().toLowerCase();
    if (!reviewType) {
        violations.push('review_type is required.');
    } else if (reviewType !== expectedReviewType) {
        violations.push(`review_type '${reviewType}' does not match expected review '${expectedReviewType}'.`);
    }
    if (!reviewContextSha256) {
        violations.push('review_context_sha256 must be a SHA-256 hex string.');
    } else if (
        options.expectedReviewContextSha256
        && reviewContextSha256 !== options.expectedReviewContextSha256
    ) {
        violations.push('review_context_sha256 does not match the current review context.');
    }
    if (!treeStateSha256) {
        violations.push('tree_state_sha256 must be a SHA-256 hex string.');
    } else if (options.expectedTreeStateSha256 && treeStateSha256 !== options.expectedTreeStateSha256) {
        violations.push('tree_state_sha256 does not match the current review tree state.');
    }
    return { taskId, reviewType, reviewContextSha256, treeStateSha256 };
}

function validateCoverageLedgerContract(coverageLedger: ReviewFindingsCoverageLedger, options: ReviewFindingsValidationOptions,
    nativeBindings: NativeCaseBindings, nativeIds: ReadonlySet<string>, violations: string[]): void {
    if (options.expectedCoverageContract
        && coverageLedger.coverage_contract_sha256 !== options.expectedCoverageContract.contract_sha256) {
        violations.push('coverage_ledger.coverage_contract_sha256 does not match the authenticated coverage contract.');
    }
    for (const entry of coverageLedger.entries) if (entry.case_resolution !== undefined && !nativeIds.has(entry.obligation_id))
        violations.push(`${entry.obligation_id}: case resolution lacks an authenticated native case obligation.`);
    violations.push(...getNativeCaseResolutionViolations({ obligations: nativeBindings,
        entries: coverageLedger.entries, repoRoot: options.repoRoot }));
}

function validateReviewExecution(reviewExecution: ReviewerRemediationCoverageDeclaration | null, findings: ReviewFindingsBySeverity | null,
    options: ReviewFindingsValidationOptions, violations: string[]): void {
    const expectedReviewExecutionContract = options.expectedReviewExecutionContract;
    if (!expectedReviewExecutionContract) {
        if (!options.allowStructuralOnlyReviewExecution) {
            violations.push(
                'expectedReviewExecutionContract is required to authenticate review_execution evidence.'
            );
        }
        return;
    }
    if (expectedReviewExecutionContract.source === 'initial_full') {
        violations.push(...getReviewRemediationReviewContractViolations(
            expectedReviewExecutionContract,
            {
                taskId: options.expectedTaskId,
                reviewType: options.expectedReviewType.trim().toLowerCase(),
                preflightSha256: expectedReviewExecutionContract.preflight_sha256,
                mode: expectedReviewExecutionContract.mode,
                fullReviewScope: expectedReviewExecutionContract.full_review_scope,
                persistedDecisionSha256: null,
                authoritativeDecisionSha256: null,
                authoritativeClassificationSha256: null,
                authoritativeDecision: null,
                authoritativeClassification: null
            }
        ));
    }
    violations.push(...getReviewerRemediationCoverageViolations(
        reviewExecution,
        expectedReviewExecutionContract,
        // F-000 is the reserved evidence marker, not a numbered finding that a prior id can bind.
        findings ? Object.values(findings).flat().map((finding) => finding.id).filter((id) => id !== 'F-000') : []
    ));
}

const relatedSource = new RegExp(
    reviewFindingsReportJsonSchema.properties.resolved_related_findings.items.properties.source.pattern, 'u'
);

function parseRelatedFindings(value: unknown, violations: string[]): ReviewFindingsReport['resolved_related_findings'] {
    if (value === undefined) return undefined;
    if (Array.isArray(value) && value.every(entry => isRecord(entry) && Object.keys(entry).length === 2
        && typeof entry.source === 'string' && relatedSource.test(entry.source)
        && typeof entry.location === 'string' && entry.location.trim())) return value;
    violations.push('resolved_related_findings must contain source keys from the review context and coverage locations.');
    return undefined;
}

export function validateReviewFindingsReport(
    value: unknown,
    options: ReviewFindingsValidationOptions
): ReviewFindingsValidationResult {
    const violations: string[] = [];
    const nativeBindings = options.expectedCoverageContract?.obligations.flatMap(item =>
        item.validation_binding?.case_execution ? [item.validation_binding] : []) ?? [];
    const nativeIds = new Set(nativeBindings.map(binding => `VALIDATION-${binding.id.toUpperCase()}`));
    collectForbiddenDecisionKeys(value, '$', violations, nativeCaseOutcomePaths(value, nativeIds));
    if (!isRecord(value)) {
        return {
            valid: false,
            report: null,
            review_execution_authentication: options.expectedReviewExecutionContract
                ? 'authenticated'
                : 'structural_only',
            violations: ['review findings report must be a JSON object.', ...violations]
        };
    }
    pushUnknownKeyViolations('report', value, REPORT_KEYS, violations);
    if (value.schema_version !== REVIEW_FINDINGS_SCHEMA_VERSION) {
        violations.push(`schema_version must be ${REVIEW_FINDINGS_SCHEMA_VERSION}.`);
    }
    const { taskId, reviewType, reviewContextSha256, treeStateSha256 } = readReportBindings(value, options, violations);
    const emptyReviewScope = hasAuthenticatedEmptyReviewScope(options);
    const findings = parseFindings(value.findings, violations);
    const validationNotes = parseValidationNotes(
        value.validation_notes,
        violations,
        options.repoRoot,
        options.expectedTaskId,
        emptyReviewScope
    );
    const coverageLedger = parseCoverageLedger(value.coverage_ledger, violations);
    if (coverageLedger) {
        validateCoverageLedgerContract(coverageLedger, options, nativeBindings, nativeIds, violations);
    }
    const reviewExecution = parseReviewExecutionDeclaration(value.review_execution, violations);
    validateReviewExecution(reviewExecution, findings, options, violations);
    const residualRisks = parseResidualRisks(value.residual_risks, violations);
    const reviewerNotes = parseStringArray(value.reviewer_notes, 'reviewer_notes', violations);
    const related = parseRelatedFindings(value.resolved_related_findings, violations);
    validateMissingFocusedValidationPostAttemptEvidence(
        validationNotes,
        findings,
        residualRisks,
        violations,
        options.repoRoot,
        options.expectedTaskId
    );
    validateConcreteReviewEvidenceLocations(
        { validationNotes, coverageLedger, findings, residualRisks },
        options.expectedChangedFilePaths,
        options.expectedReviewType.trim().toLowerCase(),
        {
            repoRoot: options.repoRoot,
            reviewedText: options.reviewedText,
            evidenceSnapshotCommit: options.evidenceSnapshotCommit,
            coverageContract: options.expectedCoverageContract
        },
        violations
    );
    if (coverageLedger && findings) {
        validateCrossReferences({
            coverage_ledger: coverageLedger,
            findings
        }, options.expectedCoverageObligationIds, violations, emptyReviewScope);
    }

    const report = taskId && reviewType && reviewContextSha256 && treeStateSha256
        && coverageLedger && reviewExecution && findings
        ? {
            schema_version: REVIEW_FINDINGS_SCHEMA_VERSION,
            task_id: taskId,
            review_type: reviewType,
            review_context_sha256: reviewContextSha256,
            tree_state_sha256: treeStateSha256,
            validation_notes: validationNotes,
            coverage_ledger: coverageLedger,
            review_execution: reviewExecution,
            findings,
            residual_risks: residualRisks,
            reviewer_notes: reviewerNotes,
            ...(related ? { resolved_related_findings: related } : {})
        }
        : null;

    return {
        valid: violations.length === 0,
        report: violations.length === 0 ? report : null,
        review_execution_authentication: options.expectedReviewExecutionContract
            ? 'authenticated'
            : 'structural_only',
        violations
    };
}
