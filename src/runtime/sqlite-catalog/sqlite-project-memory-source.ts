import * as fs from 'node:fs';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPathRealpathInsideRoot } from '../../core/paths';
import {
    PROJECT_MEMORY_FILE_DEFINITIONS,
    PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH
} from '../../core/project-memory';

const MAX_PROJECT_MEMORY_FILE_BYTES = 1_048_576;

export interface SafeMemoryRead {
    readonly content: Buffer;
    readonly sourceFingerprint: string;
}

export class ProjectMemorySourceError extends Error {
    readonly sourcePath: string;

    constructor(sourcePath: string, message: string) {
        super(message);
        this.name = 'ProjectMemorySourceError';
        this.sourcePath = sourcePath;
    }
}

export function sourcePathFor(fileName: string): string {
    return `${PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH}/${fileName}`;
}

function assertCanonicalMemoryRoot(orchestratorRoot: string, memoryRoot: string): void {
    const relativeMemoryRoot = path.relative(orchestratorRoot, memoryRoot);
    if (
        !relativeMemoryRoot
        || path.isAbsolute(relativeMemoryRoot)
        || relativeMemoryRoot === '..'
        || relativeMemoryRoot.startsWith(`..${path.sep}`)
    ) {
        throw new ProjectMemorySourceError(
            PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH,
            `Canonical project-memory directory is unavailable or unsafe: ${PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH}.`
        );
    }
    let currentPath = orchestratorRoot;
    try {
        for (const segment of relativeMemoryRoot.split(path.sep)) {
            currentPath = path.join(currentPath, segment);
            const stat = fs.lstatSync(currentPath);
            if (!stat.isDirectory() || stat.isSymbolicLink()) {
                throw new ProjectMemorySourceError(
                    PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH,
                    `Canonical project-memory directory must not contain symlink or junction components: ${PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH}.`
                );
            }
        }
    } catch (error: unknown) {
        if (error instanceof ProjectMemorySourceError) throw error;
        throw new ProjectMemorySourceError(
            PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH,
            `Canonical project-memory directory is unavailable or unsafe: ${PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH}.`
        );
    }
    if (!isPathRealpathInsideRoot(orchestratorRoot, memoryRoot)) {
        throw new ProjectMemorySourceError(
            PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH,
            `Canonical project-memory directory escapes the orchestrator root: ${PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH}.`
        );
    }
}

function readBoundedMemoryFile(fileDescriptor: number, sourcePath: string): Buffer {
    const buffer = Buffer.allocUnsafe(MAX_PROJECT_MEMORY_FILE_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
        const bytesRead = fs.readSync(fileDescriptor, buffer, offset, buffer.length - offset, null);
        if (bytesRead === 0) break;
        offset += bytesRead;
    }
    if (offset > MAX_PROJECT_MEMORY_FILE_BYTES) {
        throw new ProjectMemorySourceError(
            sourcePath,
            `Approved project-memory source exceeds ${MAX_PROJECT_MEMORY_FILE_BYTES} bytes: ${sourcePath}.`
        );
    }
    return buffer.subarray(0, offset);
}

