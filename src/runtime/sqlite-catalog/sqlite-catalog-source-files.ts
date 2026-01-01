import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { sha256Hex } from '../../core/project-memory';

export interface CanonicalSourceSnapshot {
    readonly kind: string;
    readonly path: string;
    readonly fullPath: string;
    readonly content: Buffer;
    readonly contentSha256: string;
    readonly observedAtUtc: string;
}

interface ContainedFileSnapshot {
    readonly relativePath: string;
    readonly content: Buffer;
    readonly stat: fs.Stats;
}

export class CanonicalCatalogInputError extends Error {
    readonly sourcePath: string;

    constructor(sourcePath: string, message: string) {
        super(`${sourcePath}: ${message}`);
        this.name = 'CanonicalCatalogInputError';
        this.sourcePath = sourcePath;
    }
}

export function portableRelativePath(repoRoot: string, fullPath: string): string {
    const relative = path.relative(path.resolve(repoRoot), path.resolve(fullPath)).replace(/\\/gu, '/');
    if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
        throw new Error(`Catalog source must stay inside the workspace: ${fullPath}`);
    }
    return relative;
}

function assertResolvedPathInsideWorkspace(
    workspaceRealPath: string,
    resolvedPath: string,
    sourcePath: string
): void {
    const relative = path.relative(workspaceRealPath, resolvedPath);
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new CanonicalCatalogInputError(sourcePath, 'resolved canonical source escapes the workspace.');
    }
}

function assertRealParentDirectories(repoRoot: string, fullPath: string, sourcePath: string): void {
    const relative = portableRelativePath(repoRoot, fullPath);
    const components = relative.split('/');
    let currentPath = path.resolve(repoRoot);
    for (const component of components.slice(0, -1)) {
        currentPath = path.join(currentPath, component);
        let stat: fs.Stats;
        try {
            stat = fs.lstatSync(currentPath);
        } catch {
            throw new CanonicalCatalogInputError(sourcePath, 'canonical source parent directory is missing.');
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new CanonicalCatalogInputError(
                sourcePath,
                'canonical source parent components must be real non-symlink directories.'
            );
        }
    }
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.birthtimeMs === right.birthtimeMs;
}

function sameFileContentMetadata(left: fs.Stats, right: fs.Stats): boolean {
    return sameFileIdentity(left, right)
        && left.size === right.size
        && left.mtimeMs === right.mtimeMs
        && left.ctimeMs === right.ctimeMs;
}

export function readContainedRegularFile(
    repoRoot: string,
    workspaceRealPath: string,
    fullPath: string,
    maxBytes: number | null = null
): ContainedFileSnapshot {
    const sourcePath = portableRelativePath(repoRoot, fullPath);
    assertRealParentDirectories(repoRoot, fullPath, sourcePath);
    let initialStat: fs.Stats;
    let initialRealPath: string;
    try {
        initialStat = lstatFileIdentitySync(fullPath);
        initialRealPath = fs.realpathSync.native(fullPath);
    } catch {
        throw new CanonicalCatalogInputError(sourcePath, 'canonical source is missing.');
    }
    if (initialStat.isSymbolicLink() || !initialStat.isFile()) {
        throw new CanonicalCatalogInputError(sourcePath, 'canonical source must be a regular non-symlink file.');
    }
    if (maxBytes !== null && initialStat.size > maxBytes) {
        throw new CanonicalCatalogInputError(
            sourcePath,
            `canonical source exceeds the bounded artifact read limit of ${maxBytes} bytes.`
        );
    }
    assertResolvedPathInsideWorkspace(workspaceRealPath, initialRealPath, sourcePath);

    const noFollowFlag = process.platform === 'win32' ? 0 : fs.constants.O_NOFOLLOW;
    let descriptor: number | null = null;
    try {
        descriptor = fs.openSync(fullPath, fs.constants.O_RDONLY | noFollowFlag);
        const openedStat = fs.fstatSync(descriptor);
        const openedRealPath = fs.realpathSync.native(fullPath);
        assertResolvedPathInsideWorkspace(workspaceRealPath, openedRealPath, sourcePath);
        if (
            openedRealPath !== initialRealPath
            || !openedStat.isFile()
            || !sameFileContentMetadata(initialStat, openedStat)
        ) {
            throw new CanonicalCatalogInputError(sourcePath, 'canonical source changed while it was being opened.');
        }
        if (maxBytes !== null && openedStat.size > maxBytes) {
            throw new CanonicalCatalogInputError(
                sourcePath,
                `canonical source exceeds the bounded artifact read limit of ${maxBytes} bytes.`
            );
        }
        const content = fs.readFileSync(descriptor);
        const finalStat = fs.fstatSync(descriptor);
        const finalPathStat = lstatFileIdentitySync(fullPath);
        const finalRealPath = fs.realpathSync.native(fullPath);
        assertResolvedPathInsideWorkspace(workspaceRealPath, finalRealPath, sourcePath);
        if (
            finalRealPath !== openedRealPath
            || !sameFileContentMetadata(openedStat, finalStat)
            || !sameFileContentMetadata(finalStat, finalPathStat)
            || finalStat.size !== content.byteLength
        ) {
            throw new CanonicalCatalogInputError(sourcePath, 'canonical source changed while it was being read.');
        }
        return { relativePath: sourcePath, content, stat: finalStat };
    } catch (error: unknown) {
        if (error instanceof CanonicalCatalogInputError) throw error;
        throw new CanonicalCatalogInputError(
            sourcePath,
            `canonical source cannot be read safely: ${error instanceof Error ? error.message : String(error)}`
        );
    } finally {
        if (descriptor !== null) fs.closeSync(descriptor);
    }
}

