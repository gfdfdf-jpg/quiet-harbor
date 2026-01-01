import * as path from 'node:path';
import { countNextStepWork } from '../../core/next-step-measurement';
import { navigationHasCoverageBinding, navigationQueryForEvents } from '../../gate-runtime/timeline/task-navigation-query';
import { readReviewArtifactState } from '../next-step/next-step-review-artifact-readers';
import { resolveLockedReviewFindingPolicyFromPreflight,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence } from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import {
    reviewFindingsValidationArtifactHasActiveFindings,
    validateReviewFindingsValidationArtifactForReceipt
} from '../review/review-findings-validation-artifact';
import {
    alignReviewCategoryNames,
    buildReviewCoverageContract,
    getPreparedReviewCoverageContractViolations,
    getReviewCoverageValidationSummaryContractViolations
} from '../review/review-coverage-ledger';
import { getReviewReceiptExecutionEvidenceContractViolations } from '../review/review-evidence-contract';
import {
    buildAuthoritativeReviewCoverageContract,
    buildDeclaredReviewCoverageContract,
    resolveAuthoritativeReviewValidationObligations
} from '../review-context/review-context-coverage';
import { buildReviewContextPreflightDiffExpectations } from '../review-context/review-context-contract';
import { resolvePersistedRemediationReviewExecutionAuthority } from '../review-remediation/review-remediation-execution-authority';
import {
    getReviewRemediationReviewContractViolations,
    type ReviewRemediationReviewContract,
    type ReviewRemediationReviewContractValidationAuthority
} from '../review-remediation/review-remediation-review-contract';
import { auditDeltaCoverage } from './delta-review-coverage';
import { isPlainRecord, safeReadJson, safeReviewArtifactFileSha256 } from './task-audit-summary-review-common';

type DispositionValidation = ReturnType<typeof validateReviewFindingsDispositionEvidence>;
type ValidationObligations = Parameters<typeof buildReviewCoverageContract>[0]['validationObligations'];

export interface ReviewCoverageAuditEntry {
    review_type: string;
    review_execution_mode: 'FULL' | 'DELTA' | null;
    review_execution_source: string | null;
    status: 'COMPLETE' | 'INCOMPLETE' | 'LEGACY_NOT_REQUIRED';
    contract_sha256: string | null;
    obligation_count: number;
    completed_obligation_count: number;
    omitted_obligation_ids: string[];
    duplicate_obligation_ids: string[];
    unknown_obligation_ids: string[];
    finding_ids: string[];
    violations: string[];
    receipt_path: string;
}

/** The task-level evidence every review lane is checked against. */
export interface CoverageAuditScope {
    repoRoot: string;
    reviewsRoot: string;
    taskId: string;
    completionPassed?: boolean;
    orderedEvents?: readonly Record<string, unknown>[];
    preflightPath: string;
    preflight: Record<string, unknown> | null;
    preflightSha256: string | null;
    preflightResolutionError: unknown;
    /** Explicit audit readers can run outside a filesystem observation and must reacquire scope. */
    reuseObservedCoverage: boolean;
    inspection: 'active' | 'retained_completed';
    taskQueueRows: { taskId: string; notes: string | null }[] | undefined;
    hasNativePublication: (reviewType: string) => boolean;
}

interface CoverageLane {
    reviewType: string;
    contextPath: string;
    receiptPath: string;
    context: Record<string, unknown> | null;
    receipt: Record<string, unknown> | null;
    schemaVersion: number;
    execution: { mode: 'FULL' | 'DELTA' | null; source: string | null };
}

function eventDetails(event: Record<string, unknown>): Record<string, unknown> {
    return event.details && typeof event.details === 'object' && !Array.isArray(event.details)
        ? event.details as Record<string, unknown>
        : event;
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
}

function stringValue(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function nestedStringValue(value: unknown, key: string): string | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? stringValue((value as Record<string, unknown>)[key])
        : null;
}

function resolveReviewExecutionTelemetry(
    context: Record<string, unknown> | null,
    receipt: Record<string, unknown> | null
): CoverageLane['execution'] {
    const reviewExecution = context?.review_execution
        && typeof context.review_execution === 'object'
        && !Array.isArray(context.review_execution)
        ? context.review_execution as Record<string, unknown>
        : null;
    const contextMode = String(reviewExecution?.mode || '').trim().toUpperCase();
    const receiptMode = String(receipt?.review_execution_mode || '').trim().toUpperCase();
    const modeValue = contextMode === 'FULL' || contextMode === 'DELTA' ? contextMode : receiptMode;
    return {
        mode: modeValue === 'FULL' || modeValue === 'DELTA' ? modeValue : null,
        source: stringValue(reviewExecution?.source)
    };
}

