import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ReviewCycleGuardEvaluation } from '../../core/review-cycle-guard';
import { collectOrderedTimelineEvents, type TimelineEventEntry } from '../completion/completion-evidence';
import {
    fileSha256,
    isPathInsideRoot,
    isPathRealpathInsideRoot,
    joinOrchestratorPath,
    normalizePath,
    resolvePathInsideRepo
} from '../shared/helpers';
import { isPlainRecord } from '../../core/records';

export const REVIEW_CYCLE_CONTINUATION_DECISIONS = ['allow_one_more_cycle'] as const;
export const REVIEW_CYCLE_CONTINUATION_EVENT = 'REVIEW_CYCLE_CONTINUATION_APPROVED';
export const REVIEW_CYCLE_CONTINUATION_ARTIFACT_SUFFIX = '-review-cycle-continuation.json';

export type ReviewCycleContinuationDecision = typeof REVIEW_CYCLE_CONTINUATION_DECISIONS[number];
export type ReviewCycleContinuationAssessmentStatus = 'MISSING' | 'ACTIVE' | 'EXPIRED' | 'INVALID';

export interface ReviewCycleContinuationArtifact {
    schema_version: 1;
    event_source: 'record-review-cycle-continuation';
    task_id: string;
    status: 'ACTIVE';
    scope: 'task';
    one_shot: true;
    decision: ReviewCycleContinuationDecision;
    reason: string;
    recorded_at_utc: string;
    operator_confirmed: true;
    operator_confirmed_at_utc: string;
    baseline: {
        total_non_test_review_count: number;
        failed_non_test_review_count: number;
        max_total_non_test_reviews: number;
        max_failed_non_test_reviews: number;
        excluded_review_types: string[];
    };
    allowance: {
        additional_total_non_test_review_attempts: 1;
        additional_failed_non_test_reviews: 1;
    };
    expiration: {
        count_exceeded: true;
        task_completion: true;
        task_reset_or_restart: true;
    };
}

export interface ReviewCycleContinuationAssessment {
    status: ReviewCycleContinuationAssessmentStatus;
    reason: string;
    artifact_path: string;
    artifact_sha256: string | null;
    artifact: ReviewCycleContinuationArtifact | null;
    remaining_total_non_test_review_attempts: number | null;
    remaining_failed_non_test_reviews: number | null;
}

export interface ReviewCycleContinuationApprovalEventState {
    exists: boolean;
    sequence: number | null;
    artifact_sha256: string | null;
}

export interface ReviewCycleContinuationReviewPhase {
    required_review_types: string[];
    pending_required_review_types: string[];
}

const TERMINAL_EVENT_TYPES = new Set([
    'TASK_DONE',
    'TASK_BLOCKED',
    'TASK_RESET',
    'TASK_DISCARDED',
    'COMPLETION_GATE_PASSED'
]);
const CYCLE_RESTART_EVENT_TYPES = new Set(['COHERENT_CYCLE_RESTARTED', 'REVIEW_CYCLE_RESTARTED']);

// The approval covers the rework it was given for and the one review cycle that rework opens. Preflight
// refreshes and the first cycle restart after the approval are part of that cycle; a second restart starts
// another cycle. Failed reviews and review counts expire the approval separately.
function findExpiringEvent<T extends { sequence: number; event_type: string }>(timeline: T[], approvalSequence: number): T | undefined {
    let restarts = 0;
    return timeline.find((event) => {
        if (event.sequence <= approvalSequence) {
            return false;
        }
        if (TERMINAL_EVENT_TYPES.has(event.event_type)) {
            return true;
        }
        if (CYCLE_RESTART_EVENT_TYPES.has(event.event_type)) {
            restarts += 1;
            return restarts > 1;
        }
        return false;
    });
}

function asNonNegativeInteger(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0
        ? value
        : null;
}

function normalizeStringList(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }
    return value
        .map((entry) => typeof entry === 'string' ? entry.trim().toLowerCase() : '')
        .filter(Boolean);
}

export function normalizeReviewCycleContinuationDecision(value: unknown): ReviewCycleContinuationDecision {
    const normalized = typeof value === 'string'
        ? value.trim().toLowerCase().replace(/[\s-]+/g, '_')
        : '';
    if (!REVIEW_CYCLE_CONTINUATION_DECISIONS.includes(normalized as ReviewCycleContinuationDecision)) {
        throw new Error(`--decision must be one of: ${REVIEW_CYCLE_CONTINUATION_DECISIONS.join(', ')}.`);
    }
    return normalized as ReviewCycleContinuationDecision;
}