export function readSource(
    repoRoot: string,
    workspaceRealPath: string,
    fullPath: string,
    kind: string,
    observedAtUtc: string
): CanonicalSourceSnapshot {
    const snapshot = readContainedRegularFile(repoRoot, workspaceRealPath, fullPath);
    return {
        kind,
        path: snapshot.relativePath,
        fullPath,
        content: snapshot.content,
        contentSha256: sha256Hex(snapshot.content),
        observedAtUtc
    };
}

export function listRegularFiles(
    repoRoot: string,
    workspaceRealPath: string,
    directory: string,
    predicate: (name: string) => boolean
): string[] {
    const sourcePath = portableRelativePath(repoRoot, directory);
    let initialStat: fs.Stats;
    try {
        initialStat = lstatFileIdentitySync(directory);
    } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
    }
    if (initialStat.isSymbolicLink() || !initialStat.isDirectory()) {
        throw new CanonicalCatalogInputError(
            sourcePath,
            'canonical source directory must be a real non-symlink directory.'
        );
    }
    assertRealParentDirectories(repoRoot, path.join(directory, '.catalog-probe'), sourcePath);
    const initialRealPath = fs.realpathSync.native(directory);
    assertResolvedPathInsideWorkspace(workspaceRealPath, initialRealPath, sourcePath);
    try {
        const matchingEntries = fs.readdirSync(directory, { withFileTypes: true })
            .filter((entry) => predicate(entry.name));
        for (const entry of matchingEntries) {
            if (entry.isSymbolicLink() || !entry.isFile()) {
                throw new CanonicalCatalogInputError(
                    portableRelativePath(repoRoot, path.join(directory, entry.name)),
                    'canonical source must be a regular non-symlink file.'
                );
            }
        }
        const files = matchingEntries
            .map((entry) => path.join(directory, entry.name))
            .sort((left, right) => path.basename(left).localeCompare(path.basename(right)));
        const finalStat = lstatFileIdentitySync(directory);
        const finalRealPath = fs.realpathSync.native(directory);
        assertResolvedPathInsideWorkspace(workspaceRealPath, finalRealPath, sourcePath);
        if (
            finalStat.isSymbolicLink()
            || !finalStat.isDirectory()
            || finalRealPath !== initialRealPath
            || !sameFileIdentity(initialStat, finalStat)
        ) {
            throw new CanonicalCatalogInputError(
                sourcePath,
                'canonical source directory changed while it was being enumerated.'
            );
        }
        return files;
    } catch (error: unknown) {
        if (error instanceof CanonicalCatalogInputError) throw error;
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new CanonicalCatalogInputError(
                sourcePath,
                'canonical source directory changed while it was being enumerated.'
            );
        }
        throw error;
    }
}
