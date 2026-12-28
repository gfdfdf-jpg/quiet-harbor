import { countNextStepWork, countNextStepArrayCopy } from '../../core/next-step-measurement';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    normalizeReviewCycleGuardConfig
} from '../../core/review-cycle-guard';
import { readInvocationVerifiedEventIndex } from '../../gate-runtime/timeline/task-events-integrity';
import { normalizedEventsOfType } from '../../gate-runtime/timeline/task-verified-event-index';
import {
    type TimelineEventEntry
} from '../completion/completion-evidence';
import {
    getReviewLaneScopeSha256,
    normalizeDomainScopeFingerprints,
    type DomainScopeFingerprints
} from '../scope/domain-scope-fingerprints';
import {
    joinOrchestratorPath
} from '../shared/helpers';
import {
    reviewCycleAttemptMatchesCurrentScope
} from './next-step-review-cycle-scope';
import { getSignedDispositionFailure } from '../review-attempts/review-history-integrity';
import { getReviewCycleArtifactVerdict } from './next-step-review-cycle-artifact-verdict';
import type {
    NextStepReviewCycleLatestFailedReview,
    ReviewCycleArtifactVerdictResult,
    ReviewCycleGuardReadAttempt,
    ReviewCycleGuardReadResult
} from './next-step-review-cycle-guard-types';
import { openReviewHistoryIsIntact } from './next-step-review-cycle-open-history';
import {
    getTimelineDetailText,
    getTimelineReviewFailure,
    getTimelineReviewType,
    normalizeReviewCycleSha256
} from './next-step-review-cycle-timeline-details';
import { withReviewArtifactReadBarrier } from '../../gate-runtime/review-artifacts';
import {
    createReviewAttemptArtifactIndex,
    createCurrentReviewAttemptArtifactIndex,
    type ReviewAttemptSnapshotReader
} from '../review-attempts/review-attempt-artifact-index';

type ReviewCycleGuardConfig = ReturnType<typeof normalizeReviewCycleGuardConfig>;

function getTimelineReviewerIdentity(details: Record<string, unknown> | null): string {
    return String(details?.reviewer_identity || details?.reviewerIdentity || '').trim();
}

function getTimelineReviewContextSha256(details: Record<string, unknown> | null): string {
    return String(details?.review_context_sha256 || details?.reviewContextSha256 || '').trim().toLowerCase();
}

function getTimelineReviewScopeHash(details: Record<string, unknown> | null): string | null {
    return normalizeReviewCycleSha256(details?.review_scope_sha256 ?? details?.reviewScopeSha256);
}

function getTimelineCodeScopeHash(details: Record<string, unknown> | null): string | null {
    return normalizeReviewCycleSha256(details?.code_scope_sha256 ?? details?.codeScopeSha256);
}

function getReviewCycleAttemptScopeHash(
    reviewType: string,
    details: Record<string, unknown> | null
): string | null {
    const normalizedReviewType = reviewType.trim().toLowerCase();
    const detailFingerprints = normalizeDomainScopeFingerprints(details?.domain_scope_fingerprints);
    return getReviewLaneScopeSha256(normalizedReviewType, detailFingerprints)
        || (normalizedReviewType === 'test'
        ? getTimelineReviewScopeHash(details)
        : getTimelineCodeScopeHash(details) || getTimelineReviewScopeHash(details));
}

function resolveReviewCycleReviewsRoot(repoRoot: string): string {
    return path.resolve(joinOrchestratorPath(repoRoot, path.join('runtime', 'reviews')));
}

function getRecordedReviewOutcome(
    event: TimelineEventEntry,
    artifactVerdict: ReviewCycleArtifactVerdictResult
): { failed: boolean; passed: boolean } {
    const timelineFailure = getTimelineReviewFailure(event.event_type, event.details, event.outcome || null);
    // Without its snapshot the attempt counts from the gate-signed verdict; an unreadable verdict counts as
    // failed, which can only tighten the limit.
    const failed = artifactVerdict.invalidSnapshot
        ? timelineFailure ?? getSignedDispositionFailure(event.details) ?? true
        : timelineFailure ?? artifactVerdict.failed ?? false;
    const hasReviewArtifactPath = Boolean(getTimelineDetailText(event.details, ['review_artifact_path', 'reviewArtifactPath']));
    return {
        failed,
        passed: !failed && (
            timelineFailure === false
            || artifactVerdict.failed === false
            || (event.outcome === 'PASS' && !hasReviewArtifactPath)
        )
    };
}

