import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    normalizeReviewerExecutionMode,
    type ReviewReceipt
} from '../../../../gate-runtime/review-context';
import { readReviewArtifactJsonFile } from '../../../../gate-runtime/review-artifacts';
import { findLatestTimelineSequence } from '../../../../gates/required-reviews/required-reviews-check-dependencies';
import {
    type ReviewDependencyTimelineEvent
} from '../../../../gates/review/review-dependencies';
import {
    computeReviewRelevantScopeFingerprint,
    computeReviewReuseCodeScopeFingerprint,
    isNonTestReviewScope
} from '../../../../gates/review-reuse/review-reuse';
import { artifactHasPassVerdict } from '../../../../gates/review-reuse/review-reuse-historical-verdict';
import { reviewEvidenceRequiresFindingsValidation } from '../../../../gates/review-remediation/review-remediation-review-contract';
import * as gateHelpers from '../../../../gates/shared/helpers';
import {
    readTimelineEventsSummary,
    type TimelineEventsSummaryResult
} from './review-context-command-binding';
import {
    authenticateCurrentReviewContext,
    type AuthenticatedCurrentReviewContext,
    type CurrentReviewRequest
} from './review-context-current-pass-context';
import {
    authenticateCurrentPassFindings,
    type CurrentPassFindingsEvidence,
    type CurrentReviewBindings
} from './review-context-current-pass-findings';
import { findFreshReviewRecording, getReusedRecordingRejection } from './review-context-current-pass-recording';
import {
    getTokenEconomyActiveFromContext,
    isRecord,
    normalizeLowerText,
    normalizeOptionalSha256,
    readJsonRecord
} from './review-context-flow-json';

export interface CurrentPassReviewEvidenceResult {
    accepted: boolean;
    reason: string;
    reviewContextPath: string;
    ruleContextArtifactPath: string | null;
    tokenEconomyActive: boolean | null;
    preflightSha256: string | null;
    reviewContextSha256: string | null;
    receiptPath: string | null;
    receiptSha256: string | null;
    reviewArtifactPath: string | null;
    reviewArtifactSha256: string | null;
    findingsValidationArtifactPath: string | null;
    findingsValidationArtifactSha256: string | null;
    findingsDispositionArtifactPath: string | null;
    findingsDispositionArtifactSha256: string | null;
    findingsValidationRequired: boolean;
    reviewerExecutionMode: string | null;
    reviewerIdentity: string | null;
    reusedExistingReview: boolean;
    reviewRecordedSequence: number | null;
    reviewRecordedEventSha256: string | null;
    remediationMode: string | null;
    remediationAuthoritativeDecisionSha256: string | null;
    remediationClassificationSha256: string | null;
    remediationAuthorityEligible: boolean;
    requiresCurrentCycleMaterialization?: boolean;
}

export interface CompileEvidenceSummary {
    status: string | null;
    preflightPath: string | null;
    preflightHashSha256: string | null;
}

export function readCompileEvidenceSummary(repoRoot: string, taskId: string): CompileEvidenceSummary {
    const compileEvidencePath = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews', `${taskId}-compile-gate.json`));
    if (!fs.existsSync(compileEvidencePath) || !fs.statSync(compileEvidencePath).isFile()) {
        return {
            status: null,
            preflightPath: null,
            preflightHashSha256: null
        };
    }
    try {
        const parsed = readReviewArtifactJsonFile(compileEvidencePath) as Record<string, unknown>;
        return {
            status: String(parsed.status || '').trim() || null,
            preflightPath: gateHelpers.normalizePath(parsed.preflight_path),
            preflightHashSha256: String(parsed.preflight_hash_sha256 || '').trim().toLowerCase() || null
        };
    } catch {
        return {
            status: null,
            preflightPath: null,
            preflightHashSha256: null
        };
    }
}

export function isCompilePassOfPreflight(
    compileEvidence: CompileEvidenceSummary,
    preflightPath: string,
    preflightSha256: string | null
): boolean {
    return compileEvidence.status === 'PASSED'
        && compileEvidence.preflightPath === gateHelpers.normalizePath(preflightPath)
        && compileEvidence.preflightHashSha256 === preflightSha256;
}

interface CurrentPassReviewOptions extends CurrentReviewRequest {
    timelineEventsSummary?: TimelineEventsSummaryResult | null;
}

