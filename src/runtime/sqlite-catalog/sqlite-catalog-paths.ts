import * as fs from 'node:fs';
import * as path from 'node:path';

import { joinOrchestratorPath } from '../../core/orchestrator-paths';
import { isPathRealpathInsideRoot, resolvePathInsideRoot } from '../../core/paths';
import {
    assessSqliteWalFilesystem,
    type SqliteWalFilesystemAssessment
} from './sqlite-catalog-filesystem';
import { CatalogOpenError, errorMessage } from './sqlite-catalog-errors';

export interface CatalogFileIdentity {
    readonly device: number;
    readonly inode: number;
    readonly birthtimeMs: number;
}

export function readCatalogFileIdentity(catalogPath: string): CatalogFileIdentity {
    try {
        const state = fs.statSync(catalogPath);
        if (!state.isFile()) {
            throw new Error('catalog path is not a regular file');
        }
        return {
            device: state.dev,
            inode: state.ino,
            birthtimeMs: state.birthtimeMs
        };
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'path_unavailable',
            `SQLite catalog file identity is unavailable: ${errorMessage(error)}`
        );
    }
}

export function catalogFileIdentityMatches(left: CatalogFileIdentity, right: CatalogFileIdentity): boolean {
    return left.device === right.device
        && left.inode === right.inode
        && left.birthtimeMs === right.birthtimeMs;
}

function resolveOrchestratorRoot(repoRoot: string): string {
    return joinOrchestratorPath(path.resolve(repoRoot), '');
}

export function resolveDerivedSqliteCatalogPathWithAssessment(
    repoRoot: string,
    assessFilesystem: (candidatePath: string) => SqliteWalFilesystemAssessment
): string {
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    let catalogPath: string;
    try {
        catalogPath = resolvePathInsideRoot(
            orchestratorRoot,
            path.join('runtime', 'catalog', 'orchestration.sqlite3')
        );
    } catch (error: unknown) {
        throw new CatalogOpenError('unsafe_path', errorMessage(error));
    }
    const filesystem = assessFilesystem(path.dirname(catalogPath));
    if (filesystem.status === 'unsafe') {
        throw new CatalogOpenError(
            'unsafe_path',
            filesystem.diagnostic
        );
    }
    if (filesystem.status === 'unavailable') {
        throw new CatalogOpenError('path_unavailable', filesystem.diagnostic);
    }
    return catalogPath;
}

export function resolveDerivedSqliteCatalogPath(repoRoot: string): string {
    return resolveDerivedSqliteCatalogPathWithAssessment(repoRoot, assessSqliteWalFilesystem);
}

export function ensureCatalogDirectory(catalogPath: string): void {
    const directoryPath = path.dirname(catalogPath);
    try {
        fs.mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
        if (process.platform !== 'win32') {
            fs.chmodSync(directoryPath, 0o700);
        }
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'path_unavailable',
            `SQLite catalog directory is unavailable: ${errorMessage(error)}`
        );
    }
}

export function assertCatalogDirectoryInsideWorkspace(repoRoot: string, catalogPath: string): void {
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const catalogDirectory = path.dirname(catalogPath);
    if (!isPathRealpathInsideRoot(orchestratorRoot, catalogDirectory)) {
        throw new CatalogOpenError(
            'unsafe_path',
            'SQLite catalog directory escapes the workspace through a filesystem link.'
        );
    }
}

export function assertCatalogFilesInsideWorkspace(repoRoot: string, catalogPath: string): void {
    const orchestratorRoot = resolveOrchestratorRoot(repoRoot);
    const candidatePaths = [
        catalogPath,
        `${catalogPath}-journal`,
        `${catalogPath}-wal`,
        `${catalogPath}-shm`
    ];
    for (const candidatePath of candidatePaths) {
        let candidateState: fs.Stats;
        try {
            candidateState = fs.lstatSync(candidatePath);
        } catch (error: unknown) {
            const code = String((error as NodeJS.ErrnoException)?.code || '');
            if (code === 'ENOENT' || code === 'ENOTDIR') continue;
            throw new CatalogOpenError(
                'path_unavailable',
                `SQLite catalog path cannot be inspected: ${errorMessage(error)}`
            );
        }
        if (
            candidateState.isSymbolicLink()
            || !isPathRealpathInsideRoot(orchestratorRoot, candidatePath)
        ) {
            throw new CatalogOpenError(
                'unsafe_path',
                'SQLite catalog file or journal escapes the workspace through a filesystem link.'
            );
        }
    }
}

export function enforceCatalogFilePermissions(catalogPath: string): void {
    if (process.platform === 'win32') return;
    try {
        for (const candidatePath of [catalogPath, `${catalogPath}-wal`, `${catalogPath}-shm`]) {
            if (fs.existsSync(candidatePath)) {
                fs.chmodSync(candidatePath, 0o600);
            }
        }
    } catch (error: unknown) {
        throw new CatalogOpenError(
            'path_unavailable',
            `SQLite catalog permissions cannot be restricted: ${errorMessage(error)}`
        );
    }
}
