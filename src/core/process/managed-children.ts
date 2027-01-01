import type { ChildProcess } from 'node:child_process';
import { settleWithShutdownConcurrency, SUBPROCESS_TERMINATION_TIMEOUT_MS } from './shutdown-cleanup';
import {
    killUnsettledWindowsRootChildren,
    killWindowsProcessTreesOnExit,
    terminateWindowsProcessTrees,
    WINDOWS_FALLBACK_TREE_KILL_BUDGET_MS,
    type WindowsProcessTreeRoot
} from './windows-process-tree';

const PROCESS_TERMINATION_SIGNALS: NodeJS.Signals[] = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];
export const WINDOWS_EXIT_CLEANUP_BUDGET_MS = 2_500;
const CHILD_GRACEFUL_TERMINATION_MS = 3_000;
const SIGNAL_EXIT_CODE_MAP: Readonly<Record<string, number>> = Object.freeze({
    SIGHUP: 1,
    SIGINT: 2,
    SIGPIPE: 13,
    SIGTERM: 15,
    SIGBREAK: 21,
    SIGWINCH: 28
});

export interface ManagedChildProcess extends WindowsProcessTreeRoot {
    closed: Promise<void>;
    resolveClosed: () => void;
    gracefulTerminationStarted: boolean;
    forceTermination: Promise<void> | null;
    forceKillHandle: ReturnType<typeof setTimeout> | null;
}

export type SubprocessSignalHandler = (
    signal: NodeJS.Signals,
    cleanup: Promise<void>
) => void;

const activeChildren = new Set<ManagedChildProcess>();
const installedTerminationSignals = new Set<NodeJS.Signals>();
let subprocessSignalHandler: SubprocessSignalHandler | null = null;
let processExitListenerInstalled = false;
let acceptingChildren = true;
let terminationCleanup: Promise<void> | null = null;
const pendingWindowsForceTerminations = new Map<ManagedChildProcess, () => void>();
let windowsForceDrainScheduled = false;
let windowsForceDrainRunning = false;

async function drainWindowsForceTerminations(): Promise<void> {
    while (pendingWindowsForceTerminations.size > 0) {
        const scheduledEntries = [...pendingWindowsForceTerminations.entries()];
        pendingWindowsForceTerminations.clear();
        const admittedEntries = scheduledEntries.map(([entry]) => entry);
        let helperTerminated = false;
        try {
            if (admittedEntries.length > 0) {
                helperTerminated = await terminateWindowsProcessTrees(admittedEntries);
            }
        } catch (_error) {
            // Shutdown remains best-effort; settle every admitted request so later batches can run.
        } finally {
            // Only a failed or empty helper run needs the slower System32 tree kill.
            killUnsettledWindowsRootChildren(admittedEntries, helperTerminated ? 0 : WINDOWS_FALLBACK_TREE_KILL_BUDGET_MS);
            for (const [, resolve] of scheduledEntries) resolve();
        }
    }
}

function scheduleWindowsForceTerminationDrain(): void {
    if (windowsForceDrainScheduled || windowsForceDrainRunning) return;
    windowsForceDrainScheduled = true;
    setImmediate(function () {
        windowsForceDrainScheduled = false;
        windowsForceDrainRunning = true;
        void drainWindowsForceTerminations().finally(function () {
            windowsForceDrainRunning = false;
            if (pendingWindowsForceTerminations.size > 0) {
                scheduleWindowsForceTerminationDrain();
            }
        });
    });
}

function enqueueWindowsForceTermination(entry: ManagedChildProcess): Promise<void> {
    if (entry.forceTermination) return entry.forceTermination;
    let resolveTermination = function (): void {};
    entry.forceTermination = new Promise<void>(function (resolve) {
        resolveTermination = resolve;
    });
    pendingWindowsForceTerminations.set(entry, resolveTermination);
    scheduleWindowsForceTerminationDrain();
    return entry.forceTermination;
}

function killPosixProcessGroup(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL'): void {
    if (!child.pid) {
        return;
    }
    try {
        process.kill(-child.pid, signal);
    } catch (_error) {
        try { child.kill(signal); } catch (_inner) { /* Already exited. */ }
    }
}

function forceTerminateManagedChild(entry: ManagedChildProcess): Promise<void> {
    if (entry.forceKillHandle) {
        clearTimeout(entry.forceKillHandle);
        entry.forceKillHandle = null;
    }
    if (!entry.forceTermination) {
        entry.forceTermination = process.platform === 'win32'
            ? enqueueWindowsForceTermination(entry)
            : Promise.resolve(killPosixProcessGroup(entry.child, 'SIGKILL'));
    }
    return entry.forceTermination;
}

export function terminateManagedChild(entry: ManagedChildProcess, force: boolean): Promise<void> {
    if (entry.released) {
        return Promise.resolve();
    }
    if (force || process.platform === 'win32') {
        return forceTerminateManagedChild(entry);
    }
    if (!entry.gracefulTerminationStarted) {
        entry.gracefulTerminationStarted = true;
        killPosixProcessGroup(entry.child, 'SIGTERM');
        entry.forceKillHandle = setTimeout(function () {
            void forceTerminateManagedChild(entry);
        }, CHILD_GRACEFUL_TERMINATION_MS);
        entry.forceKillHandle.unref?.();
    }
    return Promise.resolve();
}

function removeCoordinatorSignalListeners(): void {
    for (const signal of installedTerminationSignals) {
        process.removeListener(signal, onProcessTerminationSignal);
    }
    installedTerminationSignals.clear();
}

