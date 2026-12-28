import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ReviewRemediationReviewContractValidationAuthority } from '../../../../gates/review-remediation/review-remediation-review-contract';
import {
    computeReviewContextReuseHash,
    computeSchema3ReviewContextReuseCompatibilityHash,
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope,
    resolveReviewContextReuseContractBindings,
    resolveReviewReuseClassificationConfig
} from '../../../../gates/review-reuse/review-reuse';
import {
    normalizeReceiptSha256,
    validateHistoricalReviewReuseCandidate,
    type AcceptedReviewReuseCandidateEvidence,
    type HistoricalReviewReuseCandidate,
    type HistoricalReviewReuseRequest
} from '../../../../gates/review-reuse/review-reuse-validation';
import {
    materializeReusedReviewEvidence
} from '../../../../gates/review-reuse/review-reuse-materialization';
import * as gateHelpers from '../../../../gates/shared/helpers';
import { getTaskModeEvidence } from '../../../../gates/task-mode/task-mode';
import { getEffectiveDepthForPostPreflightRules } from '../../../../gates/next-step/next-step-lifecycle-command-builders';
import { markReusedFollowUpTaskOpenLowFindings } from '../../gate-review-handlers/result/review-open-low-findings';
import {
    readTimelineEventsSummary,
    type TimelineEventsSummaryResult
} from './review-context-command-binding';
import {
    serializeReviewContextTelemetry
} from './review-context-telemetry';
import { findLatestTimelineSequence } from '../../../../gates/required-reviews/required-reviews-check-dependencies';
import {
    isCompilePassOfPreflight,
    readCompileEvidenceSummary
} from './review-context-flow-current-pass-reuse';
import {
    getReviewTreeStateSha256FromContext,
    isRecord
} from './review-context-flow-json';
import {
    collectHistoricalReviewReuseCandidates,
    hasFreshCurrentCycleReviewEvidence,
    isRecordedReviewEvidenceLost
} from './review-context-historical-candidates';
import { getOriginalReviewInputsRejection } from './review-context-historical-reviewed-inputs';
import { evaluateTestOnlyDeltaReuseEligibility } from './review-context-test-only-delta-reuse';

export interface ReviewReuseResult {
    reused: boolean;
    receiptPath: string | null;
    reviewerExecutionMode: string | null;
    reviewerIdentity: string | null;
    reason: string;
    suiteBindingRejected?: boolean;
}

interface HistoricalReviewReuseOptions {
    reviewExecutionValidationAuthority?: ReviewRemediationReviewContractValidationAuthority | null;
    repoRoot: string;
    taskId: string;
    reviewType: string;
    preflightPath: string;
    preflightPayload: Record<string, unknown>;
    reviewContextPath: string;
    previousReviewContextReuseSha256?: string | null;
    previousReviewContextText?: string | null;
    timelineEventsSummary?: TimelineEventsSummaryResult | null;
    remediationPreservedScopeMismatchReason?: string | null;
    remediationFixBaseTreeStateSha256s?: readonly string[] | null;
}

/** The depth the current classification prescribes, resolved exactly as next-step resolves the review depth. */
function resolvePrescribedReviewDepth(repoRoot: string, taskId: string, preflightPayload: Record<string, unknown>): number {
    let taskMode: Record<string, unknown> | null = null;
    try {
        taskMode = getTaskModeEvidence(repoRoot, taskId) as unknown as Record<string, unknown>;
    } catch {
        taskMode = null;
    }
    return getEffectiveDepthForPostPreflightRules(preflightPayload, taskMode);
}

/** The scope an earlier review must match now, or the refusal when a file it would compare is gone. */
function fingerprintCurrentReviewScope(reviewType: string, preflightPayload: Record<string, unknown>, repoRoot: string) {
    const classificationConfig = resolveReviewReuseClassificationConfig(preflightPayload, repoRoot);
    const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(
        reviewType,
        preflightPayload,
        repoRoot,
        classificationConfig
    );
    if (codeScopeFingerprint.missing_non_test_files.length > 0) {
        return { refusal: `missing non-test scope file(s): ${codeScopeFingerprint.missing_non_test_files.join(', ')}` };
    }
    const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(
        preflightPayload,
        repoRoot,
        classificationConfig
    );
    if (reviewScopeFingerprint.missing_review_relevant_files.length > 0) {
        return { refusal: `missing review-relevant scope file(s): ${reviewScopeFingerprint.missing_review_relevant_files.join(', ')}` };
    }
    return { refusal: null, classificationConfig, codeScopeFingerprint, reviewScopeFingerprint };
}

