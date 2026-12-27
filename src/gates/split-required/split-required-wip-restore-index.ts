import * as childProcess from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    readGitTreeEntriesForPaths,
    runGit
} from '../../core/git-helpers';
import type { GitTreeEntry } from '../../core/git-helpers';
import { normalizeGitPath } from './split-required-wip-contracts';

export const GIT_RESTORE_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const GIT_RESTORE_COMMAND_TIMEOUT_MS = 2 * 60 * 1_000;

export function runGitStatus(
    repoRoot: string,
    args: string[],
    environment: NodeJS.ProcessEnv = process.env,
    input?: string | Buffer
): {
    status: number;
    stdout: string;
    stderr: string;
} {
    const result = childProcess.spawnSync('git', ['-C', repoRoot, ...args], {
        encoding: 'utf8',
        env: environment,
        input,
        maxBuffer: GIT_RESTORE_MAX_BUFFER_BYTES,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        timeout: GIT_RESTORE_COMMAND_TIMEOUT_MS
    });
    return {
        status: result.status ?? -1,
        stdout: String(result.stdout || ''),
        stderr: String(result.stderr || '')
    };
}

export function gitEnvironment(indexPath: string, worktreePath?: string): NodeJS.ProcessEnv {
    return {
        ...process.env,
        GIT_INDEX_FILE: indexPath,
        ...(worktreePath ? { GIT_WORK_TREE: worktreePath } : {})
    };
}

export function gitFailureMessage(
    args: string[],
    result: { stdout: string; stderr: string }
): string {
    return `git ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim() || 'unknown git error'}`;
}

export function currentIndexPath(repoRoot: string): string {
    const gitPath = runGit(
        repoRoot,
        ['rev-parse', '--git-path', 'index'],
        { timeoutMs: GIT_RESTORE_COMMAND_TIMEOUT_MS }
    ).trim();
    return path.isAbsolute(gitPath) ? path.resolve(gitPath) : path.resolve(repoRoot, gitPath);
}

function writeIndexTree(repoRoot: string, indexPath: string): string {
    const args = ['write-tree'];
    const result = runGitStatus(repoRoot, args, gitEnvironment(indexPath));
    if (result.status !== 0) {
        throw new Error(gitFailureMessage(args, result));
    }
    const treeObjectId = result.stdout.trim();
    if (!/^[0-9a-f]{40,64}$/iu.test(treeObjectId)) {
        throw new Error('git write-tree returned malformed tree evidence.');
    }
    return treeObjectId;
}

interface UnmergedIndexEntry {
    mode: string;
    objectId: string;
    stage: 1 | 2 | 3;
}

interface IndexSnapshot {
    treeObjectId: string;
    unmergedEntries: Map<string, UnmergedIndexEntry[]>;
}

interface SelectedIndexState {
    entries: Map<string, GitTreeEntry>;
    unmergedPaths: Set<string>;
}

function readUnmergedIndexEntries(repoRoot: string, indexPath: string): Map<string, UnmergedIndexEntry[]> {
    const args = ['ls-files', '--unmerged', '--stage', '-z'];
    const result = runGitStatus(repoRoot, args, gitEnvironment(indexPath));
    if (result.status !== 0) {
        throw new Error(gitFailureMessage(args, result));
    }
    const entries = new Map<string, UnmergedIndexEntry[]>();
    for (const record of result.stdout.split('\0')) {
        if (!record) continue;
        const separatorIndex = record.indexOf('\t');
        const metadata = separatorIndex >= 0 ? record.slice(0, separatorIndex).split(' ') : [];
        const relativePath = separatorIndex >= 0 ? normalizeGitPath(record.slice(separatorIndex + 1)) : '';
        const [mode, objectId, stageText] = metadata;
        if (!/^[0-7]{6}$/u.test(mode || '')
            || !/^[0-9a-f]{40,64}$/iu.test(objectId || '')
            || !/^[123]$/u.test(stageText || '')
            || !relativePath) {
            throw new Error('git ls-files returned malformed unmerged index evidence.');
        }
        const pathEntries = entries.get(relativePath) || [];
        pathEntries.push({
            mode,
            objectId,
            stage: Number(stageText) as 1 | 2 | 3
        });
        entries.set(relativePath, pathEntries);
    }
    for (const pathEntries of entries.values()) {
        pathEntries.sort((left, right) => left.stage - right.stage);
    }
    return entries;
}