export function resolveAuditedReviewCoverageScope(options: {
    fullChangedFiles: readonly string[];
    reviewExecution: ReviewRemediationReviewContract | null;
    executionAuthorityValid: boolean;
}): string[] {
    if (options.executionAuthorityValid && options.reviewExecution?.mode === 'DELTA') {
        return [...(options.reviewExecution.delta?.required_delta_targets ?? [])];
    }
    return [...options.fullChangedFiles];
}

function readCoverageLane(scope: CoverageAuditScope, reviewType: string): CoverageLane {
    const contextPath = path.join(scope.reviewsRoot, `${scope.taskId}-${reviewType}-review-context.json`);
    const receiptPath = path.join(scope.reviewsRoot, `${scope.taskId}-${reviewType}-receipt.json`);
    const context = safeReadJson(contextPath);
    const receipt = safeReadJson(receiptPath);
    return { reviewType, contextPath, receiptPath, context, receipt, schemaVersion: Number(context?.schema_version),
        execution: resolveReviewExecutionTelemetry(context, receipt) };
}

function isLegacyContext(lane: CoverageLane): boolean {
    return Number.isInteger(lane.schemaVersion) && lane.schemaVersion > 0 && lane.schemaVersion < 3;
}

/** A context older than coverage contracts is exempt only when its receipt and a recorded event both bind it. */
function isAuthenticatedLegacyLane(scope: CoverageAuditScope, lane: CoverageLane): boolean {
    const { reviewType, receipt } = lane;
    const { preflight, preflightSha256 } = scope;
    const contextSha256 = safeReviewArtifactFileSha256(lane.contextPath);
    const receiptContextSha256 = String(receipt?.review_context_sha256 || '').trim().toLowerCase();
    const receiptPreflightSha256 = String(receipt?.preflight_sha256 || '').trim().toLowerCase();
    const query = scope.orderedEvents ? navigationQueryForEvents(scope.orderedEvents) : null;
    const recordedEventMatches = query?.ordered
        ? navigationHasCoverageBinding(query, reviewType, contextSha256 || '', preflightSha256 || '')
        : (scope.orderedEvents || []).some((event) => {
            countNextStepWork('visit:task-audit-summary-review-coverage:event:148');
            if (String(event.event_type || '').trim() !== 'REVIEW_RECORDED') {
                return false;
            }
            const details = eventDetails(event);
            return String(details.review_type || '').trim().toLowerCase() === reviewType
                && String(details.review_context_sha256 || '').trim().toLowerCase() === contextSha256
                && String(details.preflight_sha256 || '').trim().toLowerCase() === preflightSha256;
        });
    return !!(preflight?.review_coverage_contract_required !== true
        && contextSha256 && preflightSha256
        && receiptContextSha256 === contextSha256
        && receiptPreflightSha256 === preflightSha256
        && recordedEventMatches);
}