function parseReviewCycleTimelineLine(line: string, sequence: number): TimelineEventEntry | null {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    const eventType = String(parsed.event_type || '').trim().toUpperCase();
    if (!eventType) {
        return null;
    }
    const details = parsed.details && typeof parsed.details === 'object' && !Array.isArray(parsed.details)
        ? parsed.details as Record<string, unknown>
        : null;
    return {
        event_type: eventType,
        outcome: String(parsed.outcome || '').trim().toUpperCase() || undefined,
        timestamp_utc: String(parsed.timestamp_utc || '').trim(),
        sequence,
        details
    };
}

function buildLatestFailedReviewSummary(
    event: TimelineEventEntry,
    reviewType: string,
    details: Record<string, unknown> | null
): NextStepReviewCycleLatestFailedReview {
    return {
        review_type: reviewType,
        event_type: event.event_type,
        outcome: event.outcome || null,
        verdict_token: getTimelineDetailText(details, ['verdict_token', 'verdictToken']),
        reviewer_identity: getTimelineReviewerIdentity(details) || null,
        review_artifact_path: getTimelineDetailText(details, ['review_artifact_path', 'reviewArtifactPath']),
        summary: getTimelineDetailText(details, ['summary', 'finding_summary', 'findingSummary', 'reason', 'message']),
        sequence: event.sequence,
        timestamp_utc: event.timestamp_utc || null
    };
}

/** A restart or task entry after a result starts its repeat, so that result is no longer what the task relies on. */
const REVIEW_HISTORY_RESTART_BOUNDARIES = new Set([
    'REVIEW_CYCLE_RESTARTED', 'COHERENT_CYCLE_RESTARTED', 'TASK_MODE_ENTERED', 'TASK_RESET'
]);

/** What the timeline says so far about the recorded reviews of this task. */
interface ReviewCycleHistory {
    attemptsByKey: Map<string, ReviewCycleGuardReadAttempt>;
    latestFailedReview: NextStepReviewCycleLatestFailedReview | null;
    malformed: boolean;
    // A lost or altered immutable snapshot is lost evidence of that review only, never a damaged timeline.
    latestRecordedByLane: Map<string, { sequence: number; lostSnapshot: boolean }>;
    lostSupersededSnapshot: boolean;
    latestAllLaneRestartSequence: number;
    latestLaneRestartSequence: Map<string, number>;
}

function createReviewCycleHistory(): ReviewCycleHistory {
    return {
        attemptsByKey: new Map(), latestFailedReview: null, malformed: false,
        latestRecordedByLane: new Map(), lostSupersededSnapshot: false,
        latestAllLaneRestartSequence: -1, latestLaneRestartSequence: new Map()
    };
}

function recordRestartBoundary(history: ReviewCycleHistory, event: TimelineEventEntry): void {
    const invalidated = event.event_type === 'REVIEW_CYCLE_RESTARTED' ? event.details?.invalidated_review_types : null;
    if (!Array.isArray(invalidated)) {
        history.latestAllLaneRestartSequence = event.sequence;
        return;
    }
    for (const lane of invalidated) {
        if (typeof lane === 'string' && lane.trim()) history.latestLaneRestartSequence.set(lane.trim().toLowerCase(), event.sequence);
    }
}

/** Lanes whose latest recorded result lost its snapshot and that no later restart has already sent back to review. */
function listLostCurrentResultReviewTypes(history: ReviewCycleHistory): string[] {
    return [...history.latestRecordedByLane.entries()]
        .filter(([lane, latest]) => latest.lostSnapshot && latest.sequence > history.latestAllLaneRestartSequence
            && latest.sequence > (history.latestLaneRestartSequence.get(lane) ?? -1))
        .map(([lane]) => lane);
}

function hasReviewArtifactEvidence(details: Record<string, unknown> | null): boolean {
    return Boolean(getTimelineDetailText(details, [
        'review_artifact_snapshot_path',
        'reviewArtifactSnapshotPath',
        'review_artifact_path',
        'reviewArtifactPath'
    ]));
}