type CurrentReviewScope = Extract<ReturnType<typeof fingerprintCurrentReviewScope>, { refusal: null }>;

/** The compiled cycle an earlier review would be reused in, or the refusal when this cycle must be reviewed afresh. */
function readReusableReviewCycle(options: HistoricalReviewReuseOptions) {
    const compileEvidence = readCompileEvidenceSummary(options.repoRoot, options.taskId);
    const currentPreflightHash = String(gateHelpers.fileSha256(options.preflightPath) || '').trim().toLowerCase() || null;
    if (!isCompilePassOfPreflight(compileEvidence, options.preflightPath, currentPreflightHash)) {
        return { refusal: 'compile evidence is missing, failed, or bound to a different preflight artifact' };
    }
    const timelinePath = gateHelpers.joinOrchestratorPath(options.repoRoot, path.join('runtime', 'task-events', `${options.taskId}.jsonl`));
    const timelineEvents = options.timelineEventsSummary?.events || readTimelineEventsSummary(timelinePath).events;
    if (isRecordedReviewEvidenceLost(timelineEvents, options.reviewType)) {
        return { refusal: 'receipt-bound review evidence was lost; this lane requires a fresh ordered review before historical reuse' };
    }
    const latestCompilePassSequence = findLatestTimelineSequence(
        timelineEvents,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
    );
    if (latestCompilePassSequence == null) {
        return { refusal: 'task timeline has no compile pass before the current review cycle' };
    }
    if (hasFreshCurrentCycleReviewEvidence(timelineEvents, options.reviewType, latestCompilePassSequence)) {
        return { refusal: 'current review cycle already has fresh routing or review-recorded evidence for this review type' };
    }
    return { refusal: null, currentPreflightHash, timelineEvents, latestCompilePassSequence };
}

/** The context just built for this review, with every hash an earlier review is compared against. */
function readCurrentReviewContext(reviewContextPath: string) {
    const currentReviewContext = JSON.parse(fs.readFileSync(reviewContextPath, 'utf8')) as Record<string, unknown>;
    return {
        currentReviewContext,
        currentReviewContextSha256: String(gateHelpers.fileSha256(reviewContextPath) || '').trim().toLowerCase() || null,
        currentReviewTreeStateSha256: getReviewTreeStateSha256FromContext(currentReviewContext),
        currentContextReuseSha256: String(computeReviewContextReuseHash(currentReviewContext) || '').trim().toLowerCase() || null,
        currentSchema3ContextReuseSha256: String(
            computeSchema3ReviewContextReuseCompatibilityHash(currentReviewContext) || ''
        ).trim().toLowerCase() || null,
        currentReviewContextContractBindings: resolveReviewContextReuseContractBindings(currentReviewContext)
    };
}

interface CurrentReview {
    /** What every earlier review is compared against, read once for all of them. */
    comparison: Omit<HistoricalReviewReuseRequest, 'candidate'>
        & Pick<Required<HistoricalReviewReuseRequest>, 'currentReviewContext'>;
    currentReviewTreeStateSha256: string | null;
    testOnlyDeltaReason: string;
}

function describeCurrentReview(
    options: HistoricalReviewReuseOptions,
    { classificationConfig, codeScopeFingerprint, reviewScopeFingerprint }: CurrentReviewScope,
    cycle: Pick<HistoricalReviewReuseRequest, 'timelineEvents' | 'latestCompilePassSequence'>
): CurrentReview {
    const { repoRoot, taskId, reviewType, preflightPayload } = options;
    const { currentReviewTreeStateSha256, ...currentContext } = readCurrentReviewContext(options.reviewContextPath);
    const prescribedReviewDepth = resolvePrescribedReviewDepth(repoRoot, taskId, preflightPayload);
    const testOnlyDeltaReuseEligibility = evaluateTestOnlyDeltaReuseEligibility({
        repoRoot,
        taskId,
        reviewType,
        preflightPath: options.preflightPath,
        preflightPayload,
        currentReviewContext: currentContext.currentReviewContext,
        codeScopeFingerprint,
        classificationConfig,
        timelineEventsSummary: options.timelineEventsSummary
    });
    return {
        comparison: {
            repoRoot,
            taskId,
            reviewType,
            preflightPayload,
            previousReviewContextText: options.previousReviewContextText,
            ...currentContext,
            prescribedReviewDepth,
            timelineEvents: cycle.timelineEvents,
            latestCompilePassSequence: cycle.latestCompilePassSequence,
            nonTestReviewScope: isNonTestReviewScope(reviewType),
            codeScopeFingerprint,
            reviewScopeFingerprint,
            hasCurrentCodeScope: codeScopeFingerprint.non_test_changed_files.length > 0,
            hasCurrentReviewScope: reviewScopeFingerprint.review_relevant_changed_files.length > 0,
            currentCodeScopeSha256: normalizeReceiptSha256(codeScopeFingerprint.code_scope_sha256),
            allowTestOnlyDeltaContextMismatch: testOnlyDeltaReuseEligibility.allowed,
            remediationPreservedScopeMismatchReason: options.remediationPreservedScopeMismatchReason || null,
            remediationFixBaseTreeStateSha256s: options.remediationFixBaseTreeStateSha256s || null
        },
        currentReviewTreeStateSha256,
        testOnlyDeltaReason: testOnlyDeltaReuseEligibility.reason
    };
}

