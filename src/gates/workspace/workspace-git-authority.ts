import { parseStageIndexAuthority } from '../../core/staged-index-fingerprints';
import { normalizeGitChangeClassificationEvidence } from '../../core/git-change-classification-evidence';
import { createGitPathSelector, GIT_PATH_LISTING_MAX_BUFFER_BYTES } from '../../core/git-helpers';
import { parseNameStatusZ } from '../../core/git-path-output';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_GIT_TIMEOUT_MS, spawnSyncWithTimeout } from '../../core/subprocess';
import { normalizeWorkspaceRelativePath, normalizeWorkspaceRelativePaths } from './workspace-relative-paths';

function gitAuthority<T>(repoRoot: string, query: string, args: string[], parse: (output: string) => T,
    maxBuffer = 1024 * 1024): T {
    const quote = (value: string) => /^[a-zA-Z0-9_./=-]+$/u.test(value) ? value : "'" + value.replace(/'/gu, process.platform === 'win32' ? "''" : "'\"'\"'") + "'";
    const command = ['git', '-C', quote(repoRoot), ...args.map(quote)].join(' ');
    try {
        const result = spawnSyncWithTimeout('git', ['-C', repoRoot, ...args], {
            encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
            timeoutMs: DEFAULT_GIT_TIMEOUT_MS, maxBuffer
        });
        if (result.status !== 0 || result.timedOut || result.error || result.signal || typeof result.stdout !== 'string') {
            throw new Error([result.error?.message, result.stderr, `exit=${result.status}`, result.signal,
                result.timedOut ? 'timeout' : ''].filter(Boolean).join(' '));
        }
        return parse(result.stdout);
    } catch (cause) {
        throw new Error(`Git ${query} authority query failed: ${cause instanceof Error ? cause.message : String(cause)}. ` +
            `Diagnose with: ${command}\nAfter repairing Git authority, retry the original gate.`, { cause });
    }
}

function authorityRecords(output: string): string[] {
    if (!output) return [];
    if (!output.endsWith('\0')) throw new Error('Unterminated authority record.');
    const records = output.slice(0, -1).split('\0');
    if (records.some(record => !record)) throw new Error('Empty authority record.');
    return records;
}

function authorityPath(repoRoot: string, value: string): string {
    if (normalizeWorkspaceRelativePath(repoRoot, value) !== value) throw new Error('Invalid or escaping authority path.');
    return value;
}

