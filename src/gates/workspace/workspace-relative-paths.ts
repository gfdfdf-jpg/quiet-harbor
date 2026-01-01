import * as path from 'node:path';
import { fileSha256, isPathRealpathInsideRoot, normalizePath, toPlainRecord } from '../shared/helpers';

export function normalizeRelativePaths(values: unknown): string[] {
    if (!Array.isArray(values)) {
        return [];
    }
    return [...new Set(
        values
            .map((value) => normalizePath(value))
            .filter(Boolean)
    )].sort();
}

export function normalizeFileHashRecord(value: unknown, allowedPaths: string[]): Record<string, string | null> {
    const source = toPlainRecord(value) || {};
    const result: Record<string, string | null> = {};
    for (const relativePath of allowedPaths) {
        if (!Object.prototype.hasOwnProperty.call(source, relativePath)) {
            result[relativePath] = null;
            continue;
        }
        const hashValue = source[relativePath];
        if (hashValue == null || String(hashValue).trim() === '') {
            result[relativePath] = null;
            continue;
        }
        result[relativePath] = String(hashValue).trim().toLowerCase();
    }
    return result;
}

export function resolveWorkspacePath(repoRoot: string, relativePath: string): string | null {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(resolvedRoot, relativePath);
    const relativeFromRoot = path.relative(resolvedRoot, resolvedPath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return null;
    }
    return resolvedPath;
}

/** Lexical checks only: whether the resolved path really stays inside the repository is the caller's question. */
export function resolvePortableWorkspacePath(
    repoRoot: string,
    value: unknown
): { normalizedPath: string; resolvedPath: string } | null {
    const rawPath = String(value || '').trim();
    if (!rawPath || rawPath.includes('\0')) {
        return null;
    }
    const portablePath = rawPath.replace(/\\/g, '/');
    if (
        path.isAbsolute(rawPath)
        || path.win32.isAbsolute(rawPath)
        || path.posix.isAbsolute(portablePath)
        || /^[a-z]:/i.test(portablePath)
        || portablePath.split('/').some((segment) => segment === '..')
    ) {
        return null;
    }
    const normalizedPath = normalizePath(portablePath);
    if (!normalizedPath || normalizedPath === '.') {
        return null;
    }
    const resolvedPath = resolveWorkspacePath(repoRoot, normalizedPath);
    return resolvedPath ? { normalizedPath, resolvedPath } : null;
}

export function normalizeWorkspaceRelativePath(repoRoot: string, value: unknown): string | null {
    const candidate = resolvePortableWorkspacePath(repoRoot, value);
    return candidate && isPathRealpathInsideRoot(candidate.resolvedPath, repoRoot, { allowMissing: true })
        ? candidate.normalizedPath
        : null;
}

export function normalizeWorkspaceRelativePaths(repoRoot: string, values: unknown): string[] {
    if (!Array.isArray(values)) {
        return [];
    }
    return [...new Set(
        values
            .map((value) => normalizeWorkspaceRelativePath(repoRoot, value))
            .filter((value): value is string => !!value)
    )].sort();
}

export function buildFileHashMap(repoRoot: string, relativePaths: string[]): Record<string, string | null> {
    const normalizedPaths = normalizeWorkspaceRelativePaths(repoRoot, relativePaths);
    const fileHashes: Record<string, string | null> = {};
    for (const relativePath of normalizedPaths) {
        const absolutePath = resolveWorkspacePath(repoRoot, relativePath);
        fileHashes[relativePath] = absolutePath ? fileSha256(absolutePath) : null;
    }
    return fileHashes;
}