export function resolveReviewCycleContinuationArtifactPath(
    repoRoot: string,
    taskId: string,
    artifactPath = ''
): string {
    const trimmed = String(artifactPath || '').trim();
    if (trimmed) {
        const reviewEvidenceRoot = joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews'));
        let resolved: string | null;
        try {
            resolved = resolvePathInsideRepo(trimmed, repoRoot, {
                allowMissing: true,
                enforceInside: true
            });
        } catch {
            const lexicalPath = path.resolve(repoRoot, trimmed);
            if (isPathInsideRoot(lexicalPath, reviewEvidenceRoot)) {
                throw new Error(
                    `ArtifactPath must stay inside the runtime review evidence directory after realpath resolution: ${normalizePath(lexicalPath)}`
                );
            }
            throw new Error(`ArtifactPath must stay inside repo root: ${normalizePath(trimmed)}`);
        }
        if (!resolved) {
            throw new Error('ArtifactPath must resolve inside the repository.');
        }
        if (!isPathRealpathInsideRoot(resolved, reviewEvidenceRoot, { allowMissing: true })) {
            throw new Error(
                `ArtifactPath must stay inside the runtime review evidence directory after realpath resolution: ${normalizePath(resolved)}`
            );
        }
        return resolved;
    }
    return joinOrchestratorPath(
        repoRoot,
        path.join('runtime', 'reviews', `${taskId}${REVIEW_CYCLE_CONTINUATION_ARTIFACT_SUFFIX}`)
    );
}

export function buildReviewCycleContinuationArtifact(params: {
    taskId: string;
    decision: unknown;
    reason: string;
    operatorConfirmedAtUtc: string;
    baselineTotalNonTestReviewCount: number;
    baselineFailedNonTestReviewCount: number;
    maxTotalNonTestReviews: number;
    maxFailedNonTestReviews: number;
    excludedReviewTypes: string[];
    recordedAtUtc?: string;
}): ReviewCycleContinuationArtifact {
    const reason = String(params.reason || '').trim();
    if (!reason) {
        throw new Error('Reason is required.');
    }
    return {
        schema_version: 1,
        event_source: 'record-review-cycle-continuation',
        task_id: params.taskId,
        status: 'ACTIVE',
        scope: 'task',
        one_shot: true,
        decision: normalizeReviewCycleContinuationDecision(params.decision),
        reason,
        recorded_at_utc: params.recordedAtUtc || new Date().toISOString(),
        operator_confirmed: true,
        operator_confirmed_at_utc: params.operatorConfirmedAtUtc,
        baseline: {
            total_non_test_review_count: params.baselineTotalNonTestReviewCount,
            failed_non_test_review_count: params.baselineFailedNonTestReviewCount,
            max_total_non_test_reviews: params.maxTotalNonTestReviews,
            max_failed_non_test_reviews: params.maxFailedNonTestReviews,
            excluded_review_types: [...params.excludedReviewTypes]
        },
        allowance: {
            additional_total_non_test_review_attempts: 1,
            additional_failed_non_test_reviews: 1
        },
        expiration: {
            count_exceeded: true,
            task_completion: true,
            task_reset_or_restart: true
        }
    };
}

function invalidAssessment(
    artifactPath: string,
    reason: string,
    artifactSha256: string | null,
    artifact: ReviewCycleContinuationArtifact | null = null
): ReviewCycleContinuationAssessment {
    return {
        status: 'INVALID',
        reason,
        artifact_path: normalizePath(artifactPath),
        artifact_sha256: artifactSha256,
        artifact,
        remaining_total_non_test_review_attempts: null,
        remaining_failed_non_test_reviews: null
    };
}

function normalizeArtifact(payload: Record<string, unknown>): ReviewCycleContinuationArtifact | null {
    const baseline = isPlainRecord(payload.baseline) ? payload.baseline : null;
    const allowance = isPlainRecord(payload.allowance) ? payload.allowance : null;
    const expiration = isPlainRecord(payload.expiration) ? payload.expiration : null;
    if (!baseline || !allowance || !expiration) {
        return null;
    }
    const total = asNonNegativeInteger(baseline.total_non_test_review_count);
    const failed = asNonNegativeInteger(baseline.failed_non_test_review_count);
    const maxTotal = asNonNegativeInteger(baseline.max_total_non_test_reviews);
    const maxFailed = asNonNegativeInteger(baseline.max_failed_non_test_reviews);
    if (total == null || failed == null || maxTotal == null || maxFailed == null) {
        return null;
    }
    if (
        payload.schema_version !== 1
        || payload.event_source !== 'record-review-cycle-continuation'
        || payload.status !== 'ACTIVE'
        || payload.scope !== 'task'
        || payload.one_shot !== true
        || payload.operator_confirmed !== true
        || normalizeReviewCycleContinuationDecision(payload.decision) !== 'allow_one_more_cycle'
        || allowance.additional_total_non_test_review_attempts !== 1
        || allowance.additional_failed_non_test_reviews !== 1
        || expiration.count_exceeded !== true
        || expiration.task_completion !== true
        || expiration.task_reset_or_restart !== true
    ) {
        return null;
    }
    const artifact = payload as unknown as ReviewCycleContinuationArtifact;
    artifact.baseline = {
        total_non_test_review_count: total,
        failed_non_test_review_count: failed,
        max_total_non_test_reviews: maxTotal,
        max_failed_non_test_reviews: maxFailed,
        excluded_review_types: normalizeStringList(baseline.excluded_review_types)
    };
    return artifact;
}