function snapshotIndex(repoRoot: string, indexPath: string): IndexSnapshot {
    try {
        return {
            treeObjectId: writeIndexTree(repoRoot, indexPath),
            unmergedEntries: new Map()
        };
    } catch (writeTreeError: unknown) {
        const unmergedEntries = readUnmergedIndexEntries(repoRoot, indexPath);
        if (unmergedEntries.size === 0) {
            throw writeTreeError;
        }
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-index-snapshot-'));
        const snapshotIndexPath = path.join(tempRoot, 'index');
        try {
            fs.copyFileSync(indexPath, snapshotIndexPath);
            const objectIdLength = [...unmergedEntries.values()][0][0].objectId.length;
            const zeroObjectId = '0'.repeat(objectIdLength);
            const removalInput = [...unmergedEntries.keys()]
                .sort()
                .map((relativePath) => `0 ${zeroObjectId}\t${relativePath}\0`)
                .join('');
            const removeArgs = ['update-index', '-z', '--index-info'];
            const removed = runGitStatus(
                repoRoot,
                removeArgs,
                gitEnvironment(snapshotIndexPath),
                Buffer.from(removalInput, 'utf8')
            );
            if (removed.status !== 0) {
                throw new Error(gitFailureMessage(removeArgs, removed));
            }
            return {
                treeObjectId: writeIndexTree(repoRoot, snapshotIndexPath),
                unmergedEntries
            };
        } finally {
            fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        }
    }
}

export function selectedIndexState(
    repoRoot: string,
    indexPath: string,
    selectedPaths: Iterable<string>
): SelectedIndexState {
    const normalizedPaths = [...new Set([...selectedPaths].map(normalizeGitPath).filter(Boolean))];
    const snapshot = snapshotIndex(repoRoot, indexPath);
    return {
        entries: readGitTreeEntriesForPaths(repoRoot, snapshot.treeObjectId, normalizedPaths),
        unmergedPaths: new Set(normalizedPaths.filter((relativePath) => snapshot.unmergedEntries.has(relativePath)))
    };
}

export function selectedIndexEntries(
    repoRoot: string,
    indexPath: string,
    selectedPaths: Iterable<string>
): Map<string, GitTreeEntry> {
    return selectedIndexState(repoRoot, indexPath, selectedPaths).entries;
}

export function unauthorizedIndexChanges(
    repoRoot: string,
    beforeIndexPath: string,
    afterIndexPath: string,
    selectedPaths: Set<string>
): string[] {
    const beforeSnapshot = snapshotIndex(repoRoot, beforeIndexPath);
    const afterSnapshot = snapshotIndex(repoRoot, afterIndexPath);
    const unauthorized = new Set<string>();
    const unmergedPaths = new Set([
        ...beforeSnapshot.unmergedEntries.keys(),
        ...afterSnapshot.unmergedEntries.keys()
    ]);
    for (const relativePath of unmergedPaths) {
        const beforeEntries = beforeSnapshot.unmergedEntries.get(relativePath) || [];
        const afterEntries = afterSnapshot.unmergedEntries.get(relativePath) || [];
        if (!selectedPaths.has(relativePath)
            && JSON.stringify(beforeEntries) !== JSON.stringify(afterEntries)) {
            unauthorized.add(relativePath);
        }
    }
    const args = [
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '--no-renames',
        '-r',
        '-z',
        beforeSnapshot.treeObjectId,
        afterSnapshot.treeObjectId
    ];
    const result = runGitStatus(repoRoot, args);
    if (result.status !== 0) {
        throw new Error(gitFailureMessage(args, result));
    }
    for (const relativePath of result.stdout.split('\0')
        .map(normalizeGitPath)
        .filter(Boolean)
        .filter((entry) => !selectedPaths.has(entry))) {
        unauthorized.add(relativePath);
    }
    return [...unauthorized].sort();
}
