import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { normalizePath } from '../shared/helpers';

export function resolveInputPathInsideRepo(repoRoot: string, inputPath: string, label: string): string {
    const rawPath = String(inputPath || '').trim();
    if (!rawPath) {
        throw new Error(`${label} must not be empty.`);
    }
    const resolved = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(repoRoot, rawPath);
    const root = path.resolve(repoRoot);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
        throw new Error(`${label} escapes repo root: ${inputPath}`);
    }
    return resolved;
}

export function isContainedPath(rootPath: string, candidatePath: string): boolean {
    const relativePath = path.relative(rootPath, candidatePath);
    return relativePath === ''
        || (!path.isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${path.sep}`));
}

export function validatePhysicalRepoContainment(repoRoot: string, absolutePath: string, label: string): string[] {
    const root = path.resolve(repoRoot);
    const target = path.resolve(absolutePath);
    if (!isContainedPath(root, target)) {
        return [`${label} escapes repo root: ${normalizePath(target)}`];
    }
    let canonicalRoot = '';
    try {
        canonicalRoot = fs.realpathSync.native(root);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`${label} cannot resolve repository root: ${message}`];
    }
    const relativePath = path.relative(root, target);
    const segments = relativePath ? relativePath.split(path.sep).filter(Boolean) : [];
    let currentPath = root;
    for (const segment of segments) {
        currentPath = path.join(currentPath, segment);
        let stat: fs.Stats;
        try {
            stat = lstatFileIdentitySync(currentPath);
        } catch (error: unknown) {
            const code = error != null && typeof error === 'object' && 'code' in error
                ? String((error as { code?: unknown }).code || '')
                : '';
            if (code === 'ENOENT') {
                break;
            }
            const message = error instanceof Error ? error.message : String(error);
            return [`${label} cannot inspect path component ${normalizePath(currentPath)}: ${message}`];
        }
        if (stat.isSymbolicLink()) {
            return [`${label} traverses a symbolic-link or junction component: ${normalizePath(currentPath)}`];
        }
        let canonicalCurrent = '';
        try {
            canonicalCurrent = fs.realpathSync.native(currentPath);
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            return [`${label} cannot resolve path component ${normalizePath(currentPath)}: ${message}`];
        }
        if (!isContainedPath(canonicalRoot, canonicalCurrent)) {
            return [`${label} physically escapes repo root through ${normalizePath(currentPath)}`];
        }
    }
    return [];
}

export function assertPhysicalRepoContainment(repoRoot: string, absolutePath: string, label: string): void {
    const violations = validatePhysicalRepoContainment(repoRoot, absolutePath, label);
    if (violations.length > 0) {
        throw new Error(violations.join(' '));
    }
}

export function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.birthtimeMs === right.birthtimeMs;
}

export function sameFileSnapshot(left: fs.Stats, right: fs.Stats): boolean {
    return sameFileIdentity(left, right)
        && left.size === right.size
        && left.mode === right.mode
        && left.mtimeMs === right.mtimeMs
        && left.ctimeMs === right.ctimeMs;
}

export function assertSingleLinkIdentity(identity: fs.Stats, label: string): void {
    if (!identity.isFile()) {
        throw new Error(`${label} must be a regular file.`);
    }
    if (identity.nlink !== 1) {
        throw new Error(`${label} must not have additional hard links.`);
    }
}
