import * as path from 'node:path';
import { isPlainRecord } from '../../core/records';
import type { ReviewReceipt } from '../../gate-runtime/review-context';
import { stringSha256 } from '../../gate-runtime/hash';
import { readReviewArtifactFileSha256 } from '../../gate-runtime/review-artifacts';
import { readPreservedReviewCoverage } from '../review-remediation/test-only-review-preservation';
import type { ReviewDependencyTimelineEvent } from '../review/review-dependencies';
import {
    getReviewLaneArtifactEvidenceViolations,
    isCustomReviewLaneInSnapshot
} from '../review-context/review-context-lane';
import { hasTaskCriteriaChanged } from '../review-context/review-context-task-criteria-binding';
import { readTaskCriteriaBinding } from '../review-context/review-context-task-criteria-reader';
import * as gateHelpers from '../shared/helpers';
import {
    computeReviewContextReuseHash,
    getReviewContextReuseContractBindingMismatch,
    resolveReviewReceiptReuseContractBindings,
    type computeReviewReuseCodeScopeFingerprint,
    type computeReviewRelevantScopeFingerprint,
    type ReviewContextReuseContractBindings
} from './review-reuse';
import {
    findHistoricalReviewRecordedEventForLatestReceiptCandidate,
    normalizeReceiptSha256,
    readVerifiedCandidateReceipt,
    readVerifiedCandidateReviewArtifact,
    type HistoricalReviewReuseCandidate
} from './review-reuse-candidate-evidence';
import { getHistoricalReviewVerdictViolation } from './review-reuse-historical-verdict';
import { matchesReviewPolicyLaneReuse } from './review-reuse-policy-lane';
import {
    authenticateReviewReceipt,
    resolveReceiptReviewBindings,
    type AuthenticatedReviewReceipt,
    type ReviewEvidenceHashes
} from './review-reuse-receipt-bindings';
import { authenticateReviewTelemetry } from './review-reuse-telemetry-authentication';

export {
    describeHistoricalReviewRecordedSource,
    normalizeReceiptSha256,
    type HistoricalReviewReuseCandidate
} from './review-reuse-candidate-evidence';

export interface AcceptedReviewReuseCandidateEvidence {
    candidate: HistoricalReviewReuseCandidate;
    verifiedReceiptPath: string | null;
    receipt: ReviewReceipt;
    reusedFromReceiptPath: string | null;
    reusedFromReceiptSha256: string | null;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    historicalReviewerProvenance: AuthenticatedReviewReceipt['provenance'];
    expectedContextSha256: string | null;
    expectedContextReuseSha256: string | null;
    expectedReviewTreeStateSha256: string | null;
    expectedReviewScopeSha256: string | null;
    expectedCodeScopeSha256: string | null;
    historicalReviewArtifactSha256: string;
    artifactText: string;
    contextHashMatches: boolean;
    contextReuseHashMatches: boolean;
    receiptContextReuseHashMatches: boolean;
    historicalSchema3ContextReuseHashMatches: boolean;
    authenticatedHistoricalGroupedWindow: boolean;
    testOnlyDeltaContextMismatch: boolean;
    remediationPreservedScopeMismatch: boolean;
    remediationPreservedScopeMismatchReason: string | null;
}

export interface HistoricalReviewReuseRequest {
    candidate: HistoricalReviewReuseCandidate;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPayload: Record<string, unknown>;
    previousReviewContextText?: string | null;
    currentReviewContext?: Record<string, unknown>;
    /** The review depth the current classification prescribes, resolved as next-step resolves it. */
    prescribedReviewDepth?: number | null;
    timelineEvents: readonly ReviewDependencyTimelineEvent[];
    latestCompilePassSequence: number;
    nonTestReviewScope: boolean;
    codeScopeFingerprint: ReturnType<typeof computeReviewReuseCodeScopeFingerprint>;
    reviewScopeFingerprint: ReturnType<typeof computeReviewRelevantScopeFingerprint>;
    hasCurrentCodeScope: boolean;
    hasCurrentReviewScope: boolean;
    currentCodeScopeSha256: string | null;
    currentReviewContextSha256: string | null;
    currentContextReuseSha256: string | null;
    currentSchema3ContextReuseSha256?: string | null;
    currentReviewContextContractBindings: ReviewContextReuseContractBindings;
    allowTestOnlyDeltaContextMismatch?: boolean;
    remediationPreservedScopeMismatchReason?: string | null;
    /** Receipt trees preserved by the authenticated chain of fixes outside this lane's scope. */
    remediationFixBaseTreeStateSha256s?: readonly string[] | null;
}

