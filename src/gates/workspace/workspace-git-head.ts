import { observedInvocationValue, readInvocationFileContent, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { createInvocationReadMemoKey, isInvocationReadObservationActive, memoizeInvocationRead, registerInvocationDependency } from '../../core/invocation-read-observation';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { formatGitFingerprintProbeFailure } from './workspace-git-probe';

const INVOCATION_HEAD = createInvocationReadMemoKey<string | null | undefined>('workspace-head');

/** Deliberately only recognize the ordinary v0 files backend, not the entire Git config grammar.
 * Includes, extensions, continuations and unfamiliar syntax must be interpreted by Git itself. */
function hasOrdinaryFilesRefConfig(config: string | null): boolean {
    if (!config) return false;
    let section = '', formatSeen = false;
    for (const raw of config.split(/\r?\n/u)) {
        const line = raw.trim();
        if (!line || /^[#;]/u.test(line)) continue;
        const header = /^\[([a-zA-Z0-9.-]+)(?: "[^"\\]*")?\]$/u.exec(line);
        if (header) {
            section = header[1].toLowerCase();
            if (['include', 'includeif', 'extensions'].includes(section)) return false;
            continue;
        }
        const entry = /^([a-zA-Z][a-zA-Z0-9-]*)\s*=\s*([^\\]*)$/u.exec(line);
        if (!section || !entry || !/^(?:[^"\\#;]*|"[^"\\]*")(?:\s*[#;].*)?$/u.test(entry[2])) return false;
        if (section === 'core' && entry[1].toLowerCase() === 'repositoryformatversion') {
            if (formatSeen || entry[2].trim() !== '0') return false;
            formatSeen = true;
        }
    }
    return formatSeen;
}

function isOrdinaryRefName(ref: string): boolean {
    return /^refs\/[A-Za-z0-9_./-]+$/u.test(ref)
        && !ref.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock'))
        && !ref.includes('..') && !ref.endsWith('.');
}

/** Only an ordinary sorted packed-refs file with exactly one entry for the ref is trusted. */
function findOrdinaryPackedRef(packed: string | null, ref: string): string | null {
    const matches: string[] = [];
    let previous = '', canPeel = false;
    for (const line of packed?.replace(/\r?\n$/u, '').split(/\r?\n/u) ?? []) {
        if (line.startsWith('#')) continue;
        if (canPeel && /^\^[a-f0-9]{40}$/u.test(line)) { canPeel = false; continue; }
        const entry = /^([a-f0-9]{40}) (refs\/[^\s]+)$/u.exec(line);
        if (!entry || !isOrdinaryRefName(entry[2]) || entry[2] <= previous) return null;
        previous = entry[2]; canPeel = true;
        if (entry[2] === ref) matches.push(entry[1]);
    }
    return matches.length === 1 ? matches[0] : null;
}

/** Reuse native file observations for the files ref backend; unknown backends retain live Git. */
function readInvocationHead(repoRoot: string): string | null | undefined {
    if (!isInvocationReadObservationActive()) return undefined;
    // These can redirect discovery, configuration or ref resolution. Do not approximate Git's rules.
    const hasRedirect = () => Object.keys(process.env).some(key => /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|NAMESPACE|CONFIG.*|OBJECT_DIRECTORY|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM)$/iu.test(key));
    if (hasRedirect()) return undefined;
    return memoizeInvocationRead(INVOCATION_HEAD, path.resolve(repoRoot), () => {
        registerInvocationDependency({}, () => {
            if (hasRedirect()) throw new Error('Invocation Git discovery environment changed.');
        });
        const text = (file: string): string | null => {
            readInvocationPathObservation(file);
            try { return readInvocationFileContent(file, 16 * 1024 * 1024)?.copyBytes().toString('utf8') ?? null; }
            catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
                throw error;
            }
        };
        const singleLine = (file: string): string | null => text(file)?.replace(/\r?\n$/u, '') ?? null;
        try {
            const dotGit = path.join(path.resolve(repoRoot), '.git');
            const gitStat = observedInvocationValue(readInvocationPathObservation(dotGit)!.stat);
            const pointer = gitStat.isFile() ? /^gitdir: ([^\r\n]+)$/u.exec(singleLine(dotGit) ?? '')?.[1] : null;
            const gitDir = gitStat.isDirectory() ? dotGit : pointer ? path.resolve(repoRoot, pointer) : null;
            if (!gitDir) return undefined;
            const common = singleLine(path.join(gitDir, 'commondir'));
            if (common !== null && (!common || /[\r\n]/u.test(common))) return undefined;
            const commonDir = common ? path.resolve(gitDir, common) : gitDir;
            if (!hasOrdinaryFilesRefConfig(text(path.join(commonDir, 'config')))) return undefined;
            for (const name of ['objects', 'refs']) {
                if (!observedInvocationValue(readInvocationPathObservation(path.join(commonDir, name))!.stat).isDirectory()) return undefined;
            }
            for (const dir of new Set([gitDir, commonDir])) {
                const table = readInvocationPathObservation(path.join(dir, 'reftable'))!;
                if ('value' in table.stat || !('code' in (table.stat.error as NodeJS.ErrnoException))
                    || (table.stat.error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
            }
            let value = singleLine(path.join(gitDir, 'HEAD'));
            for (let depth = 0; depth < 2 && value; depth++) {
                if (/^[a-f0-9]{40}$/u.test(value)) return value;
                if (depth !== 0) return undefined; // Let Git resolve symbolic-ref chains and their depth rules.
                const ref = /^ref: (refs\/[A-Za-z0-9_./-]+)$/u.exec(value)?.[1];
                if (!ref || !isOrdinaryRefName(ref)) return undefined;
                const refDir = /^refs\/(?:bisect|worktree|rewritten)\//u.test(ref) ? gitDir : commonDir;
                value = singleLine(path.join(refDir, ref));
                if (value === null) {
                    value = findOrdinaryPackedRef(text(path.join(commonDir, 'packed-refs')), ref);
                    if (value === null) return undefined;
                }
            }
            return undefined;
        } catch { return undefined; }
    }).value;
}

/** Read HEAD SHA cheaply: from the observed ref files when the repository is ordinary, otherwise via git rev-parse. */
export function readHeadSha(repoRoot: string): string | null {
    const observed = readInvocationHead(repoRoot);
    if (observed !== undefined) return observed;
    const args = ['-C', String(repoRoot), 'rev-parse', 'HEAD'];
    const result = spawnSyncWithTimeout('git', args, {
        encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeoutMs: DEFAULT_GIT_TIMEOUT_MS
    });
    if (result.status !== 0 || result.timedOut || result.error || result.signal
        || typeof result.stdout !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\r?\n?$/u.test(result.stdout)) {
        throw new Error(formatGitFingerprintProbeFailure(repoRoot, args, result));
    }
    return result.stdout.trim();
}

/**
 * Stat the git index file (.git/index) to detect staged-state changes.
 * Returns mtime (ms floor) and byte size.  Falls back to zeros on error.
 */
export function statGitIndex(repoRoot: string): { mtime_ms: number; size: number } {
    try {
        const gitDir = path.join(path.resolve(repoRoot), '.git');
        // Handle gitdir files (submodules, worktrees)
        let indexPath: string;
        const gitDirStat = fs.statSync(gitDir);
        if (gitDirStat.isFile()) {
            const content = fs.readFileSync(gitDir, 'utf8').trim();
            const match = content.match(/^gitdir:\s*(.+)$/);
            if (match) {
                indexPath = path.resolve(path.dirname(gitDir), match[1], 'index');
            } else {
                return { mtime_ms: 0, size: 0 };
            }
        } else {
            indexPath = path.join(gitDir, 'index');
        }
        const stat = fs.statSync(indexPath);
        return { mtime_ms: Math.floor(stat.mtimeMs), size: stat.size };
    } catch {
        return { mtime_ms: 0, size: 0 };
    }
}
