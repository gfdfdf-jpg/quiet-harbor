import * as fs from 'node:fs';
import * as path from 'node:path';

import type { BuildResult } from './build';
import type { TestDurationTelemetry } from './test-duration-store';
import { calibrateDurationWeights } from './test-duration-telemetry';
import { hasExplicitNodeTestOption, parsePositiveInteger } from './test-runner-options';
import {
    estimateNodeTestArgChars,
    NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT,
    resolveCommandLineSafeShardCount
} from './test-shard-command-line';
import { compiledTestFileToTelemetryKey } from './test-target-resolution';

const NODE_FOUNDATION_TEST_SHARDS_ENV = 'GARDA_NODE_FOUNDATION_TEST_SHARDS';
export const NODE_FOUNDATION_AUTO_SHARD_MAX_FILES = 32;
const NODE_FOUNDATION_ISOLATED_TEST_PATHS = new Set<string>([
    'tests/node/cli/commands/gates/completion/gates-completion-rollback.test.ts',
    'tests/node/cli/commands/gates/review-cycle/gates-review-cycle-restart.test.ts',
    'tests/node/cli/commands/gates/review-cycle/gates-review-cycle-remediation-ignored-changelog-guards.test.ts',
    'tests/node/cli/commands/gates/review-reuse/gates-review-reuse-historical-rejections.test.ts',
    'tests/node/cli/commands/gates/review-reuse/gates-review-reuse-upstream.test.ts',
    'tests/node/cli/commands/task-events-human-format.test.ts',
    'tests/node/gates/diagnostics/shell-smoke-preflight.test.ts',
    'tests/node/gates/compile/full-suite-validation-cli-transaction.test.ts',
    // Node reports files in order: behind another long file this ~10 minute Windows suite
    // emits nothing until the end and trips the shard idle timeout.
    'tests/node/repo/release-readiness.test.ts'
]);
const NODE_FOUNDATION_SERIAL_TEST_PATHS = new Set<string>([
    'tests/node/bin/garda-delegation.test.ts',
    // Both pack and install the full release tarball; in parallel they exceed the install budget on hosted Windows.
    'tests/node/packaging/pack-smoke.test.ts',
    'tests/node/packaging/review-catalog-release-smoke.test.ts',
    // Real archived-runtime updates; under parallel shard load one case can exceed the idle timeout.
    'tests/node/lifecycle/update-config-identity.test.ts',
    'tests/node/core/subprocess.test.ts',
    'tests/node/core/windows-native-environment.test.ts',
    'tests/node/cli/commands/gates/diagnostics/gates-command-timeout.test.ts',
    'tests/node/cli/commands/gates/preflight/gates-dirty-workspace.test.ts',
    'tests/node/cli/commands/gates/review-launch/gates-command-review-launch-prepared-1.test.ts',
    'tests/node/cli/commands/gates/review-launch/gates-command-review-launch-prepared-2.test.ts',
    'tests/node/cli/commands/gates/review-launch/gates-command-review-launch-prepared-3.test.ts',
    'tests/node/cli/commands/gates/review-launch/gates-command-review-launch-prepared-4.test.ts',
    'tests/node/cli/commands/gates/review-launch/gates-command-review-launch-prepared-5.test.ts',
    'tests/node/cli/commands/gates/task-mode/gates-workflow-config-policy.test.ts',
    'tests/node/cli/commands/profile.test.ts',
    'tests/node/gate-runtime/review-artifacts.test.ts',
    'tests/node/gate-runtime/lifecycle-events.test.ts',
    'tests/node/gate-runtime/task-events-locks.test.ts',
    'tests/node/gate-runtime/task-timeline-performance-acceptance.test.ts',
    'tests/node/gate-runtime/windows-file-identity.test.ts',
    'tests/node/gates/next-step/next-step-review-failure-routing.test.ts',
    // Parallel shard contention can push these Git-heavy transactions past their 30 s budget.
    'tests/node/reports/local-ui-workflow-setting-transaction.test.ts',
    'tests/node/reports/local-ui-server-network.test.ts',
    // Native cells still launch many CLI/Git/ACL processes; the memory proof still
    // merges >192 MiB. Serialize their disk/process load even with child coverage off.
    'tests/node/repo/reference-merge-memory.test.ts',
    'tests/node/repo/reference-owner-publication.test.ts',
    'tests/node/repo/reference-restart-acl-timeout.test.ts',
    'tests/node/repo/reference-restart-shell-timeout.test.ts'
]);

