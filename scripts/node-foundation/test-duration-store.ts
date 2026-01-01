import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    formatNodeFoundationTestMarker,
    NODE_FOUNDATION_TEST_MARKERS
} from '../../src/core/node-foundation-test-shard-markers';
import type { BuildResult } from './build';
import type { FileDurationObservation } from './test-duration-telemetry';
import { compiledTestFileToTelemetryKey } from './test-target-resolution';

const NODE_FOUNDATION_TEST_DURATION_FILE_ENV = 'GARDA_NODE_FOUNDATION_TEST_DURATION_FILE';
const NODE_FOUNDATION_TEST_DURATION_LOCK_TIMEOUT_MS = 30_000;
const NODE_FOUNDATION_TEST_DURATION_LOCK_RETRY_MS = 25;
const NODE_FOUNDATION_TEST_DURATION_LOCK_STALE_MS = 120_000;

interface TestDurationTelemetryEntry {
    file: string;
    duration_ms: number;
    samples: number;
    updated_at_utc: string;
}

export interface TestDurationTelemetry {
    schema_version: 1;
    updated_at_utc: string;
    entries: Record<string, TestDurationTelemetryEntry>;
}

interface MeasuredShardResult {
    exitCode: number;
    durationMs: number;
    shardFiles: string[];
    fileDurations?: FileDurationObservation[];
}

function resolveNodeFoundationRuntimeDir(repoRoot: string): string {
    const nestedRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    if (fs.existsSync(nestedRoot) && fs.statSync(nestedRoot).isDirectory()) {
        return path.join(nestedRoot, 'runtime');
    }
    return path.join(repoRoot, 'runtime');
}

export function resolveDurationTelemetryPath(repoRoot: string, requestedDurationFile: string | null): string {
    const configured = requestedDurationFile || String(process.env[NODE_FOUNDATION_TEST_DURATION_FILE_ENV] || '').trim();
    if (configured) {
        return path.resolve(repoRoot, configured);
    }
    return path.join(resolveNodeFoundationRuntimeDir(repoRoot), 'metrics', 'node-foundation-test-duration-telemetry.json');
}

function isTestDurationTelemetryEntry(value: unknown): value is TestDurationTelemetryEntry {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const record = value as Record<string, unknown>;
    return typeof record.file === 'string'
        && typeof record.duration_ms === 'number'
        && Number.isFinite(record.duration_ms)
        && record.duration_ms > 0
        && typeof record.samples === 'number'
        && Number.isFinite(record.samples)
        && record.samples > 0
        && typeof record.updated_at_utc === 'string';
}

export function readTestDurationTelemetry(telemetryPath: string): TestDurationTelemetry {
    const empty: TestDurationTelemetry = {
        schema_version: 1,
        updated_at_utc: new Date(0).toISOString(),
        entries: {}
    };
    if (!fs.existsSync(telemetryPath)) {
        return empty;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(telemetryPath, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            console.warn(`NODE_FOUNDATION_TEST_DURATION_TELEMETRY_IGNORED malformed ${telemetryPath}`);
            return empty;
        }
        const rawEntries = (parsed as { entries?: unknown }).entries;
        if (!rawEntries || typeof rawEntries !== 'object' || Array.isArray(rawEntries)) {
            console.warn(`NODE_FOUNDATION_TEST_DURATION_TELEMETRY_IGNORED malformed ${telemetryPath}`);
            return empty;
        }
        const entries: Record<string, TestDurationTelemetryEntry> = {};
        for (const [key, value] of Object.entries(rawEntries)) {
            if (!isTestDurationTelemetryEntry(value)) {
                continue;
            }
            entries[key] = {
                file: key,
                duration_ms: value.duration_ms,
                samples: Math.max(1, Math.trunc(value.samples)),
                updated_at_utc: value.updated_at_utc
            };
        }
        return {
            schema_version: 1,
            updated_at_utc: typeof (parsed as { updated_at_utc?: unknown }).updated_at_utc === 'string'
                ? String((parsed as { updated_at_utc?: unknown }).updated_at_utc)
                : new Date(0).toISOString(),
            entries
        };
    } catch {
        console.warn(`NODE_FOUNDATION_TEST_DURATION_TELEMETRY_IGNORED unreadable ${telemetryPath}`);
        return empty;
    }
}

