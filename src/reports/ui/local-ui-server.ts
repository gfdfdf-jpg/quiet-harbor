import * as http from 'node:http';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { createUpdateAvailabilityService } from '../../lifecycle/update-availability/update-availability-service';
import type { UpdateAvailabilityService } from '../../lifecycle/update-availability/update-availability-types';
import { isBrowserUnsafePort } from './local-ui-browser-ports';
import { DEFAULT_UI_HOST } from './local-ui-request-boundary';
import { createLocalUiRequestHandler } from './local-ui-request-handler';
import { buildLocalUiSessionController } from './local-ui-session';
import type { LocalUiServerRuntimeOptions } from './ui-action-http';
import {
    runUiActionCommand,
    type UiActionDefinition,
    type UiActionRunner,
    type UiActionRunnerResult
} from './ui-action-registry';
import {
    DEFAULT_LOCAL_UI_LANGUAGE,
    normalizeLocalUiLanguage,
    type LocalUiLanguage
} from './ui-i18n';

export { DEFAULT_UI_HOST };

export type {
    UiActionDefinition,
    UiActionRunner,
    UiActionRunnerResult
};

export const DEFAULT_UI_PORT_START = 17340;
export const DEFAULT_UI_PORT_END = 17359;
export const DEFAULT_UI_IDLE_MINUTES = 15;
export const DEFAULT_UI_IDLE_WARNING_SECONDS = 60;
const DYNAMIC_PORT_RETRY_LIMIT = 25;

export interface StartLocalUiServerOptions {
    repoRoot: string;
    host?: string;
    port?: number | null;
    portStart?: number;
    portEnd?: number;
    actionsEnabled?: boolean;
    idleShutdownEnabled?: boolean;
    idleMinutes?: number | null;
    idleWarningSeconds?: number | null;
    language?: LocalUiLanguage | null;
    actionRunner?: UiActionRunner;
    updateAvailabilityService?: UpdateAvailabilityService;
}

export interface LocalUiServer {
    server: http.Server;
    host: string;
    port: number;
    url: string;
    actionsEnabled: boolean;
    idleShutdownEnabled: boolean;
    idleMinutes: number;
    idleWarningSeconds: number;
    language: LocalUiLanguage;
    close: () => Promise<void>;
}

export function createLocalUiServer(repoRoot: string, runtimeOptions?: Partial<LocalUiServerRuntimeOptions> & {
    idleShutdownEnabled?: boolean;
    idleMinutes?: number | null;
    idleWarningSeconds?: number | null;
    language?: LocalUiLanguage | null;
    updateAvailabilityService?: UpdateAvailabilityService;
}): http.Server {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const options: LocalUiServerRuntimeOptions = {
        actionsEnabled: runtimeOptions?.actionsEnabled === true,
        actionRunner: runtimeOptions?.actionRunner || runUiActionCommand,
        actionToken: crypto.randomBytes(32).toString('hex'),
        trustedOriginHost: DEFAULT_UI_HOST
    };
    const language = normalizeLocalUiLanguage(runtimeOptions?.language || DEFAULT_LOCAL_UI_LANGUAGE);
    const updates = runtimeOptions?.updateAvailabilityService || createUpdateAvailabilityService(resolvedRepoRoot);
    let startupUpdateCheck: Promise<unknown> = Promise.resolve();
    let server: http.Server;
    const session = buildLocalUiSessionController({
        idleShutdownEnabled: runtimeOptions?.idleShutdownEnabled !== false,
        idleMinutes: runtimeOptions?.idleMinutes ?? DEFAULT_UI_IDLE_MINUTES,
        idleWarningSeconds: runtimeOptions?.idleWarningSeconds ?? DEFAULT_UI_IDLE_WARNING_SECONDS,
        closeServer: () => {
            void closeServer(server);
        }
    });
    server = http.createServer(createLocalUiRequestHandler({
        repoRoot: resolvedRepoRoot,
        options,
        language,
        session,
        updates,
        waitForStartupUpdateCheck: () => startupUpdateCheck
    }));
    server.once('close', () => session.dispose());
    server.once('listening', () => { startupUpdateCheck = updates.check().catch(() => undefined); });
    return server;
}

function listenOnPort(server: http.Server, host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = (): void => {
            server.off('error', onError);
            const address = server.address();
            resolve(typeof address === 'object' && address ? address.port : port);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
    });
}

function closeServer(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => {
        let forceCloseHandle: NodeJS.Immediate | null = null;
        const clearForceClose = (): void => {
            if (forceCloseHandle) {
                clearImmediate(forceCloseHandle);
                forceCloseHandle = null;
            }
        };
        const forceCloseConnections = (): void => {
            if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
            }
        };
        server.close((error) => {
            clearForceClose();
            if (error) {
                if ((error as NodeJS.ErrnoException).code === 'ERR_SERVER_NOT_RUNNING') {
                    resolve();
                    return;
                }
                reject(error);
                return;
            }
            resolve();
        });
        if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
        }
        forceCloseHandle = setImmediate(forceCloseConnections);
    });
}

