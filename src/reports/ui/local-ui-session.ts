import { performance } from 'node:perf_hooks';

interface LocalUiSessionSnapshot {
    enabled: boolean;
    state: 'active' | 'warning' | 'stopping' | 'disabled';
    last_activity_at: string;
    idle_minutes: number;
    warning_seconds: number;
    idle_deadline_at: string | null;
    shutdown_deadline_at: string | null;
    seconds_until_warning: number | null;
    seconds_until_shutdown: number | null;
    stop_message: string;
}

export interface LocalUiSessionController {
    snapshot: () => LocalUiSessionSnapshot;
    recordActivity: () => LocalUiSessionSnapshot;
    requestShutdown: () => LocalUiSessionSnapshot;
    dispose: () => void;
}

export function buildLocalUiSessionController(options: {
    idleShutdownEnabled: boolean;
    idleMinutes: number;
    idleWarningSeconds: number;
    closeServer: () => void;
}): LocalUiSessionController {
    const startedEpochMs = Date.now();
    const startedMonotonicMs = performance.now();
    const idleTimeoutMs = options.idleMinutes * 60 * 1000;
    const warningDurationMs = options.idleWarningSeconds * 1000;
    const stopMessage = 'The local Garda UI server has stopped. Rerun `garda ui` from a terminal to launch it again.';
    let lastActivityAtMs = currentTimeMs();
    let warningStartedAtMs: number | null = null;
    let shutdownDeadlineAtMs: number | null = null;
    let stopping = false;
    let timer: NodeJS.Timeout | null = null;

    function currentTimeMs(): number {
        return startedEpochMs + performance.now() - startedMonotonicMs;
    }

    function iso(ms: number | null): string | null {
        return ms === null ? null : new Date(ms).toISOString();
    }

    function secondsUntil(targetMs: number | null, nowMs: number): number | null {
        if (targetMs === null) {
            return null;
        }
        return Math.max(0, Math.ceil((targetMs - nowMs) / 1000));
    }

    function enterWarning(nowMs: number): void {
        if (!options.idleShutdownEnabled || stopping || warningStartedAtMs !== null) {
            return;
        }
        warningStartedAtMs = nowMs;
        shutdownDeadlineAtMs = nowMs + warningDurationMs;
    }

    function schedule(): void {
        if (timer) {
            clearTimeout(timer);
            timer = null;
        }
        if (!options.idleShutdownEnabled || stopping) {
            return;
        }
        const nowMs = currentTimeMs();
        const nextTargetMs = shutdownDeadlineAtMs ?? lastActivityAtMs + idleTimeoutMs;
        const delayMs = Math.max(50, Math.min(nextTargetMs - nowMs, 2 ** 31 - 1));
        timer = setTimeout(checkExpiry, delayMs);
        timer.unref();
    }

    function checkExpiry(): void {
        if (!options.idleShutdownEnabled || stopping) {
            return;
        }
        const nowMs = currentTimeMs();
        if (shutdownDeadlineAtMs !== null && nowMs >= shutdownDeadlineAtMs) {
            requestShutdown();
            return;
        }
        if (nowMs >= lastActivityAtMs + idleTimeoutMs) {
            enterWarning(nowMs);
        }
        schedule();
    }

    function requestShutdown(): LocalUiSessionSnapshot {
        if (!stopping) {
            stopping = true;
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
            setImmediate(options.closeServer);
        }
        return snapshot();
    }

    function snapshot(): LocalUiSessionSnapshot {
        const nowMs = currentTimeMs();
        if (options.idleShutdownEnabled && !stopping && nowMs >= lastActivityAtMs + idleTimeoutMs) {
            enterWarning(nowMs);
        }
        if (options.idleShutdownEnabled && !stopping && shutdownDeadlineAtMs !== null && nowMs >= shutdownDeadlineAtMs) {
            return requestShutdown();
        }
        const idleDeadlineAtMs = options.idleShutdownEnabled ? lastActivityAtMs + idleTimeoutMs : null;
        return {
            enabled: options.idleShutdownEnabled,
            state: !options.idleShutdownEnabled ? 'disabled' : stopping ? 'stopping' : warningStartedAtMs === null ? 'active' : 'warning',
            last_activity_at: new Date(lastActivityAtMs).toISOString(),
            idle_minutes: options.idleMinutes,
            warning_seconds: options.idleWarningSeconds,
            idle_deadline_at: iso(idleDeadlineAtMs),
            shutdown_deadline_at: iso(shutdownDeadlineAtMs),
            seconds_until_warning: warningStartedAtMs === null ? secondsUntil(idleDeadlineAtMs, nowMs) : 0,
            seconds_until_shutdown: secondsUntil(shutdownDeadlineAtMs, nowMs),
            stop_message: stopMessage
        };
    }

    function recordActivity(): LocalUiSessionSnapshot {
        if (!stopping) {
            lastActivityAtMs = currentTimeMs();
            warningStartedAtMs = null;
            shutdownDeadlineAtMs = null;
            schedule();
        }
        return snapshot();
    }

    schedule();
    return {
        snapshot,
        recordActivity,
        requestShutdown,
        dispose: () => {
            if (timer) {
                clearTimeout(timer);
                timer = null;
            }
        }
    };
}
