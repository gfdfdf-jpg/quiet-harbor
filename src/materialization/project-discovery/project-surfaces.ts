import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathExists } from '../../core/filesystem';
import { normalizeRelativePath } from '../../core/paths';
import { getExcludedTopLevelDirs } from './discovery-exclusions';

export interface CompileGateCommandSurface {
    commands: string[];
}

export function quoteCommandPath(relativePath: string): string {
    const normalized = normalizeRelativePath(relativePath);
    if (/^[A-Za-z0-9._/-]+$/.test(normalized)) {
        return normalized;
    }
    return `"${normalized.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function getRelativeSurfacePath(targetRoot: string, surfaceRoot: string): string {
    return normalizeRelativePath(path.relative(targetRoot, surfaceRoot));
}

export function listImmediateProjectRootsWithMarker(
    targetRoot: string,
    markerFileNames: readonly string[],
    includeNestedWhenRootExists: boolean
): string[] {
    const roots: string[] = [];
    const rootHasMarker = markerFileNames.some((marker) => pathExists(path.join(targetRoot, marker)));
    if (rootHasMarker) {
        roots.push(targetRoot);
        if (!includeNestedWhenRootExists) {
            return roots;
        }
    }

    let entries: fs.Dirent[] = [];
    try {
        entries = fs.readdirSync(targetRoot, { withFileTypes: true });
    } catch {
        return roots;
    }

    const excludedTopLevelDirs = getExcludedTopLevelDirs();
    const nestedRoots = entries
        .filter((entry) => entry.isDirectory() && !excludedTopLevelDirs.has(entry.name))
        .map((entry) => path.join(targetRoot, entry.name))
        .filter((candidateRoot) => markerFileNames.some((marker) => pathExists(path.join(candidateRoot, marker))))
        .sort((left, right) => getRelativeSurfacePath(targetRoot, left).localeCompare(getRelativeSurfacePath(targetRoot, right)));

    return [...roots, ...nestedRoots];
}

export function hasAnyRootFile(targetRoot: string, candidates: readonly string[]): boolean {
    return candidates.some((candidate) => pathExists(path.join(targetRoot, candidate)));
}

export function hasAnyRootFileByExtension(targetRoot: string, extensions: readonly string[]): boolean {
    try {
        const entries = fs.readdirSync(targetRoot, { withFileTypes: true });
        return entries.some((entry) => (
            entry.isFile()
            && extensions.some((extension) => entry.name.toLowerCase().endsWith(extension))
        ));
    } catch {
        return false;
    }
}