function rejectCurrentPassReview(reviewContextPath: string, reason: string): CurrentPassReviewEvidenceResult {
    return {
        accepted: false,
        reason,
        reviewContextPath: gateHelpers.normalizePath(reviewContextPath),
        ruleContextArtifactPath: null,
        tokenEconomyActive: null,
        preflightSha256: null,
        reviewContextSha256: null,
        receiptPath: null,
        receiptSha256: null,
        reviewArtifactPath: null,
        reviewArtifactSha256: null,
        findingsValidationArtifactPath: null,
        findingsValidationArtifactSha256: null,
        findingsDispositionArtifactPath: null,
        findingsDispositionArtifactSha256: null,
        findingsValidationRequired: false,
        reviewerExecutionMode: null,
        reviewerIdentity: null,
        reusedExistingReview: false,
        reviewRecordedSequence: null,
        reviewRecordedEventSha256: null,
        remediationMode: null,
        remediationAuthoritativeDecisionSha256: null,
        remediationClassificationSha256: null,
        remediationAuthorityEligible: false
    };
}

function resolveCurrentScopeHashes(
    options: CurrentReviewRequest
): Pick<CurrentReviewBindings, 'scopeSha256' | 'reviewScopeSha256' | 'codeScopeSha256'> | { rejection: string } {
    const { repoRoot, reviewType, preflightPayload } = options;
    const reviewScopeFingerprint = computeReviewRelevantScopeFingerprint(preflightPayload, repoRoot);
    if (reviewScopeFingerprint.missing_review_relevant_files.length > 0) {
        return { rejection: `missing review-relevant scope file(s): ${reviewScopeFingerprint.missing_review_relevant_files.join(', ')}` };
    }
    const codeScopeFingerprint = computeReviewReuseCodeScopeFingerprint(reviewType, preflightPayload, repoRoot);
    if (codeScopeFingerprint.missing_non_test_files.length > 0) {
        return { rejection: `missing non-test scope file(s): ${codeScopeFingerprint.missing_non_test_files.join(', ')}` };
    }
    const metrics = isRecord(preflightPayload.metrics) ? preflightPayload.metrics : {};
    return {
        scopeSha256: normalizeOptionalSha256(metrics.scope_sha256 || metrics.changed_files_sha256),
        reviewScopeSha256: normalizeOptionalSha256(reviewScopeFingerprint.review_scope_sha256),
        codeScopeSha256: isNonTestReviewScope(reviewType)
            ? normalizeOptionalSha256(codeScopeFingerprint.code_scope_sha256)
            : null
    };
}

function receiptMatchesCurrentReview(
    receipt: ReviewReceipt,
    taskId: string,
    reviewType: string,
    current: CurrentReviewBindings
): boolean {
    return String(receipt.task_id || '').trim() === taskId
        && normalizeLowerText(receipt.review_type) === normalizeLowerText(reviewType)
        && String(receipt.trust_level || '').trim() === 'INDEPENDENT_AUDITED'
        && normalizeOptionalSha256(receipt.preflight_sha256) === current.preflightSha256
        && normalizeOptionalSha256(receipt.scope_sha256) === current.scopeSha256
        && normalizeOptionalSha256(receipt.review_scope_sha256) === current.reviewScopeSha256
        && normalizeOptionalSha256(receipt.review_context_sha256) === current.reviewContextSha256
        && normalizeOptionalSha256(receipt.review_tree_state_sha256) === current.reviewTreeStateSha256
        && normalizeOptionalSha256(receipt.review_artifact_sha256) === current.reviewArtifactSha256
        && (!isNonTestReviewScope(reviewType)
            || normalizeOptionalSha256(receipt.code_scope_sha256) === current.codeScopeSha256);
}

interface AuthenticatedCurrentReceipt {
    receipt: ReviewReceipt;
    current: CurrentReviewBindings;
    findingsValidationRequired: boolean;
    findingsEvidence: CurrentPassFindingsEvidence | null;
}

interface CurrentCycleRecording {
    receiptSha256: string | null;
    reviewerExecutionMode: string;
    reviewerIdentity: string;
    /** Null when the receipt reuses an earlier review. */
    reviewRecorded: { sequence: number; eventSha256: string } | null;
}

