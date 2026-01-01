import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    formatNodeFoundationTestMarker,
    NODE_FOUNDATION_TEST_MARKERS,
    type NodeFoundationTestMarker
} from '../../src/core/node-foundation-test-shard-markers';
import type { ValidationOutputRun } from '../../src/core/validation-output-retention';
import type { BuildResult } from './build';
import { ShardOutputForwarder } from './shard-output-forwarding';
import {
    createShardDurationCapture,
    SHARD_DURATION_OUTPUT_ENV,
    type FileDurationObservation
} from './test-duration-telemetry';
import { assertNodeTestArgCharsWithinLimit, buildNodeTestFileArgs } from './test-shard-command-line';
import { buildMeasuredShardOptionArgs, type NodeTestShardRuntimeConfig } from './test-shard-runtime';

const NODE_FOUNDATION_TEST_SHARD_CLEANUP_GRACE_MS = 1_000;

/** What every shard of one run shares. */
export interface NodeTestRunSettings {
    buildResult: BuildResult;
    optionArgs: string[];
    shardLogDir: string;
    collectFileDurations: boolean;
    validationRun?: ValidationOutputRun;
}

export interface NodeTestShardResult {
    exitCode: number;
    durationMs: number;
    shardFiles: string[];
    shardIndex: number;
    shardCount: number;
    logPath: string;
    timedOut: boolean;
    fileDurations?: FileDurationObservation[];
}

interface StartedShard {
    label: string;
    child: childProcess.ChildProcess;
    childArgs: string[];
    logPath: string;
    logStream: fs.WriteStream;
    startedAt: number;
}

interface ShardExit {
    exitCode: number;
    signal: NodeJS.Signals | null;
    timedOut: boolean;
}

function killShardChildTree(child: childProcess.ChildProcess): string {
    if (process.platform === 'win32' && child.pid) {
        try {
            childProcess.execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
                stdio: 'ignore',
                windowsHide: true,
                timeout: 5000
            });
            return 'taskkill_tree';
        } catch (_error) {
            // Fall through to ChildProcess.kill for test doubles and already-exited children.
        }
    }

    if (process.platform !== 'win32' && child.pid) {
        try {
            process.kill(-child.pid, 'SIGKILL');
            return 'kill_process_group_sigkill';
        } catch (_error) {
            // Fall through to ChildProcess.kill for test doubles and processes without a group.
        }
    }

    try {
        child.kill('SIGKILL');
        return 'child_kill_sigkill';
    } catch (_error) {
        return 'already_exited_or_kill_failed';
    }
}

/** Calls back when a shard prints nothing for the whole deadline. Later output starts a new deadline. */
function watchShardSilence(timeoutMs: number, startedAt: number, onSilent: () => void) {
    let lastOutputAt = startedAt;
    let stopped = false;
    let handle: ReturnType<typeof setTimeout> | null = null;

    function start(): void {
        if (timeoutMs <= 0 || stopped) {
            return;
        }
        if (handle) {
            clearTimeout(handle);
        }
        handle = setTimeout(() => {
            if (stopped) {
                return;
            }
            if (Date.now() - lastOutputAt < timeoutMs) {
                start();
                return;
            }
            onSilent();
        }, timeoutMs);
    }

    return {
        start,
        lastOutputAt: () => lastOutputAt,
        recordOutput(): void {
            lastOutputAt = Date.now();
            start();
        },
        stop(): void {
            stopped = true;
            if (handle) {
                clearTimeout(handle);
            }
        }
    };
}

/**
 * Closes the shard log once all output has reached it and then settles the shard exactly once.
 * When a sink or the child stalls, a grace period bounds the wait for the flush and for the log.
 */
