import {
    formatNodeFoundationTestMarker,
    NODE_FOUNDATION_TEST_MARKERS
} from '../../src/core/node-foundation-test-shard-markers';
import type { BuildResult } from './build';
import type { TestDurationTelemetry } from './test-duration-store';
import { formatDurationForecastAccuracy } from './test-duration-telemetry';
import { buildTestFileWeights, scheduleNodeFoundationShards, type TestFileWeight } from './test-shard-plan';
import { compiledTestFileToTelemetryKey } from './test-target-resolution';

const NODE_FOUNDATION_TEST_SLOWEST_REPORT_COUNT = 10;

interface NodeFoundationTestShardScheduleSummary {
    thresholdMs: number;
    groupedShardCount: number;
    isolatedFileCount: number;
    serialFileCount: number;
    scheduledShardCount: number;
    maxWorkerProcesses: number;
    knownDurationFiles: number;
    totalFiles: number;
    estimatedWallMs: number;
}

function printSlowestKnownTests(fileWeights: TestFileWeight[]): void {
    const slowest = fileWeights
        .filter((item) => item.durationMs !== null)
        .sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0) || a.key.localeCompare(b.key))
        .slice(0, NODE_FOUNDATION_TEST_SLOWEST_REPORT_COUNT);
    if (slowest.length === 0) {
        console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.SHARD_SLOWEST, 'none'));
        return;
    }
    for (const item of slowest) {
        console.log(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.SHARD_SLOWEST,
            `${item.key} duration_ms=${Math.trunc(item.durationMs ?? 0)}`
        ));
    }
}

export function printShardPlan(fileWeights: TestFileWeight[]): void {
    const knownDurationCount = fileWeights.filter((item) => item.durationMs !== null).length;
    const source = knownDurationCount === 0
        ? 'size_fallback'
        : knownDurationCount === fileWeights.length
            ? 'duration'
            : 'duration_with_calibrated_size_fallback';
    console.log(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_PLAN,
        `source=${source} duration_known=${knownDurationCount}/${fileWeights.length}`
    ));
    printSlowestKnownTests(fileWeights);
}

function getKnownTestDurationMs(buildResult: BuildResult, file: string, telemetry: TestDurationTelemetry): number {
    const key = compiledTestFileToTelemetryKey(buildResult, file);
    const durationMs = telemetry.entries[key]?.duration_ms ?? 0;
    return Number.isFinite(durationMs) && durationMs > 0 ? Math.trunc(durationMs) : 0;
}

function estimateDurationWallMs(
    buildResult: BuildResult,
    scheduledShards: string[][],
    serialFiles: string[],
    workerCount: number,
    telemetry: TestDurationTelemetry
): number {
    const estimates = new Map(buildTestFileWeights(buildResult, [...scheduledShards.flat(), ...serialFiles], telemetry)
        .map((item) => [item.file, item.estimatedDurationMs ?? 0]));
    const sumDurations = (files: string[]): number => files.reduce((sum, file) => sum + (estimates.get(file) ?? 0), 0);
    if (scheduledShards.length === 0) {
        return sumDurations(serialFiles);
    }
    const workerTotals = Array.from({ length: Math.max(1, workerCount) }, () => 0);
    for (const shardFiles of scheduledShards) {
        let minWorkerIndex = 0;
        for (let index = 1; index < workerTotals.length; index += 1) {
            if (workerTotals[index] < workerTotals[minWorkerIndex]) {
                minWorkerIndex = index;
            }
        }
        workerTotals[minWorkerIndex] += sumDurations(shardFiles);
    }
    return Math.ceil(Math.max(...workerTotals) + sumDurations(serialFiles));
}

export function summarizeNodeFoundationShardSchedule(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    shardOptionArgs: string[],
    shardCount: number,
    maxFilesPerShard: number | null,
    requestedConcurrency: number,
    telemetry: TestDurationTelemetry,
    thresholdMs: number
): NodeFoundationTestShardScheduleSummary {
    const schedule = scheduleNodeFoundationShards(
        buildResult,
        selectedTestFiles,
        shardOptionArgs,
        shardCount,
        maxFilesPerShard,
        telemetry,
        thresholdMs
    );
    const scheduledShardCount = schedule.scheduledShards.length;
    const maxWorkerProcesses = scheduledShardCount === 0
        ? 1
        : Math.max(1, Math.min(scheduledShardCount, requestedConcurrency));

    return {
        thresholdMs,
        groupedShardCount: schedule.groupedShardCount,
        isolatedFileCount: schedule.isolatedFileCount,
        serialFileCount: schedule.serialFiles.length,
        scheduledShardCount,
        maxWorkerProcesses,
        knownDurationFiles: selectedTestFiles
            .filter((file) => getKnownTestDurationMs(buildResult, file, telemetry) > 0)
            .length,
        totalFiles: selectedTestFiles.length,
        estimatedWallMs: estimateDurationWallMs(
            buildResult,
            schedule.scheduledShards,
            schedule.serialFiles,
            maxWorkerProcesses,
            telemetry
        )
    };
}

export function printShardScheduleComparison(
    current: NodeFoundationTestShardScheduleSummary,
    baseline: NodeFoundationTestShardScheduleSummary,
    source: 'pre_run_telemetry' | 'post_run_telemetry' | 'observed_run',
    observedWallMs?: number
): void {
    console.log(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_COMPARISON,
        `source=${source} current_threshold_ms=${current.thresholdMs} baseline_threshold_ms=${baseline.thresholdMs} `
        + `current_estimated_wall_ms=${current.estimatedWallMs} baseline_estimated_wall_ms=${baseline.estimatedWallMs} `
        + `estimated_wall_delta_ms=${baseline.estimatedWallMs - current.estimatedWallMs} `
        + `current_isolated_files=${current.isolatedFileCount} baseline_isolated_files=${baseline.isolatedFileCount} `
        + `current_scheduled_shards=${current.scheduledShardCount} baseline_scheduled_shards=${baseline.scheduledShardCount} `
        + `current_grouped_shards=${current.groupedShardCount} baseline_grouped_shards=${baseline.groupedShardCount} `
        + `max_worker_processes=${current.maxWorkerProcesses} baseline_max_worker_processes=${baseline.maxWorkerProcesses} `
        + `serial_files=${current.serialFileCount} telemetry_known=${current.knownDurationFiles}/${current.totalFiles} `
        + `forecast=${current.knownDurationFiles === 0 ? 'unavailable' : current.knownDurationFiles < current.totalFiles ? 'partial' : 'complete'} `
        + `fallback=${current.knownDurationFiles === 0 ? 'uncalibrated_size' : current.knownDurationFiles < current.totalFiles ? 'calibrated_size' : 'none'}`
        + (observedWallMs === undefined ? '' : ` ${formatDurationForecastAccuracy(current.estimatedWallMs, observedWallMs)}`)
    ));
}
