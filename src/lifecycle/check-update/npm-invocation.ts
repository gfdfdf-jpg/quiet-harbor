import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import {
    DEFAULT_NPM_TIMEOUT_MS,
    spawnStreamed,
    spawnSyncWithTimeout,
    type SpawnStreamedOptions,
    type SpawnSyncWithTimeoutOptions
} from '../../core/subprocess';

interface NpmInvocation {
    command: string;
    prefixArgs: string[];
}

let resolvedNpmInvocation: NpmInvocation | null = null;

export function resolveNpmInvocation(refresh = false): NpmInvocation {
    if (resolvedNpmInvocation && !refresh) {
        return resolvedNpmInvocation;
    }

    const npmExecPath = String(process.env.npm_execpath || '').trim();
    if (npmExecPath && pathExists(npmExecPath)) {
        resolvedNpmInvocation = {
            command: process.execPath,
            prefixArgs: [npmExecPath]
        };
        return resolvedNpmInvocation;
    }

    const bundledCandidates = [
        path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.join(path.dirname(process.execPath), '..', 'node_modules', 'npm', 'bin', 'npm-cli.js')
    ];

    for (const candidate of bundledCandidates) {
        const resolvedCandidate = path.resolve(candidate);
        if (pathExists(resolvedCandidate)) {
            resolvedNpmInvocation = {
                command: process.execPath,
                prefixArgs: [resolvedCandidate]
            };
            return resolvedNpmInvocation;
        }
    }

    resolvedNpmInvocation = {
        command: 'npm',
        prefixArgs: []
    };
    return resolvedNpmInvocation;
}

export function runNpmSync(args: string[], options: SpawnSyncWithTimeoutOptions = {}) {
    const {
        encoding = 'utf8',
        stdio = 'pipe'
    } = options;

    const invocation = resolveNpmInvocation();

    return spawnSyncWithTimeout(invocation.command, [...invocation.prefixArgs, ...args], {
        ...options,
        encoding,
        stdio,
        windowsHide: true,
        timeoutMs: DEFAULT_NPM_TIMEOUT_MS
    });
}

export async function runNpmStreamed(args: string[], options: SpawnStreamedOptions = {}) {
    const invocation = resolveNpmInvocation();
    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_NPM_TIMEOUT_MS;

    return spawnStreamed(invocation.command, [...invocation.prefixArgs, ...args], {
        cwd: options.cwd,
        timeoutMs,
        signal: options.signal ?? undefined,
        onStdout: options.onStdout ?? undefined,
        onStderr: options.onStderr ?? undefined
    });
}
