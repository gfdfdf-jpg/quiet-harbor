import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';

import { addDurationReporterOptions } from './test-duration-telemetry';
import { hasExplicitNodeTestOption, parseNonNegativeInteger, parsePositiveInteger } from './test-runner-options';

const NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS';
const NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS';
const NODE_FOUNDATION_TEST_SHARD_CONCURRENCY_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARD_CONCURRENCY';
const DURATION_REPORTER_URL = pathToFileURL(path.join(__dirname, 'test-duration-reporter.js')).href;
// No-output deadline per shard. A slow file under a loaded machine can stay silent for well over ten minutes
// (one took 19 minutes and passed), so the default leaves a wide margin; a real hang still ends within the hour.
const DEFAULT_NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS = 60 * 60 * 1000;
const DEFAULT_NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS = 60 * 1000;
const DEFAULT_NODE_FOUNDATION_TEST_SHARD_CONCURRENCY = 4;
const DEFAULT_SHARDED_NODE_TEST_CONCURRENCY_MAX = 4;

export interface NodeTestShardRuntimeConfig {
    timeoutMs: number;
    heartbeatMs: number;
    concurrency: number;
    defaultNodeTestConcurrency: number | null;
}

/** The idle deadline a suite asks for, or null for the default. The environment override still wins over both. */
export function resolveSuiteShardTimeoutMs(requestedShardTimeoutMs: number | null, selectedTestFiles: string[]): number | null {
    if (requestedShardTimeoutMs !== null) {
        return requestedShardTimeoutMs;
    }
    // Explicit long walks have durable progress and may run for days. Keep the heartbeat,
    // but impose no default idle deadline; the existing CLI/env overrides still win.
    return selectedTestFiles.some(file => /synthetic-navigator-walk\.test\.js$/u.test(file))
        && (process.env.GARDA_SYNTHETIC_WALK_LEVEL && process.env.GARDA_SYNTHETIC_WALK_LEVEL !== 'sample'
            || process.env.GARDA_SYNTHETIC_WALK_ONLY || process.env.GARDA_SYNTHETIC_WALK_DISTURBANCE)
        ? 0
        : null;
}

export function resolveNodeTestShardRuntimeConfig(
    requestedShardConcurrency: number | null,
    suiteShardTimeoutMs: number | null
): NodeTestShardRuntimeConfig {
    const configuredTimeout = String(process.env[NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV] || '').trim();
    const configuredHeartbeat = String(process.env[NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS_ENV] || '').trim();
    const configuredConcurrency = String(process.env[NODE_FOUNDATION_TEST_SHARD_CONCURRENCY_ENV] || '').trim();
    const concurrency = requestedShardConcurrency !== null
        ? requestedShardConcurrency
        : configuredConcurrency
            ? parsePositiveInteger(configuredConcurrency, NODE_FOUNDATION_TEST_SHARD_CONCURRENCY_ENV)
            : DEFAULT_NODE_FOUNDATION_TEST_SHARD_CONCURRENCY;
    return {
        timeoutMs: configuredTimeout
            ? parseNonNegativeInteger(configuredTimeout, NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS_ENV)
            : suiteShardTimeoutMs ?? DEFAULT_NODE_FOUNDATION_TEST_SHARD_TIMEOUT_MS,
        heartbeatMs: configuredHeartbeat
            ? parseNonNegativeInteger(configuredHeartbeat, NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS_ENV)
            : DEFAULT_NODE_FOUNDATION_TEST_SHARD_HEARTBEAT_MS,
        concurrency: Math.min(concurrency, Math.max(1, os.availableParallelism())),
        defaultNodeTestConcurrency: null
    };
}

export function resolveDefaultShardedNodeTestConcurrency(
    activeWorkerCount: number,
    workerIndex: number,
    availableHostSlots: number
): number {
    const workers = Math.max(1, activeWorkerCount);
    const totalSlots = Math.min(
        Math.max(workers, availableHostSlots),
        workers * DEFAULT_SHARDED_NODE_TEST_CONCURRENCY_MAX
    );
    return Math.floor(totalSlots / workers) + (workerIndex < totalSlots % workers ? 1 : 0);
}

function buildNodeTestShardOptionArgs(optionArgs: string[], runtimeConfig: NodeTestShardRuntimeConfig): string[] {
    if (
        runtimeConfig.defaultNodeTestConcurrency === null
        || hasExplicitNodeTestOption(optionArgs, '--test-concurrency')
    ) {
        return optionArgs;
    }
    return [`--test-concurrency=${runtimeConfig.defaultNodeTestConcurrency}`, ...optionArgs];
}

export function buildMeasuredShardOptionArgs(
    optionArgs: string[],
    runtimeConfig: NodeTestShardRuntimeConfig,
    measureFileDurations: boolean
): string[] {
    const shardOptionArgs = buildNodeTestShardOptionArgs(optionArgs, runtimeConfig);
    return measureFileDurations ? addDurationReporterOptions(shardOptionArgs, DURATION_REPORTER_URL) : shardOptionArgs;
}

export function describeNodeTestConcurrency(
    optionArgs: string[],
    runtimeConfig: NodeTestShardRuntimeConfig,
    minimumDefault: number
): string {
    if (hasExplicitNodeTestOption(optionArgs, '--test-concurrency')) {
        return 'explicit';
    }
    if (runtimeConfig.defaultNodeTestConcurrency === null) {
        return 'inherit';
    }
    return minimumDefault === runtimeConfig.defaultNodeTestConcurrency
        ? String(runtimeConfig.defaultNodeTestConcurrency)
        : `${minimumDefault}-${runtimeConfig.defaultNodeTestConcurrency}`;
}
