import * as path from 'node:path';

import { sha256Hex } from '../../core/project-memory';
import { isPlainRecord } from '../../core/records';
import { parseTaskIdJsonlFileName } from '../../core/task-ids';
import { inspectTaskEventFile } from '../../gate-runtime/task-events-integrity';
import type {
    CatalogLifecycleEvent,
    CatalogReviewAttempt,
    CatalogReviewReceipt,
    CatalogRowProvenance
} from './sqlite-catalog-contracts';
import {
    addArtifactCandidates,
    storeArtifactCandidate,
    type ArtifactCandidate
} from './sqlite-catalog-review-artifacts';
import {
    CanonicalCatalogInputError,
    listRegularFiles,
    readSource,
    type CanonicalSourceSnapshot
} from './sqlite-catalog-source-files';
import {
    nonEmptyText,
    parseJsonRecord,
    readJsonlRecords,
    shaOrNull,
    sourceProvenance,
    textOrNull,
    utcOrNull,
    type JsonlRecord
} from './sqlite-catalog-source-records';

type MutableReviewAttempt = {
    -readonly [Key in keyof CatalogReviewAttempt]: CatalogReviewAttempt[Key];
};

interface TaskTimelineRows {
    readonly lifecycleEvents: CatalogLifecycleEvent[];
    readonly reviewAttempts: CatalogReviewAttempt[];
    readonly reviewReceipts: CatalogReviewReceipt[];
    readonly artifactCandidates: Map<string, ArtifactCandidate>;
}

function eventDetails(event: Record<string, unknown>): Record<string, unknown> {
    return isPlainRecord(event.details) ? event.details : {};
}

function eventIntegrity(event: Record<string, unknown>): Record<string, unknown> {
    return isPlainRecord(event.integrity) ? event.integrity : {};
}

function eventSequence(record: JsonlRecord, event: Record<string, unknown>): number {
    const sequence = Number(eventIntegrity(event).task_sequence);
    return Number.isSafeInteger(sequence) && sequence > 0 ? sequence : record.lineNumber;
}

function eventProvenance(
    source: CanonicalSourceSnapshot,
    record: JsonlRecord,
    event: Record<string, unknown>
): CatalogRowProvenance {
    return sourceProvenance(source, sha256Hex(record.text), {
        sequence: eventSequence(record, event),
        offset: record.offset,
        timestampUtc: utcOrNull(event.timestamp_utc)
    });
}

function lifecycleRow(
    taskId: string,
    record: JsonlRecord,
    event: Record<string, unknown>,
    provenance: CatalogRowProvenance
): CatalogLifecycleEvent {
    const integrity = eventIntegrity(event);
    const publicMetadata = isPlainRecord(event.public_metadata) ? event.public_metadata : {};
    return {
        taskId,
        taskSequence: eventSequence(record, event),
        eventType: nonEmptyText(event.event_type, 'UNKNOWN'),
        outcome: nonEmptyText(event.outcome, 'UNKNOWN'),
        actor: nonEmptyText(event.actor, 'unknown'),
        message: nonEmptyText(event.message, '(no message)'),
        lifecyclePhase: textOrNull(publicMetadata.lifecycle_phase),
        statusSignal: textOrNull(publicMetadata.status_signal),
        healthState: textOrNull(publicMetadata.health_state),
        terminalOutcome: textOrNull(publicMetadata.terminal_outcome),
        previousEventSha256: shaOrNull(integrity.prev_event_sha256),
        eventSha256: shaOrNull(integrity.event_sha256) || provenance.recordContentSha256,
        provenance
    };
}

function createReviewAttempt(
    taskId: string,
    reviewType: string,
    attemptId: string,
    attemptNumber: number,
    event: Record<string, unknown>,
    provenance: CatalogRowProvenance
): MutableReviewAttempt {
    const details = eventDetails(event);
    return {
        attemptId,
        taskId,
        reviewType,
        attemptNumber,
        status: 'prepared',
        verdict: null,
        reviewerIdentity: textOrNull(details.reviewer_identity),
        executionMode: textOrNull(details.reviewer_execution_mode),
        startedAtUtc: utcOrNull(details.launch_prepared_at_utc) || utcOrNull(event.timestamp_utc),
        completedAtUtc: null,
        reviewContextSha256: shaOrNull(details.review_context_sha256),
        reviewTreeStateSha256: shaOrNull(details.review_tree_state_sha256),
        reviewScopeSha256: shaOrNull(details.review_scope_sha256),
        codeScopeSha256: shaOrNull(details.code_scope_sha256),
        provenance
    };
}