function validatePort(port: number, label: string): void {
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`${label} must be an integer from 0 to 65535.`);
    }
}

function isUnavailableLocalUiPortError(error: Error): boolean {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EADDRINUSE' || code === 'EACCES' || code === 'EPERM';
}

export async function startLocalUiServer(options: StartLocalUiServerOptions): Promise<LocalUiServer> {
    const host = options.host || DEFAULT_UI_HOST;
    if (host !== DEFAULT_UI_HOST) {
        throw new Error('garda ui only supports binding to 127.0.0.1.');
    }
    const portStart = options.portStart ?? DEFAULT_UI_PORT_START;
    const portEnd = options.portEnd ?? DEFAULT_UI_PORT_END;
    validatePort(portStart, 'portStart');
    validatePort(portEnd, 'portEnd');
    if (portEnd < portStart) {
        throw new Error('portEnd must be greater than or equal to portStart.');
    }
    const requestedPort = options.port;
    const explicitPort = requestedPort !== null && requestedPort !== undefined;
    const requestedDynamicPort = explicitPort && requestedPort === 0;
    const rangeCandidatePorts = Array.from({ length: portEnd - portStart + 1 }, (_, index) => portStart + index);
    const candidatePorts = requestedDynamicPort
        ? [0, ...rangeCandidatePorts.filter((port) => port !== 0)]
        : !explicitPort
        ? rangeCandidatePorts
        : [requestedPort];
    let lastError: Error | null = null;
    for (const port of candidatePorts) {
        validatePort(port, 'port');
        const candidateIsExplicitPort = explicitPort && (!requestedDynamicPort || port === 0);
        if (port !== 0 && isBrowserUnsafePort(port)) {
            lastError = new Error(`Port ${port} is not browser-safe for localhost UI fetch/navigation.`);
            if (candidateIsExplicitPort) {
                throw lastError;
            }
            continue;
        }
        const dynamicRetryCount = port === 0 ? DYNAMIC_PORT_RETRY_LIMIT : 1;
        for (let retryIndex = 0; retryIndex < dynamicRetryCount; retryIndex += 1) {
            const server = createLocalUiServer(options.repoRoot, {
                actionsEnabled: options.actionsEnabled === true,
                actionRunner: options.actionRunner,
                idleShutdownEnabled: options.idleShutdownEnabled !== false,
                idleMinutes: options.idleMinutes ?? DEFAULT_UI_IDLE_MINUTES,
                idleWarningSeconds: options.idleWarningSeconds ?? DEFAULT_UI_IDLE_WARNING_SECONDS,
                language: normalizeLocalUiLanguage(options.language || DEFAULT_LOCAL_UI_LANGUAGE),
                updateAvailabilityService: options.updateAvailabilityService
            });
            try {
                const actualPort = await listenOnPort(server, host, port);
                if (isBrowserUnsafePort(actualPort)) {
                    lastError = new Error(`Port ${actualPort} is not browser-safe for localhost UI fetch/navigation.`);
                    await closeServer(server).catch(() => undefined);
                    continue;
                }
                return {
                    server,
                    host,
                    port: actualPort,
                    url: `http://${host}:${actualPort}/`,
                    actionsEnabled: options.actionsEnabled === true,
                    idleShutdownEnabled: options.idleShutdownEnabled !== false,
                    idleMinutes: options.idleMinutes ?? DEFAULT_UI_IDLE_MINUTES,
                    idleWarningSeconds: options.idleWarningSeconds ?? DEFAULT_UI_IDLE_WARNING_SECONDS,
                    language: normalizeLocalUiLanguage(options.language || DEFAULT_LOCAL_UI_LANGUAGE),
                    close: () => closeServer(server)
                };
            } catch (error: unknown) {
                lastError = error instanceof Error ? error : new Error(String(error));
                await closeServer(server).catch(() => undefined);
                if (candidateIsExplicitPort || !isUnavailableLocalUiPortError(lastError)) {
                    throw lastError;
                }
            }
        }
    }
    throw new Error(`No available localhost UI port in range ${portStart}-${portEnd}.${lastError ? ` Last error: ${lastError.message}` : ''}`);
}

export function formatLocalUiServerOutput(server: LocalUiServer): string {
    return [
        'GARDA_UI',
        `Url: ${server.url}`,
        `Host: ${server.host}`,
        `Port: ${server.port}`,
        `Mode: ${server.actionsEnabled ? 'controlled-actions' : 'read-only'}`,
        ...(server.actionsEnabled ? [] : ['Actions: off. To change settings or run actions from the browser, restart with: garda ui --actions']),
        `Language: ${server.language}`,
        `IdleShutdown: ${server.idleShutdownEnabled ? `enabled; idle=${server.idleMinutes}m; warning=${server.idleWarningSeconds}s` : 'disabled'}`,
        'Stop: Ctrl+C'
    ].join('\n');
}
