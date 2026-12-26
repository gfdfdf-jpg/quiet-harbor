import { createHash } from 'node:crypto';

import type {
    DerivedCatalogProjection,
    SqliteCatalogParityInspection
} from './sqlite-catalog-contracts';
import type { CatalogDatabase } from './sqlite-catalog-driver';
import {
    artifactValues,
    lifecycleEventValues,
    metricSampleValues,
    retentionStateValues,
    reviewAttemptValues,
    reviewReceiptValues,
    taskLedgerValues,
    taskValues
} from './sqlite-catalog-projection-rows';
import { type CanonicalSourceRow, validateCatalogProjection } from './sqlite-catalog-validation';

type ParityRows = readonly (readonly unknown[])[];

const PARITY_COLUMNS = Object.freeze({
    canonical_sources: ['source_id', 'source_kind', 'source_path', 'content_sha256'],
    task_queue_rows: [
        'task_id', 'status', 'priority', 'area', 'title', 'owner', 'updated_text',
        'profile', 'notes', 'queue_position', 'source_id', 'source_sequence',
        'source_offset', 'source_timestamp_utc', 'record_content_sha256'
    ],
    lifecycle_events: [
        'task_id', 'task_sequence', 'event_type', 'outcome', 'actor', 'message',
        'lifecycle_phase', 'status_signal', 'health_state', 'terminal_outcome',
        'previous_event_sha256', 'event_sha256', 'source_id', 'source_sequence',
        'source_offset', 'source_timestamp_utc', 'record_content_sha256'
    ],
    review_attempts: [
        'attempt_id', 'task_id', 'review_type', 'attempt_number', 'status', 'verdict',
        'reviewer_identity', 'execution_mode', 'started_at_utc', 'completed_at_utc',
        'review_context_sha256', 'review_tree_state_sha256', 'review_scope_sha256',
        'code_scope_sha256', 'source_id', 'source_sequence', 'source_offset',
        'source_timestamp_utc', 'record_content_sha256'
    ],
    review_receipts: [
        'receipt_id', 'attempt_id', 'task_id', 'review_type', 'verdict', 'trust_level',
        'reviewer_identity', 'reviewer_execution_mode', 'reused_existing_review',
        'recorded_at_utc', 'preflight_sha256', 'scope_sha256', 'review_context_sha256',
        'review_tree_state_sha256', 'review_artifact_sha256', 'source_id',
        'source_sequence', 'source_offset', 'source_timestamp_utc', 'record_content_sha256'
    ],
    artifacts: [
        'artifact_id', 'task_id', 'review_attempt_id', 'artifact_kind', 'artifact_path',
        'content_sha256', 'size_bytes', 'modified_at_utc', 'source_id', 'source_sequence',
        'source_offset', 'source_timestamp_utc', 'record_content_sha256'
    ],
    task_ledgers: [
        'task_id', 'audit_status', 'verification_status', 'queue_status', 'health_state',
        'retention_tier', 'integrity_status', 'point_in_time_status', 'blocker_count',
        'first_event_utc', 'last_event_utc', 'changed_files_count', 'changed_lines_total',
        'generated_at_utc', 'source_id', 'source_sequence', 'source_offset',
        'source_timestamp_utc', 'record_content_sha256'
    ],
    retention_state: [
        'retention_id', 'task_id', 'artifact_id', 'retention_state', 'retention_tier',
        'eligible_at_utc', 'reason', 'policy_sha256', 'source_id', 'source_sequence',
        'source_offset', 'source_timestamp_utc', 'record_content_sha256'
    ],
    metric_samples: [
        'metric_id', 'task_id', 'metric_name', 'value_numeric', 'value_text', 'unit',
        'recorded_at_utc', 'source_id', 'source_sequence', 'source_offset',
        'source_timestamp_utc', 'record_content_sha256'
    ],
    metric_labels: ['metric_id', 'label_key', 'label_value']
});

type ParityTable = keyof typeof PARITY_COLUMNS;

function parityDigest(rows: ParityRows): string {
    return createHash('sha256').update(JSON.stringify(rows), 'utf8').digest('hex');
}

function sortedRows(rows: ParityRows): ParityRows {
    return [...rows].sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function readParityRows(database: CatalogDatabase, tableName: ParityTable): ParityRows {
    const columns = PARITY_COLUMNS[tableName];
    const rows = database.prepare(
        `SELECT ${columns.join(', ')} FROM ${tableName}`
    ).all() as Record<string, unknown>[];
    return sortedRows(rows.map((row) => columns.map((column) => {
        const value = row[column];
        return typeof value === 'bigint' ? Number(value) : value;
    })));
}

function expectedParityRows(
    projection: DerivedCatalogProjection,
    sources: readonly CanonicalSourceRow[]
): readonly (readonly [ParityTable, ParityRows])[] {
    return [
        ['canonical_sources', sources.map((source) => [
            source.sourceId,
            source.sourceKind,
            source.sourcePath,
            source.contentSha256
        ])],
        ['task_queue_rows', projection.tasks.map(taskValues)],
        ['lifecycle_events', projection.lifecycleEvents.map(lifecycleEventValues)],
        ['review_attempts', projection.reviewAttempts.map(reviewAttemptValues)],
        ['review_receipts', projection.reviewReceipts.map(reviewReceiptValues)],
        ['artifacts', projection.artifacts.map(artifactValues)],
        ['task_ledgers', projection.taskLedgers.map(taskLedgerValues)],
        ['retention_state', projection.retentionStates.map(retentionStateValues)],
        ['metric_samples', projection.metricSamples.map(metricSampleValues)],
        ['metric_labels', projection.metricSamples.flatMap((sample) => (
            Object.entries(sample.labels).map(([key, value]) => [sample.metricId, key, value])
        ))]
    ];
}

export function inspectCatalogProjectionParity(
    database: CatalogDatabase,
    projection: DerivedCatalogProjection
): SqliteCatalogParityInspection {
    const sources = validateCatalogProjection(projection);
    const mismatchedTables: string[] = [];
    for (const [tableName, rows] of expectedParityRows(projection, sources)) {
        const expected = parityDigest(sortedRows(rows));
        const actual = parityDigest(readParityRows(database, tableName));
        if (expected !== actual) mismatchedTables.push(tableName);
    }
    return { parity: mismatchedTables.length === 0, mismatchedTables };
}
