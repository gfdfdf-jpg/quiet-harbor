import * as childProcess from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { registerManagedChild, releaseManagedChild, terminateManagedChild } from './managed-children';
import { SUBPROCESS_TERMINATION_TIMEOUT_MS } from './shutdown-cleanup';
import type { OutputStreamName } from './child-output';

export interface SpawnedProcessInfo {
    pid: number | null;
    command: string;
    args: readonly string[];
    shell: boolean;
}

export interface SupervisedChildLaunch {
    command: string;
    args: readonly string[];
    shell: boolean;
    spawnOptions: SpawnOptions;
    timeoutMs: number;
    signal: AbortSignal | null;
    onSpawn?: (child: SpawnedProcessInfo) => void;
    onExit?: (startedAt: string, completedAt: string) => void;
    /** Runs on a timeout or cancellation, before the child is terminated. */
    onInterrupt?: () => void;
}

export interface SupervisedChild {
    child: ChildProcess;
    /** Both facts can hold when a cancellation follows a timeout. */
    interruption: Readonly<{ timedOut: boolean; cancelled: boolean }>;
    wasDrained(stream: OutputStreamName): boolean;
    terminate(): void;
    /** Ends the supervision. Only the first call returns true and may settle the result. */
    finish(): boolean;
}

function notifySpawnedProcess(
    callback: ((child: SpawnedProcessInfo) => void) | undefined,
    info: SpawnedProcessInfo
): void {
    try {
        callback?.(info);
    } catch (_error) {
        // Spawn observers are diagnostic hooks and must not disrupt child lifecycle cleanup.
    }
}

function createInterruptedPipeDrain(child: ChildProcess): {
    interrupt: () => void;
    wasDrained: (stream: OutputStreamName) => boolean;
    dispose: () => void;
} {
    let interrupted = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const drainedStreams = new Set<OutputStreamName>();
    function armDrain(): void {
        if (!interrupted || drainTimer || (child.exitCode === null && child.signalCode === null)) return;
        // A detached descendant can retain these handles after the direct child
        // exits. Bound interrupted draining without inventing a child exit status.
        drainTimer = setTimeout(function () {
            for (const stream of ['stdout', 'stderr'] as const) {
                const readable = child[stream];
                if (readable && !readable.destroyed) {
                    drainedStreams.add(stream);
                    readable.destroy();
                }
            }
        }, SUBPROCESS_TERMINATION_TIMEOUT_MS);
    }
    child.once('exit', armDrain);
    return {
        interrupt(): void {
            interrupted = true;
            armDrain();
        },
        wasDrained(stream): boolean {
            return drainedStreams.has(stream);
        },
        dispose(): void {
            child.removeListener('exit', armDrain);
            if (drainTimer) clearTimeout(drainTimer);
        }
    };
}

/** Starts a child under the shared signal coordinator and owns its timeout, cancellation and cleanup. */
export function launchSupervisedChild(launch: SupervisedChildLaunch): SupervisedChild {
    const { command, args, timeoutMs, signal, onExit } = launch;
    const creationWindowStartUtcMs = performance.timeOrigin + performance.now();
    const startedAt = onExit && new Date().toISOString();
    const child: ChildProcess = childProcess.spawn(command, args, launch.spawnOptions);
    if (onExit && startedAt) child.once('exit', () => onExit(startedAt, new Date().toISOString()));
    const managedChild = registerManagedChild(child, creationWindowStartUtcMs);
    const pipeDrain = createInterruptedPipeDrain(child);
    notifySpawnedProcess(launch.onSpawn, { pid: child.pid ?? null, command, args, shell: launch.shell });

    const interruption = { timedOut: false, cancelled: false };
    let finished = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    function clearTimeoutHandle(): void {
        if (timeoutHandle) {
            clearTimeout(timeoutHandle);
            timeoutHandle = null;
        }
    }

    function terminate(): void {
        pipeDrain.interrupt();
        void terminateManagedChild(managedChild, false);
    }

    function interrupt(fact: 'timedOut' | 'cancelled'): void {
        if (finished) return;
        interruption[fact] = true;
        clearTimeoutHandle();
        launch.onInterrupt?.();
        terminate();
    }

    function onAbort(): void {
        interrupt('cancelled');
    }

    if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
    }
    if (timeoutMs > 0) {
        timeoutHandle = setTimeout(() => interrupt('timedOut'), timeoutMs);
    }

    return {
        child,
        interruption,
        wasDrained: pipeDrain.wasDrained,
        terminate,
        finish(): boolean {
            if (finished) return false;
            finished = true;
            pipeDrain.dispose();
            clearTimeoutHandle();
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            releaseManagedChild(managedChild);
            return true;
        }
    };
}