function createShardCompletion(output: ShardOutputForwarder, logStream: fs.WriteStream, hooks: {
    onFinishing: () => void;
    onGraceExpired: () => void;
    onSettled: (logFailed: boolean) => void;
}) {
    let settled = false;
    let finishing = false;
    let logFailed = false;
    let graceHandle: ReturnType<typeof setTimeout> | null = null;

    function cancel(): void {
        settled = true;
        if (graceHandle) {
            clearTimeout(graceHandle);
        }
        output.cancel();
    }

    function settle(): void {
        if (settled) {
            return;
        }
        cancel();
        hooks.onSettled(logFailed);
    }

    function endLog(): void {
        logStream.end((error?: Error | null) => {
            if (error) {
                logFailed = true;
                output.diagnostic(`Node test log finalization failed: ${error.message}`, process.stderr);
            }
            settle();
        });
    }

    function startGrace(): void {
        if (graceHandle || settled) {
            return;
        }
        graceHandle = setTimeout(() => {
            if (settled) {
                return;
            }
            hooks.onGraceExpired();
            finishWithoutFlush();
        }, NODE_FOUNDATION_TEST_SHARD_CLEANUP_GRACE_MS);
    }

    function finishWithoutFlush(): void {
        finishing = true;
        hooks.onFinishing();
        output.cancel();
        if (logStream.destroyed) {
            settle();
            return;
        }
        if (!logStream.writableEnded) {
            endLog();
        }
        graceHandle = setTimeout(() => {
            logStream.destroy();
            settle();
        }, NODE_FOUNDATION_TEST_SHARD_CLEANUP_GRACE_MS);
    }

    function finish(): void {
        if (settled || finishing) {
            return;
        }
        finishing = true;
        hooks.onFinishing();
        void output.flush().then(() => {
            if (settled) return;
            output.cancel();
            endLog();
        }, () => {
            if (settled) return;
            logFailed = true;
            startGrace();
            if (logStream.destroyed) settle();
            else endLog();
        });
    }

    return { isSettled: () => settled, cancel, finish, startGrace };
}

/** Forwards a started shard's output and waits for its exit; stops it when it stays silent or its output is lost. */
function superviseShard(shard: StartedShard, { timeoutMs, heartbeatMs }: NodeTestShardRuntimeConfig): Promise<ShardExit> {
    const { child, logStream } = shard;
    return new Promise((resolve, reject) => {
        let exitCode = 1;
        let signal: NodeJS.Signals | null = null;
        let timedOut = false;
        let outputFailed = false;
        let heartbeatHandle: ReturnType<typeof setInterval> | null = null;

        const output = new ShardOutputForwarder(logStream, process.stdout, process.stderr, (error) => {
            if (completion.isSettled()) return;
            outputFailed = true;
            output.diagnostic(`Node test output forwarding failed: ${error.message}`, process.stderr);
            abortShard();
        });
        logStream.once('error', () => {
            if (completion.isSettled() || outputFailed) return;
            outputFailed = true;
            abortShard();
        });
        const silence = watchShardSilence(timeoutMs, shard.startedAt, () => {
            timedOut = true;
            exitCode = 1;
            const cleanupMethod = killShardChildTree(child);
            reportProgress(NODE_FOUNDATION_TEST_MARKERS.SHARD_TIMEOUT, process.stderr, ` cleanup=${cleanupMethod}`);
            completion.startGrace();
        });
        const completion = createShardCompletion(output, logStream, {
            onFinishing: stopHeartbeat,
            onGraceExpired: () => reportProgress(NODE_FOUNDATION_TEST_MARKERS.SHARD_CLEANUP_GRACE_EXPIRED, process.stderr),
            onSettled: (logFailed) => {
                silence.stop();
                if (logFailed && exitCode === 0) exitCode = 1;
                resolve({ exitCode, signal, timedOut });
            }
        });

        function abortShard(): void {
            if (exitCode === 0) exitCode = 1;
            killShardChildTree(child);
            completion.startGrace();
            completion.finish();
        }

        function stopHeartbeat(): void {
            if (heartbeatHandle) {
                clearInterval(heartbeatHandle);
                heartbeatHandle = null;
            }
        }

        function reportProgress(marker: NodeFoundationTestMarker, stderr: NodeJS.WriteStream | null, suffix = ''): void {
            const now = Date.now();
            output.diagnostic(formatNodeFoundationTestMarker(
                marker,
                `${shard.label} pid=${child.pid ?? 'unknown'} elapsed_ms=${Math.max(1, now - shard.startedAt)} `
                + `last_output_age_ms=${Math.max(0, now - silence.lastOutputAt())} `
                + `command=${JSON.stringify(process.execPath)} argv=${JSON.stringify(shard.childArgs)} log=${shard.logPath}${suffix}`
            ), stderr);
        }

        output.forward(child.stdout, process.stdout, silence.recordOutput);
        output.forward(child.stderr, process.stderr, silence.recordOutput);
        silence.start();
        if (heartbeatMs > 0) {
            heartbeatHandle = setInterval(() => reportProgress(NODE_FOUNDATION_TEST_MARKERS.SHARD_HEARTBEAT, null), heartbeatMs);
        }
        child.once('error', (error) => {
            if (completion.isSettled()) return;
            completion.cancel();
            silence.stop();
            stopHeartbeat();
            logStream.destroy();
            reject(error);
        });
        child.once('exit', (code, exitSignal) => {
            if (!timedOut && !outputFailed) {
                exitCode = code == null ? 1 : code;
            }
            signal = exitSignal;
        });
        child.once('close', () => completion.finish());
    });
}