function sourceFingerprint(stat: fs.Stats): string {
    return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

export function readSafeMemoryFile(
    orchestratorRoot: string,
    memoryRoot: string,
    fileName: string
): SafeMemoryRead {
    const sourcePath = sourcePathFor(fileName);
    const filePath = path.resolve(memoryRoot, fileName);
    const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
    let fileDescriptor: number;
    assertCanonicalMemoryRoot(orchestratorRoot, memoryRoot);
    try {
        fileDescriptor = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag);
    } catch {
        throw new ProjectMemorySourceError(sourcePath, `Approved project-memory source is unavailable: ${sourcePath}.`);
    }
    try {
        assertCanonicalMemoryRoot(orchestratorRoot, memoryRoot);
        const openedStat = fs.fstatSync(fileDescriptor);
        const pathStat = lstatFileIdentitySync(filePath);
        if (!openedStat.isFile() || !pathStat.isFile() || pathStat.isSymbolicLink()) {
            throw new ProjectMemorySourceError(
                sourcePath,
                `Approved project-memory source must be a regular file: ${sourcePath}.`
            );
        }
        const openedFingerprint = sourceFingerprint(openedStat);
        if (openedStat.dev !== pathStat.dev || openedStat.ino !== pathStat.ino) {
            throw new ProjectMemorySourceError(
                sourcePath,
                `Approved project-memory source changed while being opened: ${sourcePath}.`
            );
        }
        if (
            !isPathRealpathInsideRoot(memoryRoot, filePath)
            || !isPathRealpathInsideRoot(orchestratorRoot, filePath)
        ) {
            throw new ProjectMemorySourceError(
                sourcePath,
                `Approved project-memory source escapes its canonical directory: ${sourcePath}.`
            );
        }
        if (openedStat.size > MAX_PROJECT_MEMORY_FILE_BYTES) {
            throw new ProjectMemorySourceError(
                sourcePath,
                `Approved project-memory source exceeds ${MAX_PROJECT_MEMORY_FILE_BYTES} bytes: ${sourcePath}.`
            );
        }
        const content = readBoundedMemoryFile(fileDescriptor, sourcePath);
        const finalOpenedStat = fs.fstatSync(fileDescriptor);
        const finalPathStat = lstatFileIdentitySync(filePath);
        if (
            !finalOpenedStat.isFile()
            || !finalPathStat.isFile()
            || finalPathStat.isSymbolicLink()
            || sourceFingerprint(finalOpenedStat) !== openedFingerprint
            || sourceFingerprint(finalPathStat) !== openedFingerprint
        ) {
            throw new ProjectMemorySourceError(
                sourcePath,
                `Approved project-memory source changed while being read: ${sourcePath}.`
            );
        }
        return { content, sourceFingerprint: openedFingerprint };
    } catch (error: unknown) {
        if (error instanceof ProjectMemorySourceError) throw error;
        throw new ProjectMemorySourceError(
            sourcePath,
            `Approved project-memory source could not be read safely: ${sourcePath}.`
        );
    } finally {
        fs.closeSync(fileDescriptor);
    }
}

export function decodeUtf8(buffer: Buffer, sourcePath: string): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    } catch {
        throw new ProjectMemorySourceError(sourcePath, `Approved project-memory source is not valid UTF-8: ${sourcePath}.`);
    }
}

export function currentSourceFingerprintsKey(repoRoot: string): string {
    const resolvedRepoRoot = path.resolve(repoRoot);
    const orchestratorRoot = joinOrchestratorPath(resolvedRepoRoot, '');
    const memoryRoot = joinOrchestratorPath(resolvedRepoRoot, PROJECT_MEMORY_LIVE_DIRECTORY_RELATIVE_PATH);
    assertCanonicalMemoryRoot(orchestratorRoot, memoryRoot);
    return PROJECT_MEMORY_FILE_DEFINITIONS
        .map((definition) => {
            const sourcePath = sourcePathFor(definition.fileName);
            const filePath = path.resolve(memoryRoot, definition.fileName);
            let stat: fs.Stats;
            try {
                stat = lstatFileIdentitySync(filePath);
            } catch {
                throw new ProjectMemorySourceError(
                    sourcePath,
                    `Approved project-memory source is unavailable: ${sourcePath}.`
                );
            }
            if (!stat.isFile() || stat.isSymbolicLink()) {
                throw new ProjectMemorySourceError(
                    sourcePath,
                    `Approved project-memory source must be a regular file: ${sourcePath}.`
                );
            }
            if (
                !isPathRealpathInsideRoot(memoryRoot, filePath)
                || !isPathRealpathInsideRoot(orchestratorRoot, filePath)
            ) {
                throw new ProjectMemorySourceError(
                    sourcePath,
                    `Approved project-memory source escapes its canonical directory: ${sourcePath}.`
                );
            }
            if (stat.size > MAX_PROJECT_MEMORY_FILE_BYTES) {
                throw new ProjectMemorySourceError(
                    sourcePath,
                    `Approved project-memory source exceeds ${MAX_PROJECT_MEMORY_FILE_BYTES} bytes: ${sourcePath}.`
                );
            }
            return `${sourcePath}\0${sourceFingerprint(stat)}`;
        })
        .sort((left, right) => left.localeCompare(right, 'en'))
        .join('\n');
}
