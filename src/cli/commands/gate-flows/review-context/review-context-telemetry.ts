import * as fs from 'node:fs';
import { readJsonFile } from '../../../../core/json';
import { isPlainRecord } from '../../../../core/records';
import {
    appendMandatoryTaskEventAsync,
    taskEventAppendHasBlockingFailure,
    type TaskEventAppendResult
} from '../../../../gate-runtime/task-events';
import {
    emitSkillReferenceLoadedEventAsync,
    emitSkillSelectedEventAsync
} from '../../../../runtime/skill-telemetry';
import * as gateHelpers from '../../../../gates/shared/helpers';
import type { ReviewSkillBinding } from '../../../../gates/review-context/review-context-artifacts';
import { reviewEvidenceRequiresFindingsValidation } from '../../../../gates/review-remediation/review-remediation-review-contract';
import type { CurrentPassReviewEvidenceResult } from './review-context-flow-current-pass-reuse';

const REVIEW_CONTEXT_TELEMETRY_LOCK_TIMEOUT_MS = 30000;
const REVIEW_CONTEXT_TELEMETRY_LOCK_RETRY_MS = 10;
const reviewContextTelemetryQueues = new Map<string, Promise<void>>();

function parsePositiveInteger(value: unknown, fallback: number): number {
    const parsed = Number.parseInt(String(value ?? '').trim(), 10);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function assertReviewPreparationTelemetryCommitted(result: TaskEventAppendResult | null, eventType: string): void {
    if (result && !taskEventAppendHasBlockingFailure(result, false)) {
        return;
    }

    const diagnostics = result
        ? (
            result.warnings.length > 0
                ? result.warnings.join(' | ')
                : `commit_status=${result.commit_status}`
        )
        : 'append returned null';
    throw new Error(`Required review-context telemetry '${eventType}' append failed: ${diagnostics}`);
}

export async function serializeReviewContextTelemetry<T>(
    orchestratorRoot: string,
    taskId: string,
    work: () => Promise<T>
): Promise<T> {
    const queueKey = `${gateHelpers.normalizePath(orchestratorRoot)}::${taskId}`;
    const previous = reviewContextTelemetryQueues.get(queueKey) || Promise.resolve();
    let releaseQueue!: () => void;
    const queued = previous.catch(() => undefined).then(() => new Promise<void>((resolve) => {
        releaseQueue = resolve;
    }));
    reviewContextTelemetryQueues.set(queueKey, queued);

    try {
        await previous.catch(() => undefined);
        return await work();
    } finally {
        releaseQueue();
        if (reviewContextTelemetryQueues.get(queueKey) === queued) {
            reviewContextTelemetryQueues.delete(queueKey);
        }
    }
}

function buildTelemetryAppendOptions(options: {
    telemetryLockTimeoutMs?: unknown;
    telemetryLockRetryMs?: unknown;
}): {
    passThru: true;
    lockTimeoutMs: number;
    lockRetryMs: number;
} {
    return {
        passThru: true,
        lockTimeoutMs: parsePositiveInteger(options.telemetryLockTimeoutMs, REVIEW_CONTEXT_TELEMETRY_LOCK_TIMEOUT_MS),
        lockRetryMs: parsePositiveInteger(options.telemetryLockRetryMs, REVIEW_CONTEXT_TELEMETRY_LOCK_RETRY_MS)
    };
}

type CurrentPassReviewEvidence = Omit<
    CurrentPassReviewEvidenceResult,
    'accepted' | 'reason' | 'reviewContextPath' | 'ruleContextArtifactPath' | 'tokenEconomyActive'
>;

interface CurrentPassReuseTelemetryOptions {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    depth: number;
    preflightPath: string;
    reviewContextPath: string;
    ruleContextArtifactPath: string | null;
    currentPassReviewEvidence: CurrentPassReviewEvidence;
    telemetryLockTimeoutMs?: unknown;
    telemetryLockRetryMs?: unknown;
}

interface CurrentPassEvidenceHashes {
    preflightSha256: string;
    reviewContextSha256: string;
    receiptSha256: string;
    reviewArtifactSha256: string;
    findingsValidationArtifactSha256: string | null;
    findingsDispositionArtifactSha256: string | null;
}

/** Hashes the accepted evidence again: what the event names must still be what was authenticated. */
function hashUnchangedEvidence(
    preflightPath: string,
    reviewContextPath: string,
    evidence: CurrentPassReviewEvidence
): CurrentPassEvidenceHashes {
    const preflightSha256 = gateHelpers.fileSha256(preflightPath);
    const reviewContextSha256 = gateHelpers.fileSha256(reviewContextPath);
    const receiptSha256 = evidence.receiptPath
        ? gateHelpers.fileSha256(evidence.receiptPath)
        : null;
    const reviewArtifactSha256 = evidence.reviewArtifactPath
        ? gateHelpers.fileSha256(evidence.reviewArtifactPath)
        : null;
    const findingsValidationArtifactSha256 = evidence.findingsValidationArtifactPath
        ? gateHelpers.fileSha256(evidence.findingsValidationArtifactPath)
        : null;
    const findingsDispositionArtifactSha256 = evidence.findingsDispositionArtifactPath
        ? gateHelpers.fileSha256(evidence.findingsDispositionArtifactPath)
        : null;
    if (!preflightSha256 || !reviewContextSha256 || !receiptSha256 || !reviewArtifactSha256) {
        throw new Error(
            'Current PASS review context reuse telemetry requires readable preflight, context, receipt, and review artifact hashes.'
        );
    }
    if (
        preflightSha256 !== evidence.preflightSha256
        || reviewContextSha256 !== evidence.reviewContextSha256
        || receiptSha256 !== evidence.receiptSha256
        || reviewArtifactSha256 !== evidence.reviewArtifactSha256
        || findingsValidationArtifactSha256 !== evidence.findingsValidationArtifactSha256
        || findingsDispositionArtifactSha256 !== evidence.findingsDispositionArtifactSha256
    ) {
        throw new Error(
            'Current PASS review context reuse telemetry requires unchanged authenticated evidence hashes.'
        );
    }
    return {
        preflightSha256, reviewContextSha256, receiptSha256, reviewArtifactSha256,
        findingsValidationArtifactSha256, findingsDispositionArtifactSha256
    };
}

/** The findings evidence must be complete when the bound review output calls for it, and absent when it does not. */
function assertFindingsEvidenceMatchesReviewOutput(
    reviewContextPath: string,
    evidence: CurrentPassReviewEvidence,
    { findingsValidationArtifactSha256, findingsDispositionArtifactSha256 }: CurrentPassEvidenceHashes
): void {
    let receipt: unknown;
    let reviewContext: unknown;
    try {
        receipt = readJsonFile(evidence.receiptPath || '');
        reviewContext = readJsonFile(reviewContextPath);
    } catch {
        throw new Error(
            'Current PASS review context reuse telemetry requires readable receipt and review context JSON.'
        );
    }
    if (!isPlainRecord(receipt) || !isPlainRecord(reviewContext)) {
        throw new Error(
            'Current PASS review context reuse telemetry requires receipt and review context JSON objects.'
        );
    }
    const boundFindingsValidationRequired = reviewEvidenceRequiresFindingsValidation(receipt, reviewContext);
    if (evidence.findingsValidationRequired !== boundFindingsValidationRequired) {
        throw new Error(
            'Current PASS review context reuse telemetry findings requirement does not match the bound review output format.'
        );
    }
    const hasCompleteFindingsEvidence = Boolean(
        evidence.findingsValidationArtifactPath
        && findingsValidationArtifactSha256
        && evidence.findingsDispositionArtifactPath
        && findingsDispositionArtifactSha256
    );
    const hasAnyFindingsEvidence = Boolean(
        evidence.findingsValidationArtifactPath
        || findingsValidationArtifactSha256
        || evidence.findingsDispositionArtifactPath
        || findingsDispositionArtifactSha256
    );
    if (
        (evidence.findingsValidationRequired && !hasCompleteFindingsEvidence)
        || (!evidence.findingsValidationRequired && hasAnyFindingsEvidence)
    ) {
        throw new Error(
            'Current PASS review context reuse telemetry findings evidence does not match the bound review output format.'
        );
    }
}

function assertAuthorityBindingsComplete(evidence: CurrentPassReviewEvidence): void {
    if (
        !evidence.reusedExistingReview
        && (
            !Number.isInteger(evidence.reviewRecordedSequence)
            || Number(evidence.reviewRecordedSequence) <= 0
            || !/^[0-9a-f]{64}$/u.test(String(evidence.reviewRecordedEventSha256 || ''))
        )
    ) {
        throw new Error(
            'Fresh current PASS review context reuse telemetry requires complete REVIEW_RECORDED authority bindings.'
        );
    }
    if (
        evidence.remediationAuthorityEligible
        && (
            !['FULL', 'DELTA'].includes(String(evidence.remediationMode || ''))
            || !/^[0-9a-f]{64}$/u.test(String(evidence.remediationAuthoritativeDecisionSha256 || ''))
            || !/^[0-9a-f]{64}$/u.test(String(evidence.remediationClassificationSha256 || ''))
        )
    ) {
        throw new Error(
            'Current PASS review context reuse telemetry requires complete remediation authority bindings.'
        );
    }
}

function buildCurrentPassReuseDetails(
    options: CurrentPassReuseTelemetryOptions,
    hashes: CurrentPassEvidenceHashes
): Record<string, unknown> {
    const evidence = options.currentPassReviewEvidence;
    return {
        review_type: options.reviewType,
        depth: options.depth,
        preflight_path: gateHelpers.normalizePath(options.preflightPath),
        preflight_sha256: hashes.preflightSha256,
        output_path: gateHelpers.normalizePath(options.reviewContextPath),
        review_context_path: gateHelpers.normalizePath(options.reviewContextPath),
        review_context_sha256: hashes.reviewContextSha256,
        review_context_artifact_path: options.ruleContextArtifactPath
            ? gateHelpers.normalizePath(options.ruleContextArtifactPath)
            : null,
        current_pass_review_evidence: true,
        ...(evidence.requiresCurrentCycleMaterialization ? { preserved_current_pass_origin: true } : {}),
        review_reuse_evidence: evidence.reusedExistingReview ? 'REUSED' : 'FRESH',
        reused_existing_review: evidence.reusedExistingReview,
        receipt_path: gateHelpers.normalizePath(evidence.receiptPath),
        receipt_sha256: hashes.receiptSha256,
        review_artifact_path: gateHelpers.normalizePath(evidence.reviewArtifactPath),
        review_artifact_sha256: hashes.reviewArtifactSha256,
        findings_validation_artifact_path: gateHelpers.normalizePath(evidence.findingsValidationArtifactPath),
        findings_validation_artifact_sha256: hashes.findingsValidationArtifactSha256,
        findings_disposition_artifact_path: gateHelpers.normalizePath(evidence.findingsDispositionArtifactPath),
        findings_disposition_artifact_sha256: hashes.findingsDispositionArtifactSha256,
        findings_validation_required: evidence.findingsValidationRequired,
        reviewer_execution_mode: evidence.reviewerExecutionMode,
        reviewer_identity: evidence.reviewerIdentity,
        review_recorded_sequence: evidence.reviewRecordedSequence,
        review_recorded_event_sha256: evidence.reviewRecordedEventSha256,
        remediation_mode: evidence.remediationMode,
        remediation_authoritative_decision_sha256: evidence.remediationAuthoritativeDecisionSha256,
        remediation_classification_sha256: evidence.remediationClassificationSha256,
        remediation_authority_eligible: evidence.remediationAuthorityEligible
    };
}

export async function emitCurrentPassReviewContextReuseAccepted(options: CurrentPassReuseTelemetryOptions): Promise<void> {
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, '');
    const evidence = options.currentPassReviewEvidence;
    const hashes = hashUnchangedEvidence(options.preflightPath, options.reviewContextPath, evidence);
    assertFindingsEvidenceMatchesReviewOutput(options.reviewContextPath, evidence, hashes);
    assertAuthorityBindingsComplete(evidence);
    const telemetryAppendOptions = buildTelemetryAppendOptions(options);
    await serializeReviewContextTelemetry(orchestratorRoot, options.taskId, async () => {
        assertReviewPreparationTelemetryCommitted(
            await appendMandatoryTaskEventAsync(
                orchestratorRoot,
                options.taskId,
                'REVIEW_CONTEXT_REUSE_ACCEPTED',
                'PASS',
                'Current PASS review context reuse accepted.',
                buildCurrentPassReuseDetails(options, hashes),
                telemetryAppendOptions
            ),
            'REVIEW_CONTEXT_REUSE_ACCEPTED'
        );
    });
}