/** The recorded event behind the candidate and the receipt snapshot that event binds. */
function readCandidateSource(
    options: Pick<HistoricalReviewReuseRequest, 'candidate' | 'repoRoot' | 'taskId' | 'reviewType' | 'timelineEvents'
        | 'latestCompilePassSequence'>
): {
    sourceEvent: ReviewDependencyTimelineEvent;
    receipt: ReviewReceipt;
    verifiedReceiptPath: string | null;
    receiptSha256: string | null;
} | { reason: string } {
    const { candidate, repoRoot, taskId, reviewType } = options;
    const sourceEventResolution = candidate.sourceKind === 'latest_receipt'
        ? findHistoricalReviewRecordedEventForLatestReceiptCandidate(options)
        : { event: candidate.sourceEvent, reason: null };
    const sourceEvent = sourceEventResolution.event;
    if (!sourceEvent) {
        return { reason: sourceEventResolution.reason || 'historical REVIEW_RECORDED telemetry is missing for this receipt' };
    }
    const verifiedReceipt = readVerifiedCandidateReceipt(candidate.sourceKind, sourceEvent, repoRoot, taskId, reviewType);
    if (!verifiedReceipt.receipt) {
        return { reason: verifiedReceipt.reason || 'historical review receipt could not be verified' };
    }
    return {
        sourceEvent,
        receipt: verifiedReceipt.receipt,
        verifiedReceiptPath: verifiedReceipt.receiptPath,
        receiptSha256: normalizeReceiptSha256(verifiedReceipt.receiptSha256 || candidate.sourceReceiptSha256)
    };
}

/** The recorded review artifact, usable only as a PASS over the bytes the receipt names. */
function readPassedReviewArtifact(
    receipt: ReviewReceipt,
    sourceEvent: ReviewDependencyTimelineEvent,
    options: Pick<HistoricalReviewReuseRequest, 'candidate' | 'repoRoot' | 'taskId' | 'reviewType' | 'preflightPayload'>,
    evidence: {
        receiptPath: string;
        receiptSha256: string;
        reviewed: ReviewEvidenceHashes;
        allowLegacyMissingExecutionBinding: boolean;
    }
): { artifactText: string; reviewArtifactSha256: string } | { reason: string } {
    const { repoRoot, taskId, reviewType } = options;
    const { artifactPath, artifactText, reason } = readVerifiedCandidateReviewArtifact(sourceEvent, repoRoot, taskId, reviewType);
    if (!artifactPath || artifactText == null) {
        return { reason: reason || 'prior review artifact could not be verified' };
    }
    const reviewArtifactSha256 = String(readReviewArtifactFileSha256(artifactPath) || '').trim().toLowerCase();
    const verdictViolation = getHistoricalReviewVerdictViolation({
        ...evidence,
        preflightPayload: options.preflightPayload,
        repoRoot,
        receipt,
        taskId,
        reviewType,
        sourceEventDetails: sourceEvent.details,
        artifactPath,
        artifactText,
        artifactSha256: reviewArtifactSha256,
        preferSnapshot: options.candidate.sourceKind === 'historical_review_recorded'
    });
    if (verdictViolation) return { reason: verdictViolation };
    if (String(receipt.review_artifact_sha256 || '').trim().toLowerCase() !== reviewArtifactSha256) {
        return { reason: 'prior review artifact hash no longer matches the receipt' };
    }
    return { artifactText, reviewArtifactSha256 };
}

/**
 * A mutable context saved by an earlier build is not reviewed evidence. Only previous bytes bound to the
 * receipt may supply the criteria and the reuse hash of an accepted review; otherwise the receipt's own
 * criteria digest and reuse hashes decide.
 */
