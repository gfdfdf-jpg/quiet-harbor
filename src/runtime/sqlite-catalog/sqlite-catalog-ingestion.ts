import * as fs from 'node:fs';
import * as path from 'node:path';

import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { sha256Hex } from '../../core/project-memory';
import { isPlainRecord } from '../../core/records';
import { isCanonicalTaskId } from '../../core/task-ids';
import { parseCanonicalActiveTaskQueue } from '../../core/task-md-table';
import {
    readRuntimeMutationGeneration,
    RuntimeMutationGenerationError,
    type RuntimeMutationGenerationSnapshot
} from '../../gate-runtime/runtime-mutation-generation';
import type {
    CatalogArtifact,
    CatalogCanonicalSource,
    CatalogMetricSample,
    CatalogRetentionState,
    CatalogTaskLedger,
    CatalogTaskRow,
    DerivedCatalogProjection
} from './sqlite-catalog-contracts';
import { errorMessage } from './sqlite-catalog-errors';
import { materializeArtifacts } from './sqlite-catalog-review-artifacts';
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
    sourceProvenance,
    textOrNull,
    utcOrNull
} from './sqlite-catalog-source-records';
import { readTaskTimelines } from './sqlite-catalog-task-events';
import { validateCatalogProjection } from './sqlite-catalog-validation';

export { CanonicalCatalogInputError } from './sqlite-catalog-source-files';

export type CanonicalCatalogSourceFingerprint = CatalogCanonicalSource;

export interface CanonicalCatalogBuildOptions {
    readonly clock?: () => string;
}

export interface CanonicalCatalogBuildResult {
    readonly projection: DerivedCatalogProjection;
    readonly sourcePaths: readonly string[];
    readonly sourceFingerprints: readonly CanonicalCatalogSourceFingerprint[];
    readonly diagnostics: readonly string[];
}

function nonNegativeInteger(value: unknown): number {
    return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0;
}

function parseTaskRows(source: CanonicalSourceSnapshot): CatalogTaskRow[] {
    const parsed = parseCanonicalActiveTaskQueue(source.content.toString('utf8'));
    if (!parsed.found) {
        throw new CanonicalCatalogInputError(source.path, parsed.unavailableReason || 'canonical task queue is unavailable.');
    }
    return parsed.rows.map((row, queuePosition) => ({
        taskId: row.taskId,
        status: row.status || null,
        priority: row.priority || null,
        area: row.area || null,
        title: row.title || null,
        owner: row.owner || null,
        updatedText: row.updated || null,
        profile: row.profile || null,
        notes: row.notes || null,
        queuePosition,
        provenance: sourceProvenance(source, sha256Hex(row.rawLine), {
            sequence: queuePosition,
            offset: row.lineIndex
        })
    }));
}