export async function emitGeneratedReviewContextPreparationTelemetry(options: {
    repoRoot: string;
    taskId: string;
    reviewType: string;
    depth: number;
    preflightPath: string;
    outputPath: string;
    ruleContextArtifactPath: string;
    selectedSkill: ReviewSkillBinding;
    telemetryLockTimeoutMs?: unknown;
    telemetryLockRetryMs?: unknown;
}): Promise<void> {
    const orchestratorRoot = gateHelpers.joinOrchestratorPath(options.repoRoot, '');
    const skillId = options.selectedSkill.skill_id;
    const skillPath = options.selectedSkill.skill_path;
    const telemetryAppendOptions = buildTelemetryAppendOptions(options);

    await serializeReviewContextTelemetry(orchestratorRoot, options.taskId, async () => {
        await appendMandatoryTaskEventAsync(
            orchestratorRoot,
            options.taskId,
            'REVIEW_PHASE_STARTED',
            'INFO',
            'Review phase started.',
            {
                review_type: options.reviewType,
                depth: options.depth,
                preflight_path: gateHelpers.normalizePath(options.preflightPath),
                output_path: options.outputPath,
                review_context_sha256: gateHelpers.fileSha256(options.outputPath),
                review_context_artifact_path: options.ruleContextArtifactPath
            },
            telemetryAppendOptions
        );
        assertReviewPreparationTelemetryCommitted(
            await emitSkillSelectedEventAsync(orchestratorRoot, options.taskId, skillId, null, 'required_review', telemetryAppendOptions),
            'SKILL_SELECTED'
        );
        if (fs.existsSync(skillPath) && fs.statSync(skillPath).isFile()) {
            assertReviewPreparationTelemetryCommitted(
                await emitSkillReferenceLoadedEventAsync(
                    orchestratorRoot,
                    options.taskId,
                    gateHelpers.normalizePath(skillPath),
                    skillId,
                    'review_skill',
                    telemetryAppendOptions
                ),
                'SKILL_REFERENCE_LOADED'
            );
        }
        assertReviewPreparationTelemetryCommitted(
            await emitSkillReferenceLoadedEventAsync(
                orchestratorRoot,
                options.taskId,
                gateHelpers.normalizePath(options.ruleContextArtifactPath),
                skillId,
                'review_context_artifact',
                telemetryAppendOptions
            ),
            'SKILL_REFERENCE_LOADED'
        );
    });
}