function readReceiptBoundPreviousContext(
    receipt: ReviewReceipt,
    previousText: string | null | undefined
): Record<string, unknown> | null {
    if (previousText && [receipt.review_context_sha256, receipt.reused_from_review_context_sha256]
        .some(hash => normalizeReceiptSha256(hash) === stringSha256(previousText))) {
        try {
            const previous: unknown = JSON.parse(previousText);
            if (isPlainRecord(previous)) return previous;
        } catch { /* Invalid historical context cannot authorize reuse. */ }
    }
    return null;
}

function compareTaskCriteria(
    receipt: ReviewReceipt,
    receiptBoundPreviousContext: Record<string, unknown> | null,
    options: Pick<HistoricalReviewReuseRequest, 'currentReviewContext' | 'previousReviewContextText'
        | 'currentContextReuseSha256' | 'currentSchema3ContextReuseSha256'>
): { matches: boolean } | { reason: string } {
    const currentCriteria = readTaskCriteriaBinding(options.currentReviewContext?.task_criteria_binding);
    if (!currentCriteria) return { reason: 'current task criteria binding is missing or invalid' };
    const receiptCriteriaSha256 = normalizeReceiptSha256(receipt.task_criteria_binding_sha256);
    if (receipt.task_criteria_binding_sha256 != null && !receiptCriteriaSha256) {
        return { reason: 'receipt-bound task criteria hash is invalid' };
    }
    if (receiptCriteriaSha256 === currentCriteria.sha256) return { matches: true };
    const previous = readTaskCriteriaBinding(receiptBoundPreviousContext?.task_criteria_binding);
    if (receiptCriteriaSha256) return { matches: previous?.sha256 === receiptCriteriaSha256
        && !hasTaskCriteriaChanged(previous, currentCriteria) };
    const reused = receipt.reused_existing_review === true;
    const previousText = options.previousReviewContextText;
    const reviewedContextSha256 = normalizeReceiptSha256(reused
        ? receipt.reused_from_review_context_sha256 : receipt.review_context_sha256);
    const previousCriteria = previousText && stringSha256(previousText) === reviewedContextSha256
        ? readTaskCriteriaBinding(receiptBoundPreviousContext?.task_criteria_binding) : null;
    if (previousCriteria) return { matches: !hasTaskCriteriaChanged(previousCriteria, currentCriteria) };
    const reviewedReuseSha256 = normalizeReceiptSha256(reused
        ? receipt.reused_from_review_context_reuse_sha256 : receipt.review_context_reuse_sha256);
    return {
        matches: !!reviewedReuseSha256
            && [options.currentContextReuseSha256, options.currentSchema3ContextReuseSha256].includes(reviewedReuseSha256)
    };
}

function getCustomLaneViolation(
    receipt: ReviewReceipt,
    options: Pick<HistoricalReviewReuseRequest, 'preflightPayload' | 'reviewType'>,
    policyLaneReuseMatches: boolean
): string | null {
    if (!isCustomReviewLaneInSnapshot(options.preflightPayload, options.reviewType)) return null;
    try {
        const laneEvidenceViolations = getReviewLaneArtifactEvidenceViolations({
            artifact: receipt as unknown as Record<string, unknown>,
            preflight: options.preflightPayload,
            reviewType: options.reviewType,
            label: `Prior review receipt for '${options.reviewType}'`
        });
        return laneEvidenceViolations.length > 0 && !policyLaneReuseMatches ? laneEvidenceViolations.join(' ') : null;
    } catch (error: unknown) {
        return error instanceof Error ? error.message : String(error);
    }
}