async function delay(ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function acquireTestDurationTelemetryLock(telemetryPath: string): Promise<() => void> {
    const lockPath = `${telemetryPath}.lock`;
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const startedAt = Date.now();
    while (true) {
        try {
            const handle = fs.openSync(lockPath, 'wx');
            fs.writeFileSync(handle, JSON.stringify({
                pid: process.pid,
                created_at_utc: new Date().toISOString()
            }));
            return () => {
                try {
                    fs.closeSync(handle);
                } finally {
                    try {
                        fs.rmSync(lockPath, { force: true });
                    } catch {
                        // Telemetry is optional; stale lock cleanup handles leftovers.
                    }
                }
            };
        } catch (error: unknown) {
            const code = error && typeof error === 'object'
                ? (error as { code?: string }).code
                : null;
            if (code !== 'EEXIST') {
                throw error;
            }
            try {
                const ageMs = Date.now() - fs.statSync(lockPath).mtimeMs;
                if (ageMs > NODE_FOUNDATION_TEST_DURATION_LOCK_STALE_MS) {
                    fs.rmSync(lockPath, { force: true });
                    continue;
                }
            } catch {
                continue;
            }
            if (Date.now() - startedAt > NODE_FOUNDATION_TEST_DURATION_LOCK_TIMEOUT_MS) {
                throw new Error(`Timed out acquiring duration telemetry lock ${lockPath}`);
            }
            await delay(NODE_FOUNDATION_TEST_DURATION_LOCK_RETRY_MS);
        }
    }
}

function writeTestDurationTelemetryAtomic(telemetryPath: string, telemetry: TestDurationTelemetry): void {
    fs.mkdirSync(path.dirname(telemetryPath), { recursive: true });
    const temporaryPath = path.join(
        path.dirname(telemetryPath),
        `${path.basename(telemetryPath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`
    );
    try {
        fs.writeFileSync(temporaryPath, `${JSON.stringify(telemetry, null, 2)}\n`, 'utf8');
        fs.renameSync(temporaryPath, telemetryPath);
    } finally {
        try {
            fs.rmSync(temporaryPath, { force: true });
        } catch {
            // Best-effort temp cleanup; the rename path already succeeded or the caller will report the write failure.
        }
    }
}

export async function recordTestDurationTelemetry(
    telemetryPath: string,
    buildResult: BuildResult,
    results: MeasuredShardResult[]
): Promise<TestDurationTelemetry | null> {
    const measurableResults = results.filter((result) => result.exitCode === 0).flatMap((result) =>
        result.fileDurations?.length ? result.fileDurations : result.shardFiles.length === 1
            ? [{ file: result.shardFiles[0], durationMs: result.durationMs }] : []);
    if (measurableResults.length === 0) {
        return null;
    }
    let release: (() => void) | null = null;
    try {
        release = await acquireTestDurationTelemetryLock(telemetryPath);
        const latestTelemetry = readTestDurationTelemetry(telemetryPath);
        const updatedAt = new Date().toISOString();
        const nextEntries = { ...latestTelemetry.entries };
        for (const result of measurableResults) {
            const key = compiledTestFileToTelemetryKey(buildResult, result.file);
            const previous = nextEntries[key];
            const previousSamples = previous ? Math.max(1, Math.trunc(previous.samples)) : 0;
            const nextSamples = Math.min(previousSamples + 1, 20);
            const previousWeight = Math.min(previousSamples, 19);
            const durationMs = Math.max(1, Math.trunc(result.durationMs));
            const averagedDuration = previous
                ? Math.round(((previous.duration_ms * previousWeight) + durationMs) / (previousWeight + 1))
                : durationMs;
            nextEntries[key] = {
                file: key,
                duration_ms: averagedDuration,
                samples: nextSamples,
                updated_at_utc: updatedAt
            };
        }
        const nextTelemetry: TestDurationTelemetry = {
            schema_version: 1,
            updated_at_utc: updatedAt,
            entries: Object.fromEntries(Object.entries(nextEntries).sort(([a], [b]) => a.localeCompare(b)))
        };
        writeTestDurationTelemetryAtomic(telemetryPath, nextTelemetry);
        console.log(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.DURATION_TELEMETRY_UPDATED,
            `${telemetryPath} entries=${Object.keys(nextTelemetry.entries).length}`
        ));
        return nextTelemetry;
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`NODE_FOUNDATION_TEST_DURATION_TELEMETRY_UPDATE_SKIPPED ${message}`);
        return null;
    } finally {
        release?.();
    }
}

export async function recordTestDurationTelemetryForTest(
    telemetryPath: string,
    buildResult: BuildResult,
    shardFile: string,
    durationMs: number
): Promise<void> {
    await recordTestDurationTelemetry(telemetryPath, buildResult, [{ exitCode: 0, durationMs, shardFiles: [shardFile] }]);
}
