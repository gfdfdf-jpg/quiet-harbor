import * as fs from 'node:fs';
import { stringSha256 } from '../../gate-runtime/hash';
import { withReviewArtifactLockAsync } from '../../gate-runtime/review-artifacts';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import * as gateHelpers from '../shared/helpers';
import {
    computeReviewContextReuseHash,
    getReviewContextReuseContractBindingMismatch,
    resolveReviewReceiptReuseContractBindings,
    resolveReviewContextReuseContractBindings
} from './review-reuse';
import {
    getReviewCoverageValidationSummaryContractViolations,
    validateReviewCoverageLedger,
    type ReviewCoverageContract
} from '../review/review-coverage-ledger';
import {
    getReviewFindingsValidationArtifactPath,
    getReviewFindingsValidationArtifactSnapshotPath,
    validateReviewFindingsValidationArtifactForReceipt,
    type ReviewFindingsValidationArtifact
} from '../review/review-findings-validation-artifact';
import {
    getReviewFindingsDispositionArtifactPath,
    getReviewFindingsDispositionArtifactSnapshotPath
} from '../review/review-findings-disposition-artifact';
import type { ReviewFindingsReport } from '../review/review-findings-schema';
import {
    type LockedReviewFindingPolicyResolution,
    resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence,
    reviewFindingsValidationArtifactHasBlockingFindings
} from '../review/review-finding-disposition';
import { validateReviewFindingsDispositionEvidence } from '../review/review-findings-disposition-evidence';
import {
    getReviewExecutionEvidenceBindingViolations,
    type ReviewExecutionEvidenceBindings
} from '../review/review-evidence-contract';
import { getReusedReviewCoverageContractViolations } from './review-reuse-coverage-contract';
import { getReceiptRecordString } from './review-reuse-historical-verdict';
import type {
    MaterializeReusedReviewEvidenceOptions,
    ReusedReviewFindingsDispositionEvidence,
    ReusedReviewFindingsValidationEvidence
} from './review-reuse-materialization-types';
import { persistReusedReviewEvidence } from './review-reuse-persistence';
import { attachReusedReviewFindingsReceiptEvidence, buildReusedReviewReceipt } from './review-reuse-receipt';
import { toLowerHash, toRecord } from './review-reuse-value-readers';

export { getReusedReviewCoverageContractViolations } from './review-reuse-coverage-contract';
export type { MaterializeReusedReviewEvidenceOptions } from './review-reuse-materialization-types';

