import * as fs from 'node:fs';
import * as path from 'node:path';
import { scanTaskEventLocks } from '../gate-runtime/task-events';
import {
    DEFAULT_METRICS_FILE_NAME,
    isBundleRootLike,
    resolveBundleNameForTarget
} from '../core/constants';
import { isLowNoiseRuntimeWritesEnabled } from '../gate-runtime/derived-runtime-writes';
import {
    appendMetricLinesUnlocked,
    countFileLinesStreaming,
    DEFAULT_METRICS_MAX_LINES,
    pruneMetricsFileUnlocked,
    withMetricsFileLock,
    writeFileAtomic
} from './metrics-file';
import { NOISY_ARTIFACT_THRESHOLD_BYTES, scanRuntimeTreeForToxins } from './toxin-runtime-scan';
import { collectRuntimeToxinScanWithCache } from './toxin-snapshot-cache';

export {
    appendMetricJsonLines,
    countFileLinesStreaming,
    DEFAULT_METRICS_MAX_LINES,
    pruneMetricsFile,
    withMetricsFileLock
} from './metrics-file';

// ── Types ────────────────────────────────────────────────────────────

export type ToxinMetricType =
    | 'disk_artifact_growth'
    | 'stale_locks'
    | 'cleanup_candidates'
    | 'gate_overhead'
    | 'noisy_outputs';

export interface ToxinMetricEntry {
    timestamp_utc: string;
    metric_type: ToxinMetricType;
    value: number;
    unit: string;
    metadata: Record<string, unknown>;
}

export interface DiskArtifactSummary {
    directory: string;
    file_count: number;
    total_bytes: number;
}

export interface ToxinSnapshot {
    timestamp_utc: string;
    runtime_disk: DiskArtifactSummary[];
    runtime_total_bytes: number;
    stale_lock_count: number;
    cleanup_candidate_count: number;
    cleanup_candidate_bytes: number;
    noisy_artifact_count: number;
    noisy_artifact_bytes: number;
    gate_event_count: number;
    metrics_file_lines: number;
}

export interface ToxinStatusSummary {
    runtime_total_bytes: number;
    runtime_total_label: string;
    stale_lock_count: number;
    cleanup_candidate_count: number;
    cleanup_candidate_bytes: number;
    noisy_artifact_count: number;
    gate_event_count: number;
    metrics_file_lines: number;
    warnings: string[];
}

export interface CollectToxinSnapshotOptions {
    bundleRoot?: string;
    metricsPath?: string;
    useCache?: boolean;
    readOnly?: boolean;
    cleanupMaxAgeDays?: number;
    nowMs?: number;
}

export interface RecordToxinMetricsSnapshotOptions extends CollectToxinSnapshotOptions {
    maxLines?: number;
}

export interface ToxinMetricsSnapshotDueOptions {
    minIntervalMs?: number;
}

// ── Constants ────────────────────────────────────────────────────────

export const DEFAULT_TOXIN_SNAPSHOT_MIN_INTERVAL_MS = 60 * 1000;

// ── Helpers ──────────────────────────────────────────────────────────

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function looksLikeRuntimeBundleRoot(candidateRoot: string): boolean {
    try {
        const runtimePath = path.join(candidateRoot, 'runtime');
        return fs.existsSync(runtimePath) && fs.statSync(runtimePath).isDirectory();
    } catch {
        return false;
    }
}

function resolveToxinPaths(
    repoRoot: string,
    options: CollectToxinSnapshotOptions = {}
): { orchestratorRoot: string; runtimeRoot: string; metricsPath: string } {
    const normalizedRepoRoot = path.resolve(repoRoot);
    const explicitBundleRoot = String(options.bundleRoot || '').trim();

    let orchestratorRoot = normalizedRepoRoot;
    if (explicitBundleRoot) {
        const resolvedBundleRoot = path.resolve(explicitBundleRoot);
        if (isBundleRootLike(resolvedBundleRoot) || looksLikeRuntimeBundleRoot(resolvedBundleRoot)) {
            orchestratorRoot = resolvedBundleRoot;
        }
    } else if (!(isBundleRootLike(normalizedRepoRoot) || looksLikeRuntimeBundleRoot(normalizedRepoRoot))) {
        orchestratorRoot = path.join(normalizedRepoRoot, resolveBundleNameForTarget(normalizedRepoRoot));
    }

    const runtimeRoot = path.join(orchestratorRoot, 'runtime');
    const metricsPath = String(options.metricsPath || '').trim()
        ? path.resolve(String(options.metricsPath))
        : path.join(runtimeRoot, DEFAULT_METRICS_FILE_NAME);
    return {
        orchestratorRoot,
        runtimeRoot,
        metricsPath
    };
}

