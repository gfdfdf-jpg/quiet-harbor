import * as os from 'node:os';
import * as path from 'node:path';

import {
    formatNodeFoundationTestMarker,
    NODE_FOUNDATION_TEST_MARKERS
} from '../../src/core/node-foundation-test-shard-markers';
import { buildNodeFoundation, buildPublishRuntime, BuildResult } from './build';
import { beginValidationOutputRun } from '../../src/core/validation-output-retention';
import {
    readTestDurationTelemetry,
    recordTestDurationTelemetry,
    resolveDurationTelemetryPath,
    type TestDurationTelemetry
} from './test-duration-store';
import { findPartialTestSelectionOption, splitForwardedTestArgs } from './test-runner-options';
import { assertNodeTestArgCharsWithinLimit, NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT } from './test-shard-command-line';
import { diagnoseFailedShardSummary, diagnoseGreenSummaryShardFailure } from './test-shard-diagnostics';
import {
    printShardPlan,
    printShardScheduleComparison,
    summarizeNodeFoundationShardSchedule
} from './test-shard-forecast';
import {
    buildTestFileWeights,
    NODE_FOUNDATION_AUTO_SHARD_MAX_FILES,
    resolveMaxFilesPerShard,
    resolveNodeFoundationShardCount,
    scheduleNodeFoundationShards
} from './test-shard-plan';
import { runNodeTestShard, type NodeTestRunSettings, type NodeTestShardResult } from './test-shard-process';
import {
    buildMeasuredShardOptionArgs,
    describeNodeTestConcurrency,
    resolveDefaultShardedNodeTestConcurrency,
    resolveNodeTestShardRuntimeConfig,
    resolveSuiteShardTimeoutMs,
    type NodeTestShardRuntimeConfig
} from './test-shard-runtime';
import { collectCompiledNodeFoundationTestFiles, resolveSelectedTestFiles } from './test-target-resolution';

export { recordTestDurationTelemetryForTest } from './test-duration-store';
export { resolveSelectedTestFiles } from './test-target-resolution';

const NODE_FOUNDATION_TEST_SHARD_LOG_DIR_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARD_LOG_DIR';
const NODE_FOUNDATION_BASELINE_SINGLE_FILE_SHARD_MIN_DURATION_MS = 60_000;
const NODE_FOUNDATION_SINGLE_FILE_SHARD_MIN_DURATION_MS = 4 * 60_000;

async function runDiagnosedShard(
    settings: NodeTestRunSettings,
    shardFiles: string[],
    shardIndex: number,
    shardCount: number,
    runtimeConfig: NodeTestShardRuntimeConfig
): Promise<NodeTestShardResult> {
    const result = await runNodeTestShard(settings, shardFiles, shardIndex, shardCount, runtimeConfig);
    diagnoseGreenSummaryShardFailure(settings.buildResult, settings.optionArgs, result);
    diagnoseFailedShardSummary(result);
    return result;
}

async function runSingleNodeTestProcess(
    settings: NodeTestRunSettings,
    selectedTestFiles: string[],
    runtimeConfig: NodeTestShardRuntimeConfig,
    telemetryPath: string
): Promise<number> {
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.SHARD_LOG_DIR, settings.shardLogDir));
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.DURATION_TELEMETRY, telemetryPath));
    console.log(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_RUNTIME,
        `timeout_ms=${runtimeConfig.timeoutMs} heartbeat_ms=${runtimeConfig.heartbeatMs} concurrency=1`
    ));
    const result = await runDiagnosedShard(settings, selectedTestFiles, 0, 1, runtimeConfig);
    if (settings.collectFileDurations) {
        await recordTestDurationTelemetry(telemetryPath, settings.buildResult, [result]);
    }
    return result.exitCode;
}

/** Runs the scheduled shards on parallel workers and then every serial file on its own. */
async function runScheduledShards(
    settings: NodeTestRunSettings,
    scheduledShards: string[][],
    serialFiles: string[],
    workerCount: number,
    resolveWorkerRuntimeConfig: (workers: number, workerIndex: number) => NodeTestShardRuntimeConfig
): Promise<NodeTestShardResult[]> {
    const totalShardCount = scheduledShards.length + serialFiles.length;
    const results: NodeTestShardResult[] = new Array(scheduledShards.length);
    let nextShardIndex = 0;
    await Promise.all(Array.from({ length: workerCount }, async (_, workerIndex) => {
        const workerRuntimeConfig = resolveWorkerRuntimeConfig(workerCount, workerIndex);
        while (true) {
            const shardIndex = nextShardIndex;
            nextShardIndex += 1;
            if (shardIndex >= scheduledShards.length) {
                return;
            }
            results[shardIndex] = await runDiagnosedShard(
                settings, scheduledShards[shardIndex], shardIndex, totalShardCount, workerRuntimeConfig
            );
        }
    }));
    const serialRuntimeConfig = resolveWorkerRuntimeConfig(1, 0);
    for (let index = 0; index < serialFiles.length; index += 1) {
        results.push(await runDiagnosedShard(
            settings, [serialFiles[index]], scheduledShards.length + index, totalShardCount, serialRuntimeConfig
        ));
    }
    return results;
}