/** Reuses one earlier review for the current cycle, or explains why it cannot replace a fresh one. */
async function tryReuseCandidate(
    candidate: HistoricalReviewReuseCandidate,
    options: HistoricalReviewReuseOptions,
    { comparison, currentReviewTreeStateSha256 }: CurrentReview,
    target: { artifactPath: string; receiptPath: string; currentPreflightHash: string | null },
    delegatesToPerformanceReview: boolean
): Promise<{ evidence: AcceptedReviewReuseCandidateEvidence } | { rejection: string; suiteBindingRejected: boolean }> {
    const { repoRoot, taskId, reviewType, reviewContextPath } = options;
    const validation = validateHistoricalReviewReuseCandidate({ candidate, ...comparison });
    if (!validation.accepted) {
        return { rejection: validation.reason, suiteBindingRejected: false };
    }
    const evidence = validation.evidence;
    const inputsRejection = getOriginalReviewInputsRejection({
        repoRoot,
        taskId,
        reviewType,
        reviewContextPath,
        previousReviewContextText: options.previousReviewContextText,
        currentReviewContext: comparison.currentReviewContext,
        evidence,
        delegatesToPerformanceReview
    });
    if (inputsRejection) {
        return { rejection: inputsRejection.reason, suiteBindingRejected: inputsRejection.suiteBindingRejected };
    }
    const materialized = await serializeReviewContextTelemetry(
        gateHelpers.joinOrchestratorPath(repoRoot, ''),
        taskId,
        () => materializeReusedReviewEvidence({
            ...evidence,
            ...target,
            reviewExecutionValidationAuthority: options.reviewExecutionValidationAuthority,
            repoRoot,
            taskId,
            reviewType,
            preflightPath: options.preflightPath,
            preflightPayload: options.preflightPayload,
            reviewContextPath,
            nonTestReviewScope: comparison.nonTestReviewScope,
            codeScopeFingerprint: comparison.codeScopeFingerprint,
            reviewScopeFingerprint: comparison.reviewScopeFingerprint,
            currentReviewContextSha256: comparison.currentReviewContextSha256,
            currentReviewTreeStateSha256,
            currentContextReuseSha256: comparison.currentContextReuseSha256,
            contextContractBindingsRequired:
                !evidence.contextHashMatches && !evidence.receiptContextReuseHashMatches,
            currentReviewContextContractBindings: comparison.currentReviewContextContractBindings
        })
    );
    return materialized.materialized
        ? { evidence }
        : {
            rejection: materialized.reason || 'current-cycle review reuse evidence could not be materialized',
            suiteBindingRejected: false
        };
}

function describeAcceptedReuse(
    evidence: AcceptedReviewReuseCandidateEvidence,
    testOnlyDeltaReason: string,
    candidateRejections: readonly string[],
    delegatedPerformanceFiles: readonly string[]
): string {
    const { candidate } = evidence;
    const latestReceiptRejection = candidate.sourceKind === 'historical_review_recorded'
        ? candidateRejections.find((entry) => entry.startsWith('latest mutable receipt '))
        : null;
    return (
        evidence.testOnlyDeltaContextMismatch
            ? `accepted: non-test review reused because ${testOnlyDeltaReason}; review context changed only by test delta, but non-test code scope matches prior independent PASS review`
            : evidence.remediationPreservedScopeMismatch
            ? `accepted: non-test review reused because ${evidence.remediationPreservedScopeMismatchReason}; classified remediation preserved this review type despite context/scope hash changes`
            : evidence.contextHashMatches
            ? 'accepted: exact review context hash and scope evidence match prior independent PASS review'
            : 'accepted: review context reuse hash and scope evidence match prior independent PASS review'
    ) + `; matched ${candidate.sourceDescription} from ${gateHelpers.normalizePath(evidence.verifiedReceiptPath || candidate.sourceReceiptPath)}` + (
        latestReceiptRejection
            ? `; rejected latest mutable receipt: ${latestReceiptRejection}`
            : ''
    ) + (
        delegatedPerformanceFiles.length > 0
            ? `; non-runtime performance support file(s) delegated to required performance review: ${delegatedPerformanceFiles.join(', ')}`
            : ''
    );
}