// ── Snapshot Collection ──────────────────────────────────────────────

export function countStaleLocks(orchestratorRoot: string): number {
    try {
        const scanResult = scanTaskEventLocks(orchestratorRoot);
        return scanResult.stale_count;
    } catch {
        return 0;
    }
}

// ── Full Snapshot ────────────────────────────────────────────────────

export function collectToxinSnapshot(repoRoot: string, options: CollectToxinSnapshotOptions = {}): ToxinSnapshot {
    const { orchestratorRoot, runtimeRoot, metricsPath } = resolveToxinPaths(repoRoot, options);
    const cleanupMaxAgeDays = options.cleanupMaxAgeDays ?? 30;
    const nowMs = options.nowMs ?? Date.now();
    const runtimeScan = collectRuntimeToxinScanWithCache({
        orchestratorRoot,
        runtimeRoot,
        cleanupMaxAgeDays,
        nowMs,
        cacheEnabled: options.useCache !== false,
        readOnly: options.readOnly,
        collectFresh: () => scanRuntimeTreeForToxins(runtimeRoot, cleanupMaxAgeDays, nowMs)
    });
    const staleLocks = countStaleLocks(orchestratorRoot);
    const metricsLines = countFileLinesStreaming(metricsPath);

    return {
        timestamp_utc: new Date(nowMs).toISOString(),
        runtime_disk: runtimeScan.diskSummaries,
        runtime_total_bytes: runtimeScan.runtimeTotalBytes,
        stale_lock_count: staleLocks,
        cleanup_candidate_count: runtimeScan.cleanupCandidateCount,
        cleanup_candidate_bytes: runtimeScan.cleanupCandidateBytes,
        noisy_artifact_count: runtimeScan.noisyArtifactCount,
        noisy_artifact_bytes: runtimeScan.noisyArtifactBytes,
        gate_event_count: runtimeScan.gateEventCount,
        metrics_file_lines: metricsLines
    };
}

// ── Status Summary ───────────────────────────────────────────────────

export function buildToxinStatusSummary(snapshot: ToxinSnapshot): ToxinStatusSummary {
    const warnings: string[] = [];

    if (snapshot.stale_lock_count > 0) {
        warnings.push(`${snapshot.stale_lock_count} stale lock(s) detected; run garda gc to preview, then rerun with --confirm to clean`);
    }
    if (snapshot.cleanup_candidate_count > 0) {
        warnings.push(
            `${snapshot.cleanup_candidate_count} cleanup candidate(s) (${formatBytes(snapshot.cleanup_candidate_bytes)}); run garda gc to preview retention tiers before --confirm`
        );
    }
    if (snapshot.noisy_artifact_count > 0) {
        warnings.push(
            `${snapshot.noisy_artifact_count} oversized artifact(s) (>${formatBytes(NOISY_ARTIFACT_THRESHOLD_BYTES)} each, ${formatBytes(snapshot.noisy_artifact_bytes)} total)`
        );
    }
    if (snapshot.metrics_file_lines > DEFAULT_METRICS_MAX_LINES) {
        warnings.push(
            `metrics.jsonl has ${snapshot.metrics_file_lines} lines (limit ${DEFAULT_METRICS_MAX_LINES}); run garda gc to prune`
        );
    }

    return {
        runtime_total_bytes: snapshot.runtime_total_bytes,
        runtime_total_label: formatBytes(snapshot.runtime_total_bytes),
        stale_lock_count: snapshot.stale_lock_count,
        cleanup_candidate_count: snapshot.cleanup_candidate_count,
        cleanup_candidate_bytes: snapshot.cleanup_candidate_bytes,
        noisy_artifact_count: snapshot.noisy_artifact_count,
        gate_event_count: snapshot.gate_event_count,
        metrics_file_lines: snapshot.metrics_file_lines,
        warnings
    };
}