function updateReviewAttempt(
    attempt: MutableReviewAttempt,
    event: Record<string, unknown>,
    provenance: CatalogRowProvenance
): void {
    const details = eventDetails(event);
    const eventType = nonEmptyText(event.event_type, 'UNKNOWN');
    attempt.reviewerIdentity = textOrNull(details.reviewer_identity) || attempt.reviewerIdentity;
    attempt.executionMode = textOrNull(details.reviewer_execution_mode) || attempt.executionMode;
    attempt.reviewContextSha256 = shaOrNull(details.review_context_sha256) || attempt.reviewContextSha256;
    attempt.reviewTreeStateSha256 = shaOrNull(details.review_tree_state_sha256) || attempt.reviewTreeStateSha256;
    attempt.reviewScopeSha256 = shaOrNull(details.review_scope_sha256) || attempt.reviewScopeSha256;
    attempt.codeScopeSha256 = shaOrNull(details.code_scope_sha256) || attempt.codeScopeSha256;
    if (eventType === 'REVIEWER_DELEGATION_STARTED') {
        attempt.status = 'running';
        attempt.startedAtUtc = utcOrNull(details.delegation_started_at_utc)
            || utcOrNull(event.timestamp_utc)
            || attempt.startedAtUtc;
    } else if (eventType === 'REVIEWER_LAUNCH_COMPLETED' || eventType === 'REVIEWER_INVOCATION_ATTESTED') {
        attempt.status = 'launched';
    } else if (eventType === 'REVIEW_RECORDED') {
        attempt.status = 'completed';
        attempt.verdict = nonEmptyText(event.outcome, 'UNKNOWN');
        attempt.completedAtUtc = utcOrNull(details.recorded_at_utc) || utcOrNull(event.timestamp_utc);
    }
    attempt.provenance = provenance;
}

interface ReviewAttemptHistory {
    readonly attempts: Map<string, MutableReviewAttempt>;
    readonly latestByType: Map<string, MutableReviewAttempt>;
    readonly countByType: Map<string, number>;
}

/** Only a prepared launch or a recorded review may open an attempt; other events update a known one. */
function findOrOpenReviewAttempt(
    history: ReviewAttemptHistory,
    taskId: string,
    reviewType: string,
    event: Record<string, unknown>,
    provenance: CatalogRowProvenance
): MutableReviewAttempt | undefined {
    const eventType = nonEmptyText(event.event_type, 'UNKNOWN');
    const prepared = eventType === 'REVIEWER_LAUNCH_PREPARED';
    const declaredAttemptId = nonEmptyText(eventDetails(event).reviewer_launch_attempt_id, '');
    const attemptNumber = (history.countByType.get(reviewType) || 0) + 1;
    const attemptId = declaredAttemptId || `${taskId}:${reviewType}:${attemptNumber}`;
    const known = prepared || declaredAttemptId
        ? history.attempts.get(attemptId)
        : history.latestByType.get(reviewType);
    if (known) {
        if (prepared) history.latestByType.set(reviewType, known);
        return known;
    }
    if (!prepared && eventType !== 'REVIEW_RECORDED') return undefined;
    const attempt = createReviewAttempt(taskId, reviewType, attemptId, attemptNumber, event, provenance);
    history.attempts.set(attemptId, attempt);
    history.countByType.set(reviewType, attemptNumber);
    history.latestByType.set(reviewType, attempt);
    return attempt;
}

function reviewReceipt(
    taskId: string,
    reviewType: string,
    attemptId: string | null,
    source: CanonicalSourceSnapshot,
    record: JsonlRecord,
    event: Record<string, unknown>,
    provenance: CatalogRowProvenance
): CatalogReviewReceipt {
    const details = eventDetails(event);
    const receiptId = shaOrNull(details.receipt_sha256)
        || shaOrNull(eventIntegrity(event).event_sha256)
        || sha256Hex(`${source.path}\0${record.offset}`);
    const recordedAtUtc = utcOrNull(details.recorded_at_utc) || utcOrNull(event.timestamp_utc);
    if (!recordedAtUtc) {
        throw new CanonicalCatalogInputError(
            source.path,
            `review receipt at line ${record.lineNumber} has no valid timestamp.`
        );
    }
    return {
        receiptId,
        attemptId,
        taskId,
        reviewType,
        verdict: nonEmptyText(event.outcome, 'UNKNOWN'),
        trustLevel: textOrNull(details.trust_level),
        reviewerIdentity: textOrNull(details.reviewer_identity),
        reviewerExecutionMode: textOrNull(details.reviewer_execution_mode),
        reusedExistingReview: details.reused_existing_review === true,
        recordedAtUtc,
        preflightSha256: shaOrNull(details.preflight_sha256),
        scopeSha256: shaOrNull(details.scope_sha256),
        reviewContextSha256: shaOrNull(details.review_context_sha256),
        reviewTreeStateSha256: shaOrNull(details.review_tree_state_sha256),
        reviewArtifactSha256: shaOrNull(details.review_artifact_sha256),
        provenance
    };
}

