import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { normalizeGitPath, resolveRepoPath } from './split-required-wip-contracts';
import { sameFileIdentity } from './split-required-wip-file-snapshot-identity';

export const NO_FOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;

interface RepoParentDirectoryIdentity {
    path: string;
    realPath: string;
    stat: fs.Stats;
}

export interface RepoParentSnapshot {
    repoRoot: string;
    targetPath: string;
    directories: RepoParentDirectoryIdentity[];
}

function samePath(left: string, right: string): boolean {
    const normalize = (value: string): string => {
        const resolved = path.resolve(value);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return normalize(left) === normalize(right);
}

function pathIsInside(candidate: string, parent: string): boolean {
    const relative = path.relative(parent, candidate);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function captureRepoParentSnapshot(
    repoRoot: string,
    relativePath: string,
    createMissing: boolean
): RepoParentSnapshot {
    const canonicalRoot = fs.realpathSync.native(path.resolve(repoRoot));
    const normalizedPath = normalizeGitPath(relativePath);
    const targetPath = resolveRepoPath(canonicalRoot, normalizedPath);
    const parentRelativePath = path.dirname(normalizedPath);
    const segments = parentRelativePath === '.'
        ? []
        : parentRelativePath.split('/').filter(Boolean);
    const directories: RepoParentDirectoryIdentity[] = [];
    let currentPath = canonicalRoot;
    for (const segment of ['', ...segments]) {
        if (segment) {
            currentPath = path.join(currentPath, segment);
            if (createMissing) {
                try {
                    fs.mkdirSync(currentPath);
                } catch (error: unknown) {
                    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
                        throw error;
                    }
                }
            }
        }
        const stat = lstatFileIdentitySync(currentPath);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new Error(`restore parent must remain a real directory: ${relativePath}`);
        }
        const realPath = fs.realpathSync.native(currentPath);
        if (!pathIsInside(realPath, canonicalRoot)) {
            throw new Error(`restore parent escaped the repository: ${relativePath}`);
        }
        directories.push({ path: currentPath, realPath, stat });
    }
    return { repoRoot: canonicalRoot, targetPath, directories };
}

export function assertRepoParentSnapshot(snapshot: RepoParentSnapshot, relativePath: string): void {
    for (const directory of snapshot.directories) {
        let current: fs.Stats;
        try {
            current = lstatFileIdentitySync(directory.path);
        } catch (error: unknown) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
            throw new Error(`restore parent identity changed during access: ${relativePath}`, { cause: error });
        }
        if (current.isSymbolicLink()
            || !current.isDirectory()
            || !sameFileIdentity(directory.stat, current)
            || !samePath(directory.realPath, fs.realpathSync.native(directory.path))
            || !pathIsInside(directory.realPath, snapshot.repoRoot)) {
            throw new Error(`restore parent identity changed during access: ${relativePath}`);
        }
    }
}

export function assertRepoTargetBound(
    snapshot: RepoParentSnapshot,
    relativePath: string,
    descriptorIdentity: fs.Stats
): void {
    assertRepoParentSnapshot(snapshot, relativePath);
    const current = lstatFileIdentitySync(snapshot.targetPath);
    if (current.isSymbolicLink()
        || !current.isFile()
        || !sameFileIdentity(current, descriptorIdentity)
        || !pathIsInside(fs.realpathSync.native(snapshot.targetPath), snapshot.repoRoot)) {
        throw new Error(`restore target identity changed during access: ${relativePath}`);
    }
}

export interface RepoParentDescriptorTarget {
    descriptor: number;
    targetPath: string;
}

export function removeEmptyDirectoryIfPresent(directoryPath: string): void {
    try {
        fs.rmdirSync(directoryPath);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
            throw error;
        }
    }
}

export function openRepoParentDescriptorTarget(
    snapshot: RepoParentSnapshot,
    relativePath: string
): RepoParentDescriptorTarget {
    const parent = snapshot.directories[snapshot.directories.length - 1];
    if (!parent) {
        throw new Error(`restore parent snapshot is empty: ${relativePath}`);
    }
    const directoryFlag = typeof fs.constants.O_DIRECTORY === 'number' ? fs.constants.O_DIRECTORY : 0;
    const descriptor = fs.openSync(parent.path, fs.constants.O_RDONLY | directoryFlag | NO_FOLLOW_FLAG);
    try {
        const openedParent = fs.fstatSync(descriptor);
        if (!openedParent.isDirectory() || !sameFileIdentity(parent.stat, openedParent)) {
            throw new Error(`restore parent identity changed while opening for removal: ${relativePath}`);
        }
        if (process.platform === 'win32') {
            return { descriptor, targetPath: snapshot.targetPath };
        }
        for (const descriptorRoot of ['/proc/self/fd', '/dev/fd']) {
            const descriptorParentPath = path.join(descriptorRoot, String(descriptor));
            try {
                const descriptorParent = fs.statSync(descriptorParentPath);
                if (descriptorParent.isDirectory() && sameFileIdentity(openedParent, descriptorParent)) {
                    return {
                        descriptor,
                        targetPath: path.join(descriptorParentPath, path.basename(snapshot.targetPath))
                    };
                }
            } catch (error: unknown) {
                if ((error as NodeJS.ErrnoException).code !== 'ENOENT'
                    && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') {
                    throw error;
                }
            }
        }
        throw new Error(`descriptor-relative restore removal is unavailable: ${relativePath}`);
    } catch (error: unknown) {
        fs.closeSync(descriptor);
        throw error;
    }
}

export function fsyncRepoParentDescriptor(descriptor: number): void {
    try {
        fs.fsyncSync(descriptor);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || (code !== 'EINVAL' && code !== 'EPERM')) {
            throw error;
        }
        // Windows does not consistently permit FlushFileBuffers on directory handles.
    }
}