/** Accepts the recorded PASS of this review when its receipt, artifact and findings bind to the current review. */
function authenticateCurrentPassReceipt(
    options: CurrentReviewRequest,
    context: Pick<AuthenticatedCurrentReviewContext, 'reviewContext' | 'reviewContextSha256' | 'reviewTreeStateSha256'>,
    preflightSha256: string | null,
    artifactPath: string,
    receiptPath: string
): AuthenticatedCurrentReceipt | { rejection: string } {
    const { repoRoot, taskId, reviewType, preflightPath, preflightPayload, reviewContextPath } = options;
    const { reviewContext, reviewContextSha256, reviewTreeStateSha256 } = context;
    const receipt = readJsonRecord(receiptPath) as ReviewReceipt | null;
    if (!receipt) {
        return { rejection: `review receipt is missing or corrupt at ${gateHelpers.normalizePath(receiptPath)}` };
    }
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return { rejection: `review artifact is missing at ${gateHelpers.normalizePath(artifactPath)}` };
    }
    const artifactText = fs.readFileSync(artifactPath, 'utf8');
    const artifactSha256 = normalizeOptionalSha256(gateHelpers.fileSha256(artifactPath));
    const scopeHashes = resolveCurrentScopeHashes(options);
    if ('rejection' in scopeHashes) {
        return scopeHashes;
    }
    const current: CurrentReviewBindings = {
        reviewContextPath, reviewContextSha256, reviewTreeStateSha256,
        preflightPath, preflightSha256, ...scopeHashes,
        reviewArtifactPath: artifactPath, reviewArtifactSha256: artifactSha256
    };
    const findingsValidationRequired = reviewEvidenceRequiresFindingsValidation(
        receipt as unknown as Record<string, unknown>,
        reviewContext
    );
    let findingsEvidence: CurrentPassFindingsEvidence | null = null;
    if (findingsValidationRequired) {
        const findings = authenticateCurrentPassFindings({
            repoRoot, taskId, reviewType, preflightPayload, reviewContext, receipt, receiptPath, current
        });
        if ('rejection' in findings) {
            return findings;
        }
        findingsEvidence = findings;
    } else if (!artifactHasPassVerdict(reviewType, artifactText)) {
        return { rejection: 'review artifact does not contain an accepted PASS verdict token' };
    }
    if (!receiptMatchesCurrentReview(receipt, taskId, reviewType, current)) {
        return { rejection: 'review receipt bindings do not match the current preflight, scope, context, tree-state, or artifact hash' };
    }
    return { receipt, current, findingsValidationRequired, findingsEvidence };
}

/** Finds the trusted reviewer of the receipt and the record the current cycle holds for it, or explains the refusal. */
function authenticateCurrentCycleRecording(
    options: Pick<CurrentReviewRequest, 'repoRoot' | 'taskId' | 'reviewType'>,
    timeline: { timelineEvents: ReviewDependencyTimelineEvent[]; latestCompilePassSequence: number },
    receiptPath: string,
    { receipt, current }: Pick<AuthenticatedCurrentReceipt, 'receipt' | 'current'>
): CurrentCycleRecording | { rejection: string } {
    const receiptSha256 = normalizeOptionalSha256(gateHelpers.fileSha256(receiptPath));
    const reviewerExecutionMode = normalizeReviewerExecutionMode(receipt.reviewer_execution_mode);
    const reviewerIdentity = String(receipt.reviewer_identity || '').trim() || null;
    if (!reviewerExecutionMode || !reviewerIdentity) {
        return { rejection: 'review receipt is missing a trusted reviewer execution mode or identity' };
    }
    const recordingOptions = {
        repoRoot: options.repoRoot, taskId: options.taskId, reviewType: options.reviewType, ...timeline,
        receipt, receiptPath, receiptSha256, reviewerExecutionMode, reviewerIdentity, current
    };
    const reviewer = { receiptSha256, reviewerExecutionMode, reviewerIdentity };
    if (receipt.reused_existing_review === true) {
        const rejection = getReusedRecordingRejection(recordingOptions);
        return rejection !== null ? { rejection } : { ...reviewer, reviewRecorded: null };
    }
    const recording = findFreshReviewRecording(recordingOptions);
    return 'rejection' in recording ? recording : { ...reviewer, reviewRecorded: recording };
}

