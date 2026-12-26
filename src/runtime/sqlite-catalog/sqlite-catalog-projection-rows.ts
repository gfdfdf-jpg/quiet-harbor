import type { SQLInputValue } from 'node:sqlite';

import type {
    CatalogArtifact,
    CatalogLifecycleEvent,
    CatalogMetricSample,
    CatalogRetentionState,
    CatalogReviewAttempt,
    CatalogReviewReceipt,
    CatalogRowProvenance,
    CatalogTaskLedger,
    CatalogTaskRow,
    DerivedCatalogProjection
} from './sqlite-catalog-contracts';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import { type CanonicalSourceRow, sourceIdForProvenance } from './sqlite-catalog-validation';

export interface CatalogMetricLabelRow {
    readonly metricId: string;
    readonly key: string;
    readonly value: string;
}

function provenanceValues(provenance: CatalogRowProvenance): SQLInputValue[] {
    return [
        sourceIdForProvenance(provenance),
        provenance.sourceSequence,
        provenance.sourceOffset,
        provenance.sourceTimestampUtc,
        provenance.recordContentSha256
    ];
}

export function taskValues(row: CatalogTaskRow): SQLInputValue[] {
    return [
        row.taskId, row.status, row.priority, row.area, row.title, row.owner,
        row.updatedText, row.profile, row.notes, row.queuePosition,
        ...provenanceValues(row.provenance)
    ];
}

export function lifecycleEventValues(row: CatalogLifecycleEvent): SQLInputValue[] {
    return [
        row.taskId, row.taskSequence, row.eventType, row.outcome, row.actor, row.message,
        row.lifecyclePhase, row.statusSignal, row.healthState, row.terminalOutcome,
        row.previousEventSha256, row.eventSha256, ...provenanceValues(row.provenance)
    ];
}

export function reviewAttemptValues(row: CatalogReviewAttempt): SQLInputValue[] {
    return [
        row.attemptId, row.taskId, row.reviewType, row.attemptNumber, row.status,
        row.verdict, row.reviewerIdentity, row.executionMode, row.startedAtUtc,
        row.completedAtUtc, row.reviewContextSha256, row.reviewTreeStateSha256,
        row.reviewScopeSha256, row.codeScopeSha256, ...provenanceValues(row.provenance)
    ];
}

export function reviewReceiptValues(row: CatalogReviewReceipt): SQLInputValue[] {
    return [
        row.receiptId, row.attemptId, row.taskId, row.reviewType, row.verdict,
        row.trustLevel, row.reviewerIdentity, row.reviewerExecutionMode,
        row.reusedExistingReview ? 1 : 0, row.recordedAtUtc, row.preflightSha256,
        row.scopeSha256, row.reviewContextSha256, row.reviewTreeStateSha256,
        row.reviewArtifactSha256, ...provenanceValues(row.provenance)
    ];
}

export function artifactValues(row: CatalogArtifact): SQLInputValue[] {
    return [
        row.artifactId, row.taskId, row.reviewAttemptId, row.kind, row.path,
        row.contentSha256, row.sizeBytes, row.modifiedAtUtc,
        ...provenanceValues(row.provenance)
    ];
}

export function taskLedgerValues(row: CatalogTaskLedger): SQLInputValue[] {
    return [
        row.taskId, row.auditStatus, row.verificationStatus, row.queueStatus,
        row.healthState, row.retentionTier, row.integrityStatus, row.pointInTimeStatus,
        row.blockerCount, row.firstEventUtc, row.lastEventUtc, row.changedFilesCount,
        row.changedLinesTotal, row.generatedAtUtc, ...provenanceValues(row.provenance)
    ];
}

export function retentionStateValues(row: CatalogRetentionState): SQLInputValue[] {
    return [
        row.retentionId, row.taskId, row.artifactId, row.state, row.tier,
        row.eligibleAtUtc, row.reason, row.policySha256,
        ...provenanceValues(row.provenance)
    ];
}

export function metricSampleValues(row: CatalogMetricSample): SQLInputValue[] {
    return [
        row.metricId, row.taskId, row.name, row.valueNumeric, row.valueText, row.unit,
        row.recordedAtUtc, ...provenanceValues(row.provenance)
    ];
}

function insertRows<T>(
    database: CatalogDatabase,
    sql: string,
    rows: Iterable<T>,
    values: (row: T) => SQLInputValue[]
): void {
    const statement = database.prepare(sql);
    for (const row of rows) statement.run(...values(row));
}

export function insertSources(database: CatalogDatabase, sources: readonly CanonicalSourceRow[]): void {
    insertRows(database, `
        INSERT INTO canonical_sources (
            source_id, source_kind, source_path, content_sha256, observed_at_utc
        ) VALUES (?, ?, ?, ?, ?)
    `, sources, (source) => [
        source.sourceId,
        source.sourceKind,
        source.sourcePath,
        source.contentSha256,
        source.observedAtUtc
    ]);
}