/** Records of one reviewer on one review context are the same attempt; without both, every record is its own. */
function getReviewCycleAttemptKey(event: TimelineEventEntry, reviewType: string): string {
    const reviewerIdentity = getTimelineReviewerIdentity(event.details);
    const reviewContextSha256 = getTimelineReviewContextSha256(event.details);
    return reviewerIdentity && reviewContextSha256
        ? `${reviewType}|${reviewerIdentity}|${reviewContextSha256}`
        : `${event.event_type}:${event.sequence}`;
}

function recordReviewResult(
    history: ReviewCycleHistory,
    event: TimelineEventEntry,
    reviewType: string,
    { artifactVerdict, countsTowardGuard, currentPreflightFingerprints }: {
        artifactVerdict: ReviewCycleArtifactVerdictResult;
        countsTowardGuard: boolean;
        currentPreflightFingerprints: DomainScopeFingerprints | null;
    }
): void {
    if (countsTowardGuard && history.latestRecordedByLane.get(reviewType)?.lostSnapshot) {
        history.lostSupersededSnapshot = true;
    }
    history.latestRecordedByLane.set(reviewType, { sequence: event.sequence, lostSnapshot: artifactVerdict.invalidSnapshot });
    if (artifactVerdict.invalidSnapshot && !countsTowardGuard) {
        // Excluded review types never count toward the guard, so their lost history changes nothing here.
        return;
    }
    const { failed, passed } = getRecordedReviewOutcome(event, artifactVerdict);
    const reused = event.details?.reused_existing_review === true || event.details?.reusedExistingReview === true;
    const scopeHash = getReviewCycleAttemptScopeHash(reviewType, event.details);
    const currentScope = reviewCycleAttemptMatchesCurrentScope(reviewType, event.details, currentPreflightFingerprints);
    const key = getReviewCycleAttemptKey(event, reviewType);
    const existing = history.attemptsByKey.get(key);
    const nextFailed = Boolean(existing?.failed || failed);
    history.attemptsByKey.set(key, {
        reviewType,
        failed: nextFailed,
        passed: !nextFailed && Boolean(existing?.passed || passed),
        latestEventFailed: failed,
        reused: existing ? existing.reused && reused : reused,
        scopeHash: existing?.scopeHash || scopeHash,
        currentScope: Boolean(existing?.currentScope || currentScope),
        lastSequence: event.sequence
    });
    if (!existing?.failed && failed && countsTowardGuard && !reused) {
        history.latestFailedReview = buildLatestFailedReviewSummary(event, reviewType, event.details);
    }
}