export interface TestFileWeight {
    file: string;
    key: string;
    weight: number;
    durationMs: number | null;
    fallbackSize: number;
    estimatedDurationMs: number | null;
}

interface NodeFoundationTestExecutionPlan {
    parallelFiles: string[];
    isolatedFiles: string[];
    serialFiles: string[];
}

export interface NodeFoundationShardSchedule {
    /** Shards for the parallel workers, heaviest first. */
    scheduledShards: string[][];
    groupedShardCount: number;
    groupedFiles: string[];
    isolatedFileCount: number;
    /** Files that run alone after the parallel workers finish. */
    serialFiles: string[];
}

function readRequestedShardCountEnv(): string {
    return String(process.env[NODE_FOUNDATION_TEST_SHARDS_ENV] || '').trim();
}

function resolveAutoShardCount(repoRoot: string, selectedTestFiles: string[], optionArgs: string[]): number {
    const fileCountShardCount = Math.ceil(selectedTestFiles.length / NODE_FOUNDATION_AUTO_SHARD_MAX_FILES);
    return Math.min(
        selectedTestFiles.length,
        Math.max(
            fileCountShardCount,
            resolveCommandLineSafeShardCount(repoRoot, selectedTestFiles, optionArgs)
        )
    );
}

export function resolveNodeFoundationShardCount(
    repoRoot: string,
    selectedTestFiles: string[],
    optionArgs: string[],
    requestedShardCount: number | null
): number {
    // Disable sharding only when an explicit --test-shard option is provided (manual shard selection).
    // Directory fileTargets expand to multiple files and should still benefit from GARDA_NODE_FOUNDATION_TEST_SHARDS.
    // Single-file targets still get shardCount=1 naturally since min(parsed, 1)=1.
    if (hasExplicitNodeTestOption(optionArgs, '--test-shard')) {
        return 1;
    }

    if (requestedShardCount !== null) {
        return Math.max(1, Math.min(requestedShardCount, selectedTestFiles.length));
    }

    const rawValue = readRequestedShardCountEnv();
    if (!rawValue) {
        return resolveAutoShardCount(repoRoot, selectedTestFiles, optionArgs);
    }

    const parsed = parsePositiveInteger(rawValue, NODE_FOUNDATION_TEST_SHARDS_ENV);

    return Math.max(1, Math.min(parsed, selectedTestFiles.length));
}

/** Only an automatically chosen shard count limits the files per shard. */
export function resolveMaxFilesPerShard(optionArgs: string[], requestedShardCount: number | null): number | null {
    return requestedShardCount === null
        && !readRequestedShardCountEnv()
        && !hasExplicitNodeTestOption(optionArgs, '--test-shard')
        ? NODE_FOUNDATION_AUTO_SHARD_MAX_FILES
        : null;
}

function splitNodeFoundationTestExecutionPlan(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    shardCount: number,
    telemetry: TestDurationTelemetry,
    singleFileShardMinDurationMs: number
): NodeFoundationTestExecutionPlan {
    if (shardCount <= 1) {
        return { parallelFiles: selectedTestFiles, isolatedFiles: [], serialFiles: [] };
    }

    const parallelFiles: string[] = [];
    const isolatedFiles: string[] = [];
    const serialFiles: string[] = [];
    for (const file of selectedTestFiles) {
        const key = compiledTestFileToTelemetryKey(buildResult, file);
        if (NODE_FOUNDATION_SERIAL_TEST_PATHS.has(key)) {
            serialFiles.push(file);
        } else if (
            NODE_FOUNDATION_ISOLATED_TEST_PATHS.has(key)
            || ((telemetry.entries[key]?.duration_ms ?? 0) >= singleFileShardMinDurationMs)
        ) {
            isolatedFiles.push(file);
        } else {
            parallelFiles.push(file);
        }
    }

    return { parallelFiles, isolatedFiles, serialFiles };
}