export function insertTasks(database: CatalogDatabase, rows: readonly CatalogTaskRow[]): void {
    insertRows(database, `
        INSERT INTO task_queue_rows (
            task_id, status, priority, area, title, owner, updated_text, profile, notes,
            queue_position, source_id, source_sequence, source_offset,
            source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, taskValues);
}

export function insertLifecycleEvents(database: CatalogDatabase, rows: readonly CatalogLifecycleEvent[]): void {
    insertRows(database, `
        INSERT INTO lifecycle_events (
            task_id, task_sequence, event_type, outcome, actor, message, lifecycle_phase,
            status_signal, health_state, terminal_outcome, previous_event_sha256, event_sha256,
            source_id, source_sequence, source_offset, source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, lifecycleEventValues);
}

export function insertReviewAttempts(database: CatalogDatabase, rows: readonly CatalogReviewAttempt[]): void {
    insertRows(database, `
        INSERT INTO review_attempts (
            attempt_id, task_id, review_type, attempt_number, status, verdict,
            reviewer_identity, execution_mode, started_at_utc, completed_at_utc,
            review_context_sha256, review_tree_state_sha256, review_scope_sha256,
            code_scope_sha256, source_id, source_sequence, source_offset,
            source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, reviewAttemptValues);
}

export function insertReviewReceipts(database: CatalogDatabase, rows: readonly CatalogReviewReceipt[]): void {
    insertRows(database, `
        INSERT INTO review_receipts (
            receipt_id, attempt_id, task_id, review_type, verdict, trust_level,
            reviewer_identity, reviewer_execution_mode, reused_existing_review, recorded_at_utc,
            preflight_sha256, scope_sha256, review_context_sha256, review_tree_state_sha256,
            review_artifact_sha256, source_id, source_sequence, source_offset,
            source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, reviewReceiptValues);
}

export function insertArtifacts(database: CatalogDatabase, rows: readonly CatalogArtifact[]): void {
    insertRows(database, `
        INSERT INTO artifacts (
            artifact_id, task_id, review_attempt_id, artifact_kind, artifact_path,
            content_sha256, size_bytes, modified_at_utc, source_id, source_sequence,
            source_offset, source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, artifactValues);
}

export function insertTaskLedgers(database: CatalogDatabase, rows: readonly CatalogTaskLedger[]): void {
    insertRows(database, `
        INSERT INTO task_ledgers (
            task_id, audit_status, verification_status, queue_status, health_state,
            retention_tier, integrity_status, point_in_time_status, blocker_count,
            first_event_utc, last_event_utc, changed_files_count, changed_lines_total,
            generated_at_utc, source_id, source_sequence, source_offset,
            source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, taskLedgerValues);
}

export function insertRetentionState(database: CatalogDatabase, rows: readonly CatalogRetentionState[]): void {
    insertRows(database, `
        INSERT INTO retention_state (
            retention_id, task_id, artifact_id, retention_state, retention_tier,
            eligible_at_utc, reason, policy_sha256, source_id, source_sequence,
            source_offset, source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, retentionStateValues);
}

export function insertMetricSamples(database: CatalogDatabase, rows: readonly CatalogMetricSample[]): void {
    insertRows(database, `
        INSERT INTO metric_samples (
            metric_id, task_id, metric_name, value_numeric, value_text, unit,
            recorded_at_utc, source_id, source_sequence, source_offset,
            source_timestamp_utc, record_content_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, rows, metricSampleValues);
}

/** One label at a time: a large rebuild must not hold every label in memory. */
export function* metricLabelRows(samples: readonly CatalogMetricSample[]): Generator<CatalogMetricLabelRow> {
    for (const sample of samples) {
        for (const [key, value] of Object.entries(sample.labels).sort(([left], [right]) => left.localeCompare(right))) {
            yield { metricId: sample.metricId, key, value };
        }
    }
}

export function insertMetricLabels(database: CatalogDatabase, labels: Iterable<CatalogMetricLabelRow>): void {
    insertRows(database, `
        INSERT INTO metric_labels (metric_id, label_key, label_value) VALUES (?, ?, ?)
    `, labels, (label) => [label.metricId, label.key, label.value]);
}

export function insertProjectionRows(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection,
    sources: readonly CanonicalSourceRow[]
): void {
    insertSources(database, sources);
    insertTasks(database, projection.tasks);
    insertLifecycleEvents(database, projection.lifecycleEvents);
    insertReviewAttempts(database, projection.reviewAttempts);
    insertReviewReceipts(database, projection.reviewReceipts);
    insertArtifacts(database, projection.artifacts);
    insertTaskLedgers(database, projection.taskLedgers);
    insertRetentionState(database, projection.retentionStates);
    insertMetricSamples(database, projection.metricSamples);
    insertMetricLabels(database, metricLabelRows(projection.metricSamples));
}