function getReceiptOutputContractString(receipt: ReviewReceipt, key: string): string | null {
    const value = toRecord((receipt as unknown as Record<string, unknown>).review_output_contract)[key];
    return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validateReusedReviewContextContractBindings(
    options: MaterializeReusedReviewEvidenceOptions,
    currentReviewContext: Record<string, unknown>
): string | null {
    if (!options.contextContractBindingsRequired) {
        return null;
    }
    const currentBindings = resolveReviewContextReuseContractBindings(currentReviewContext);
    const historicalBindings = resolveReviewReceiptReuseContractBindings(
        options.receipt as unknown as Record<string, unknown>
    );
    return getReviewContextReuseContractBindingMismatch(historicalBindings, currentBindings);
}

function getReviewContextTreeStateSha256(reviewContext: Record<string, unknown>): string | null {
    const treeState = toRecord(reviewContext.tree_state);
    return toLowerHash(treeState.tree_state_sha256 ?? treeState.treeStateSha256);
}

export type ReviewContextMaterializationSnapshotExpectations = Pick<
    MaterializeReusedReviewEvidenceOptions,
    | 'currentReviewContextSha256'
    | 'currentReviewTreeStateSha256'
    | 'currentContextReuseSha256'
    | 'currentReviewContextContractBindings'
>;

export function validateReviewContextMaterializationSnapshot(
    expectations: ReviewContextMaterializationSnapshotExpectations,
    currentReviewContextText: string,
    currentReviewContext: Record<string, unknown>
): string | null {
    const currentReviewContextSha256 = stringSha256(currentReviewContextText);
    if (
        !expectations.currentReviewContextSha256
        || currentReviewContextSha256 !== expectations.currentReviewContextSha256
    ) {
        return (
            'current review context changed before reused evidence materialization: ' +
            `expected review_context_sha256=${expectations.currentReviewContextSha256 || 'missing'}; ` +
            `current=${currentReviewContextSha256 || 'missing'}`
        );
    }
    const currentContextReuseSha256 = computeReviewContextReuseHash(currentReviewContext);
    if (
        !expectations.currentContextReuseSha256
        || currentContextReuseSha256 !== expectations.currentContextReuseSha256
    ) {
        return (
            'current review context reuse contract changed before reused evidence materialization: ' +
            `expected review_context_reuse_sha256=${expectations.currentContextReuseSha256 || 'missing'}; ` +
            `current=${currentContextReuseSha256 || 'missing'}`
        );
    }
    const currentReviewTreeStateSha256 = getReviewContextTreeStateSha256(currentReviewContext);
    if (
        !expectations.currentReviewTreeStateSha256
        || currentReviewTreeStateSha256 !== expectations.currentReviewTreeStateSha256
    ) {
        return (
            'current review tree state changed before reused evidence materialization: ' +
            `expected review_tree_state_sha256=${expectations.currentReviewTreeStateSha256 || 'missing'}; ` +
            `current=${currentReviewTreeStateSha256 || 'missing'}`
        );
    }
    const currentBindings = resolveReviewContextReuseContractBindings(currentReviewContext);
    if (
        currentBindings.coverageContractSha256
            !== expectations.currentReviewContextContractBindings.coverageContractSha256
        || currentBindings.ruleContextSha256
            !== expectations.currentReviewContextContractBindings.ruleContextSha256
        || currentBindings.reviewExecutionContractSha256
            !== expectations.currentReviewContextContractBindings.reviewExecutionContractSha256
        || currentBindings.reviewExecutionMode
            !== expectations.currentReviewContextContractBindings.reviewExecutionMode
        || currentBindings.reviewExecutionFullScopeSha256
            !== expectations.currentReviewContextContractBindings.reviewExecutionFullScopeSha256
    ) {
        return 'current review context contract bindings changed before reused evidence materialization';
    }
    return null;
}

function getReceiptBoundFindingsReviewArtifactPath(receipt: ReviewReceipt | null | undefined): string | null {
    if (!receipt) {
        return null;
    }
    const receiptRecord = receipt as unknown as Record<string, unknown>;
    const reference = receiptRecord.review_findings_validation
        && typeof receiptRecord.review_findings_validation === 'object'
        && !Array.isArray(receiptRecord.review_findings_validation)
        ? receiptRecord.review_findings_validation as Record<string, unknown>
        : null;
    const artifactPath = typeof reference?.artifact_path === 'string'
        ? gateHelpers.normalizePath(reference.artifact_path)
        : null;
    if (!artifactPath?.endsWith('-findings-validation.json')) {
        return null;
    }
    return artifactPath.replace(/-findings-validation\.json$/u, '.md');
}

export async function materializeReusedReviewEvidence(
    options: MaterializeReusedReviewEvidenceOptions
): Promise<{ materialized: boolean; reason: string | null }> {
    const { result } = await withReviewArtifactLockAsync(
        options.reviewContextPath,
        () => materializeReusedReviewEvidenceUnderContextLock(options)
    );
    return result;
}

async function materializeReusedReviewEvidenceUnderContextLock(
    options: MaterializeReusedReviewEvidenceOptions
): Promise<{ materialized: boolean; reason: string | null }> {
    const refuse = (reason: string) => ({ materialized: false, reason });
    const currentReviewContextText = fs.readFileSync(options.reviewContextPath, 'utf8');
    const currentReviewContext = JSON.parse(currentReviewContextText) as Record<string, unknown>;
    const currentReviewContextSnapshotViolation = validateReviewContextMaterializationSnapshot(
        options,
        currentReviewContextText,
        currentReviewContext
    );
    if (currentReviewContextSnapshotViolation) {
        return refuse(currentReviewContextSnapshotViolation);
    }
    const currentReviewContextSchemaVersion = Number(currentReviewContext.schema_version);
    if (!Number.isInteger(currentReviewContextSchemaVersion) || currentReviewContextSchemaVersion < 3) {
        return refuse('reused review current context must use schema_version 3 or newer; legacy contexts cannot be rematerialized');
    }
    const contextContractBindingViolation = validateReusedReviewContextContractBindings(
        options,
        currentReviewContext
    );
    if (contextContractBindingViolation) {
        return refuse(contextContractBindingViolation);
    }
    const coverageContractViolations = getReusedReviewCoverageContractViolations({
        reviewType: options.reviewType,
        preflight: options.preflightPayload,
        repoRoot: options.repoRoot,
        preflightPath: options.preflightPath ?? undefined,
        coverageContract: currentReviewContext.coverage_contract,
        reviewContext: currentReviewContext, reviewContextPath: options.reviewContextPath,
        receiptPath: options.receiptPath, preflightSha256: options.currentPreflightHash,
        reviewExecutionValidationAuthority: options.reviewExecutionValidationAuthority
    });
    if (coverageContractViolations.length > 0) {
        return refuse(`reused review coverage contract validation failed: ${coverageContractViolations.join(' ')}`);
    }
    const findingsValidationEvidence = buildReusedReviewFindingsValidationEvidence(options);
    if ('reason' in findingsValidationEvidence) {
        return refuse(findingsValidationEvidence.reason);
    }
    const reviewCoverage = validateReviewCoverageLedger(
        options.artifactText,
        currentReviewContext.coverage_contract as ReviewCoverageContract,
        { repoRoot: options.repoRoot }
    );
    if (!reviewCoverage || reviewCoverage.status !== 'PASS') {
        return refuse(
            `reused review coverage validation failed: ${reviewCoverage?.violations.join(' ') || 'coverage ledger validation is missing'}`
        );
    }
    const coverageCompatibilityViolations = getReviewCoverageValidationSummaryContractViolations(
        reviewCoverage,
        currentReviewContext.coverage_contract as ReviewCoverageContract
    );
    if (coverageCompatibilityViolations.length > 0) {
        return refuse(
            `reused review coverage contract does not match the current review context: ${coverageCompatibilityViolations.join('; ')}`
        );
    }
    const refreshedReceipt = buildReusedReviewReceipt(options, currentReviewContext);
    (refreshedReceipt as unknown as Record<string, unknown>).review_coverage = reviewCoverage;
    attachReusedReviewFindingsReceiptEvidence(refreshedReceipt, findingsValidationEvidence.evidence, currentReviewContext);
    return persistReusedReviewEvidence(options, refreshedReceipt, findingsValidationEvidence.evidence);
}

interface SourceFindingsValidation {
    artifact: ReviewFindingsValidationArtifact;
    artifactPath: string;
    artifactSha256: string;
}

/** Accepts the findings validation artifact that the source receipt names, or explains the refusal. */
function authenticateSourceFindingsValidation(
    options: MaterializeReusedReviewEvidenceOptions,
    sourceReviewArtifactPath: string
): SourceFindingsValidation | { reason: string } {
    const allowHistoricalScopeBindings = options.receipt.reused_existing_review === true
        && options.authenticatedHistoricalGroupedWindow === true;
    const sourceValidation = validateReviewFindingsValidationArtifactForReceipt({
        receipt: options.receipt as unknown as Record<string, unknown>,
        reviewArtifactPath: sourceReviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        expectedReviewOutputSha256: getReceiptRecordString(options.receipt, 'review_output_sha256')
            || getReceiptOutputContractString(options.receipt, 'raw_output_sha256'),
        expectedReviewArtifactSha256: options.historicalReviewArtifactSha256,
        expectedReviewContextSha256: options.expectedContextSha256,
        expectedPreflightSha256: allowHistoricalScopeBindings
            ? null : getReceiptRecordString(options.receipt, 'preflight_sha256'),
        expectedScopeSha256: allowHistoricalScopeBindings
            ? null : getReceiptRecordString(options.receipt, 'scope_sha256'),
        expectedReviewScopeSha256: options.expectedReviewScopeSha256,
        expectedCodeScopeSha256: options.expectedCodeScopeSha256,
        expectedReviewTreeStateSha256: options.expectedReviewTreeStateSha256,
        expectedCoverageContractSha256: getReceiptOutputContractString(options.receipt, 'coverage_contract_sha256'),
        requireAccepted: true,
        preferSnapshot: true,
        allowLegacyMissingExecutionBinding: options.historicalSchema3ContextReuseHashMatches
    });
    if (!sourceValidation.valid || !sourceValidation.artifact) {
        return { reason: `reused review findings validation failed: ${sourceValidation.violations.join(' ')}` };
    }
    if (!sourceValidation.reference || !sourceValidation.artifact_sha256) {
        return { reason: 'reused review findings validation failed: source receipt evidence is incomplete.' };
    }
    return {
        artifact: sourceValidation.artifact,
        artifactPath: sourceValidation.reference.artifact_path,
        artifactSha256: sourceValidation.artifact_sha256
    };
}

/** The execution the source validation was bound to: null when it declared none, a refusal when the binding is broken. */
function resolveHistoricalExecutionBindings(
    artifact: ReviewFindingsValidationArtifact
): { bindings: ReviewExecutionEvidenceBindings | null } | { reason: string } {
    const historicalValidationBindings = artifact.validation_result.bindings;
    const historicalExecutionBindingDeclared = Object.prototype.hasOwnProperty.call(
        historicalValidationBindings,
        'execution'
    );
    const historicalExecutionBindings = historicalValidationBindings.execution ?? null;
    if (historicalExecutionBindingDeclared) {
        const historicalExecutionViolations = getReviewExecutionEvidenceBindingViolations({
            expectedEvidence: historicalExecutionBindings,
            evidence: historicalExecutionBindings,
            evidenceLabel: 'historical review findings validation artifact execution binding',
            expectedEvidenceLabel: 'historical review findings validation artifact execution binding'
        });
        if (!historicalExecutionBindings || historicalExecutionViolations.length > 0) {
            return {
                reason: `reused review findings validation failed: ${historicalExecutionViolations.join(' ')}`
            };
        }
    }
    return { bindings: historicalExecutionBindings };
}

/** Accepts the disposition artifact that the source receipt names, or explains the refusal. */
function authenticateSourceDisposition(
    options: MaterializeReusedReviewEvidenceOptions,
    sourceReviewArtifactPath: string,
    source: SourceFindingsValidation,
    policyResolution: LockedReviewFindingPolicyResolution
): { evidence: ReusedReviewFindingsDispositionEvidence } | { reason: string } {
    const disposition = validateReviewFindingsDispositionEvidence({
        repoRoot: options.repoRoot,
        receipt: options.receipt as unknown as Record<string, unknown>,
        receiptPath: options.candidate.telemetryReceiptPath,
        reviewArtifactPath: sourceReviewArtifactPath,
        expectedTaskId: options.taskId,
        expectedReviewType: options.reviewType,
        validationArtifact: source.artifact,
        validationArtifactPath: source.artifactPath,
        validationArtifactSha256: source.artifactSha256,
        policyResolution,
        expectedReceiptPath: options.reusedFromReceiptPath,
        expectedReceiptSha256: options.reusedFromReceiptSha256,
        preferSnapshot: true,
        allowPendingGroupedFollowUp: true,
        authenticatedPreflight: options.preflightPayload
    });
    if (!disposition.valid || !disposition.artifact || !disposition.artifact_sha256) {
        return {
            reason: `reused review findings disposition evidence is not satisfied: ${disposition.violations.join(' ')}`
        };
    }
    const dispositionArtifactPath = getReviewFindingsDispositionArtifactPath(options.artifactPath);
    return {
        evidence: {
            artifactPath: dispositionArtifactPath,
            snapshotPath: getReviewFindingsDispositionArtifactSnapshotPath(
                dispositionArtifactPath,
                disposition.artifact_sha256
            ),
            artifactSha256: disposition.artifact_sha256,
            payload: disposition.artifact
        }
    };
}

function buildReusedReviewFindingsValidationEvidence(
    options: MaterializeReusedReviewEvidenceOptions
): { evidence: ReusedReviewFindingsValidationEvidence } | { reason: string } {
    if (!options.receipt) {
        return { reason: 'reused review findings validation failed: source receipt is missing.' };
    }
    const sourceReviewArtifactPath = getReceiptBoundFindingsReviewArtifactPath(options.receipt)
        || options.candidate.sourceArtifactPath
        || options.artifactPath;
    const source = authenticateSourceFindingsValidation(options, sourceReviewArtifactPath);
    if ('reason' in source) {
        return source;
    }
    const historicalExecution = resolveHistoricalExecutionBindings(source.artifact);
    if ('reason' in historicalExecution) {
        return historicalExecution;
    }
    const validationArtifactPath = getReviewFindingsValidationArtifactPath(options.artifactPath);
    if (gateHelpers.normalizePath(source.artifactPath) !== gateHelpers.normalizePath(validationArtifactPath)) {
        return { reason: 'reused review findings validation failed: source artifact path does not match the current review lane.' };
    }
    const policyResolution = resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(
        options.receipt as unknown as Record<string, unknown>
    );
    if (reviewFindingsValidationArtifactHasBlockingFindings(source.artifact, policyResolution)) {
        return { reason: 'reused review findings validation contains policy-blocking active findings or residual risks' };
    }
    const receiptRecord = options.receipt as unknown as Record<string, unknown>;
    const sourceReport = receiptRecord.review_findings_report
        && typeof receiptRecord.review_findings_report === 'object'
        && !Array.isArray(receiptRecord.review_findings_report)
        ? receiptRecord.review_findings_report as ReviewFindingsReport
        : null;
    if (!sourceReport) {
        return { reason: 'reused review findings validation failed: source receipt is missing review_findings_report.' };
    }
    const rawOutputSha256 = toLowerHash(getReceiptRecordString(options.receipt, 'review_output_sha256'))
        || toLowerHash(getReceiptOutputContractString(options.receipt, 'raw_output_sha256'))
        || toLowerHash(options.historicalReviewArtifactSha256);
    const disposition = authenticateSourceDisposition(options, sourceReviewArtifactPath, source, policyResolution);
    if ('reason' in disposition) {
        return disposition;
    }
    return {
        evidence: {
            artifactPath: validationArtifactPath,
            snapshotPath: getReviewFindingsValidationArtifactSnapshotPath(validationArtifactPath, source.artifactSha256),
            artifactSha256: source.artifactSha256,
            payload: source.artifact,
            report: sourceReport,
            rawOutputSha256,
            dispositionEvidence: disposition.evidence,
            historicalExecutionBindings: historicalExecution.bindings
        }
    };
}