function parseLedger(source: CanonicalSourceSnapshot, expectedTaskId: string): {
    ledger: CatalogTaskLedger;
    retention: CatalogRetentionState;
} {
    let parsed: unknown;
    try {
        parsed = JSON.parse(source.content.toString('utf8'));
    } catch (error: unknown) {
        throw new CanonicalCatalogInputError(
            source.path,
            `invalid JSON: ${error instanceof Error ? error.message : String(error)}`
        );
    }
    if (!isPlainRecord(parsed) || parsed.task_id !== expectedTaskId || parsed.event_source !== 'task-history-ledger') {
        throw new CanonicalCatalogInputError(source.path, 'task ledger identity is invalid.');
    }
    const verification = isPlainRecord(parsed.verification) ? parsed.verification : {};
    const lifecycle = isPlainRecord(parsed.lifecycle) ? parsed.lifecycle : {};
    const timing = isPlainRecord(parsed.timing) ? parsed.timing : {};
    const scope = isPlainRecord(parsed.scope) ? parsed.scope : {};
    const generatedAtUtc = utcOrNull(parsed.generated_utc);
    if (!generatedAtUtc) {
        throw new CanonicalCatalogInputError(source.path, 'generated_utc is invalid.');
    }
    const rowProvenance = sourceProvenance(source, sha256Hex(source.content), {
        timestampUtc: generatedAtUtc
    });
    const retentionTier = textOrNull(lifecycle.retention_tier);
    const queueStatus = textOrNull(lifecycle.queue_status);
    return {
        ledger: {
            taskId: expectedTaskId,
            auditStatus: nonEmptyText(parsed.audit_status, 'UNKNOWN'),
            verificationStatus: nonEmptyText(verification.status, 'UNKNOWN'),
            queueStatus,
            healthState: textOrNull(lifecycle.health_state),
            retentionTier,
            integrityStatus: nonEmptyText(lifecycle.integrity_status, 'UNKNOWN'),
            pointInTimeStatus: nonEmptyText(lifecycle.point_in_time_status, 'UNKNOWN'),
            blockerCount: nonNegativeInteger(lifecycle.blocker_count),
            firstEventUtc: utcOrNull(timing.first_event_utc),
            lastEventUtc: utcOrNull(timing.last_event_utc),
            changedFilesCount: nonNegativeInteger(scope.changed_files_count),
            changedLinesTotal: nonNegativeInteger(scope.changed_lines_total),
            generatedAtUtc,
            provenance: rowProvenance
        },
        retention: {
            retentionId: `task:${expectedTaskId}`,
            taskId: expectedTaskId,
            artifactId: null,
            state: queueStatus === 'DONE' ? 'retained' : 'active',
            tier: retentionTier,
            eligibleAtUtc: null,
            reason: 'Projected from canonical task ledger.',
            policySha256: null,
            provenance: rowProvenance
        }
    };
}

function readTaskLedgers(
    repoRoot: string,
    workspaceRealPath: string,
    ledgerRoot: string,
    observedAtUtc: string
): {
    sources: CanonicalSourceSnapshot[];
    taskLedgers: CatalogTaskLedger[];
    retentionStates: CatalogRetentionState[];
} {
    const sources: CanonicalSourceSnapshot[] = [];
    const taskLedgers: CatalogTaskLedger[] = [];
    const retentionStates: CatalogRetentionState[] = [];
    const ledgerFiles = listRegularFiles(
        repoRoot,
        workspaceRealPath,
        ledgerRoot,
        (name) => name.endsWith('.json')
    );
    for (const ledgerFile of ledgerFiles) {
        const taskId = path.basename(ledgerFile, '.json');
        if (!isCanonicalTaskId(taskId)) continue;
        const source = readSource(repoRoot, workspaceRealPath, ledgerFile, 'task_ledger', observedAtUtc);
        sources.push(source);
        const parsed = parseLedger(source, taskId);
        taskLedgers.push(parsed.ledger);
        retentionStates.push(parsed.retention);
    }
    return { sources, taskLedgers, retentionStates };
}

function scalarMetricLabels(value: unknown): Readonly<Record<string, string>> {
    if (!isPlainRecord(value)) return {};
    const labels: Record<string, string> = {};
    for (const [key, rawValue] of Object.entries(value).sort(([left], [right]) => left.localeCompare(right))) {
        if (!key.trim() || Object.keys(labels).length >= 32) break;
        if (!['string', 'number', 'boolean'].includes(typeof rawValue)) continue;
        const normalized = String(rawValue).trim();
        if (!normalized) continue;
        labels[key] = normalized.slice(0, 512);
    }
    return labels;
}