export async function runNodeTestShard(
    settings: NodeTestRunSettings,
    shardFiles: string[],
    shardIndex: number,
    shardCount: number,
    runtimeConfig: NodeTestShardRuntimeConfig
): Promise<NodeTestShardResult> {
    const { buildResult: { repoRoot }, shardLogDir, validationRun } = settings;
    const captureEnabled = settings.collectFileDurations && shardFiles.length > 1;
    const shardOptionArgs = buildMeasuredShardOptionArgs(settings.optionArgs, runtimeConfig, captureEnabled);
    assertNodeTestArgCharsWithinLimit(repoRoot, shardOptionArgs, shardFiles);
    fs.mkdirSync(shardLogDir, { recursive: true });
    const durationCapture = captureEnabled ? createShardDurationCapture(shardLogDir, shardFiles) : null;
    const logPath = path.join(shardLogDir, `shard-${String(shardIndex + 1).padStart(2, '0')}-of-${String(shardCount).padStart(2, '0')}.log`);
    const logStream = fs.createWriteStream(logPath, { flags: 'w' });
    const startedAt = Date.now();
    const label = `${shardIndex + 1}/${shardCount}`;
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.SHARD_START, `${label} files=${shardFiles.length}`));
    console.log(formatNodeFoundationTestMarker(NODE_FOUNDATION_TEST_MARKERS.SHARD_LOG, `${label} ${logPath}`));
    const childArgs = ['--test', ...shardOptionArgs, ...buildNodeTestFileArgs(repoRoot, shardFiles)];
    const child = childProcess.spawn(process.execPath, childArgs, {
        cwd: repoRoot,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, [SHARD_DURATION_OUTPUT_ENV]: durationCapture?.destination ?? '' },
        windowsHide: true
    });
    try {
        validationRun?.trackChild(child.pid);
    } catch (error) {
        killShardChildTree(child);
        logStream.destroy();
        throw error;
    }
    let exit: ShardExit;
    try {
        exit = await superviseShard({ label, child, childArgs, logPath, logStream, startedAt }, runtimeConfig);
    } catch (error) {
        durationCapture?.finish();
        throw error;
    }
    const { exitCode, timedOut } = exit;
    const durationMs = Math.max(1, Date.now() - startedAt);
    console.log(formatNodeFoundationTestMarker(
        NODE_FOUNDATION_TEST_MARKERS.SHARD_DONE,
        `${label} exit=${exitCode} duration_ms=${durationMs} timed_out=${timedOut} signal=${exit.signal ?? 'none'} log=${logPath}`
    ));
    return {
        exitCode,
        durationMs,
        shardFiles,
        shardIndex,
        shardCount,
        logPath,
        timedOut,
        fileDurations: durationCapture?.finish()
    };
}