export async function tryReuseReviewEvidence(options: HistoricalReviewReuseOptions): Promise<ReviewReuseResult> {
    const { repoRoot, taskId, reviewType, preflightPath, preflightPayload } = options;
    const reject = (reason: string): ReviewReuseResult => ({
        reused: false,
        receiptPath: null,
        reviewerExecutionMode: null,
        reviewerIdentity: null,
        reason
    });
    if (!options.previousReviewContextReuseSha256) {
        return reject('prior authenticated review context is missing or corrupt; fresh ordered review is required, not reconstruction of historical bindings');
    }
    const currentScope = fingerprintCurrentReviewScope(reviewType, preflightPayload, repoRoot);
    if (currentScope.refusal !== null) {
        return reject(currentScope.refusal);
    }
    const cycle = readReusableReviewCycle(options);
    if (cycle.refusal !== null) {
        return reject(cycle.refusal);
    }

    const reviewsRoot = path.dirname(preflightPath);
    const artifactPath = path.join(reviewsRoot, `${taskId}-${reviewType}.md`);
    const receiptPath = artifactPath.replace(/\.md$/, '-receipt.json');
    const { candidates, latestReceiptReadFailure } = collectHistoricalReviewReuseCandidates({
        repoRoot, taskId, reviewType, receiptPath, artifactPath,
        timelineEvents: cycle.timelineEvents, latestCompilePassSequence: cycle.latestCompilePassSequence
    });
    if (candidates.length === 0) {
        return reject(latestReceiptReadFailure || 'no historical review evidence exists for this review type');
    }

    const requiredReviews = preflightPayload.required_reviews;
    const delegatedPerformanceFiles = reviewType === 'code'
        ? currentScope.codeScopeFingerprint.performance_support_changed_files || []
        : [];
    if (delegatedPerformanceFiles.length > 0 && !(isRecord(requiredReviews) && requiredReviews.performance === true)) {
        return reject(
            'code review reuse saw non-runtime performance support file(s), but performance review is not required: ' +
            `${delegatedPerformanceFiles.join(', ')}`
        );
    }
    const current = describeCurrentReview(options, currentScope, cycle);

    const candidateRejections: string[] = [];
    let suiteBindingRejected = false;
    for (const candidate of candidates) {
        const attempt = await tryReuseCandidate(
            candidate,
            options,
            current,
            { artifactPath, receiptPath, currentPreflightHash: cycle.currentPreflightHash },
            delegatedPerformanceFiles.length > 0
        );
        if ('rejection' in attempt) {
            suiteBindingRejected ||= attempt.suiteBindingRejected;
            candidateRejections.push(`${candidate.sourceDescription}: ${attempt.rejection}`);
            continue;
        }
        markReusedFollowUpTaskOpenLowFindings(repoRoot, taskId, reviewType, receiptPath, preflightPayload);
        return {
            reused: true,
            receiptPath: gateHelpers.normalizePath(receiptPath),
            reviewerExecutionMode: attempt.evidence.reviewerExecutionMode,
            reviewerIdentity: attempt.evidence.reviewerIdentity,
            reason: describeAcceptedReuse(
                attempt.evidence,
                current.testOnlyDeltaReason,
                candidateRejections,
                delegatedPerformanceFiles
            )
        };
    }
    const rejectionSummary = candidateRejections.slice(0, 4).join('; ');
    return { ...reject(
        `no reusable historical PASS review evidence matched current scope` +
        (latestReceiptReadFailure ? `; latest receipt: ${latestReceiptReadFailure}` : '') +
        (rejectionSummary ? `; checked candidates: ${rejectionSummary}` : '')
    ), ...(suiteBindingRejected ? { suiteBindingRejected } : {}) };
}