function parseMetrics(source: CanonicalSourceSnapshot): CatalogMetricSample[] {
    const samples: CatalogMetricSample[] = [];
    for (const record of readJsonlRecords(source)) {
        const parsed = parseJsonRecord(source, record);
        const recordedAtUtc = utcOrNull(parsed.timestamp_utc);
        if (!recordedAtUtc) {
            throw new CanonicalCatalogInputError(
                source.path,
                `metric at line ${record.lineNumber} has no valid timestamp_utc.`
            );
        }
        const name = nonEmptyText(parsed.metric_type, nonEmptyText(parsed.event_type, 'runtime_event'));
        const numericValue = typeof parsed.value === 'number' && Number.isFinite(parsed.value)
            ? parsed.value
            : null;
        const textValue = numericValue === null
            ? nonEmptyText(parsed.status, nonEmptyText(parsed.event_type, 'observed'))
            : null;
        const recordContentSha256 = sha256Hex(record.text);
        const taskId = isCanonicalTaskId(parsed.task_id) ? String(parsed.task_id) : null;
        samples.push({
            metricId: sha256Hex(`${source.path}\0${record.offset}\0${recordContentSha256}`),
            taskId,
            name,
            valueNumeric: numericValue,
            valueText: textValue,
            unit: textOrNull(parsed.unit),
            labels: scalarMetricLabels(parsed.metadata),
            recordedAtUtc,
            provenance: sourceProvenance(source, recordContentSha256, {
                sequence: record.lineNumber,
                offset: record.offset,
                timestampUtc: recordedAtUtc
            })
        });
    }
    return samples;
}

function fingerprintSources(
    sources: readonly CanonicalSourceSnapshot[],
    artifacts: readonly CatalogArtifact[]
): readonly CanonicalCatalogSourceFingerprint[] {
    return [
        ...sources.map((source) => ({
            sourceKind: source.kind,
            sourcePath: source.path,
            contentSha256: source.contentSha256,
            observedAtUtc: source.observedAtUtc
        })),
        ...artifacts.map((artifact) => ({
            sourceKind: artifact.provenance.sourceKind,
            sourcePath: artifact.provenance.sourcePath,
            contentSha256: artifact.provenance.sourceContentSha256,
            observedAtUtc: artifact.provenance.sourceObservedAtUtc
        }))
    ];
}

function snapshotHash(fingerprints: readonly CanonicalCatalogSourceFingerprint[]): string {
    const normalized = [...fingerprints]
        .sort((left, right) => (
            left.sourcePath.localeCompare(right.sourcePath)
            || left.sourceKind.localeCompare(right.sourceKind)
        ))
        .map((source) => ({
            sourceKind: source.sourceKind,
            sourcePath: source.sourcePath,
            contentSha256: source.contentSha256
        }));
    return sha256Hex(JSON.stringify(normalized));
}

type RuntimeGenerationCheckpoint =
    | { readonly status: 'available'; readonly snapshot: RuntimeMutationGenerationSnapshot }
    | { readonly status: 'missing'; readonly diagnostic: string };

function readRuntimeGenerationCheckpoint(orchestratorRoot: string): RuntimeGenerationCheckpoint {
    try {
        return {
            status: 'available',
            snapshot: readRuntimeMutationGeneration(orchestratorRoot)
        };
    } catch (error: unknown) {
        if (error instanceof RuntimeMutationGenerationError && error.code === 'MISSING') {
            return { status: 'missing', diagnostic: error.message };
        }
        throw new CanonicalCatalogInputError(
            'runtime/.runtime-mutation-generation',
            `cannot establish a stable canonical snapshot: ${error instanceof Error ? error.message : String(error)}`
        );
    }
}

function assertStableRuntimeGeneration(
    before: RuntimeGenerationCheckpoint,
    after: RuntimeGenerationCheckpoint
): number | null {
    if (before.status !== after.status) {
        throw new CanonicalCatalogInputError(
            'runtime/.runtime-mutation-generation',
            'canonical mutation tracking changed while the catalog snapshot was being built; retry reconciliation.'
        );
    }
    if (before.status === 'missing' || after.status === 'missing') return null;
    if (
        before.snapshot.generation !== after.snapshot.generation
        || before.snapshot.transition_sequence !== after.snapshot.transition_sequence
        || before.snapshot.state_sha256 !== after.snapshot.state_sha256
    ) {
        throw new CanonicalCatalogInputError(
            'runtime/.runtime-mutation-generation',
            'canonical sources changed while the catalog snapshot was being built; retry reconciliation.'
        );
    }
    return after.snapshot.generation;
}