/** The shared suite a small partition wrapper loads, when that suite belongs to the same build. */
function findPartitionSuitePath(buildRoot: string, file: string): string | null {
    const match = fs.readFileSync(file, 'utf8').match(/\brequire\(\s*['"](\.[^'"]+-suite)['"]\s*\)/u);
    if (!match) {
        return null;
    }
    const unresolvedSuitePath = path.resolve(path.dirname(file), match[1]);
    const candidateSuitePath = path.extname(unresolvedSuitePath)
        ? unresolvedSuitePath
        : `${unresolvedSuitePath}.js`;
    const relativeSuitePath = path.relative(buildRoot, candidateSuitePath);
    return relativeSuitePath
        && relativeSuitePath !== '..'
        && !relativeSuitePath.startsWith(`..${path.sep}`)
        && !path.isAbsolute(relativeSuitePath)
        ? candidateSuitePath
        : null;
}

function describeFallbackSize(buildRoot: string, file: string): {
    fileSize: number;
    partitionSuitePath: string | null;
    partitionSuiteSize: number;
} {
    try {
        const fileSize = Math.max(1, fs.statSync(file).size);
        const partitionSuitePath = fileSize <= 1_024 ? findPartitionSuitePath(buildRoot, file) : null;
        const partitionSuiteSize = partitionSuitePath ? Math.max(1, fs.statSync(partitionSuitePath).size) : 0;
        return { fileSize, partitionSuitePath, partitionSuiteSize };
    } catch {
        return { fileSize: 1, partitionSuitePath: null, partitionSuiteSize: 0 };
    }
}

export function buildTestFileWeights(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    telemetry: TestDurationTelemetry
): TestFileWeight[] {
    const fallbackDescriptors = selectedTestFiles.map((file) => ({
        file,
        ...describeFallbackSize(buildResult.buildRoot, file)
    }));
    const partitionCounts = new Map<string, number>();
    for (const descriptor of fallbackDescriptors) {
        if (descriptor.partitionSuitePath) {
            partitionCounts.set(
                descriptor.partitionSuitePath,
                (partitionCounts.get(descriptor.partitionSuitePath) ?? 0) + 1
            );
        }
    }
    return calibrateDurationWeights(fallbackDescriptors.map((descriptor) => {
        const { file } = descriptor;
        const key = compiledTestFileToTelemetryKey(buildResult, file);
        const entry = telemetry.entries[key];
        const partitionCount = descriptor.partitionSuitePath
            ? partitionCounts.get(descriptor.partitionSuitePath) ?? 1
            : 1;
        const fallbackSize = descriptor.fileSize + Math.ceil(descriptor.partitionSuiteSize / partitionCount);
        const durationMs = entry && Number.isFinite(entry.duration_ms) && entry.duration_ms > 0
            ? entry.duration_ms
            : null;
        return {
            file,
            key,
            durationMs,
            fallbackSize
        };
    }));
}

function sortFilesByKnownDuration(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    telemetry: TestDurationTelemetry
): string[] {
    return buildTestFileWeights(buildResult, selectedTestFiles, telemetry)
        .sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key))
        .map((item) => item.file);
}