async function runShardedNodeTestProcesses(
    settings: NodeTestRunSettings,
    selectedTestFiles: string[],
    shardCount: number,
    maxFilesPerShard: number | null,
    baseRuntimeConfig: NodeTestShardRuntimeConfig,
    telemetryPath: string,
    telemetry: TestDurationTelemetry
): Promise<number> {
    const { buildResult, optionArgs, collectFileDurations } = settings;
    const schedule = scheduleNodeFoundationShards(
        buildResult,
        selectedTestFiles,
        buildMeasuredShardOptionArgs(optionArgs, { ...baseRuntimeConfig, defaultNodeTestConcurrency: 1 }, collectFileDurations),
        shardCount,
        maxFilesPerShard,
        telemetry,
        NODE_FOUNDATION_SINGLE_FILE_SHARD_MIN_DURATION_MS
    );
    const { scheduledShards, serialFiles } = schedule;
    if (schedule.groupedFiles.length > 0) {
        printShardPlan(buildTestFileWeights(buildResult, schedule.groupedFiles, telemetry));
    }
    const availableHostSlots = Math.max(1, os.availableParallelism());
    const shardConcurrency = Math.max(1, Math.min(
        scheduledShards.length, baseRuntimeConfig.concurrency, availableHostSlots
    ));
    const resolveWorkerRuntimeConfig = (workers: number, workerIndex: number): NodeTestShardRuntimeConfig => ({
        ...baseRuntimeConfig,
        defaultNodeTestConcurrency: resolveDefaultShardedNodeTestConcurrency(workers, workerIndex, availableHostSlots)
    });
    const runtimeConfig = resolveWorkerRuntimeConfig(shardConcurrency, 0);
    const shardOptionArgs = buildMeasuredShardOptionArgs(optionArgs, runtimeConfig, collectFileDurations);
    for (const shardFiles of [...scheduledShards, ...serialFiles.map((file) => [file])]) {
        assertNodeTestArgCharsWithinLimit(buildResult.repoRoot, shardOptionArgs, shardFiles);
    }
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.SHARD_LOG_DIR, settings.shardLogDir));
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.DURATION_TELEMETRY, telemetryPath));
    console.log(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_RUNTIME,
        `timeout_ms=${runtimeConfig.timeoutMs} heartbeat_ms=${runtimeConfig.heartbeatMs} `
        + `concurrency=${scheduledShards.length === 0 ? 1 : shardConcurrency} `
        + `node_test_concurrency=${describeNodeTestConcurrency(
            optionArgs, runtimeConfig,
            resolveDefaultShardedNodeTestConcurrency(shardConcurrency, shardConcurrency - 1, availableHostSlots)
        )} `
        + `grouped_shards=${schedule.groupedShardCount} max_auto_shard_files=${NODE_FOUNDATION_AUTO_SHARD_MAX_FILES} `
        + `max_shard_arg_chars=${NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT} `
        + `isolated_files=${schedule.isolatedFileCount} serial_files=${serialFiles.length}`
    ));
    const requestedConcurrency = Math.min(runtimeConfig.concurrency, availableHostSlots);
    const forecast = (durations: TestDurationTelemetry, thresholdMs: number) => summarizeNodeFoundationShardSchedule(
        buildResult, selectedTestFiles, shardOptionArgs, shardCount, maxFilesPerShard, requestedConcurrency, durations, thresholdMs
    );
    const preRunSchedule = forecast(telemetry, NODE_FOUNDATION_SINGLE_FILE_SHARD_MIN_DURATION_MS);
    const preRunBaseline = forecast(telemetry, NODE_FOUNDATION_BASELINE_SINGLE_FILE_SHARD_MIN_DURATION_MS);
    printShardScheduleComparison(preRunSchedule, preRunBaseline, 'pre_run_telemetry');
    const executionStartedAt = Date.now();
    const results = await runScheduledShards(
        settings, scheduledShards, serialFiles, scheduledShards.length === 0 ? 0 : shardConcurrency, resolveWorkerRuntimeConfig
    );
    printShardScheduleComparison(preRunSchedule, preRunBaseline, 'observed_run', Math.max(1, Date.now() - executionStartedAt));
    const updatedTelemetry = collectFileDurations
        ? await recordTestDurationTelemetry(telemetryPath, buildResult, results)
        : null;
    if (updatedTelemetry) {
        printShardScheduleComparison(
            forecast(updatedTelemetry, NODE_FOUNDATION_SINGLE_FILE_SHARD_MIN_DURATION_MS),
            forecast(updatedTelemetry, NODE_FOUNDATION_BASELINE_SINGLE_FILE_SHARD_MIN_DURATION_MS),
            'post_run_telemetry'
        );
    }
    return results.find((result) => result.exitCode !== 0)?.exitCode || 0;
}

