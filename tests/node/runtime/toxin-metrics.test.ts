import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    DEFAULT_METRICS_MAX_LINES,
    countStaleLocks,
    collectToxinSnapshot,
    recordToxinMetricsSnapshot,
    shouldRecordToxinMetricsSnapshot,
    buildToxinStatusSummary,
    formatToxinSummaryLines,
    pruneMetricsFile,
    snapshotToMetricEntries,
    appendMetricJsonLines,
    countFileLinesStreaming,
    type ToxinSnapshot
} from '../../../src/runtime/toxin-metrics';

function makeTmpDir(): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'garda-toxin-test-'));
}

function makeRuntimeDir(tmpDir: string): string {
    const runtimeRoot = path.join(tmpDir, 'runtime');
    fs.mkdirSync(runtimeRoot, { recursive: true });
    return runtimeRoot;
}

test('DEFAULT_METRICS_MAX_LINES is a positive number', () => {
    assert.equal(typeof DEFAULT_METRICS_MAX_LINES, 'number');
    assert.ok(DEFAULT_METRICS_MAX_LINES > 0);
});

test('countStaleLocks returns 0 when no locks exist', () => {
    const tmpDir = makeTmpDir();
    try {
        const runtimeRoot = makeRuntimeDir(tmpDir);
        fs.mkdirSync(path.join(runtimeRoot, 'task-events'), { recursive: true });
        // countStaleLocks delegates to scanTaskEventLocks which needs an orchestrator root
        // Pass the tmpDir as orchestrator root (it has runtime/task-events)
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        assert.equal(countStaleLocks(tmpDir), 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countStaleLocks returns 0 for missing task-events dir', () => {
    const tmpDir = makeTmpDir();
    try {
        makeRuntimeDir(tmpDir);
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        assert.equal(countStaleLocks(tmpDir), 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('collectToxinSnapshot returns all fields for a minimal repo', () => {
    const tmpDir = makeTmpDir();
    try {
        // Create a minimal bundle structure
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        const runtimeRoot = path.join(tmpDir, 'runtime');
        fs.mkdirSync(runtimeRoot, { recursive: true });

        const snapshot = collectToxinSnapshot(tmpDir);

        assert.ok(snapshot.timestamp_utc);
        assert.ok(Array.isArray(snapshot.runtime_disk));
        assert.equal(typeof snapshot.runtime_total_bytes, 'number');
        assert.equal(typeof snapshot.stale_lock_count, 'number');
        assert.equal(typeof snapshot.cleanup_candidate_count, 'number');
        assert.equal(typeof snapshot.cleanup_candidate_bytes, 'number');
        assert.equal(typeof snapshot.noisy_artifact_count, 'number');
        assert.equal(typeof snapshot.noisy_artifact_bytes, 'number');
        assert.equal(typeof snapshot.gate_event_count, 'number');
        assert.equal(typeof snapshot.metrics_file_lines, 'number');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('collectToxinSnapshot respects explicit legacy bundle root and metrics path', () => {
    const tmpDir = makeTmpDir();
    try {
        const legacyBundleRoot = path.join(tmpDir, 'garda-agent-orchestrator');
        const legacyRuntimeRoot = path.join(legacyBundleRoot, 'runtime');
        fs.mkdirSync(path.join(legacyBundleRoot, 'bin'), { recursive: true });
        fs.mkdirSync(path.join(legacyRuntimeRoot, 'reviews'), { recursive: true });
        fs.writeFileSync(path.join(legacyBundleRoot, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(legacyBundleRoot, 'VERSION'), '1.0.0', 'utf8');
        fs.writeFileSync(path.join(legacyBundleRoot, 'package.json'), JSON.stringify({ name: 'garda-agent-orchestrator' }), 'utf8');
        fs.writeFileSync(path.join(legacyBundleRoot, 'bin', 'garda.js'), '', 'utf8');
        fs.writeFileSync(path.join(legacyRuntimeRoot, 'reviews', 'big.json'), 'x'.repeat(600 * 1024), 'utf8');
        const legacyMetricsPath = path.join(legacyRuntimeRoot, 'metrics.jsonl');
        const rootMetricsPath = path.join(tmpDir, 'runtime', 'metrics.jsonl');
        fs.mkdirSync(path.dirname(rootMetricsPath), { recursive: true });
        fs.writeFileSync(legacyMetricsPath, '{"legacy":1}\n{"legacy":2}\n', 'utf8');
        fs.writeFileSync(rootMetricsPath, '{"root":1}\n', 'utf8');

        const snapshot = collectToxinSnapshot(tmpDir, {
            bundleRoot: legacyBundleRoot,
            metricsPath: legacyMetricsPath
        });

        assert.equal(snapshot.noisy_artifact_count, 1);
        assert.equal(snapshot.metrics_file_lines, 2);
        assert.ok(snapshot.runtime_total_bytes >= 600 * 1024);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('collectToxinSnapshot counts a mixed runtime tree and ignores what is not a toxin', () => {
    const tmpDir = makeTmpDir();
    try {
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        const runtimeRoot = makeRuntimeDir(tmpDir);

        const reviewsDir = path.join(runtimeRoot, 'reviews');
        fs.mkdirSync(path.join(reviewsDir, 'nested'), { recursive: true });
        fs.writeFileSync(path.join(reviewsDir, 'top-big.json'), 'x'.repeat(600 * 1024), 'utf8');
        fs.writeFileSync(path.join(reviewsDir, 'nested', 'deep-big.json'), 'y'.repeat(600 * 1024), 'utf8');

        const eventsDir = path.join(runtimeRoot, 'task-events');
        fs.mkdirSync(path.join(eventsDir, 'nested'), { recursive: true });
        const event = JSON.stringify({
            timestamp_utc: '2026-01-01T00:00:00Z',
            task_id: 'T-001',
            event_type: 'TEST',
            outcome: 'PASS',
            actor: 'gate',
            message: 'test event',
            details: { padding: 'z'.repeat(500) }
        });
        fs.writeFileSync(path.join(eventsDir, 'T-001.jsonl'), `${event}\n${event}\n`, 'utf8');
        fs.writeFileSync(path.join(eventsDir, 'nested', 'T-999.jsonl'), `${event}\n${event}\n`, 'utf8');
        fs.writeFileSync(path.join(eventsDir, 'all-tasks.jsonl'), `${event}\n`, 'utf8');

        const backupsDir = path.join(runtimeRoot, 'backups');
        fs.mkdirSync(path.join(backupsDir, 'old-backup', 'nested'), { recursive: true });
        fs.writeFileSync(path.join(backupsDir, 'old-backup', 'nested', 'data.bin'), 'backup-data', 'utf8');
        const oldBackupTime = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
        fs.utimesSync(path.join(backupsDir, 'old-backup'), oldBackupTime, oldBackupTime);

        const reportsDir = path.join(runtimeRoot, 'update-reports');
        fs.mkdirSync(reportsDir, { recursive: true });
        const oldReportPath = path.join(reportsDir, 'old-report.md');
        fs.writeFileSync(oldReportPath, '# old report', 'utf8');
        fs.utimesSync(oldReportPath, oldBackupTime, oldBackupTime);

        const recentReportPath = path.join(reportsDir, 'recent-report.md');
        fs.writeFileSync(recentReportPath, '# new', 'utf8');
        fs.mkdirSync(path.join(runtimeRoot, 'custom-dir'), { recursive: true });
        fs.writeFileSync(path.join(runtimeRoot, 'custom-dir', 'data.txt'), 'hello', 'utf8');

        const snapshot = collectToxinSnapshot(tmpDir);
        const bigBytes = 600 * 1024;
        const eventBytes = Buffer.byteLength(`${event}\n`, 'utf8');
        const expectedDisk = [
            { directory: 'reviews', file_count: 2, total_bytes: 2 * bigBytes },
            { directory: 'task-events', file_count: 3, total_bytes: 5 * eventBytes },
            { directory: 'backups', file_count: 1, total_bytes: 'backup-data'.length },
            { directory: 'update-reports', file_count: 2, total_bytes: '# old report'.length + '# new'.length }
        ];

        assert.deepEqual(snapshot.runtime_disk, expectedDisk);
        assert.equal(snapshot.runtime_total_bytes, expectedDisk.reduce((sum, item) => sum + item.total_bytes, 0));
        assert.equal(snapshot.noisy_artifact_count, 1);
        assert.equal(snapshot.noisy_artifact_bytes, bigBytes);
        // The estimate counts only the task's own top-level event file.
        assert.equal(snapshot.gate_event_count, Math.round((2 * eventBytes) / 350));
        assert.equal(snapshot.cleanup_candidate_count, 2);
        assert.equal(snapshot.cleanup_candidate_bytes, 'backup-data'.length + '# old report'.length);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordToxinMetricsSnapshot appends toxin entries and prunes metrics file', () => {
    const tmpDir = makeTmpDir();
    try {
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'garda-agent-orchestrator' }), 'utf8');
        fs.mkdirSync(path.join(tmpDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'bin', 'garda.js'), '', 'utf8');
        const runtimeRoot = path.join(tmpDir, 'runtime');
        fs.mkdirSync(path.join(runtimeRoot, 'reviews'), { recursive: true });
        fs.writeFileSync(path.join(runtimeRoot, 'reviews', 'big.json'), 'x'.repeat(600 * 1024), 'utf8');
        const metricsPath = path.join(runtimeRoot, 'metrics.jsonl');
        fs.writeFileSync(metricsPath, '{"existing":1}\n{"existing":2}\n', 'utf8');

        const snapshot = recordToxinMetricsSnapshot(tmpDir, { maxLines: 6 });
        const lines = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        const parsedLines = lines.map((line) => JSON.parse(line) as Record<string, unknown>);

        assert.equal(snapshot.noisy_artifact_count, 1);
        assert.equal(lines.length, 6);
        assert.ok(parsedLines.some((entry) => entry.metric_type === 'disk_artifact_growth'));
        assert.ok(parsedLines.some((entry) => entry.metric_type === 'noisy_outputs'));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('buildToxinStatusSummary returns clean summary for healthy snapshot', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [{ directory: 'reviews', file_count: 5, total_bytes: 4096 }],
        runtime_total_bytes: 4096,
        stale_lock_count: 0,
        cleanup_candidate_count: 0,
        cleanup_candidate_bytes: 0,
        noisy_artifact_count: 0,
        noisy_artifact_bytes: 0,
        gate_event_count: 10,
        metrics_file_lines: 50
    };

    const summary = buildToxinStatusSummary(snapshot);
    assert.equal(summary.warnings.length, 0);
    assert.equal(summary.stale_lock_count, 0);
    assert.equal(summary.cleanup_candidate_count, 0);
    assert.equal(summary.gate_event_count, 10);
    assert.ok(summary.runtime_total_label.includes('KB') || summary.runtime_total_label.includes('B'));
});

test('buildToxinStatusSummary emits warnings for stale locks', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [],
        runtime_total_bytes: 0,
        stale_lock_count: 3,
        cleanup_candidate_count: 0,
        cleanup_candidate_bytes: 0,
        noisy_artifact_count: 0,
        noisy_artifact_bytes: 0,
        gate_event_count: 0,
        metrics_file_lines: 0
    };

    const summary = buildToxinStatusSummary(snapshot);
    assert.ok(summary.warnings.length > 0);
    assert.ok(summary.warnings.some(w => w.includes('stale lock')));
});

test('buildToxinStatusSummary emits warnings for cleanup candidates', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [],
        runtime_total_bytes: 0,
        stale_lock_count: 0,
        cleanup_candidate_count: 5,
        cleanup_candidate_bytes: 1024 * 1024,
        noisy_artifact_count: 0,
        noisy_artifact_bytes: 0,
        gate_event_count: 0,
        metrics_file_lines: 0
    };

    const summary = buildToxinStatusSummary(snapshot);
    assert.ok(summary.warnings.some(w => w.includes('cleanup candidate')));
});

test('buildToxinStatusSummary emits warnings for noisy artifacts', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [],
        runtime_total_bytes: 0,
        stale_lock_count: 0,
        cleanup_candidate_count: 0,
        cleanup_candidate_bytes: 0,
        noisy_artifact_count: 2,
        noisy_artifact_bytes: 2 * 1024 * 1024,
        gate_event_count: 0,
        metrics_file_lines: 0
    };

    const summary = buildToxinStatusSummary(snapshot);
    assert.ok(summary.warnings.some(w => w.includes('oversized artifact')));
});

test('buildToxinStatusSummary emits warnings when metrics file exceeds limit', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [],
        runtime_total_bytes: 0,
        stale_lock_count: 0,
        cleanup_candidate_count: 0,
        cleanup_candidate_bytes: 0,
        noisy_artifact_count: 0,
        noisy_artifact_bytes: 0,
        gate_event_count: 0,
        metrics_file_lines: DEFAULT_METRICS_MAX_LINES + 100
    };

    const summary = buildToxinStatusSummary(snapshot);
    assert.ok(summary.warnings.some(w => w.includes('metrics.jsonl')));
});

test('formatToxinSummaryLines produces expected structure', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: new Date().toISOString(),
        runtime_disk: [{ directory: 'reviews', file_count: 3, total_bytes: 2048 }],
        runtime_total_bytes: 2048,
        stale_lock_count: 1,
        cleanup_candidate_count: 0,
        cleanup_candidate_bytes: 0,
        noisy_artifact_count: 0,
        noisy_artifact_bytes: 0,
        gate_event_count: 5,
        metrics_file_lines: 20
    };

    const summary = buildToxinStatusSummary(snapshot);
    const lines = formatToxinSummaryLines(summary);

    assert.ok(lines.length >= 3);
    assert.ok(lines[0].startsWith('RuntimeDisk:'));
    assert.ok(lines[1].includes('GateEvents: ~'));
    assert.ok(lines[1].includes('StaleLocks:'));
    assert.ok(lines[2].includes('MetricsLines:'));
    assert.ok(summary.warnings.some((warning) => warning.includes('run garda gc to preview')));
});

test('pruneMetricsFile returns pruned=false for missing file', () => {
    const result = pruneMetricsFile('/nonexistent/path/metrics.jsonl', 100);
    assert.equal(result.pruned, false);
    assert.equal(result.linesBefore, 0);
});

test('pruneMetricsFile does nothing when under limit', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        fs.writeFileSync(metricsPath, '{"a":1}\n{"b":2}\n{"c":3}\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 10);
        assert.equal(result.pruned, false);
        assert.equal(result.linesBefore, 3);
        assert.equal(result.linesAfter, 3);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile keeps only last N lines when over limit', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ index: i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 5);
        assert.equal(result.pruned, true);
        assert.equal(result.linesBefore, 20);
        assert.equal(result.linesAfter, 5);

        const remaining = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(remaining.length, 5);
        const firstKept = JSON.parse(remaining[0]);
        assert.equal(firstKept.index, 15);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile leaves no temporary file when the replacement fails', (t) => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const content = Array.from({ length: 20 }, (_, i) => JSON.stringify({ index: i })).join('\n') + '\n';
        fs.writeFileSync(metricsPath, content, 'utf8');
        t.mock.method(require('node:fs') as typeof fs, 'renameSync', () => {
            throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
        });

        assert.deepEqual(pruneMetricsFile(metricsPath, 5), { pruned: false, linesBefore: 20, linesAfter: 20 });
        assert.deepEqual(fs.readdirSync(tmpDir), ['metrics.jsonl']);
        assert.equal(fs.readFileSync(metricsPath, 'utf8'), content);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('snapshotToMetricEntries produces one entry per metric type', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: '2026-01-01T00:00:00.000Z',
        runtime_disk: [],
        runtime_total_bytes: 1024,
        stale_lock_count: 2,
        cleanup_candidate_count: 1,
        cleanup_candidate_bytes: 512,
        noisy_artifact_count: 3,
        noisy_artifact_bytes: 768,
        gate_event_count: 10,
        metrics_file_lines: 50
    };

    const entries = snapshotToMetricEntries(snapshot);
    assert.equal(entries.length, 5);
    const types = entries.map(e => e.metric_type).sort();
    assert.deepEqual(types, [
        'cleanup_candidates',
        'disk_artifact_growth',
        'gate_overhead',
        'noisy_outputs',
        'stale_locks'
    ]);

    for (const entry of entries) {
        assert.equal(entry.timestamp_utc, '2026-01-01T00:00:00.000Z');
        assert.ok(typeof entry.value === 'number');
        assert.ok(typeof entry.unit === 'string');
        assert.ok(typeof entry.metadata === 'object');
    }
});

test('appendMetricJsonLines writes JSONL entries to file', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const entries: Record<string, unknown>[] = [
            { timestamp_utc: '2026-01-01T00:00:00Z', metric_type: 'stale_locks', value: 2, unit: 'count', metadata: {} },
            { timestamp_utc: '2026-01-01T00:00:00Z', metric_type: 'gate_overhead', value: 10, unit: 'events', metadata: {} }
        ];

        appendMetricJsonLines(metricsPath, entries);

        const content = fs.readFileSync(metricsPath, 'utf8');
        const lines = content.split('\n').filter(Boolean);
        assert.equal(lines.length, 2);
        const parsed0 = JSON.parse(lines[0]);
        assert.equal(parsed0.metric_type, 'stale_locks');
        assert.equal(parsed0.value, 2);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('appendMetricJsonLines creates parent directories', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'nested', 'dir', 'metrics.jsonl');
        const entries: Record<string, unknown>[] = [
            { timestamp_utc: '2026-01-01T00:00:00Z', metric_type: 'stale_locks', value: 0, unit: 'count', metadata: {} }
        ];

        appendMetricJsonLines(metricsPath, entries);
        assert.ok(fs.existsSync(metricsPath));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('appendMetricJsonLines is a no-op for empty entries', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        appendMetricJsonLines(metricsPath, []);
        assert.ok(!fs.existsSync(metricsPath));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('appendMetricJsonLines appends to existing file without overwriting', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        fs.writeFileSync(metricsPath, '{"existing":"line"}\n', 'utf8');

        const entries: Record<string, unknown>[] = [
            { timestamp_utc: '2026-01-01T00:00:00Z', metric_type: 'stale_locks', value: 1, unit: 'count', metadata: {} }
        ];
        appendMetricJsonLines(metricsPath, entries);

        const lines = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(lines.length, 2);
        assert.deepEqual(JSON.parse(lines[0]), { existing: 'line' });
        assert.equal(JSON.parse(lines[1]).metric_type, 'stale_locks');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('snapshotToMetricEntries maps values correctly per metric type', () => {
    const snapshot: ToxinSnapshot = {
        timestamp_utc: '2026-06-01T12:00:00.000Z',
        runtime_disk: [{ directory: 'reviews', file_count: 3, total_bytes: 2048 }],
        runtime_total_bytes: 2048,
        stale_lock_count: 4,
        cleanup_candidate_count: 7,
        cleanup_candidate_bytes: 999,
        noisy_artifact_count: 2,
        noisy_artifact_bytes: 1500,
        gate_event_count: 33,
        metrics_file_lines: 100
    };

    const entries = snapshotToMetricEntries(snapshot);
    const byType = Object.fromEntries(entries.map(e => [e.metric_type, e]));

    assert.equal(byType['disk_artifact_growth'].value, 2048);
    assert.equal(byType['disk_artifact_growth'].unit, 'bytes');
    assert.ok(Array.isArray((byType['disk_artifact_growth'].metadata as Record<string, unknown>).directories));

    assert.equal(byType['stale_locks'].value, 4);
    assert.equal(byType['stale_locks'].unit, 'count');

    assert.equal(byType['cleanup_candidates'].value, 7);
    assert.equal((byType['cleanup_candidates'].metadata as Record<string, unknown>).total_bytes, 999);

    assert.equal(byType['gate_overhead'].value, 33);
    assert.equal(byType['gate_overhead'].unit, 'events');

    assert.equal(byType['noisy_outputs'].value, 2);
    assert.equal((byType['noisy_outputs'].metadata as Record<string, unknown>).total_bytes, 1500);
});

test('pruneMetricsFile handles empty file gracefully', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        fs.writeFileSync(metricsPath, '', 'utf8');

        const result = pruneMetricsFile(metricsPath, 100);
        assert.equal(result.pruned, false);
        assert.equal(result.linesBefore, 0);
        assert.equal(result.linesAfter, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile does not prune when exactly at limit', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 5);
        assert.equal(result.pruned, false);
        assert.equal(result.linesBefore, 5);
        assert.equal(result.linesAfter, 5);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming returns 0 for non-existent file', () => {
    assert.equal(countFileLinesStreaming('/nonexistent/path/metrics.jsonl'), 0);
});

test('countFileLinesStreaming returns 0 for empty file', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'empty.jsonl');
        fs.writeFileSync(filePath, '', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming counts non-empty lines with trailing newline', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'data.jsonl');
        fs.writeFileSync(filePath, '{"a":1}\n{"b":2}\n{"c":3}\n', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), 3);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming counts lines without trailing newline', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'data.jsonl');
        fs.writeFileSync(filePath, '{"a":1}\n{"b":2}\n{"c":3}', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), 3);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming skips blank lines', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'data.jsonl');
        fs.writeFileSync(filePath, '{"a":1}\n\n{"b":2}\n\n\n{"c":3}\n', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), 3);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming handles single line', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'data.jsonl');
        fs.writeFileSync(filePath, '{"a":1}\n', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), 1);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming handles large file spanning multiple chunks', () => {
    const tmpDir = makeTmpDir();
    try {
        const filePath = path.join(tmpDir, 'big.jsonl');
        const lineCount = 500;
        const lines = Array.from({ length: lineCount }, (_, i) =>
            JSON.stringify({ index: i, padding: 'x'.repeat(200) })
        );
        fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
        assert.equal(countFileLinesStreaming(filePath), lineCount);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('countFileLinesStreaming returns 0 for directory path', () => {
    const tmpDir = makeTmpDir();
    try {
        assert.equal(countFileLinesStreaming(tmpDir), 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile skips re-count when knownLineCount is under limit', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lines = Array.from({ length: 5 }, (_, i) => JSON.stringify({ i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 10, 5);
        assert.equal(result.pruned, false);
        assert.equal(result.linesBefore, 5);
        assert.equal(result.linesAfter, 5);
        const remaining = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(remaining.length, 5);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile prunes correctly when knownLineCount is over limit', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lines = Array.from({ length: 20 }, (_, i) => JSON.stringify({ index: i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 5, 20);
        assert.equal(result.pruned, true);
        assert.equal(result.linesBefore, 20);
        assert.equal(result.linesAfter, 5);

        const remaining = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(remaining.length, 5);
        assert.equal(JSON.parse(remaining[0]).index, 15);
        assert.equal(JSON.parse(remaining[4]).index, 19);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile with knownLineCount=0 returns no-op for empty file', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        fs.writeFileSync(metricsPath, '', 'utf8');

        const result = pruneMetricsFile(metricsPath, 100, 0);
        assert.equal(result.pruned, false);
        assert.equal(result.linesBefore, 0);
        assert.equal(result.linesAfter, 0);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile prunes to maxLines=1 correctly', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lines = Array.from({ length: 10 }, (_, i) => JSON.stringify({ index: i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 1);
        assert.equal(result.pruned, true);
        assert.equal(result.linesBefore, 10);
        assert.equal(result.linesAfter, 1);

        const remaining = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(remaining.length, 1);
        assert.equal(JSON.parse(remaining[0]).index, 9);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordToxinMetricsSnapshot prunes after append using current metrics file count', () => {
    const tmpDir = makeTmpDir();
    try {
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'garda-agent-orchestrator' }), 'utf8');
        fs.mkdirSync(path.join(tmpDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'bin', 'garda.js'), '', 'utf8');
        const runtimeRoot = path.join(tmpDir, 'runtime');
        fs.mkdirSync(runtimeRoot, { recursive: true });
        const metricsPath = path.join(runtimeRoot, 'metrics.jsonl');

        const existing = Array.from({ length: 3 }, (_, i) => JSON.stringify({ pre: i }));
        fs.writeFileSync(metricsPath, existing.join('\n') + '\n', 'utf8');

        // maxLines=6: 3 existing + 5 appended (8) > 6, so prune to 6
        const snapshot = recordToxinMetricsSnapshot(tmpDir, { maxLines: 6 });

        assert.equal(snapshot.metrics_file_lines, 3);
        const postLines = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(postLines.length, 6);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('shouldRecordToxinMetricsSnapshot enforces a per-metrics-file TTL', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'runtime', 'metrics.jsonl');

        assert.equal(shouldRecordToxinMetricsSnapshot(metricsPath, { minIntervalMs: 60_000 }), true);
        assert.equal(shouldRecordToxinMetricsSnapshot(metricsPath, { minIntervalMs: 60_000 }), false);
        assert.equal(shouldRecordToxinMetricsSnapshot(metricsPath, { minIntervalMs: 0 }), true);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('appendMetricJsonLines does not remove an active lock with an old directory timestamp', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'runtime', 'metrics.jsonl');
        const lockPath = `${metricsPath}.lock`;
        fs.mkdirSync(lockPath, { recursive: true });
        fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
            pid: process.pid,
            started_at_utc: new Date().toISOString()
        }), 'utf8');
        const oldLockTime = new Date(Date.now() - 120_000);
        fs.utimesSync(lockPath, oldLockTime, oldLockTime);

        const appended = appendMetricJsonLines(metricsPath, [{ event: 'blocked-by-active-lock' }]);

        assert.equal(appended, false);
        assert.equal(fs.existsSync(lockPath), true);
        assert.equal(fs.existsSync(metricsPath), false);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('recordToxinMetricsSnapshot does not prune when under limit', () => {
    const tmpDir = makeTmpDir();
    try {
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'garda-agent-orchestrator' }), 'utf8');
        fs.mkdirSync(path.join(tmpDir, 'bin'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'bin', 'garda.js'), '', 'utf8');
        const runtimeRoot = path.join(tmpDir, 'runtime');
        fs.mkdirSync(runtimeRoot, { recursive: true });
        const metricsPath = path.join(runtimeRoot, 'metrics.jsonl');

        const snapshot = recordToxinMetricsSnapshot(tmpDir, { maxLines: 100 });

        assert.equal(snapshot.metrics_file_lines, 0);
        const postLines = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(postLines.length, 5);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('pruneMetricsFile handles large file spanning many chunks', () => {
    const tmpDir = makeTmpDir();
    try {
        const metricsPath = path.join(tmpDir, 'metrics.jsonl');
        const lineCount = 500;
        const lines = Array.from({ length: lineCount }, (_, i) =>
            JSON.stringify({ index: i, padding: 'x'.repeat(200) })
        );
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const result = pruneMetricsFile(metricsPath, 50);
        assert.equal(result.pruned, true);
        assert.equal(result.linesBefore, lineCount);
        assert.equal(result.linesAfter, 50);

        const remaining = fs.readFileSync(metricsPath, 'utf8').split('\n').filter(Boolean);
        assert.equal(remaining.length, 50);
        assert.equal(JSON.parse(remaining[0]).index, 450);
        assert.equal(JSON.parse(remaining[49]).index, 499);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('collectToxinSnapshot uses streaming count for metrics_file_lines', () => {
    const tmpDir = makeTmpDir();
    try {
        fs.writeFileSync(path.join(tmpDir, 'MANIFEST.md'), '# Manifest', 'utf8');
        fs.writeFileSync(path.join(tmpDir, 'VERSION'), '1.0.0', 'utf8');
        const runtimeRoot = path.join(tmpDir, 'runtime');
        fs.mkdirSync(runtimeRoot, { recursive: true });
        const metricsPath = path.join(runtimeRoot, 'metrics.jsonl');
        const lines = Array.from({ length: 15 }, (_, i) => JSON.stringify({ i }));
        fs.writeFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');

        const snapshot = collectToxinSnapshot(tmpDir, { metricsPath });
        assert.equal(snapshot.metrics_file_lines, 15);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});
