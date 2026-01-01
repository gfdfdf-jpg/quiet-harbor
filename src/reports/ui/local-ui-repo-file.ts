import * as fs from 'node:fs';
import * as path from 'node:path';

export function resolveSafeRepoFile(repoRoot: string, requestedPath: unknown): string {
    if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
        throw new Error('File path is required.');
    }
    const normalized = requestedPath.trim().replace(/\\/g, '/').replace(/^\.\/+/u, '');
    if (path.isAbsolute(normalized) || normalized.split('/').includes('..')) {
        throw new Error('File path must be a relative repository path.');
    }
    const root = path.resolve(repoRoot);
    const resolved = path.resolve(root, normalized);
    const relative = path.relative(root, resolved);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
        throw new Error('File path escapes the repository root.');
    }
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
        throw new Error('File path must not be a symbolic link.');
    }
    const realRoot = fs.realpathSync(root);
    const realResolved = fs.realpathSync(resolved);
    const realRelative = path.relative(realRoot, realResolved);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
        throw new Error('File path escapes the repository root.');
    }
    const stat = fs.statSync(realResolved);
    if (!stat.isFile()) {
        throw new Error('File path does not point to a file.');
    }
    return realResolved;
}
