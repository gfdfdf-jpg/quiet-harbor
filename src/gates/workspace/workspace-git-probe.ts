import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { normalizePath } from '../shared/helpers';

export function formatGitFingerprintProbeFailure(repoRoot: string, args: string[], result: ReturnType<typeof spawnSyncWithTimeout>): string {
    const displayArgs = args[0] === '-C' ? args.slice(2) : args;
    const reason = result.timedOut
        ? `timed out after ${DEFAULT_GIT_TIMEOUT_MS}ms`
        : result.error
            ? String(result.error)
            : String(result.stderr || result.stdout || `exit status ${result.status}`).trim();
    const quote = (value: string) => "'" + value.replace(/'/gu, process.platform === 'win32' ? "''" : "'\"'\"'") + "'";
    return `Unable to compute workspace snapshot cache fingerprint: git ${displayArgs.join(' ')} failed in '${normalizePath(repoRoot)}' (${reason}). `
        + `Diagnose with: git -C ${quote(repoRoot)} ${displayArgs.map(quote).join(' ')}\nAfter repairing Git authority, retry the original gate.`;
}

/** Run one of the probes whose whole output takes part in the fingerprint. */
export function readGitFingerprintProbe(repoRoot: string, args: string[]): string {
    const result = spawnSyncWithTimeout('git', args, {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024
    });
    if (result.status !== 0 || result.timedOut || result.error || result.signal || typeof result.stdout !== 'string') {
        throw new Error(formatGitFingerprintProbeFailure(repoRoot, args, result));
    }
    return result.stdout;
}
