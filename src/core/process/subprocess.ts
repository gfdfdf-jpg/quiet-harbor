import * as childProcess from 'node:child_process';
import type { SpawnOptions, SpawnSyncReturns, SpawnSyncOptions } from 'node:child_process';
import {
    attachDecodedOutput,
    createOutputCapture,
    readOutputIntoSink,
    type OutputCapture,
    type OutputCapturePolicy,
    type OutputSink
} from './child-output';
import { assertChildAdmission } from './managed-children';
import { launchSupervisedChild, type SpawnedProcessInfo } from './supervised-child';
import {
    assertBatchCommandToken,
    buildWindowsBatchCommandLine,
    getWindowsCommandProcessor
} from './windows-batch-command';

export { createOutputCapture, type CapturedOutput, type OutputCapturePolicy } from './child-output';
export {
    computeTerminationSignalExitCode,
    registerSubprocessSignalHandler,
    WINDOWS_EXIT_CLEANUP_BUDGET_MS,
    type SubprocessSignalHandler
} from './managed-children';
export {
    settleWithShutdownConcurrency,
    SHUTDOWN_CLEANUP_CONCURRENCY,
    SUBPROCESS_TERMINATION_TIMEOUT_MS
} from './shutdown-cleanup';
export type { SpawnedProcessInfo } from './supervised-child';
export { buildWindowsBatchCommandLine } from './windows-batch-command';
export { readWindowsProcessTableJson, WINDOWS_PROCESS_TREE_TARGET_BATCH_MAX_CHARS } from './windows-process-tree';

export const DEFAULT_GIT_TIMEOUT_MS = 60_000;         // 60 s for routine git ops
export const DEFAULT_GIT_CLONE_TIMEOUT_MS = 300_000;  // 5 min for clone/fetch
export const DEFAULT_NPM_TIMEOUT_MS = 300_000;        // 5 min for npm operations
export const DEFAULT_COMPILE_TIMEOUT_MS = 600_000;    // 10 min for compile/test/lint

export interface SpawnStreamedOptions {
    outputSink?: OutputSink;
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
    envMode?: 'merge' | 'replace';
    onSpawn?: (child: SpawnedProcessInfo) => void;
    onExit?: (startedAt: string, completedAt: string) => void;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
    inheritStdio?: boolean;
    maxBuffer?: number;
    capturePolicy?: OutputCapturePolicy;
}

export interface SpawnStreamedResult {
    terminationSignal?: NodeJS.Signals;
    sinkError?: string;
    exitCode: number;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    cancelled: boolean;
    stdoutTruncated: boolean;
    stderrTruncated: boolean;
    stdoutOriginalBytes: number;
    stderrOriginalBytes: number;
}

const DEFAULT_MAX_BUFFER_BYTES = 20 * 1024 * 1024;

function buildCancelledBeforeLaunchResult(): SpawnStreamedResult {
    return {
        exitCode: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
        cancelled: true,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutOriginalBytes: 0,
        stderrOriginalBytes: 0
    };
}

function buildClosedChildResult(
    code: number | null,
    interruption: { timedOut: boolean; cancelled: boolean },
    captures: { stdout: OutputCapture; stderr: OutputCapture },
    facts: { terminationSignal?: NodeJS.Signals | null; sinkError?: string } = {}
): SpawnStreamedResult {
    const stdout = captures.stdout.finish();
    const stderr = captures.stderr.finish();
    return {
        exitCode: code == null ? 1 : code,
        ...(facts.terminationSignal ? { terminationSignal: facts.terminationSignal } : {}),
        stdout: stdout.text,
        stderr: stderr.text,
        timedOut: interruption.timedOut,
        cancelled: interruption.cancelled,
        ...(facts.sinkError !== undefined ? { sinkError: facts.sinkError } : {}),
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        stdoutOriginalBytes: stdout.originalBytes,
        stderrOriginalBytes: stderr.originalBytes
    };
}

export function spawnStreamed(command: string, args: string[], options?: SpawnStreamedOptions): Promise<SpawnStreamedResult> {
    const opts = options || {};
    const cwd = opts.cwd || process.cwd();
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 0;
    const signal = opts.signal || null;
    const maxBuffer = opts.maxBuffer || DEFAULT_MAX_BUFFER_BYTES;
    const inheritStdio = opts.inheritStdio || false;

    return new Promise(function (resolve, reject) {
        assertChildAdmission();
        if (signal && signal.aborted) {
            return resolve(buildCancelledBeforeLaunchResult());
        }

        const captures = {
            stdout: createOutputCapture(maxBuffer, opts.capturePolicy),
            stderr: createOutputCapture(maxBuffer, opts.capturePolicy)
        };
        let sinkError: string | undefined;
        let sinkRead: Promise<void> | undefined;
        const finishCaptures: Array<() => void> = [];
        const sinkController = new AbortController();

        const spawnOptions: SpawnOptions = {
            cwd,
            windowsHide: true,
            stdio: inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
            detached: process.platform !== 'win32'
        };
        if (opts.env) {
            // Copy: Node's spawn writes NODE_V8_COVERAGE into the passed env object, which may be a frozen recipe snapshot.
            spawnOptions.env = opts.envMode === 'replace' ? { ...opts.env } : { ...process.env, ...opts.env };
        }
        const supervised = launchSupervisedChild({
            command,
            args,
            shell: false,
            spawnOptions,
            timeoutMs,
            signal,
            onSpawn: opts.onSpawn,
            onExit: opts.onExit,
            onInterrupt: () => sinkController.abort()
        });
        const { child } = supervised;

        child.once('error', function (error: NodeJS.ErrnoException) {
            if (!supervised.finish()) return;
            if (error && error.code === 'ENOENT') {
                reject(new Error(`'${command}' is required but was not found in PATH.`));
            } else {
                reject(error);
            }
        });

        if (!inheritStdio && opts.outputSink) {
            sinkRead = readOutputIntoSink({
                child,
                sink: opts.outputSink,
                signal: sinkController.signal,
                captures,
                callbacks: { stdout: opts.onStdout, stderr: opts.onStderr },
                wasDrained: supervised.wasDrained,
                onFailure(error) {
                    sinkError ??= (error instanceof Error ? error.message : String(error)) || 'Output sink failed.';
                    sinkController.abort();
                    supervised.terminate();
                }
            });
        } else if (!inheritStdio) {
            finishCaptures.push(attachDecodedOutput(child.stdout, captures.stdout, opts.onStdout));
            finishCaptures.push(attachDecodedOutput(child.stderr, captures.stderr, opts.onStderr));
        }

        child.once('close', async function (code: number | null, terminationSignal: NodeJS.Signals | null) {
            await sinkRead;
            for (const finish of finishCaptures) finish();
            const result = buildClosedChildResult(code, supervised.interruption, captures, { terminationSignal, sinkError });
            if (supervised.finish()) resolve(result);
        });
    });
}