export async function runNodeFoundationTests(): Promise<number> {
    // Some lifecycle/update tests seed sync-surface fixtures from the current
    // publish-runtime bundle, so refresh dist before compiling .node-build.
    buildPublishRuntime();
    const buildResult: BuildResult = buildNodeFoundation();
    const repoRoot = buildResult.repoRoot;
    const compiledTestFiles: string[] = collectCompiledNodeFoundationTestFiles(buildResult);
    const {
        optionArgs,
        fileTargets,
        requestedShardCount,
        requestedShardConcurrency,
        requestedShardLogDir,
        requestedDurationFile,
        requestedShardTimeoutMs
    } = splitForwardedTestArgs(process.argv.slice(2));
    const selectedTestFiles = resolveSelectedTestFiles(buildResult, compiledTestFiles, fileTargets);
    const suiteShardTimeoutMs = resolveSuiteShardTimeoutMs(requestedShardTimeoutMs, selectedTestFiles);
    const telemetryPath = resolveDurationTelemetryPath(repoRoot, requestedDurationFile);
    const telemetry = readTestDurationTelemetry(telemetryPath);
    const partialTestSelectionOption = findPartialTestSelectionOption(optionArgs);
    if (partialTestSelectionOption) {
        console.log(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.DURATION_TELEMETRY_UPDATE_SKIPPED,
            `reason=partial_test_selection option=${partialTestSelectionOption}`
        ));
    }

    if (compiledTestFiles.length === 0) {
        throw new Error('No Node foundation tests were found under .node-build/tests/node.');
    }

    const shardCount = resolveNodeFoundationShardCount(repoRoot, selectedTestFiles, optionArgs, requestedShardCount);
    const maxFilesPerShard = resolveMaxFilesPerShard(optionArgs, requestedShardCount);
    const customLogDir = requestedShardLogDir || String(process.env[NODE_FOUNDATION_TEST_SHARD_LOG_DIR_ENV] || '').trim();
    const validationRun = customLogDir ? undefined : beginValidationOutputRun(repoRoot, 'node-tests');
    let exitCode = 1;
    try {
        const settings: NodeTestRunSettings = {
            buildResult,
            optionArgs,
            shardLogDir: path.resolve(repoRoot, validationRun?.scratchDir ?? customLogDir),
            collectFileDurations: partialTestSelectionOption == null,
            validationRun
        };
        const runtimeConfig = resolveNodeTestShardRuntimeConfig(requestedShardConcurrency, suiteShardTimeoutMs);
        exitCode = shardCount === 1
            ? await runSingleNodeTestProcess(settings, selectedTestFiles, runtimeConfig, telemetryPath)
            : await runShardedNodeTestProcesses(
                settings, selectedTestFiles, shardCount, maxFilesPerShard, runtimeConfig, telemetryPath, telemetry
            );
        if (exitCode === 0) console.log('NODE_FOUNDATION_TEST_OK');
        return exitCode;
    } finally {
        try {
            validationRun?.finish(exitCode);
        } catch (error) {
            console.warn(`NODE_FOUNDATION_TEST_OUTPUT_CLEANUP_PENDING ${error instanceof Error ? error.message : 'storage unavailable'}`);
        }
    }
}

// CLI entry point when run directly
if (require.main === module) {
    // A caller such as `git bisect run` exports these. Test fixtures run git in temp repos and must not reach the caller's repo.
    for (const name of Object.keys(process.env)) {
        if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CONFIG(?:_.*)?)$/iu.test(name)) {
            delete process.env[name];
        }
    }
    runNodeFoundationTests()
        .then((exitCode) => {
            if (exitCode !== 0) {
                process.exit(exitCode);
            }
        })
        .catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            console.error(message);
            process.exit(1);
        });
}