/** Hands over each line until the handler stops the scan, and returns the measurement label of the exit it took. */
function scanTimelineLines(timelinePath: string, handleLine: (rawLine: string) => boolean): '554' | '564' | '574' {
    let pending = '';
    const file = fs.openSync(timelinePath, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    try {
        let bytesRead = 0;
        do {
            bytesRead = fs.readSync(file, buffer, 0, buffer.length, null);
            if (bytesRead <= 0) {
                break;
            }
            pending += buffer.subarray(0, bytesRead).toString('utf8');
            let newlineIndex = pending.indexOf('\n');
            while (newlineIndex >= 0) {
                const line = pending.slice(0, newlineIndex).replace(/\r$/, '');
                pending = pending.slice(newlineIndex + 1);
                if (handleLine(line)) {
                    return '554';
                }
                newlineIndex = pending.indexOf('\n');
            }
        } while (bytesRead > 0);
        return pending.trim() && handleLine(pending.replace(/\r$/, '')) ? '564' : '574';
    } finally {
        fs.closeSync(file);
    }
}

function copyCountedAttempts({ attemptsByKey }: ReviewCycleHistory, label: string): ReviewCycleGuardReadAttempt[] {
    return countNextStepArrayCopy(
        `visit:next-step-review-cycle-guard-attempts:copy:${label}`, [...attemptsByKey.values()]
    ).sort((left, right) => {
        countNextStepWork(`visit:next-step-review-cycle-guard-attempts:event:${label}`);
        return left.lastSequence - right.lastSequence;
    });
}

function readReviewCycleGuardAttemptsUnlocked(
    repoRoot: string,
    timelinePath: string,
    taskId: string,
    reviewCycleGuardConfig: ReviewCycleGuardConfig,
    currentPreflightFingerprints: DomainScopeFingerprints | null,
    artifactIndex: ReviewAttemptSnapshotReader
): ReviewCycleGuardReadResult {
    const resolvedPath = path.resolve(String(timelinePath || ''));
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        return {
            attempts: [],
            timelineValid: false,
            latestFailedReview: null,
            lostCurrentResultReviewTypes: []
        };
    }

    const history = createReviewCycleHistory();
    const verdictCache = new Map<string, ReviewCycleArtifactVerdictResult>();
    const excludedReviewTypes = new Set(reviewCycleGuardConfig.excluded_review_types.map((entry) => entry.trim().toLowerCase()).filter(Boolean));
    const result = (attempts: ReviewCycleGuardReadAttempt[]): ReviewCycleGuardReadResult => ({
        attempts,
        timelineValid: !history.malformed
            && (!history.lostSupersededSnapshot || openReviewHistoryIsIntact(resolvedPath, taskId, excludedReviewTypes)),
        latestFailedReview: history.latestFailedReview,
        lostCurrentResultReviewTypes: listLostCurrentResultReviewTypes(history)
    });
    // Both handlers return whether the scan ends here: a blocking guard needs nothing after a malformed event.
    const handleMalformedEvent = (): boolean => {
        history.malformed = true;
        return reviewCycleGuardConfig.action === 'BLOCK_FOR_OPERATOR_DECISION';
    };
    const handleEvent = (event: TimelineEventEntry): boolean => {
        if (REVIEW_HISTORY_RESTART_BOUNDARIES.has(event.event_type)) recordRestartBoundary(history, event);
        if (event.event_type !== 'REVIEW_RECORDED') return false;
        const reviewType = getTimelineReviewType(event.details);
        if (!reviewType) return handleMalformedEvent();
        recordReviewResult(history, event, reviewType, {
            artifactVerdict: hasReviewArtifactEvidence(event.details)
                ? getReviewCycleArtifactVerdict(artifactIndex, repoRoot, taskId, reviewType, event.details, verdictCache)
                : { failed: null, invalidSnapshot: false },
            countsTowardGuard: !excludedReviewTypes.has(reviewType),
            currentPreflightFingerprints
        });
        return false;
    };

    const indexed = readInvocationVerifiedEventIndex(resolvedPath, taskId);
    if (indexed) {
        // Consume canonical immutable records, only for the guard's own event types.
        const relevant = ['REVIEW_RECORDED', ...REVIEW_HISTORY_RESTART_BOUNDARIES]
            .flatMap(type => normalizedEventsOfType(indexed.normalizedEvents, type) ?? [])
            .sort((a, b) => a.sequence - b.sequence);
        for (const event of relevant) {
            countNextStepWork('visit:review_cycle_guard_candidate');
            if (handleEvent(event)) break;
        }
        return result([...history.attemptsByKey.values()].sort((a, b) => a.lastSequence - b.lastSequence));
    }
    let sequence = 0;
    const exit = scanTimelineLines(resolvedPath, (rawLine) => {
        const line = rawLine.trim();
        if (!line) {
            return false;
        }
        let event: TimelineEventEntry | null = null;
        try {
            event = parseReviewCycleTimelineLine(line, sequence);
        } catch {
            return handleMalformedEvent();
        } finally {
            sequence += 1;
        }
        return event !== null && handleEvent(event);
    });
    return result(copyCountedAttempts(history, exit));
}

export function readReviewCycleGuardAttempts(
    repoRoot: string,
    timelinePath: string,
    taskId: string,
    reviewCycleGuardConfig: ReviewCycleGuardConfig,
    currentPreflightFingerprints: DomainScopeFingerprints | null
): ReviewCycleGuardReadResult {
    const reviewsRoot = resolveReviewCycleReviewsRoot(repoRoot);
    // Most routes have no artifact-bearing attempt. Acquire authority only on the first exact read.
    let reader: ReviewAttemptSnapshotReader | undefined;
    const getReader = () => reader ??= createCurrentReviewAttemptArtifactIndex(reviewsRoot, taskId)
        ?? createReviewAttemptArtifactIndex(reviewsRoot, taskId);
    const lazyReader: ReviewAttemptSnapshotReader = {
        reviews_root: reviewsRoot, task_id: taskId,
        readTextSnapshot: (...args) => getReader().readTextSnapshot(...args),
        readJsonSnapshot: (...args) => getReader().readJsonSnapshot(...args)
    };
    return withReviewArtifactReadBarrier(reviewsRoot, () => readReviewCycleGuardAttemptsUnlocked(
        repoRoot,
        timelinePath,
        taskId,
        reviewCycleGuardConfig,
        currentPreflightFingerprints,
        lazyReader
    ));
}