export function formatToxinSummaryLines(summary: ToxinStatusSummary): string[] {
    const lines: string[] = [];
    lines.push(`RuntimeDisk: ${summary.runtime_total_label}`);
    lines.push(`  GateEvents: ~${summary.gate_event_count} | StaleLocks: ${summary.stale_lock_count} | CleanupCandidates: ${summary.cleanup_candidate_count} | NoisyArtifacts: ${summary.noisy_artifact_count}`);
    lines.push(`  MetricsLines: ${summary.metrics_file_lines}/${DEFAULT_METRICS_MAX_LINES}`);
    for (const warning of summary.warnings) {
        lines.push(`  Warning: ${warning}`);
    }
    return lines;
}

// ── Toxin Snapshot as Metric Entry ───────────────────────────────────

export function snapshotToMetricEntries(snapshot: ToxinSnapshot): ToxinMetricEntry[] {
    const ts = snapshot.timestamp_utc;
    return [
        {
            timestamp_utc: ts,
            metric_type: 'disk_artifact_growth',
            value: snapshot.runtime_total_bytes,
            unit: 'bytes',
            metadata: {
                directories: snapshot.runtime_disk
            }
        },
        {
            timestamp_utc: ts,
            metric_type: 'stale_locks',
            value: snapshot.stale_lock_count,
            unit: 'count',
            metadata: {}
        },
        {
            timestamp_utc: ts,
            metric_type: 'cleanup_candidates',
            value: snapshot.cleanup_candidate_count,
            unit: 'count',
            metadata: {
                total_bytes: snapshot.cleanup_candidate_bytes
            }
        },
        {
            timestamp_utc: ts,
            metric_type: 'gate_overhead',
            value: snapshot.gate_event_count,
            unit: 'events',
            metadata: {}
        },
        {
            timestamp_utc: ts,
            metric_type: 'noisy_outputs',
            value: snapshot.noisy_artifact_count,
            unit: 'count',
            metadata: {
                total_bytes: snapshot.noisy_artifact_bytes
            }
        }
    ];
}

function toxinSnapshotStatePath(metricsPath: string): string {
    return `${metricsPath}.toxin-snapshot-state.json`;
}

function readLastToxinSnapshotRecordedAtMs(statePath: string): number {
    try {
        const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
        const timestamp = Date.parse(String(parsed.last_recorded_at_utc || ''));
        return Number.isFinite(timestamp) ? timestamp : 0;
    } catch {
        return 0;
    }
}

export function shouldRecordToxinMetricsSnapshot(
    metricsPath: string,
    options: ToxinMetricsSnapshotDueOptions = {}
): boolean {
    if (!metricsPath) return false;
    if (isLowNoiseRuntimeWritesEnabled()) return false;
    const minIntervalMs = options.minIntervalMs ?? DEFAULT_TOXIN_SNAPSHOT_MIN_INTERVAL_MS;
    if (minIntervalMs <= 0) return true;
    return withMetricsFileLock(metricsPath, false, () => {
        const statePath = toxinSnapshotStatePath(metricsPath);
        const now = Date.now();
        const previous = readLastToxinSnapshotRecordedAtMs(statePath);
        if (previous > 0 && now - previous < minIntervalMs) {
            return false;
        }
        writeFileAtomic(statePath, JSON.stringify({
            last_recorded_at_utc: new Date(now).toISOString(),
            min_interval_ms: minIntervalMs
        }) + '\n');
        return true;
    });
}

export function recordToxinMetricsSnapshot(
    repoRoot: string,
    options: RecordToxinMetricsSnapshotOptions = {}
): ToxinSnapshot {
    const resolvedPaths = resolveToxinPaths(repoRoot, options);
    const snapshot = collectToxinSnapshot(repoRoot, options);
    if (isLowNoiseRuntimeWritesEnabled()) {
        return snapshot;
    }
    const entries = snapshotToMetricEntries(snapshot);
    const maxLines = options.maxLines ?? DEFAULT_METRICS_MAX_LINES;
    withMetricsFileLock(resolvedPaths.metricsPath, undefined, () => {
        appendMetricLinesUnlocked(resolvedPaths.metricsPath, entries.map(entry => JSON.stringify(entry)));
        pruneMetricsFileUnlocked(resolvedPaths.metricsPath, maxLines);
    });
    return snapshot;
}