function currentApproval(timeline: TimelineEventEntry[]): TimelineEventEntry | undefined {
    let latestTaskModeSequence = 0;
    for (const event of timeline) {
        if (event.event_type === 'TASK_MODE_ENTERED') {
            latestTaskModeSequence = event.sequence;
        }
    }
    return [...timeline].reverse().find((event) => {
        return event.sequence > latestTaskModeSequence
            && event.event_type === REVIEW_CYCLE_CONTINUATION_EVENT;
    });
}

export function findReviewCycleContinuationApprovalInCurrentAttempt(params: {
    eventsRoot: string;
    taskId: string;
}): ReviewCycleContinuationApprovalEventState {
    const timelineErrors: string[] = [];
    const timeline = collectOrderedTimelineEvents(path.join(params.eventsRoot, `${params.taskId}.jsonl`), timelineErrors);
    const approvalEvent = currentApproval(timeline);
    if (!approvalEvent) {
        return {
            exists: false,
            sequence: null,
            artifact_sha256: null
        };
    }
    const details = approvalEvent.details || {};
    return {
        exists: true,
        sequence: approvalEvent.sequence,
        artifact_sha256: typeof details.artifact_sha256 === 'string'
            ? details.artifact_sha256
            : null
    };
}

function readContinuationArtifact(artifactPath: string): { artifact: ReviewCycleContinuationArtifact } | { violation: string } {
    let payload: unknown;
    try {
        payload = JSON.parse(fs.readFileSync(artifactPath, 'utf8')) as unknown;
    } catch (error: unknown) {
        return { violation: `review-cycle continuation artifact is unreadable JSON: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!isPlainRecord(payload)) {
        return { violation: 'review-cycle continuation artifact is not a JSON object' };
    }
    let artifact: ReviewCycleContinuationArtifact | null;
    try {
        artifact = normalizeArtifact(payload);
    } catch (error: unknown) {
        return { violation: `review-cycle continuation artifact decision is invalid: ${error instanceof Error ? error.message : String(error)}` };
    }
    return artifact ? { artifact } : { violation: 'review-cycle continuation artifact does not match the one-shot schema' };
}

interface ContinuationUsage {
    status: 'ACTIVE' | 'EXPIRED';
    reason: string;
    remainingTotal: number;
    remainingFailed: number;
}

function expiredUsage(reason: string, remainingTotal = 0): ContinuationUsage {
    return { status: 'EXPIRED', reason, remainingTotal, remainingFailed: 0 };
}

/** What is left of the approved extra cycle after the reviews recorded since the approval. */
function assessContinuationUsage(
    { baseline, allowance }: Pick<ReviewCycleContinuationArtifact, 'baseline' | 'allowance'>,
    evaluation: Pick<ReviewCycleGuardEvaluation, 'total_non_test_review_count' | 'failed_non_test_review_count'>,
    reviewPhase: ReviewCycleContinuationReviewPhase | undefined
): ContinuationUsage {
    const allowedTotal = baseline.total_non_test_review_count + allowance.additional_total_non_test_review_attempts;
    const allowedFailed = baseline.failed_non_test_review_count + allowance.additional_failed_non_test_reviews;
    const currentTotal = evaluation.total_non_test_review_count;
    const currentFailed = evaluation.failed_non_test_review_count;
    if (currentTotal < baseline.total_non_test_review_count || currentFailed < baseline.failed_non_test_review_count) {
        return expiredUsage('review-cycle continuation expired because current review counts are below its approval baseline');
    }
    if (currentFailed >= allowedFailed) {
        return expiredUsage(
            `review-cycle continuation expired after a failed non-test review cycle: ` +
            `failed_non_test_reviews=${currentFailed}/${allowedFailed}`,
            Math.max(0, allowedTotal - currentTotal)
        );
    }
    if (reviewPhase && normalizeStringList(reviewPhase.required_review_types).length > 0) {
        const pendingRequiredReviewTypes = normalizeStringList(reviewPhase.pending_required_review_types);
        return pendingRequiredReviewTypes.length > 0 ? {
            status: 'ACTIVE',
            reason:
                'one-shot review-cycle continuation is active for the current required review phase: ' +
                `pending_required_reviews=${pendingRequiredReviewTypes.join(',')}`,
            remainingTotal: Math.max(0, allowedTotal - currentTotal),
            remainingFailed: Math.max(0, allowedFailed - currentFailed)
        } : {
            status: 'ACTIVE',
            reason: 'one-shot review-cycle continuation completed the required review phase; closeout may continue',
            remainingTotal: 0,
            remainingFailed: 0
        };
    }
    if (currentTotal >= allowedTotal) {
        return expiredUsage(
            `review-cycle continuation was already used: current total_non_test_reviews=${currentTotal}/${allowedTotal}; ` +
            `failed_non_test_reviews=${currentFailed}/${allowedFailed}`
        );
    }
    return {
        status: 'ACTIVE',
        reason:
            `one-shot review-cycle continuation is active: remaining_total_non_test_review_attempts=${allowedTotal - currentTotal}; ` +
            `remaining_failed_non_test_reviews=${allowedFailed - currentFailed}`,
        remainingTotal: allowedTotal - currentTotal,
        remainingFailed: allowedFailed - currentFailed
    };
}

export function assessReviewCycleContinuationEvidence(params: {
    repoRoot: string;
    reviewsRoot: string;
    eventsRoot: string;
    taskId: string;
    evaluation: ReviewCycleGuardEvaluation;
    reviewPhase?: ReviewCycleContinuationReviewPhase;
}): ReviewCycleContinuationAssessment {
    const timelineErrors: string[] = [];
    const timeline = collectOrderedTimelineEvents(path.join(params.eventsRoot, `${params.taskId}.jsonl`), timelineErrors);
    const approvalEvent = currentApproval(timeline);
    const details = approvalEvent?.details;
    const recordedPath = String(details?.artifact_path || '');
    let artifactPath: string;
    try {
        artifactPath = resolveReviewCycleContinuationArtifactPath(params.repoRoot, params.taskId, recordedPath);
    } catch (error) {
        return invalidAssessment(recordedPath, error instanceof Error ? error.message : String(error), null);
    }
    const normalizedArtifactPath = normalizePath(artifactPath);
    const present = fs.existsSync(artifactPath) && fs.statSync(artifactPath).isFile();
    const artifactSha256 = present ? fileSha256(artifactPath) : null;
    const previousAttempt = !approvalEvent && !timelineErrors.length && artifactSha256 && timeline.some(event =>
        event.event_type === REVIEW_CYCLE_CONTINUATION_EVENT
        && normalizePath(event.details?.artifact_path) === normalizedArtifactPath
        && event.details?.artifact_sha256 === artifactSha256);
    if (!present || previousAttempt) {
        return {
            status: 'MISSING',
            reason: `review-cycle continuation artifact is missing for the current attempt at ${normalizedArtifactPath}`,
            artifact_path: normalizedArtifactPath,
            artifact_sha256: null,
            artifact: null,
            remaining_total_non_test_review_attempts: null,
            remaining_failed_non_test_reviews: null
        };
    }

    const read = readContinuationArtifact(artifactPath);
    if ('violation' in read) {
        return invalidAssessment(artifactPath, read.violation, artifactSha256);
    }
    const { artifact } = read;
    if (artifact.task_id !== params.taskId) {
        return invalidAssessment(artifactPath, 'review-cycle continuation artifact task_id does not match the requested task', artifactSha256, artifact);
    }

    if (!approvalEvent || details?.decision !== artifact.decision
        || String(details?.artifact_sha256 || '').toLowerCase() !== artifactSha256
        || normalizePath(recordedPath) !== normalizedArtifactPath) {
        return invalidAssessment(
            artifactPath,
            timelineErrors.length > 0
                ? `review-cycle continuation approval event is missing or unreadable (${timelineErrors.join('; ')})`
                : 'review-cycle continuation approval event is missing for the artifact',
            artifactSha256,
            artifact
        );
    }

    const expiringEvent = findExpiringEvent(timeline, approvalEvent.sequence);
    const usage = expiringEvent
        ? expiredUsage(`review-cycle continuation expired after ${expiringEvent.event_type}`)
        : assessContinuationUsage(artifact, params.evaluation, params.reviewPhase);
    return {
        status: usage.status,
        reason: usage.reason,
        artifact_path: normalizedArtifactPath,
        artifact_sha256: artifactSha256,
        artifact,
        remaining_total_non_test_review_attempts: usage.remainingTotal,
        remaining_failed_non_test_reviews: usage.remainingFailed
    };
}