function synchronizeCoordinatorListeners(): void {
    const signalsRequired = subprocessSignalHandler !== null || activeChildren.size > 0;
    if (signalsRequired && installedTerminationSignals.size === 0) {
        for (const signal of PROCESS_TERMINATION_SIGNALS) {
            try {
                process.on(signal, onProcessTerminationSignal);
                installedTerminationSignals.add(signal);
            } catch (_error) {
                // Some Node/platform combinations do not expose every named signal.
            }
        }
    } else if (!signalsRequired && installedTerminationSignals.size > 0) {
        removeCoordinatorSignalListeners();
    }

    const exitListenerRequired = activeChildren.size > 0;
    if (exitListenerRequired && !processExitListenerInstalled) {
        process.once('exit', onProcessExit);
        processExitListenerInstalled = true;
    } else if (!exitListenerRequired && processExitListenerInstalled) {
        process.removeListener('exit', onProcessExit);
        processExitListenerInstalled = false;
    }
}

export function releaseManagedChild(entry: ManagedChildProcess): void {
    if (entry.released) {
        return;
    }
    // The coordinator owns the lifetime of an active ChildProcess. Do not retain
    // a bare PID after close: operating systems can reuse it for an unrelated
    // process, while intentionally detached descendants are outside this active
    // launch contract.
    entry.released = true;
    if (entry.forceKillHandle) {
        clearTimeout(entry.forceKillHandle);
        entry.forceKillHandle = null;
    }
    entry.resolveClosed();
    activeChildren.delete(entry);
    synchronizeCoordinatorListeners();
}

export function registerManagedChild(child: ChildProcess, creationWindowStartUtcMs: number): ManagedChildProcess {
    let resolveClosed = function (): void {};
    const closed = new Promise<void>(function (resolve) {
        resolveClosed = resolve;
    });
    const entry: ManagedChildProcess = {
        child,
        creationWindowStartUtcMs,
        creationWindowEndUtcMs: performance.timeOrigin + performance.now(),
        closed,
        resolveClosed,
        gracefulTerminationStarted: false,
        forceTermination: null,
        forceKillHandle: null,
        released: false
    };
    activeChildren.add(entry);
    synchronizeCoordinatorListeners();
    return entry;
}

function forceTerminateWindowsChildren(entries: readonly ManagedChildProcess[]): Promise<void> {
    return Promise.all(entries.map(function (entry) {
        return terminateManagedChild(entry, true);
    })).then(function () {});
}

function boundedChildCleanup(entries: readonly ManagedChildProcess[]): Promise<void> {
    const termination = process.platform === 'win32'
        ? forceTerminateWindowsChildren(entries)
        : settleWithShutdownConcurrency(entries, function (entry) {
            return terminateManagedChild(entry, true);
        });
    const cleanup = termination.then(function () {
        return Promise.all(entries.map((entry) => entry.closed));
    }).then(function () {});
    return new Promise(function (resolve) {
        let finished = false;
        const timeoutHandle = setTimeout(function () {
            if (finished) return;
            finished = true;
            for (const entry of entries) {
                if (!entry.released && process.platform !== 'win32') {
                    killPosixProcessGroup(entry.child, 'SIGKILL');
                }
            }
            resolve();
        }, SUBPROCESS_TERMINATION_TIMEOUT_MS);
        cleanup.then(function () {
            if (finished) return;
            finished = true;
            clearTimeout(timeoutHandle);
            resolve();
        });
    });
}

export function computeTerminationSignalExitCode(signal: NodeJS.Signals | null): number {
    if (!signal) {
        return 130;
    }
    return 128 + (SIGNAL_EXIT_CODE_MAP[signal] ?? 2);
}

function onProcessTerminationSignal(signal: NodeJS.Signals): void {
    if (terminationCleanup) {
        return;
    }
    acceptingChildren = false;
    terminationCleanup = boundedChildCleanup([...activeChildren]);
    if (subprocessSignalHandler) {
        subprocessSignalHandler(signal, terminationCleanup);
        return;
    }
    void terminationCleanup.then(function () {
        process.exit(computeTerminationSignalExitCode(signal));
    });
}

function onProcessExit(): void {
    processExitListenerInstalled = false;
    if (terminationCleanup) {
        // Signal cleanup already owns termination and its deadline. Re-entering the
        // synchronous exit fallback here would make the signal path unbounded.
        return;
    }
    if (process.platform === 'win32') {
        killWindowsProcessTreesOnExit([...activeChildren], WINDOWS_EXIT_CLEANUP_BUDGET_MS);
        return;
    }
    for (const entry of activeChildren) {
        killPosixProcessGroup(entry.child, 'SIGKILL');
    }
}

export function registerSubprocessSignalHandler(handler: SubprocessSignalHandler): () => void {
    if (subprocessSignalHandler && subprocessSignalHandler !== handler) {
        throw new Error('A subprocess signal handler is already registered.');
    }
    subprocessSignalHandler = handler;
    synchronizeCoordinatorListeners();
    return function dispose(): void {
        if (subprocessSignalHandler !== handler) {
            return;
        }
        subprocessSignalHandler = null;
        if (activeChildren.size === 0) {
            acceptingChildren = true;
            terminationCleanup = null;
        }
        synchronizeCoordinatorListeners();
    };
}

export function assertChildAdmission(): void {
    if (!acceptingChildren) {
        throw new Error('Cannot start a child process while process termination is in progress.');
    }
}
