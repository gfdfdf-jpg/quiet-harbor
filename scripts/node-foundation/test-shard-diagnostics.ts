import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';

import {
    buildNodeFoundationShardFailureDiagnostics,
    hasGreenNodeTestSummaryContent
} from '../../src/core/node-foundation-test-shard-log-analysis';
import {
    formatNodeFoundationTestMarker,
    NODE_FOUNDATION_TEST_MARKERS
} from '../../src/core/node-foundation-test-shard-markers';
import type { BuildResult } from './build';
import type { NodeTestShardResult } from './test-shard-process';
import { compiledTestFileToTelemetryKey } from './test-target-resolution';

const NODE_FOUNDATION_TEST_GREEN_EXIT_ISOLATION_MAX_FILES = 12;
const NODE_FOUNDATION_TEST_GREEN_EXIT_ISOLATION_TIMEOUT_MS = 30_000;

function readTextFileIfExists(filePath: string): string {
    try {
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            return fs.readFileSync(filePath, 'utf8');
        }
    } catch {
        return '';
    }
    return '';
}

function getTailLines(text: string, maxLines: number): string[] {
    if (!text) {
        return [];
    }
    return text.split(/\r?\n/u).filter((line) => line.length > 0).slice(-maxLines);
}

function hasGreenNodeTestSummary(logPath: string): boolean {
    return hasGreenNodeTestSummaryContent(readTextFileIfExists(logPath));
}

export function diagnoseGreenSummaryShardFailure(
    buildResult: BuildResult,
    optionArgs: string[],
    result: NodeTestShardResult
): void {
    if (result.exitCode === 0 || result.timedOut || !hasGreenNodeTestSummary(result.logPath)) {
        return;
    }

    const shardLabel = `${result.shardIndex + 1}/${result.shardCount}`;
    console.error(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_GREEN_EXIT_MISMATCH,
        `${shardLabel} exit=${result.exitCode} files=${result.shardFiles.length} log=${result.logPath}`
    ));
    for (const line of getTailLines(readTextFileIfExists(result.logPath), 40)) {
        console.error(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.SHARD_GREEN_EXIT_TAIL,
            `${shardLabel} ${line}`
        ));
    }

    const isolationFiles = result.shardFiles.slice(0, NODE_FOUNDATION_TEST_GREEN_EXIT_ISOLATION_MAX_FILES);
    let reproduced = false;
    for (const filePath of isolationFiles) {
        const startedAt = Date.now();
        const rerun = childProcess.spawnSync(process.execPath, ['--test', ...optionArgs, filePath], {
            cwd: buildResult.repoRoot,
            encoding: 'utf8',
            maxBuffer: 10 * 1024 * 1024,
            timeout: NODE_FOUNDATION_TEST_GREEN_EXIT_ISOLATION_TIMEOUT_MS,
            windowsHide: true
        });
        const exitCode = rerun.status == null ? 1 : rerun.status;
        if (exitCode === 0 && rerun.signal == null) {
            continue;
        }
        reproduced = true;
        const key = compiledTestFileToTelemetryKey(buildResult, filePath);
        console.error(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.SHARD_ISOLATION_FAIL,
            `${shardLabel} file=${key} `
            + `exit=${exitCode} signal=${rerun.signal ?? 'none'} duration_ms=${Math.max(1, Date.now() - startedAt)}`
        ));
        const outputTail = getTailLines(`${rerun.stdout || ''}\n${rerun.stderr || ''}`, 30);
        for (const line of outputTail) {
            console.error(formatNodeFoundationTestMarker(
                NODE_FOUNDATION_TEST_MARKERS.SHARD_ISOLATION_TAIL,
                `${key} ${line}`
            ));
        }
    }
    if (!reproduced) {
        console.error(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.SHARD_ISOLATION_NO_REPRO,
            `${shardLabel} checked=${isolationFiles.length} files=${result.shardFiles.length}`
        ));
    }
    if (isolationFiles.length < result.shardFiles.length) {
        console.error(formatNodeFoundationTestMarker(
            NODE_FOUNDATION_TEST_MARKERS.SHARD_ISOLATION_CAPPED,
            `${shardLabel} checked=${isolationFiles.length} files=${result.shardFiles.length} `
            + `timeout_ms=${NODE_FOUNDATION_TEST_GREEN_EXIT_ISOLATION_TIMEOUT_MS}`
        ));
    }
}

export function diagnoseFailedShardSummary(result: NodeTestShardResult): void {
    if (result.exitCode === 0 || result.timedOut) {
        return;
    }

    const content = readTextFileIfExists(result.logPath);
    if (hasGreenNodeTestSummaryContent(content)) {
        return;
    }

    const shardLabel = `${result.shardIndex + 1}/${result.shardCount}`;
    for (const line of buildNodeFoundationShardFailureDiagnostics({
        shardLabel,
        exitCode: result.exitCode,
        logPath: result.logPath,
        logContent: content
    })) {
        console.error(line);
    }
}