export function buildCanonicalCatalogProjection(
    repoRoot: string,
    options: CanonicalCatalogBuildOptions = {}
): CanonicalCatalogBuildResult {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const workspaceRealPath = fs.realpathSync.native(resolvedRepoRoot);
    const orchestratorRoot = joinOrchestratorPath(resolvedRepoRoot, '');
    const runtimeRoot = path.join(orchestratorRoot, 'runtime');
    const generationBeforeScan = readRuntimeGenerationCheckpoint(orchestratorRoot);
    const observedAtUtc = (options.clock || (() => new Date().toISOString()))();
    if (!utcOrNull(observedAtUtc)) throw new Error('Catalog build clock must return a UTC ISO-8601 timestamp.');

    const taskSource = readSource(
        resolvedRepoRoot,
        workspaceRealPath,
        path.join(resolvedRepoRoot, 'TASK.md'),
        'task_queue',
        observedAtUtc
    );
    const tasks = parseTaskRows(taskSource);
    const timelines = readTaskTimelines(resolvedRepoRoot, workspaceRealPath, runtimeRoot, observedAtUtc);
    const ledgers = readTaskLedgers(
        resolvedRepoRoot,
        workspaceRealPath,
        path.join(runtimeRoot, 'task-ledger'),
        observedAtUtc
    );
    const sources = [taskSource, ...timelines.sources, ...ledgers.sources];

    const metricSamples: CatalogMetricSample[] = [];
    const metricsPath = path.join(runtimeRoot, 'metrics.jsonl');
    if (fs.existsSync(metricsPath)) {
        const source = readSource(resolvedRepoRoot, workspaceRealPath, metricsPath, 'metrics', observedAtUtc);
        sources.push(source);
        metricSamples.push(...parseMetrics(source));
    }

    const artifacts = materializeArtifacts(resolvedRepoRoot, workspaceRealPath, timelines.artifactCandidates)
        .sort((left, right) => left.path.localeCompare(right.path));
    const sourceFingerprints = fingerprintSources(sources, artifacts);
    const generationAfterScan = readRuntimeGenerationCheckpoint(orchestratorRoot);
    const canonicalGeneration = assertStableRuntimeGeneration(generationBeforeScan, generationAfterScan);
    const diagnostics = generationBeforeScan.status === 'missing'
        ? [`Runtime mutation generation is unavailable: ${generationBeforeScan.diagnostic}`]
        : [];
    const projection: DerivedCatalogProjection = {
        generatedAtUtc: observedAtUtc,
        snapshotSha256: snapshotHash(sourceFingerprints),
        canonicalGeneration,
        canonicalSources: sourceFingerprints,
        tasks,
        lifecycleEvents: timelines.lifecycleEvents.sort((left, right) => (
            left.taskId.localeCompare(right.taskId) || left.taskSequence - right.taskSequence
        )),
        reviewAttempts: timelines.reviewAttempts
            .sort((left, right) => left.attemptId.localeCompare(right.attemptId)),
        reviewReceipts: timelines.reviewReceipts
            .sort((left, right) => left.receiptId.localeCompare(right.receiptId)),
        artifacts,
        taskLedgers: ledgers.taskLedgers.sort((left, right) => left.taskId.localeCompare(right.taskId)),
        retentionStates: ledgers.retentionStates
            .sort((left, right) => left.retentionId.localeCompare(right.retentionId)),
        metricSamples
    };
    validateCatalogProjection(projection);
    return {
        projection,
        sourcePaths: sourceFingerprints.map((source) => source.sourcePath),
        sourceFingerprints,
        diagnostics
    };
}

export function tryBuildCanonicalCatalogProjection(
    repoRoot: string,
    options: CanonicalCatalogBuildOptions
): { readonly status: 'valid'; readonly build: CanonicalCatalogBuildResult } | {
    readonly status: 'invalid';
    readonly diagnostic: string;
} {
    try {
        return { status: 'valid', build: buildCanonicalCatalogProjection(repoRoot, options) };
    } catch (error: unknown) {
        return {
            status: 'invalid',
            diagnostic: error instanceof CanonicalCatalogInputError
                ? error.message
                : `Canonical catalog scan failed: ${errorMessage(error, 'unknown error')}`
        };
    }
}
