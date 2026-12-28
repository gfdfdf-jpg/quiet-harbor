import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { loadSqliteDatabaseConstructor } from './sqlite-catalog-driver';
import { errorMessage } from './sqlite-catalog-errors';

function flushCatalogFile(catalogPath: string): void {
    const fileDescriptor = fs.openSync(catalogPath, 'r+');
    try {
        fs.fsyncSync(fileDescriptor);
    } finally {
        fs.closeSync(fileDescriptor);
    }
}

export function sealCatalogRecoveryUnit(
    catalogPath: string,
    label: 'Rebuild' | 'Live',
    validateIntegrity: boolean
): void {
    const DatabaseSync = loadSqliteDatabaseConstructor();
    if (!DatabaseSync) throw new Error(`node:sqlite DatabaseSync is unavailable for ${label.toLowerCase()} sealing.`);
    const database = new DatabaseSync(catalogPath);
    try {
        database.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
        const checkpoint = database.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Record<string, unknown> | undefined;
        const checkpointValues = Object.values(checkpoint || {}).map(Number);
        if (
            checkpointValues.length < 3
            || checkpointValues.some((value) => !Number.isFinite(value))
            || checkpointValues[0] !== 0
            || checkpointValues[1] !== checkpointValues[2]
        ) {
            throw new Error(`${label} WAL checkpoint did not prove that every frame was checkpointed.`);
        }
        if (validateIntegrity) {
            const quickCheck = database.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
            if (String(Object.values(quickCheck || {})[0] || '').toLowerCase() !== 'ok') {
                throw new Error(`${label} quick_check did not return ok.`);
            }
            const integrityCheck = database.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[];
            if (
                integrityCheck.length !== 1
                || String(Object.values(integrityCheck[0] || {})[0] || '').toLowerCase() !== 'ok'
            ) {
                throw new Error(`${label} integrity_check did not return exactly one ok result.`);
            }
            if (database.prepare('PRAGMA foreign_key_check').all().length > 0) {
                throw new Error(`${label} foreign_key_check reported violations.`);
            }
        }
    } finally {
        database.close();
    }
    const walPath = `${catalogPath}-wal`;
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
        throw new Error(`${label} sealing left a non-empty WAL file.`);
    }
    for (const transientPath of [walPath, `${catalogPath}-shm`]) {
        if (fs.existsSync(transientPath)) fs.rmSync(transientPath, { force: true });
    }
    flushCatalogFile(catalogPath);
}

function isMissingPathError(error: unknown): boolean {
    const code = String((error as NodeJS.ErrnoException)?.code || '');
    return code === 'ENOENT' || code === 'ENOTDIR';
}

function assertRealDirectoryInsideCatalog(catalogDirectory: string, directoryPath: string): void {
    const state = fs.lstatSync(directoryPath);
    if (state.isSymbolicLink() || !state.isDirectory()) {
        throw new Error(`Recovery directory must be a real non-symlink directory: ${directoryPath}`);
    }
    const catalogRealPath = fs.realpathSync.native(catalogDirectory);
    const directoryRealPath = fs.realpathSync.native(directoryPath);
    const relative = path.relative(catalogRealPath, directoryRealPath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`Recovery directory escapes the catalog directory: ${directoryPath}`);
    }
}

function ensureContainedRecoveryDirectory(
    catalogDirectory: string,
    destinationDirectory: string,
    createMissing: boolean
): void {
    const resolvedCatalogDirectory = path.resolve(catalogDirectory);
    const resolvedDestination = path.resolve(destinationDirectory);
    const relative = path.relative(resolvedCatalogDirectory, resolvedDestination);
    if (
        !relative
        || relative === '..'
        || relative.startsWith(`..${path.sep}`)
        || path.isAbsolute(relative)
    ) {
        throw new Error(`Recovery directory must be a child of the catalog directory: ${destinationDirectory}`);
    }
    assertRealDirectoryInsideCatalog(resolvedCatalogDirectory, resolvedCatalogDirectory);
    let currentPath = resolvedCatalogDirectory;
    for (const segment of relative.split(path.sep)) {
        currentPath = path.join(currentPath, segment);
        try {
            fs.lstatSync(currentPath);
        } catch (error: unknown) {
            if (!isMissingPathError(error)) throw error;
            if (!createMissing) {
                throw new Error(`Recovery directory is missing: ${currentPath}`);
            }
            fs.mkdirSync(currentPath, { recursive: false, mode: 0o700 });
            if (process.platform !== 'win32') fs.chmodSync(currentPath, 0o700);
        }
        assertRealDirectoryInsideCatalog(resolvedCatalogDirectory, currentPath);
    }
}

export function newRecoveryDirectoryPath(catalogPath: string, kind: 'backups' | 'quarantine'): string {
    return path.join(
        path.dirname(catalogPath),
        kind,
        `${new Date().toISOString().replace(/[:.]/gu, '-')}-${randomUUID()}`
    );
}

export function copyCatalogRecoveryUnit(sourceMain: string, destinationDirectory: string): void {
    const catalogDirectory = path.dirname(sourceMain);
    ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, true);
    for (const sourcePath of [sourceMain, `${sourceMain}-wal`, `${sourceMain}-shm`]) {
        if (!fs.existsSync(sourcePath)) continue;
        ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, false);
        const destinationPath = path.join(destinationDirectory, path.basename(sourcePath));
        fs.copyFileSync(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
        ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, false);
        flushCatalogFile(destinationPath);
    }
}

function moveCatalogRecoveryUnit(sourceMain: string, destinationDirectory: string): void {
    const catalogDirectory = path.dirname(sourceMain);
    ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, true);
    const moved: Array<{ sourcePath: string; destinationPath: string }> = [];
    try {
        for (const sourcePath of [sourceMain, `${sourceMain}-wal`, `${sourceMain}-shm`]) {
            if (!fs.existsSync(sourcePath)) continue;
            ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, false);
            const destinationPath = path.join(destinationDirectory, path.basename(sourcePath));
            fs.renameSync(sourcePath, destinationPath);
            ensureContainedRecoveryDirectory(catalogDirectory, destinationDirectory, false);
            moved.push({ sourcePath, destinationPath });
        }
    } catch (error: unknown) {
        const rollbackFailures: string[] = [];
        for (const entry of [...moved].reverse()) {
            try {
                if (fs.existsSync(entry.destinationPath)) fs.renameSync(entry.destinationPath, entry.sourcePath);
            } catch (rollbackError: unknown) {
                rollbackFailures.push(errorMessage(rollbackError, 'unknown error'));
            }
        }
        throw new Error(
            rollbackFailures.length > 0
                ? `${errorMessage(error, 'unknown error')} Recovery-unit rollback also failed: ${rollbackFailures.join('; ')}`
                : errorMessage(error, 'unknown error')
        );
    }
}

export function restoreCatalogRecoveryUnit(catalogPath: string, backupDirectory: string): void {
    ensureContainedRecoveryDirectory(path.dirname(catalogPath), backupDirectory, false);
    const backupMain = path.join(backupDirectory, path.basename(catalogPath));
    for (const transientPath of [`${catalogPath}-wal`, `${catalogPath}-shm`]) {
        if (fs.existsSync(transientPath)) fs.rmSync(transientPath, { force: true });
    }
    fs.renameSync(backupMain, catalogPath);
    flushCatalogFile(catalogPath);
}

export function quarantineCatalog(catalogPath: string): string {
    const quarantinePath = newRecoveryDirectoryPath(catalogPath, 'quarantine');
    moveCatalogRecoveryUnit(catalogPath, quarantinePath);
    return quarantinePath.replace(/\\/gu, '/');
}