export function tryAcceptCurrentPassReviewEvidence(options: CurrentPassReviewOptions): CurrentPassReviewEvidenceResult {
    const { repoRoot, taskId, reviewType, preflightPath, reviewContextPath } = options;
    const reject = (reason: string): CurrentPassReviewEvidenceResult => rejectCurrentPassReview(reviewContextPath, reason);
    const currentPreflightHash = normalizeOptionalSha256(gateHelpers.fileSha256(preflightPath));
    if (!isCompilePassOfPreflight(readCompileEvidenceSummary(repoRoot, taskId), preflightPath, currentPreflightHash)) {
        return reject('current compile evidence is missing, failed, or bound to a different preflight artifact');
    }
    const timelinePath = gateHelpers.joinOrchestratorPath(repoRoot, path.join('runtime', 'task-events', `${taskId}.jsonl`));
    const timelineEvents = options.timelineEventsSummary?.events || readTimelineEventsSummary(timelinePath).events;
    const latestCompilePassSequence = findLatestTimelineSequence(
        timelineEvents,
        (entry) => entry.event_type === 'COMPILE_GATE_PASSED'
    );
    if (latestCompilePassSequence == null) {
        return reject('task timeline has no compile pass before the current review cycle');
    }
    const reviewsRoot = path.dirname(preflightPath);
    const artifactPath = path.join(reviewsRoot, `${taskId}-${reviewType}.md`);
    const receiptPath = artifactPath.replace(/\.md$/, '-receipt.json');
    const context = authenticateCurrentReviewContext(options, currentPreflightHash, receiptPath);
    if ('rejection' in context) {
        return reject(context.rejection);
    }
    const { reviewContext, reviewExecution } = context;
    const recorded = authenticateCurrentPassReceipt(options, context, currentPreflightHash, artifactPath, receiptPath);
    if ('rejection' in recorded) {
        return reject(recorded.rejection);
    }
    const { receipt, current, findingsEvidence } = recorded;
    const recording = authenticateCurrentCycleRecording(
        options, { timelineEvents, latestCompilePassSequence }, receiptPath, recorded
    );
    if ('rejection' in recording) {
        return reject(recording.rejection);
    }

    return {
        accepted: true,
        reason: 'accepted: existing current-cycle independent PASS review evidence matches current preflight, scope, tree-state, context, receipt, artifact, and launch bindings; review context rebuild skipped',
        reviewContextPath: gateHelpers.normalizePath(reviewContextPath),
        ruleContextArtifactPath: gateHelpers.normalizePath(context.promptPath),
        tokenEconomyActive: getTokenEconomyActiveFromContext(reviewContext),
        preflightSha256: currentPreflightHash,
        reviewContextSha256: current.reviewContextSha256,
        receiptPath: gateHelpers.normalizePath(receiptPath),
        receiptSha256: recording.receiptSha256,
        reviewArtifactPath: gateHelpers.normalizePath(artifactPath),
        reviewArtifactSha256: current.reviewArtifactSha256,
        findingsValidationArtifactPath: findingsEvidence?.findingsValidationArtifactPath ?? null,
        findingsValidationArtifactSha256: findingsEvidence?.findingsValidationArtifactSha256 ?? null,
        findingsDispositionArtifactPath: findingsEvidence?.findingsDispositionArtifactPath ?? null,
        findingsDispositionArtifactSha256: findingsEvidence?.findingsDispositionArtifactSha256 ?? null,
        findingsValidationRequired: recorded.findingsValidationRequired,
        reviewerExecutionMode: recording.reviewerExecutionMode,
        reviewerIdentity: recording.reviewerIdentity,
        reusedExistingReview: receipt.reused_existing_review === true,
        reviewRecordedSequence: recording.reviewRecorded?.sequence ?? null,
        reviewRecordedEventSha256: recording.reviewRecorded?.eventSha256 ?? null,
        requiresCurrentCycleMaterialization: context.requiresCurrentCycleMaterialization,
        remediationMode: String(reviewExecution?.mode || '').trim().toUpperCase() || null,
        remediationAuthoritativeDecisionSha256: normalizeOptionalSha256(
            reviewExecution?.authoritative_decision_sha256
        ),
        remediationClassificationSha256: normalizeOptionalSha256(reviewExecution?.classification_sha256),
        remediationAuthorityEligible: Boolean(
            reviewExecution && String(reviewExecution.source || '').trim() !== 'initial_full'
        )
    };
}