function resolveLaneCoverage(scope: CoverageAuditScope, reviewType: string): {
    coverage: ReturnType<typeof buildAuthoritativeReviewCoverageContract> | null;
    validationObligations: ValidationObligations;
    violations: string[];
} {
    const { repoRoot, preflight, preflightPath, preflightResolutionError, inspection } = scope;
    const violations: string[] = [];
    let validationObligations: ValidationObligations;
    if (!preflight) return { coverage: null, validationObligations, violations };
    let coverage = buildAuthoritativeReviewCoverageContract({ reviewType, preflight, repoRoot });
    try {
        const options: Parameters<typeof resolveAuthoritativeReviewValidationObligations>[0] = { reviewType, preflight, repoRoot, preflightPath, inspection };
        if (scope.reuseObservedCoverage) {
            const declared = resolveAuthoritativeReviewValidationObligations(options);
            if (declared !== undefined) {
                // Retain native contract construction inside the refusal boundary for malformed obligations.
                const declaredContract = buildReviewCoverageContract({ reviewType,
                    changedFiles: coverage.changedFiles, categoryIds: coverage.categoryIds,
                    acceptanceCriteria: coverage.acceptanceCriteria, validationObligations: declared });
                if (preflightResolutionError) throw preflightResolutionError;
                coverage = { ...coverage, contract: declaredContract };
            }
            validationObligations = declared;
        } else {
            const declared = buildDeclaredReviewCoverageContract(options);
            if (declared.validationObligations && preflightResolutionError) throw preflightResolutionError;
            coverage = declared;
            validationObligations = declared.validationObligations;
        }
    } catch (error) {
        violations.push(`Declared review coverage rejected: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { coverage, validationObligations, violations };
}

/** Accepts the recorded review execution only under the authority that was allowed to order it. */
function authenticateReviewExecution(scope: CoverageAuditScope, lane: CoverageLane, fullChangedFiles: string[]): {
    execution: ReviewRemediationReviewContract | null; violations: string[];
} {
    const { context, reviewType } = lane;
    const { taskId, preflight, preflightPath, preflightSha256 } = scope;
    if (!context || !preflight || !preflightSha256 || !(lane.schemaVersion >= 4)) return { execution: null, violations: [] };
    if (!isPlainRecord(context.review_execution)) {
        return { execution: null, violations: ['review context is missing the required schema-4 review_execution contract'] };
    }
    const reviewExecution = context.review_execution as unknown as ReviewRemediationReviewContract;
    const fullReviewScope = reviewExecution.source === 'initial_full'
        ? fullChangedFiles
        : buildReviewContextPreflightDiffExpectations(preflight, reviewType).expectedChangedFiles;
    const authority: ReviewRemediationReviewContractValidationAuthority | null = reviewExecution.source === 'initial_full'
        ? {
            taskId,
            reviewType,
            preflightSha256,
            mode: reviewExecution.mode,
            fullReviewScope,
            persistedDecisionSha256: null,
            authoritativeDecisionSha256: null,
            authoritativeClassificationSha256: null,
            authoritativeDecision: null,
            authoritativeClassification: null
        }
        : resolvePersistedRemediationReviewExecutionAuthority({
            reviewsRoot: scope.reviewsRoot,
            taskId,
            reviewType,
            preflightSha256,
            preflightPath,
            fullReviewScope,
            reviewExecution,
            reviewContextPath: lane.contextPath,
            receiptPath: lane.receiptPath
        });
    if (!authority) {
        return { execution: null, violations: ['review context remediation review_execution authority is unavailable'] };
    }
    const executionViolations = getReviewRemediationReviewContractViolations(reviewExecution, authority);
    return {
        execution: executionViolations.length === 0 ? reviewExecution : null,
        violations: executionViolations.map((violation) => `review context execution authority: ${violation}`)
    };
}

/** Checks the findings of a schema-4 review and whether completed follow-up work was published for them. */
function auditLaneFindings(scope: CoverageAuditScope, lane: CoverageLane, contextContractSha256: string | null): {
    violations: string[]; disposition: DispositionValidation | null; pendingPublication: boolean;
} {
    const { context, receipt, reviewType, receiptPath, contextPath } = lane;
    const { repoRoot, reviewsRoot, taskId, preflight, preflightPath, preflightSha256, taskQueueRows } = scope;
    const violations: string[] = [];
    if (!context || !receipt || !(lane.schemaVersion >= 4)) return { violations, disposition: null, pendingPublication: false };
    const reviewArtifactPath = path.join(reviewsRoot, `${taskId}-${reviewType}.md`);
    const reused = receipt.reused_existing_review === true;
    const treeState = isPlainRecord(context.tree_state) ? context.tree_state : null;
    const validation = validateReviewFindingsValidationArtifactForReceipt({
        receipt,
        reviewArtifactPath,
        expectedTaskId: taskId,
        expectedReviewType: reviewType,
        expectedReviewOutputSha256: stringValue(receipt.review_output_sha256),
        expectedReviewArtifactSha256: safeReviewArtifactFileSha256(reviewArtifactPath),
        expectedReviewContextPath: reused ? null : contextPath,
        expectedReviewContextSha256: reused
            ? stringValue(receipt.reused_from_review_context_sha256)
            : safeReviewArtifactFileSha256(contextPath),
        expectedPreflightPath: reused ? null : preflightPath,
        expectedPreflightSha256: reused ? null : preflightSha256,
        expectedReviewTreeStateSha256: reused
            ? stringValue(receipt.reused_from_review_tree_state_sha256)
            : stringValue(treeState?.tree_state_sha256),
        expectedCoverageContractSha256: reused
            ? nestedStringValue(receipt.review_output_contract, 'coverage_contract_sha256')
            : contextContractSha256,
        expectedReviewContext: context,
        requireAccepted: true,
        preferSnapshot: true
    });
    violations.push(...validation.violations.map((violation) => `findings validation: ${violation}`));
    const completedDelta = scope.completionPassed && lane.execution.mode === 'DELTA';
    const previouslyBound = scope.completionPassed && taskQueueRows?.some(row =>
        row.taskId.startsWith(taskId + '-F') && row.notes?.includes('review_follow_up_lane_binding=' + reviewType + ':'));
    if (!validation.valid || !validation.artifact || !validation.reference || !validation.artifact_sha256
        || !(previouslyBound || completedDelta || reviewFindingsValidationArtifactHasActiveFindings(validation.artifact))) {
        return { violations, disposition: null, pendingPublication: false };
    }
    const evidenceOptions = {
        repoRoot, receipt, receiptPath, reviewArtifactPath, expectedTaskId: taskId,
        expectedReviewType: reviewType, validationArtifact: validation.artifact,
        validationArtifactPath: validation.reference.artifact_path,
        validationArtifactSha256: validation.artifact_sha256,
        policyResolution: reused
            ? resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(receipt)
            : resolveLockedReviewFindingPolicyFromPreflight(preflight),
        expectedReceiptPath: reused ? stringValue(receipt.reused_from_receipt_path) : null,
        expectedReceiptSha256: reused ? stringValue(receipt.reused_from_receipt_sha256) : null,
        preferSnapshot: true,
        authenticatedPreflight: preflight || undefined,
        taskQueueRows
    };
    const disposition = validateReviewFindingsDispositionEvidence({ ...evidenceOptions, deferGroupedPublication: true });
    violations.push(...disposition.violations.map(violation => `findings disposition: ${violation}`));
    const pendingFollowUps = disposition.pendingFollowUpCount ?? disposition.artifact?.summary.follow_up_pending_count;
    if (!scope.completionPassed || !disposition.valid || !preflight || !(pendingFollowUps || previouslyBound || completedDelta)) {
        return { violations, disposition, pendingPublication: false };
    }
    const state = readReviewArtifactState(reviewsRoot, taskId, reviewType,
        preflightPath, preflightSha256, preflight, repoRoot, undefined, scope.inspection);
    violations.push(...state.violations.filter(value =>
        value === 'Pending DELTA follow-up obligations cannot be authenticated.'));
    const pendingPublication = state.reviewFollowUpMaterializationMode === 'grouped_by_parent'
        && !!(pendingFollowUps || previouslyBound || state.retainedPendingFollowUpCount)
        && (!state.reviewFindingsFollowUpSatisfied || !scope.hasNativePublication(reviewType)
            || !validateReviewFindingsDispositionEvidence(evidenceOptions).valid);
    return { violations, disposition, pendingPublication };
}

function buildLegacyEntry(lane: CoverageLane): ReviewCoverageAuditEntry {
    return {
        review_type: lane.reviewType,
        review_execution_mode: lane.execution.mode,
        review_execution_source: lane.execution.source,
        status: 'LEGACY_NOT_REQUIRED',
        contract_sha256: null,
        obligation_count: 0,
        completed_obligation_count: 0,
        omitted_obligation_ids: [],
        duplicate_obligation_ids: [],
        unknown_obligation_ids: [],
        finding_ids: [],
        violations: [],
        receipt_path: lane.receiptPath
    };
}

export function auditCoverageLane(scope: CoverageAuditScope, reviewType: string): {
    entry: ReviewCoverageAuditEntry; disposition: DispositionValidation | null; pendingPublication: boolean;
} {
    const lane = readCoverageLane(scope, reviewType);
    const { context, receipt, schemaVersion } = lane;
    if (isLegacyContext(lane) && isAuthenticatedLegacyLane(scope, lane)) {
        return { entry: buildLegacyEntry(lane), disposition: null, pendingPublication: false };
    }
    const contract = context?.coverage_contract && typeof context.coverage_contract === 'object' && !Array.isArray(context.coverage_contract)
        ? context.coverage_contract as Record<string, unknown>
        : null;
    const declared = resolveLaneCoverage(scope, reviewType);
    const authoritativeCoverage = declared.coverage;
    const violations = declared.violations;
    const authoritativeCoverageChangedFiles = authoritativeCoverage?.changedFiles || [];
    const authenticated = authenticateReviewExecution(scope, lane, authoritativeCoverageChangedFiles);
    violations.push(...authenticated.violations);
    const reviewExecution = authenticated.execution;
    const coverageChangedFiles = resolveAuditedReviewCoverageScope({
        fullChangedFiles: authoritativeCoverageChangedFiles,
        reviewExecution,
        executionAuthorityValid: reviewExecution !== null
    });
    const authoritativeContract = alignReviewCategoryNames(contract, authoritativeCoverage && reviewExecution?.mode !== 'DELTA'
        ? authoritativeCoverage.contract
        : buildReviewCoverageContract({
            reviewType,
            changedFiles: coverageChangedFiles,
            categoryIds: authoritativeCoverage?.categoryIds,
            acceptanceCriteria: authoritativeCoverage?.acceptanceCriteria,
            validationObligations: declared.validationObligations
        }));
    const coverage = receipt?.review_coverage && typeof receipt.review_coverage === 'object' && !Array.isArray(receipt.review_coverage)
        ? receipt.review_coverage as Record<string, unknown>
        : null;
    let obligationCount = authoritativeContract.obligation_count;
    const contractObligationIds = authoritativeContract.obligations.map((entry) => entry.id);
    let completedObligationCount = Number(coverage?.completed_obligation_count || 0);
    const reportedOmittedObligationIds = stringArray(coverage?.omitted_obligation_ids);
    const omissionAccountingValid = !authoritativeContract.required
        || completedObligationCount + reportedOmittedObligationIds.length === obligationCount;
    let omittedObligationIds = coverage && omissionAccountingValid
        ? reportedOmittedObligationIds
        : [...new Set([...reportedOmittedObligationIds, ...contractObligationIds])].sort();
    violations.push(...getReviewReceiptExecutionEvidenceContractViolations({
        reviewContext: context,
        receipt
    }));
    const findings = auditLaneFindings(scope, lane, stringValue(contract?.contract_sha256));
    violations.push(...findings.violations);
    if (!scope.preflight) {
        violations.push('current preflight is missing or unreadable for authoritative coverage reconstruction');
    } else {
        violations.push(...getPreparedReviewCoverageContractViolations(contract, authoritativeContract));
    }
    if (!context || !Number.isInteger(schemaVersion) || schemaVersion < 3) {
        violations.push('review context is missing, unreadable, or has an invalid schema version');
        if (isLegacyContext(lane)) {
            violations.push('legacy review coverage exemption is not authenticated by receipt and lifecycle evidence');
        }
    }
    if (!String(contract?.contract_sha256 || '').trim()) violations.push('context coverage contract hash is missing');
    violations.push(...getReviewCoverageValidationSummaryContractViolations(coverage, authoritativeContract)
        .map((violation) => `receipt ${violation}`));
    if (!violations.length && reviewExecution?.mode === 'DELTA' && authoritativeCoverage) {
        try {
            omittedObligationIds = auditDeltaCoverage(scope.repoRoot, reviewExecution,
                alignReviewCategoryNames(contract, authoritativeCoverage.contract), authoritativeContract);
            obligationCount = authoritativeCoverage.contract.obligation_count;
            completedObligationCount = obligationCount - omittedObligationIds.length;
            if (omittedObligationIds.length) violations.push('DELTA history does not cover the full review scope.');
        } catch (error) {
            violations.push('DELTA coverage history rejected: ' + (error instanceof Error ? error.message : String(error)));
        }
    }
    const entry: ReviewCoverageAuditEntry = {
        review_type: reviewType,
        review_execution_mode: lane.execution.mode,
        review_execution_source: lane.execution.source,
        status: violations.length === 0 ? 'COMPLETE' : 'INCOMPLETE',
        contract_sha256: String(coverage?.contract_sha256 || '').trim().toLowerCase() || null,
        obligation_count: obligationCount,
        completed_obligation_count: completedObligationCount,
        omitted_obligation_ids: omittedObligationIds,
        duplicate_obligation_ids: stringArray(coverage?.duplicate_obligation_ids),
        unknown_obligation_ids: stringArray(coverage?.unknown_obligation_ids),
        finding_ids: stringArray(coverage?.finding_ids),
        violations,
        receipt_path: lane.receiptPath
    };
    return { entry, disposition: findings.disposition, pendingPublication: findings.pendingPublication };
}