function getReviewedScopeChange(
    reviewed: ReviewEvidenceHashes,
    options: Pick<HistoricalReviewReuseRequest, 'nonTestReviewScope' | 'hasCurrentCodeScope' | 'hasCurrentReviewScope'
        | 'currentCodeScopeSha256'>,
    currentReviewScopeSha256: string | null
): string | null {
    if (options.nonTestReviewScope) {
        return options.hasCurrentCodeScope
            && (!reviewed.codeScopeSha256 || reviewed.codeScopeSha256 !== options.currentCodeScopeSha256)
            ? `non-test scope changed since the prior review (expected code_scope_sha256=${reviewed.codeScopeSha256 || 'missing'}, ` +
                `current=${options.currentCodeScopeSha256 || 'missing'})`
            : null;
    }
    return options.hasCurrentReviewScope
        && (!reviewed.reviewScopeSha256 || reviewed.reviewScopeSha256 !== currentReviewScopeSha256)
        ? `review-relevant scope changed since the prior review (expected review_scope_sha256=${reviewed.reviewScopeSha256 || 'missing'}, ` +
            `current=${currentReviewScopeSha256 || 'missing'})`
        : null;
}

type ReviewContextMatch = Pick<AcceptedReviewReuseCandidateEvidence, 'contextHashMatches' | 'contextReuseHashMatches'
    | 'receiptContextReuseHashMatches' | 'testOnlyDeltaContextMismatch' | 'remediationPreservedScopeMismatch'>;

/** Whether the current review context is the reviewed one, or differs only in ways the reviewed scope tolerates. */
function matchReviewedContext(
    options: Pick<HistoricalReviewReuseRequest, 'repoRoot' | 'taskId' | 'reviewType' | 'nonTestReviewScope'
        | 'hasCurrentCodeScope' | 'currentCodeScopeSha256' | 'currentReviewContextSha256' | 'currentContextReuseSha256'
        | 'currentSchema3ContextReuseSha256' | 'allowTestOnlyDeltaContextMismatch'>,
    reviewed: ReviewEvidenceHashes,
    context: {
        policyLaneReuseMatches: boolean;
        acceptableReuseHashes: readonly string[];
        currentReviewScopeSha256: string | null;
        scopeTolerantDepth: boolean;
        preservedByRemediation: boolean;
        scopeChangedOnlyByPreservingFix: boolean;
    }
): ReviewContextMatch {
    const contextHashMatches = !!reviewed.reviewContextSha256
        && reviewed.reviewContextSha256 === options.currentReviewContextSha256;
    const receiptContextReuseHashMatches = context.policyLaneReuseMatches || (!!options.currentContextReuseSha256
        && !!reviewed.reviewContextReuseSha256
        && reviewed.reviewContextReuseSha256 === options.currentContextReuseSha256);
    const contextReuseHashMatches = context.policyLaneReuseMatches || [
        options.currentContextReuseSha256,
        options.currentSchema3ContextReuseSha256
    ].some((value) => !!value && context.acceptableReuseHashes.includes(value));
    const reviewScopeChangedAfterPriorReview = !!reviewed.reviewScopeSha256
        && !!context.currentReviewScopeSha256
        && reviewed.reviewScopeSha256 !== context.currentReviewScopeSha256;
    const reviewsRoot = path.join(options.repoRoot, 'garda-agent-orchestrator/runtime/reviews');
    const authenticatedEmptyCodeScope = options.nonTestReviewScope && !options.hasCurrentCodeScope
        && !!readPreservedReviewCoverage({ repoRoot: options.repoRoot, reviewsRoot,
            taskId: options.taskId, reviewType: options.reviewType,
            preflightPath: path.join(reviewsRoot, `${options.taskId}-preflight.json`) });
    const codeScopeKept = options.nonTestReviewScope && (authenticatedEmptyCodeScope || (options.hasCurrentCodeScope
        && !!reviewed.codeScopeSha256 && !!options.currentCodeScopeSha256
        && reviewed.codeScopeSha256 === options.currentCodeScopeSha256));
    const toleratedMismatch = !contextHashMatches && !contextReuseHashMatches && context.scopeTolerantDepth;
    return {
        contextHashMatches,
        contextReuseHashMatches,
        receiptContextReuseHashMatches,
        testOnlyDeltaContextMismatch: toleratedMismatch
            && (options.allowTestOnlyDeltaContextMismatch === true || authenticatedEmptyCodeScope)
            && codeScopeKept
            && reviewScopeChangedAfterPriorReview,
        remediationPreservedScopeMismatch: toleratedMismatch
            && context.preservedByRemediation
            && (codeScopeKept || context.scopeChangedOnlyByPreservingFix)
    };
}