/** Whole listings are filtered to the scope; a record outside it must still be a contained relative path. */
function inListedScope(inScope: (file: string) => boolean, value: string): boolean {
    if (inScope(value)) return true;
    if (value.startsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..'))
        throw new Error('Invalid or escaping authority path.');
    return false;
}

function exactAuthorityPaths(repoRoot: string, records: string[], wanted: ReadonlySet<string>): string[] {
    const seen = new Set<string>();
    for (const record of records) {
        const file = authorityPath(repoRoot, record);
        if (!wanted.has(file) || seen.has(file)) throw new Error('Foreign or duplicate authority path.');
        seen.add(file);
    }
    return [...seen];
}

function pathIdentity(file: string): string {
    try {
        const stat = fs.lstatSync(file, { bigint: true });
        return [stat.dev, stat.ino, stat.birthtimeNs, stat.mode].join(':');
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
        throw error;
    }
}

export function getGitTrackedPaths(repoRoot: string, relativePaths: string[], stageZeroPaths: ReadonlyMap<string, string>): Set<string> {
    const normalizedPaths = normalizeWorkspaceRelativePaths(repoRoot, relativePaths);
    if (!normalizedPaths.length) return new Set();
    const identities = new Map(normalizedPaths.map(file => [file, pathIdentity(path.join(repoRoot, file))]));
    const directoryPaths = new Set(normalizedPaths.filter(file => {
        if (identities.get(file) === 'missing') return [...stageZeroPaths.keys()].some(entry => entry.startsWith(file + '/'));
        const stat = fs.lstatSync(path.join(repoRoot, file));
        return stat.isDirectory() && !stat.isSymbolicLink();
    }));
    // The whole index listing is filtered here, so a long path list never reaches the command line.
    const inScope = createGitPathSelector(normalizedPaths);
    return gitAuthority(repoRoot, 'tracked', ['ls-files', '-z'], output => {
        const seen = new Set<string>();
        for (const raw of authorityRecords(output)) {
            if (!inListedScope(inScope, raw)) continue;
            const file = authorityPath(repoRoot, raw);
            if (seen.has(file) || !normalizedPaths.some(selected => file === selected || (
                directoryPaths.has(selected) && file.startsWith(selected + '/') && stageZeroPaths.has(file)
            ))) throw new Error('Foreign, unmerged or duplicate tracked authority path.');
            seen.add(file);
        }
        for (const selected of normalizedPaths) {
            if (pathIdentity(path.join(repoRoot, selected)) !== identities.get(selected))
                throw new Error('Directory identity changed during authority query.');
        }
        return seen;
    }, GIT_PATH_LISTING_MAX_BUFFER_BYTES);
}

/** Preflight authorizes rename destinations. Only the current index can supply their sources. */
export function getTrackedWipScope(repoRoot: string, allowed: ReadonlySet<string>, classification: unknown): Set<string> {
    const targets = normalizeGitChangeClassificationEvidence(classification)?.file_classifications
        .filter(change => change.change_kind === 'renamed' && allowed.has(change.path))
        .map(change => change.path) ?? [];
    // Suspending both names of a case-only rename can remove the same file on Windows.
    const foldedTargets = new Set(targets.map(target => target.toLowerCase()));
    const sources = getStagedRenameSourcePaths(repoRoot, targets).filter(source => !foldedTargets.has(source.toLowerCase()));
    return new Set([...allowed, ...sources]);
}

export function getStagedRenameSourcePaths(repoRoot: string, currentScopeChangedFiles: string[]): string[] {
    const wanted = new Set(normalizeWorkspaceRelativePaths(repoRoot, currentScopeChangedFiles));
    if (!wanted.size) return [];
    return gitAuthority(repoRoot, 'rename', ['diff', '--cached', '--name-status', '-z', '--find-renames', '--diff-filter=R'], output => {
        const records = authorityRecords(output), seen = new Set<string>(), sources: string[] = [];
        if (records.length % 3) throw new Error('Incomplete rename authority.');
        for (let i = 0; i < records.length; i += 3) {
            if (!/^R[0-9]{3}$/u.test(records[i])) throw new Error('Invalid rename status.');
            const source = authorityPath(repoRoot, records[i + 1]), target = authorityPath(repoRoot, records[i + 2]);
            if (seen.has(source) || seen.has(target)) throw new Error('Duplicate rename authority.');
            seen.add(source); seen.add(target);
            if (wanted.has(target)) sources.push(source);
        }
        return sources.sort();
    });
}

function getStagedChangedFiles(repoRoot: string, relativePaths: string[]): string[] {
    const wanted = new Set(normalizeWorkspaceRelativePaths(repoRoot, relativePaths));
    if (!wanted.size) return [];
    // The whole staged diff is filtered here, so a long path list never reaches the command line. A pathspec naming one
    // side of a rename made Git report that side alone, as an added target or a deleted source; the kept name matches.
    const inScope = createGitPathSelector(wanted);
    return gitAuthority(repoRoot, 'changed', ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACDMRTUXB'], output => {
        authorityRecords(output);
        return exactAuthorityPaths(repoRoot, parseNameStatusZ(output).flatMap(entry => {
            const source = entry.previousPath !== null && inListedScope(inScope, entry.previousPath);
            return inListedScope(inScope, entry.path) ? [entry.path] : source && entry.status.startsWith('R') ? [entry.previousPath!] : [];
        }), wanted);
    }, GIT_PATH_LISTING_MAX_BUFFER_BYTES);
}

export interface StagedIndexEntry {
    path: string;
    status: 'present' | 'deleted';
    mode: string;
    objectId: string;
}