// Shell execution is intentionally NOT exposed in the general-purpose
// SpawnStreamedOptions interface.  This helper confines shell semantics
// to the single scenario that genuinely requires them: running Windows
// .cmd/.bat executables where the OS needs cmd.exe to resolve the script.
//
// Callers must supply the resolved batch executable path and literal argument
// array. This helper owns the cmd.exe command-line construction so future
// call sites cannot widen shell semantics by assembling raw command strings.

export interface SpawnShellCommandOptions {
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    env?: Record<string, string | undefined>;
    onSpawn?: (child: SpawnedProcessInfo) => void;
    onExit?: (startedAt: string, completedAt: string) => void;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
    maxBuffer?: number;
    capturePolicy?: OutputCapturePolicy;
}

export function spawnShellCommand(
    executablePath: string,
    args: string[] = [],
    options?: SpawnShellCommandOptions
): Promise<SpawnStreamedResult> {
    if (process.platform !== 'win32') {
        return Promise.reject(new Error(
            'spawnShellCommand is restricted to Windows batch-file execution. ' +
            'Use spawnStreamed for cross-platform commands.'
        ));
    }
    const opts = options || {};
    const cwd = opts.cwd || process.cwd();
    const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 0;
    const signal = opts.signal || null;
    const maxBuffer = opts.maxBuffer || DEFAULT_MAX_BUFFER_BYTES;
    const batchExecutablePath = assertBatchCommandToken(executablePath, 'Batch executable path', true);
    const commandLine = buildWindowsBatchCommandLine(batchExecutablePath, args);

    return new Promise(function (resolve, reject) {
        assertChildAdmission();
        if (signal && signal.aborted) {
            return resolve(buildCancelledBeforeLaunchResult());
        }

        const captures = {
            stdout: createOutputCapture(maxBuffer, opts.capturePolicy),
            stderr: createOutputCapture(maxBuffer, opts.capturePolicy)
        };
        const spawnOptions: SpawnOptions = {
            cwd,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsVerbatimArguments: true
        };
        if (opts.env) {
            spawnOptions.env = { ...process.env, ...opts.env };
        }
        const supervised = launchSupervisedChild({
            command: getWindowsCommandProcessor(),
            args: ['/d', '/s', '/c', commandLine],
            shell: true,
            spawnOptions,
            timeoutMs,
            signal,
            onSpawn: opts.onSpawn,
            onExit: opts.onExit
        });
        const { child } = supervised;

        child.once('error', function (error: NodeJS.ErrnoException) {
            if (supervised.finish()) reject(error);
        });

        const finishStdout = attachDecodedOutput(child.stdout, captures.stdout, opts.onStdout);
        const finishStderr = attachDecodedOutput(child.stderr, captures.stderr, opts.onStderr);

        child.once('close', function (code: number | null) {
            finishStdout();
            finishStderr();
            const result = buildClosedChildResult(code, supervised.interruption, captures);
            if (supervised.finish()) resolve(result);
        });
    });
}

export interface SpawnSyncWithTimeoutOptions extends SpawnSyncOptions {
    timeoutMs?: number;
}

export interface SpawnSyncWithTimeoutResult extends SpawnSyncReturns<string> {
    timedOut: boolean;
}

export function spawnSyncWithTimeout(command: string, args: string[], options?: SpawnSyncWithTimeoutOptions): SpawnSyncWithTimeoutResult {
    const opts = options || {};
    const timeoutMs = opts.timeoutMs || 0;
    const passThrough: SpawnSyncOptions & { timeoutMs?: number } = { ...opts };
    delete passThrough.timeoutMs;

    if (timeoutMs > 0) {
        passThrough.timeout = timeoutMs;
    }
    if (passThrough.windowsHide === undefined) {
        passThrough.windowsHide = true;
    }

    const result = childProcess.spawnSync(command, args, passThrough) as SpawnSyncWithTimeoutResult;

    // Other failures, including ENOBUFS, can terminate the child with the same signal.
    result.timedOut = (result.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT';

    return result;
}