/** Why the differences between the current and the reviewed context prevent reuse, or null. */
function getReviewContextViolation(
    receipt: ReviewReceipt,
    match: ReviewContextMatch,
    criteriaMatch: boolean,
    scopeTolerantDepth: boolean,
    currentContractBindings: ReviewContextReuseContractBindings
): string | null {
    if (!match.contextHashMatches && !match.receiptContextReuseHashMatches) {
        const contractBindingMismatch = getReviewContextReuseContractBindingMismatch(
            resolveReviewReceiptReuseContractBindings(receipt as unknown as Record<string, unknown>),
            currentContractBindings
        );
        if (contractBindingMismatch) return contractBindingMismatch;
    }
    // Compatibility hashes reconcile regenerated inputs only after the reviewed criteria are authenticated.
    // Apply this to every acceptance path, including preserved-scope and test-only repairs.
    if (!criteriaMatch) {
        return 'receipt-bound task criteria do not match the current task criteria; every mandatory review repeats in FULL';
    }
    if (!match.contextHashMatches && !match.contextReuseHashMatches
        && !match.testOnlyDeltaContextMismatch && !match.remediationPreservedScopeMismatch) {
        return `review context inputs changed (context_sha256_match=${match.contextHashMatches}; ` +
            `reuse_sha256_match=${match.contextReuseHashMatches}; scope_tolerant_depth=${scopeTolerantDepth})`;
    }
    return null;
}

/** The old criteria must already have been authenticated and accepted by compareTaskCriteria. */
function matchesAppendedReview(options: HistoricalReviewReuseRequest, previous: Record<string, unknown> | null): boolean {
    const current = options.currentReviewContext;
    if (!previous || !current || options.codeScopeFingerprint.documentation_review
        || readTaskCriteriaBinding(previous.task_criteria_binding)?.sha256
            === readTaskCriteriaBinding(current.task_criteria_binding)?.sha256) return false;
    const hash = computeReviewContextReuseHash(previous);
    return !!hash && hash === computeReviewContextReuseHash({ ...current, task_criteria_binding: previous.task_criteria_binding });
}