function assignCommandLineSafeNodeFoundationTestShards(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    optionArgs: string[],
    requestedShardCount: number,
    telemetry: TestDurationTelemetry,
    maxFilesPerShard: number | null = null
): Array<{ files: string[]; totalWeight: number; }> {
    const fileWeights = buildTestFileWeights(buildResult, selectedTestFiles, telemetry);
    let shardCount = Math.min(
        selectedTestFiles.length,
        Math.max(
            requestedShardCount,
            resolveCommandLineSafeShardCount(buildResult.repoRoot, selectedTestFiles, optionArgs),
            maxFilesPerShard === null ? 1 : Math.ceil(selectedTestFiles.length / maxFilesPerShard)
        )
    );
    while (true) {
        const shards = assignNodeFoundationTestShardWeights(fileWeights, shardCount, maxFilesPerShard);
        if (
            shardCount >= selectedTestFiles.length
            || shards.every((shard) => (
                estimateNodeTestArgChars(buildResult.repoRoot, optionArgs, shard.files)
                <= NODE_FOUNDATION_AUTO_SHARD_ARG_CHAR_LIMIT
            ))
        ) {
            return shards;
        }
        shardCount += 1;
    }
}

function assignNodeFoundationTestShardWeights(
    fileWeights: TestFileWeight[],
    shardCount: number,
    maxFilesPerShard: number | null
): Array<{
    files: string[];
    totalWeight: number;
}> {
    const sortedFileWeights = [...fileWeights].sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
    const shards = Array.from({ length: shardCount }, () => ({
        files: [] as string[],
        totalWeight: 0
    }));

    for (const item of sortedFileWeights) {
        let minShardIndex = 0;
        let minWeight = Number.POSITIVE_INFINITY;
        for (let i = 0; i < shardCount; i++) {
            if (maxFilesPerShard !== null && shards[i].files.length >= maxFilesPerShard) {
                continue;
            }
            if (shards[i].totalWeight < minWeight) {
                minWeight = shards[i].totalWeight;
                minShardIndex = i;
            }
        }
        shards[minShardIndex].files.push(item.file);
        shards[minShardIndex].totalWeight += item.weight;
    }

    return shards.filter((shard) => shard.files.length > 0);
}

function sortNodeFoundationScheduledShards(
    buildResult: BuildResult,
    scheduledShards: string[][],
    telemetry: TestDurationTelemetry
): string[][] {
    const weights = new Map(buildTestFileWeights(buildResult, scheduledShards.flat(), telemetry)
        .map((item) => [item.file, item.weight]));
    return scheduledShards
        .map((files, index) => ({
            files,
            index,
            weight: files.reduce((sum, file) => sum + (weights.get(file) ?? 1), 0)
        }))
        .sort((a, b) => (
            b.weight - a.weight
            || a.index - b.index
        ))
        .map((item) => item.files);
}

export function scheduleNodeFoundationShards(
    buildResult: BuildResult,
    selectedTestFiles: string[],
    optionArgs: string[],
    shardCount: number,
    maxFilesPerShard: number | null,
    telemetry: TestDurationTelemetry,
    singleFileShardMinDurationMs: number
): NodeFoundationShardSchedule {
    const executionPlan = splitNodeFoundationTestExecutionPlan(
        buildResult,
        selectedTestFiles,
        shardCount,
        telemetry,
        singleFileShardMinDurationMs
    );
    const groupedShards = executionPlan.parallelFiles.length === 0
        ? []
        : assignCommandLineSafeNodeFoundationTestShards(
            buildResult,
            executionPlan.parallelFiles,
            optionArgs,
            shardCount,
            telemetry,
            maxFilesPerShard
        ).map((shard) => shard.files);
    const isolatedShards = sortFilesByKnownDuration(buildResult, executionPlan.isolatedFiles, telemetry)
        .map((file) => [file]);
    return {
        scheduledShards: sortNodeFoundationScheduledShards(buildResult, [...groupedShards, ...isolatedShards], telemetry),
        groupedShardCount: groupedShards.length,
        groupedFiles: executionPlan.parallelFiles,
        isolatedFileCount: executionPlan.isolatedFiles.length,
        serialFiles: executionPlan.serialFiles
    };
}