function parseTaskEvents(
    repoRoot: string,
    reviewsRoot: string,
    source: CanonicalSourceSnapshot,
    taskId: string
): TaskTimelineRows {
    const integrity = inspectTaskEventFile(source.fullPath, taskId);
    if (integrity.status !== 'PASS' && integrity.status !== 'EMPTY') {
        throw new CanonicalCatalogInputError(
            source.path,
            integrity.violations[0] || `task timeline integrity status is ${integrity.status}.`
        );
    }

    const lifecycleEvents: CatalogLifecycleEvent[] = [];
    const attemptHistory: ReviewAttemptHistory = {
        attempts: new Map(),
        latestByType: new Map(),
        countByType: new Map()
    };
    const reviewReceipts: CatalogReviewReceipt[] = [];
    const artifactCandidates = new Map<string, ArtifactCandidate>();

    for (const record of readJsonlRecords(source)) {
        const event = parseJsonRecord(source, record);
        if (event.task_id !== taskId) {
            throw new CanonicalCatalogInputError(
                source.path,
                `foreign task_id '${String(event.task_id || '')}' at line ${record.lineNumber}.`
            );
        }
        const provenance = eventProvenance(source, record, event);
        lifecycleEvents.push(lifecycleRow(taskId, record, event, provenance));
        const details = eventDetails(event);
        const reviewType = nonEmptyText(details.review_type, '');
        const attempt = reviewType
            ? findOrOpenReviewAttempt(attemptHistory, taskId, reviewType, event, provenance)
            : undefined;
        if (attempt) updateReviewAttempt(attempt, event, provenance);
        const attemptId = attempt?.attemptId || null;
        if (reviewType && nonEmptyText(event.event_type, 'UNKNOWN') === 'REVIEW_RECORDED') {
            reviewReceipts.push(reviewReceipt(taskId, reviewType, attemptId, source, record, event, provenance));
        }
        addArtifactCandidates(artifactCandidates, repoRoot, reviewsRoot, taskId, attemptId, details, provenance);
    }
    return {
        lifecycleEvents,
        reviewAttempts: [...attemptHistory.attempts.values()],
        reviewReceipts,
        artifactCandidates
    };
}

export function readTaskTimelines(
    repoRoot: string,
    workspaceRealPath: string,
    runtimeRoot: string,
    observedAtUtc: string
): TaskTimelineRows & { sources: CanonicalSourceSnapshot[] } {
    const reviewsRoot = path.join(runtimeRoot, 'reviews');
    const sources: CanonicalSourceSnapshot[] = [];
    const lifecycleEvents: CatalogLifecycleEvent[] = [];
    const reviewAttempts: CatalogReviewAttempt[] = [];
    const reviewReceipts: CatalogReviewReceipt[] = [];
    const artifactCandidates = new Map<string, ArtifactCandidate>();
    const eventFiles = listRegularFiles(
        repoRoot,
        workspaceRealPath,
        path.join(runtimeRoot, 'task-events'),
        (name) => parseTaskIdJsonlFileName(name) !== null
    );
    for (const eventFile of eventFiles) {
        const taskId = parseTaskIdJsonlFileName(path.basename(eventFile));
        if (!taskId) continue;
        const source = readSource(repoRoot, workspaceRealPath, eventFile, 'task_events', observedAtUtc);
        sources.push(source);
        const parsed = parseTaskEvents(repoRoot, reviewsRoot, source, taskId);
        lifecycleEvents.push(...parsed.lifecycleEvents);
        reviewAttempts.push(...parsed.reviewAttempts);
        reviewReceipts.push(...parsed.reviewReceipts);
        for (const [artifactPath, candidate] of parsed.artifactCandidates) {
            storeArtifactCandidate(artifactCandidates, artifactPath, candidate);
        }
    }
    return { sources, lifecycleEvents, reviewAttempts, reviewReceipts, artifactCandidates };
}
