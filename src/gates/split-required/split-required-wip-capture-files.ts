import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { lstatFileIdentitySync } from '../../core/file-stat';
import * as path from 'node:path';

import { normalizePath } from '../shared/helpers';
import { resolveRepoPath, resolveWipRoot } from './split-required-wip-contracts';

export interface CaptureFileSnapshot {
    path: string;
    content: Buffer;
    identity: fs.Stats;
}

export function sha256Buffer(content: Buffer): string {
    return createHash('sha256').update(content).digest('hex');
}

export function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.birthtimeMs === right.birthtimeMs;
}

function sameFileSnapshot(left: fs.Stats, right: fs.Stats): boolean {
    return sameFileIdentity(left, right)
        && left.size === right.size
        && left.mode === right.mode
        && left.mtimeMs === right.mtimeMs
        && left.ctimeMs === right.ctimeMs;
}

export function writeExclusiveCaptureFile(filePath: string, content: Buffer): CaptureFileSnapshot {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, { flag: 'wx' });
    return {
        path: filePath,
        content,
        identity: lstatFileIdentitySync(filePath)
    };
}

export function readStableRepoFile(
    repoRoot: string,
    relativePath: string,
    label: string,
    maxBytes?: number
): { content: Buffer; identity: fs.Stats } {
    const normalizedRepoRoot = path.resolve(repoRoot);
    const sourcePath = resolveRepoPath(repoRoot, relativePath);
    const parentRelative = path.relative(normalizedRepoRoot, path.dirname(sourcePath));
    let current = normalizedRepoRoot;
    for (const segment of parentRelative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        const ancestorIdentity = lstatFileIdentitySync(current);
        if (!ancestorIdentity.isDirectory() || ancestorIdentity.isSymbolicLink()) {
            throw new Error(
                `${label} path ancestry contains a symbolic link, junction, or non-directory: ${normalizePath(current)}`
            );
        }
    }
    const identity = lstatFileIdentitySync(sourcePath);
    if (!identity.isFile() || identity.isSymbolicLink()) {
        throw new Error(`${label} must be a regular file: ${relativePath}`);
    }
    if (maxBytes !== undefined && identity.size > maxBytes) {
        throw new Error(`${label} exceeds remaining restore limit of ${maxBytes} bytes: ${relativePath}`);
    }
    const realRepoRoot = fs.realpathSync.native(normalizedRepoRoot);
    const realSourcePath = fs.realpathSync.native(sourcePath);
    if (!pathIsInside(realRepoRoot, realSourcePath)) {
        throw new Error(`${label} resolved outside repository root: ${relativePath}`);
    }
    const content = fs.readFileSync(sourcePath);
    const afterRead = lstatFileIdentitySync(sourcePath);
    if (!sameFileSnapshot(identity, afterRead)) {
        throw new Error(`${label} changed while reading: ${relativePath}`);
    }
    return { content, identity };
}

function pathIsInside(parentPath: string, childPath: string): boolean {
    const relative = path.relative(path.resolve(parentPath), path.resolve(childPath));
    return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function ensureDirectoryTreeWithoutLinks(repoRoot: string, directoryPath: string): void {
    const normalizedRepoRoot = path.resolve(repoRoot);
    const normalizedDirectory = path.resolve(directoryPath);
    if (!pathIsInside(normalizedRepoRoot, normalizedDirectory)) {
        throw new Error(
            `split-required WIP directory must stay inside repository root: ${normalizePath(normalizedDirectory)}`
        );
    }
    const relative = path.relative(normalizedRepoRoot, normalizedDirectory);
    let current = normalizedRepoRoot;
    for (const segment of relative.split(path.sep).filter(Boolean)) {
        current = path.join(current, segment);
        if (!fs.existsSync(current)) {
            fs.mkdirSync(current);
        }
        const identity = lstatFileIdentitySync(current);
        if (!identity.isDirectory() || identity.isSymbolicLink()) {
            throw new Error(
                `split-required WIP directory ancestry contains a symbolic link, junction, or non-directory: ${normalizePath(current)}`
            );
        }
    }
}

function validateCaptureRootLocation(
    repoRoot: string,
    taskId: string,
    captureRoot: string,
    expectedIdentity?: fs.Stats
): fs.Stats {
    const normalizedRepoRoot = path.resolve(repoRoot);
    const taskWipRoot = path.resolve(resolveWipRoot(repoRoot, taskId));
    const normalizedCaptureRoot = path.resolve(captureRoot);
    if (!pathIsInside(taskWipRoot, normalizedCaptureRoot)) {
        throw new Error(
            `split-required WIP capture path must stay inside task capture root: ${normalizePath(normalizedCaptureRoot)}`
        );
    }
    ensureDirectoryTreeWithoutLinks(normalizedRepoRoot, normalizedCaptureRoot);
    const identity = lstatFileIdentitySync(normalizedCaptureRoot);
    if (!identity.isDirectory() || identity.isSymbolicLink()) {
        throw new Error(
            `split-required WIP capture root must be a regular directory: ${normalizePath(normalizedCaptureRoot)}`
        );
    }
    if (expectedIdentity && !sameFileIdentity(expectedIdentity, identity)) {
        throw new Error(
            `split-required WIP capture root identity changed: ${normalizePath(normalizedCaptureRoot)}`
        );
    }
    const realRepoRoot = fs.realpathSync.native(normalizedRepoRoot);
    const realTaskWipRoot = fs.realpathSync.native(taskWipRoot);
    const realCaptureRoot = fs.realpathSync.native(normalizedCaptureRoot);
    if (!pathIsInside(realRepoRoot, realTaskWipRoot)
        || !pathIsInside(realTaskWipRoot, realCaptureRoot)) {
        throw new Error(
            `split-required WIP capture root resolved outside repository-owned task storage: ${normalizePath(realCaptureRoot)}`
        );
    }
    return identity;
}

export function createExclusiveCaptureRoot(
    repoRoot: string,
    taskId: string,
    captureRoot: string
): fs.Stats {
    ensureDirectoryTreeWithoutLinks(repoRoot, path.dirname(captureRoot));
    fs.mkdirSync(captureRoot);
    return validateCaptureRootLocation(repoRoot, taskId, captureRoot);
}

export function verifyCaptureFile(snapshot: CaptureFileSnapshot, label: string): void {
    const identity = lstatFileIdentitySync(snapshot.path);
    if (!identity.isFile()
        || identity.isSymbolicLink()
        || !sameFileIdentity(snapshot.identity, identity)) {
        throw new Error(`${label} must remain a regular file after exclusive creation.`);
    }
    const current = fs.readFileSync(snapshot.path);
    if (!current.equals(snapshot.content)) {
        throw new Error(`${label} changed after exclusive creation.`);
    }
}

export function removePreparedCapture(
    repoRoot: string,
    taskId: string,
    captureRoot: string,
    expectedIdentity?: fs.Stats
): string[] {
    const normalizedRoot = path.resolve(captureRoot);
    const taskWipRoot = path.resolve(resolveWipRoot(repoRoot, taskId));
    if (!pathIsInside(taskWipRoot, normalizedRoot)) {
        return [`split-required WIP capture cleanup refused path outside task capture root: ${normalizePath(normalizedRoot)}`];
    }
    try {
        if (fs.existsSync(normalizedRoot)) {
            validateCaptureRootLocation(repoRoot, taskId, normalizedRoot, expectedIdentity);
            fs.rmSync(normalizedRoot, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 50
            });
        }
        return [];
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return [`split-required WIP capture cleanup failed: ${message}`];
    }
}