export function validateHistoricalReviewReuseCandidate(
    options: HistoricalReviewReuseRequest
): { accepted: true; evidence: AcceptedReviewReuseCandidateEvidence } | { accepted: false; reason: string } {
    const refuse = (reason: string): { accepted: false; reason: string } => ({ accepted: false, reason });
    const { candidate, taskId, reviewType } = options;
    const source = readCandidateSource(options);
    if ('reason' in source) return refuse(source.reason);
    const { sourceEvent, receipt } = source;

    const receiptBoundPreviousContext = readReceiptBoundPreviousContext(receipt, options.previousReviewContextText);
    const receiptBoundPreviousReuseSha256 = receiptBoundPreviousContext
        ? computeReviewContextReuseHash(receiptBoundPreviousContext) : null;
    const criteria = compareTaskCriteria(receipt, receiptBoundPreviousContext, options);
    if ('reason' in criteria) return refuse(criteria.reason);

    const receiptPath = gateHelpers.normalizePath(candidate.telemetryReceiptPath);
    const bindings = resolveReceiptReviewBindings(receipt, receiptPath, source.receiptSha256, receiptBoundPreviousReuseSha256);
    const { recorded, reviewed } = bindings;
    const acceptableReuseHashes = [
        reviewed.reviewContextReuseSha256,
        // Only receipt-bound previous bytes count: a context that a refused build merely saved was never reviewed.
        // Regenerated documentation contexts are mutable, so they rely on the receipt hashes alone.
        options.codeScopeFingerprint.documentation_review
            ? null
            : receiptBoundPreviousReuseSha256
    ].filter((value): value is string => !!value);
    const historicalSchema3ContextReuseHashMatches = !!options.currentSchema3ContextReuseSha256
        && acceptableReuseHashes.includes(options.currentSchema3ContextReuseSha256);
    const policyLaneReuseMatches = !!options.currentReviewContext && matchesReviewPolicyLaneReuse({
        previousContextText: options.previousReviewContextText,
        currentContext: options.currentReviewContext,
        receipt: receipt as unknown as Record<string, unknown>
    });
    const customLaneViolation = getCustomLaneViolation(receipt, options, policyLaneReuseMatches);
    if (customLaneViolation !== null) return refuse(customLaneViolation);

    const reviewer = authenticateReviewReceipt(receipt, bindings, taskId, reviewType);
    if ('reason' in reviewer) return refuse(reviewer.reason);

    const artifact = readPassedReviewArtifact(receipt, sourceEvent, options, {
        receiptPath,
        receiptSha256: reviewer.receiptSha256,
        reviewed,
        allowLegacyMissingExecutionBinding: historicalSchema3ContextReuseHashMatches
    });
    if ('reason' in artifact) return refuse(artifact.reason);

    const remediationPreservedScopeMismatchReason = String(options.remediationPreservedScopeMismatchReason || '').trim() || null;
    const scopeChangedOnlyByPreservingFix = !!remediationPreservedScopeMismatchReason
        && (options.remediationFixBaseTreeStateSha256s ?? []).some((tree) => /^[0-9a-f]{64}$/u.test(tree)
            && (reviewed.reviewTreeStateSha256 === tree || (receipt.reused_existing_review === true && recorded.reviewTreeStateSha256 === tree)));
    const currentReviewScopeSha256 = String(options.reviewScopeFingerprint.review_scope_sha256 || '').trim().toLowerCase() || null;
    const scopeChange = scopeChangedOnlyByPreservingFix ? null
        : getReviewedScopeChange(reviewed, options, currentReviewScopeSha256);
    if (scopeChange) return refuse(scopeChange);

    const telemetry = authenticateReviewTelemetry(receipt, sourceEvent, bindings, reviewer, artifact.reviewArtifactSha256, options);
    if ('reason' in telemetry) return refuse(telemetry.reason);

    // A tolerated scope mismatch may follow a depth the changed scope prescribes, never one the agent chose.
    // The reviewer source of truth cannot change inside a task mode; criteria and contracts are checked on every path.
    const currentReviewDepth = options.currentReviewContext?.depth;
    const scopeTolerantDepth = typeof currentReviewDepth === 'number' && (currentReviewDepth === options.prescribedReviewDepth
        || (!!receiptBoundPreviousContext && currentReviewDepth === receiptBoundPreviousContext.depth));
    const match = matchReviewedContext(options, reviewed, {
        policyLaneReuseMatches: policyLaneReuseMatches || (criteria.matches && matchesAppendedReview(options, receiptBoundPreviousContext)),
        acceptableReuseHashes,
        currentReviewScopeSha256,
        scopeTolerantDepth,
        preservedByRemediation: !!remediationPreservedScopeMismatchReason,
        scopeChangedOnlyByPreservingFix
    });
    const contextViolation = getReviewContextViolation(
        receipt, match, criteria.matches, scopeTolerantDepth, options.currentReviewContextContractBindings);
    if (contextViolation) return refuse(contextViolation);
    return {
        accepted: true,
        evidence: {
            candidate,
            verifiedReceiptPath: source.verifiedReceiptPath,
            receipt,
            reusedFromReceiptPath: bindings.reviewedReceiptPath,
            reusedFromReceiptSha256: bindings.reviewedReceiptSha256,
            reviewerExecutionMode: reviewer.reviewerExecutionMode,
            reviewerIdentity: reviewer.reviewerIdentity,
            historicalReviewerProvenance: reviewer.provenance,
            expectedContextSha256: reviewed.reviewContextSha256,
            expectedContextReuseSha256: reviewed.reviewContextReuseSha256,
            expectedReviewTreeStateSha256: reviewed.reviewTreeStateSha256,
            expectedReviewScopeSha256: reviewed.reviewScopeSha256,
            expectedCodeScopeSha256: reviewed.codeScopeSha256,
            historicalReviewArtifactSha256: artifact.reviewArtifactSha256,
            artifactText: artifact.artifactText,
            ...match,
            historicalSchema3ContextReuseHashMatches,
            authenticatedHistoricalGroupedWindow: telemetry.groupedWindow,
            remediationPreservedScopeMismatchReason
        }
    };
}