function getStagedDeletedFiles(repoRoot: string, relativePaths: string[]): string[] {
    const wanted = new Set(normalizeWorkspaceRelativePaths(repoRoot, relativePaths));
    if (!wanted.size) return [];
    // The whole staged diff is filtered here; a rename whose target lies outside the scope was, to a pathspec query,
    // a deletion of its source.
    const inScope = createGitPathSelector(wanted);
    return gitAuthority(repoRoot, 'deleted', ['diff', '--cached', '--name-status', '-z', '--diff-filter=DR'], output => {
        const records = authorityRecords(output), paths: string[] = [];
        for (let i = 0; i < records.length;) {
            const status = records[i++], renamed = /^R[0-9]{3}$/u.test(status);
            if (status !== 'D' && !renamed) throw new Error('Invalid deleted authority status.');
            const source = records[i++], target = renamed ? records[i++] : '';
            if (source === undefined || target === undefined) throw new Error('Incomplete deleted authority.');
            const targetInScope = renamed && inListedScope(inScope, target);
            if (inListedScope(inScope, source) && !targetInScope) paths.push(source);
        }
        return exactAuthorityPaths(repoRoot, paths, wanted);
    }, GIT_PATH_LISTING_MAX_BUFFER_BYTES);
}

function getHeadTreeEntry(repoRoot: string, relativePath: string): StagedIndexEntry | null {
    return gitAuthority(repoRoot, 'HEAD tree', ['ls-tree', '-z', 'HEAD', '--', `:(literal)${relativePath}`], output => {
        const records = authorityRecords(output);
        if (!records.length) return null;
        const match = records.length === 1 && /^([0-7]{6}) (?:blob|commit) ([a-f0-9]{40}|[a-f0-9]{64})\t(.+)$/su.exec(records[0]);
        if (!match || authorityPath(repoRoot, match[3]) !== relativePath) throw new Error('Invalid HEAD tree authority entry.');
        return { path: relativePath, status: 'deleted', mode: match[1], objectId: match[2] };
    });
}

export function getStagedIndexEntries(repoRoot: string, relativePaths: string[]): Map<string, StagedIndexEntry> {
    const normalizedPaths = normalizeWorkspaceRelativePaths(repoRoot, relativePaths), wanted = new Set(normalizedPaths);
    const changed = new Set(getStagedChangedFiles(repoRoot, normalizedPaths));
    const deleted = getStagedDeletedFiles(repoRoot, normalizedPaths);
    const entries = new Map<string, StagedIndexEntry>();
    if (!normalizedPaths.length || !changed.size) return entries;
    const inScope = createGitPathSelector(normalizedPaths);
    gitAuthority(repoRoot, 'index', ['ls-files', '-s', '-z'], output => {
        const seen = new Set<string>();
        for (const entry of parseStageIndexAuthority(output)) {
            if (!inScope(entry.path)) continue;
            const file = authorityPath(repoRoot, entry.path);
            if (entry.stage !== '0' || seen.has(file) || !wanted.has(file)) throw new Error('Unmerged, foreign or duplicate index authority.');
            seen.add(file);
            if (changed.has(file)) entries.set(file, { path: file, status: 'present', mode: entry.mode, objectId: entry.objectId });
        }
    }, GIT_PATH_LISTING_MAX_BUFFER_BYTES);
    for (const file of deleted) {
        if (entries.has(file)) throw new Error('Git index authority query failed: deleted entry also present.');
        const entry = getHeadTreeEntry(repoRoot, file);
        if (!entry) throw new Error('Git HEAD tree authority query failed: missing deleted entry.');
        entries.set(file, entry);
    }
    if ([...changed].some(file => !entries.has(file))) throw new Error('Git index authority query failed: missing changed entry.');
    return entries;
}

export function readStagedBlobText(repoRoot: string, objectId: string): string {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(objectId)) throw new Error('Git blob authority query failed: invalid object ID.');
    return gitAuthority(repoRoot, 'blob', ['cat-file', '-p', objectId], output => output);
}
