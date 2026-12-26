import * as fs from 'node:fs';
import * as path from 'node:path';

const REPO_CLI_SYNC_LOCK_TIMEOUT_MS = 30000;
const REPO_CLI_SYNC_LOCK_STALE_MS = 60000;
const REPO_CLI_SYNC_BACKOFF_BASE_MS = 50;
const REPO_CLI_SYNC_BACKOFF_MULTIPLIER = 2;
const REPO_CLI_SYNC_BACKOFF_MAX_MS = 2000;
const REPO_CLI_SYNC_MAX_RETRIES = 8;
export const PRIMARY_COMPILED_CLI_RELATIVE_PATH = path.join('src', 'bin', 'garda.js');
const PRIMARY_REPO_CLI_RELATIVE_PATH = path.join('bin', 'garda.js');
const PRIMARY_COMPILED_CLI_COMPANION_DIRECTORY = path.join('src', 'bin', 'garda');
const PRIMARY_REPO_CLI_COMPANION_DIRECTORY = path.join('bin', 'garda');
const REPO_CLI_LAUNCHER_MODE = 0o755;
const REPO_CLI_COMPANION_MODE = 0o644;
const REPO_CLI_SYNC_LOCK_NAME = '.garda-cli-sync.lock';

export interface RepoCliSyncFsLike {
    chmodSync: typeof fs.chmodSync;
    existsSync: typeof fs.existsSync;
    mkdirSync: typeof fs.mkdirSync;
    readFileSync: typeof fs.readFileSync;
    readdirSync: typeof fs.readdirSync;
    renameSync: typeof fs.renameSync;
    rmSync: typeof fs.rmSync;
    statSync: typeof fs.statSync;
    writeFileSync: typeof fs.writeFileSync;
}

const DEFAULT_REPO_CLI_SYNC_FS: RepoCliSyncFsLike = fs;
const SOURCE_MAPPING_URL_COMMENT_RE = /(\r?\n)\/\/# sourceMappingURL=[^\r\n]+\.map\s*$/u;

function getErrorCode(error: unknown): string {
    return error != null && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code || '')
        : '';
}

function isRetryableCliSyncError(error: unknown): boolean {
    const errorCode = getErrorCode(error);
    return errorCode === 'EBUSY' || errorCode === 'EPERM' || errorCode === 'EACCES' || errorCode === 'EEXIST';
}

function sleepSync(milliseconds: number): void {
    if (!milliseconds || milliseconds <= 0) {
        return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function safeUnlink(filePath: string, fileSystem: RepoCliSyncFsLike): void {
    try {
        fileSystem.rmSync(filePath, { force: true });
    } catch {
        // best-effort temp cleanup
    }
}

function makeTempCliPath(repoCliPath: string): string {
    return `${repoCliPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
}

export function readFileIfExists(filePath: string, fileSystem: RepoCliSyncFsLike): Buffer | null {
    try {
        return fileSystem.readFileSync(filePath);
    } catch (error: unknown) {
        const errorCode = getErrorCode(error);
        if (errorCode === 'ENOENT') {
            return null;
        }
        throw error;
    }
}

function fileContentMatches(filePath: string, expectedContent: Buffer, fileSystem: RepoCliSyncFsLike): boolean {
    const currentContent = readFileIfExists(filePath, fileSystem);
    return currentContent !== null && Buffer.compare(currentContent, expectedContent) === 0;
}

function fileContentMatchesOrContended(filePath: string, expectedContent: Buffer, fileSystem: RepoCliSyncFsLike): boolean {
    try {
        return fileContentMatches(filePath, expectedContent, fileSystem);
    } catch (error: unknown) {
        if (isRetryableCliSyncError(error)) {
            return false;
        }
        throw error;
    }
}

function collectCliCompanionFiles(rootPath: string, fileSystem: RepoCliSyncFsLike): string[] {
    if (!fileSystem.existsSync(rootPath)) {
        return [];
    }

    const files: string[] = [];
    const visit = (currentPath: string, relativePrefix: string): void => {
        const entries = fileSystem.readdirSync(currentPath, { withFileTypes: true });
        for (const entry of entries) {
            const absolutePath = path.join(currentPath, entry.name);
            const relativePath = relativePrefix ? path.join(relativePrefix, entry.name) : entry.name;
            if (entry.isDirectory()) {
                visit(absolutePath, relativePath);
                continue;
            }
            if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.json'))) {
                files.push(relativePath.split(path.sep).join('/'));
            }
        }
    };

    visit(rootPath, '');
    return files.sort();
}

function cliCompanionDirectoryMatches(
    compiledCompanionDirectory: string,
    repoCompanionDirectory: string,
    fileSystem: RepoCliSyncFsLike
): boolean {
    const compiledFiles = collectCliCompanionFiles(compiledCompanionDirectory, fileSystem);
    const repoFiles = collectCliCompanionFiles(repoCompanionDirectory, fileSystem);
    if (compiledFiles.length !== repoFiles.length) {
        return false;
    }
    for (let index = 0; index < compiledFiles.length; index += 1) {
        const relativePath = compiledFiles[index];
        if (repoFiles[index] !== relativePath) {
            return false;
        }
        const compiledPath = path.join(compiledCompanionDirectory, ...relativePath.split('/'));
        const repoPath = path.join(repoCompanionDirectory, ...relativePath.split('/'));
        const compiledContent = readFileIfExists(compiledPath, fileSystem);
        if (
            compiledContent === null
            || !fileContentMatchesOrContended(repoPath, normalizeRepoCliEntrypointContent(compiledContent), fileSystem)
        ) {
            return false;
        }
    }
    return true;
}

function normalizeRepoCliEntrypointContent(content: Buffer): Buffer {
    const text = content.toString('utf8');
    const normalized = text.replace(SOURCE_MAPPING_URL_COMMENT_RE, '$1');
    return normalized === text ? content : Buffer.from(normalized, 'utf8');
}

function ensureRepoCliFileMode(filePath: string, mode: number, fileSystem: RepoCliSyncFsLike): void {
    if (process.platform === 'win32') {
        return;
    }
    try {
        fileSystem.chmodSync(filePath, mode);
    } catch {
        // Best-effort on filesystems that do not support POSIX modes.
    }
}

function computeBackoffDelay(attempt: number): number {
    const delay = REPO_CLI_SYNC_BACKOFF_BASE_MS * Math.pow(REPO_CLI_SYNC_BACKOFF_MULTIPLIER, attempt);
    const jitter = Math.random() * REPO_CLI_SYNC_BACKOFF_BASE_MS;
    return Math.min(delay + jitter, REPO_CLI_SYNC_BACKOFF_MAX_MS);
}

function isLockStale(lockPath: string): boolean {
    try {
        const stat = fs.statSync(lockPath);
        return (Date.now() - stat.mtimeMs) >= REPO_CLI_SYNC_LOCK_STALE_MS;
    } catch {
        return false;
    }
}

function forceRemoveStaleLock(lockPath: string, fileSystem: RepoCliSyncFsLike): boolean {
    try {
        fileSystem.rmSync(lockPath, { recursive: true, force: true });
        return true;
    } catch {
        return false;
    }
}

function acquireRepoCliSyncLock(lockPath: string, fileSystem: RepoCliSyncFsLike): void {
    const startedAt = Date.now();
    let attempt = 0;
    while (true) {
        try {
            fileSystem.mkdirSync(lockPath);
            return;
        } catch (error: unknown) {
            const errorCode = getErrorCode(error);
            if (errorCode === 'EEXIST') {
                if (isLockStale(lockPath) && forceRemoveStaleLock(lockPath, fileSystem)) {
                    continue;
                }
            } else if (errorCode === 'EPERM' || errorCode === 'EACCES' || errorCode === 'EBUSY') {
                // Retryable Windows contention errors — fall through to backoff
            } else {
                throw error;
            }
            if (Date.now() - startedAt >= REPO_CLI_SYNC_LOCK_TIMEOUT_MS) {
                if (isLockStale(lockPath) && forceRemoveStaleLock(lockPath, fileSystem)) {
                    continue;
                }
                throw new Error(`Timed out acquiring repo CLI sync lock: ${lockPath}`);
            }
            sleepSync(computeBackoffDelay(attempt));
            attempt += 1;
        }
    }
}

function releaseRepoCliSyncLock(lockPath: string, fileSystem: RepoCliSyncFsLike): void {
    for (let attempt = 0; attempt <= 3; attempt += 1) {
        try {
            fileSystem.rmSync(lockPath, { recursive: true, force: true });
            return;
        } catch (error: unknown) {
            const errorCode = getErrorCode(error);
            if ((errorCode === 'EPERM' || errorCode === 'EBUSY' || errorCode === 'EACCES') && attempt < 3) {
                sleepSync(computeBackoffDelay(attempt));
                continue;
            }
            // best-effort lock cleanup — swallow remaining errors
            return;
        }
    }
}

function replaceRepoCliFile(repoCliPath: string, desiredContent: Buffer, mode: number, fileSystem: RepoCliSyncFsLike): void {
    for (let attempt = 0; attempt <= REPO_CLI_SYNC_MAX_RETRIES; attempt += 1) {
        const tempCliPath = makeTempCliPath(repoCliPath);
        try {
            if (fileContentMatchesOrContended(repoCliPath, desiredContent, fileSystem)) {
                ensureRepoCliFileMode(repoCliPath, mode, fileSystem);
                return;
            }

            fileSystem.writeFileSync(tempCliPath, desiredContent);
            ensureRepoCliFileMode(tempCliPath, mode, fileSystem);

            safeUnlink(repoCliPath, fileSystem);
            fileSystem.renameSync(tempCliPath, repoCliPath);
            ensureRepoCliFileMode(repoCliPath, mode, fileSystem);
            return;
        } catch (error: unknown) {
            safeUnlink(tempCliPath, fileSystem);

            if (fileContentMatchesOrContended(repoCliPath, desiredContent, fileSystem)) {
                ensureRepoCliFileMode(repoCliPath, mode, fileSystem);
                return;
            }
            if (!isRetryableCliSyncError(error) || attempt >= REPO_CLI_SYNC_MAX_RETRIES) {
                throw error;
            }
            sleepSync(computeBackoffDelay(attempt));
        }
    }
}

function replaceRepoCliCompanionDirectory(
    compiledCompanionDirectory: string,
    repoCompanionDirectory: string,
    fileSystem: RepoCliSyncFsLike
): void {
    const companionFiles = collectCliCompanionFiles(compiledCompanionDirectory, fileSystem);
    const expectedCompanionFiles = new Set(companionFiles);
    for (const relativePath of companionFiles) {
        const sourcePath = path.join(compiledCompanionDirectory, ...relativePath.split('/'));
        const destinationPath = path.join(repoCompanionDirectory, ...relativePath.split('/'));
        const sourceContent = normalizeRepoCliEntrypointContent(fileSystem.readFileSync(sourcePath));
        fileSystem.mkdirSync(path.dirname(destinationPath), { recursive: true });
        replaceRepoCliFile(destinationPath, sourceContent, REPO_CLI_COMPANION_MODE, fileSystem);
    }

    for (const relativePath of collectCliCompanionFiles(repoCompanionDirectory, fileSystem)) {
        if (expectedCompanionFiles.has(relativePath)) {
            continue;
        }
        fileSystem.rmSync(path.join(repoCompanionDirectory, ...relativePath.split('/')), { force: true });
    }
}

export function syncRepoCliEntrypoint(compiledRoot: string, repoRoot: string, fileSystem: RepoCliSyncFsLike = DEFAULT_REPO_CLI_SYNC_FS): string {
    const primaryCompiledPath = path.join(compiledRoot, PRIMARY_COMPILED_CLI_RELATIVE_PATH);
    if (!fileSystem.existsSync(primaryCompiledPath)) {
        throw new Error(`Compiled CLI launcher not found: ${primaryCompiledPath}`);
    }

    const repoCliPath = path.join(repoRoot, PRIMARY_REPO_CLI_RELATIVE_PATH);
    const compiledCompanionDirectory = path.join(compiledRoot, PRIMARY_COMPILED_CLI_COMPANION_DIRECTORY);
    const repoCompanionDirectory = path.join(repoRoot, PRIMARY_REPO_CLI_COMPANION_DIRECTORY);

    // Fast no-op path: skip lock acquisition when entrypoint is already up-to-date
    const compiledCliContentForCheck = readFileIfExists(primaryCompiledPath, fileSystem);
    const desiredCliContentForCheck = compiledCliContentForCheck === null
        ? null
        : normalizeRepoCliEntrypointContent(compiledCliContentForCheck);
    if (
        desiredCliContentForCheck !== null
        && fileContentMatchesOrContended(repoCliPath, desiredCliContentForCheck, fileSystem)
        && cliCompanionDirectoryMatches(compiledCompanionDirectory, repoCompanionDirectory, fileSystem)
    ) {
        ensureRepoCliFileMode(repoCliPath, REPO_CLI_LAUNCHER_MODE, fileSystem);
        if (process.platform !== 'win32') {
            for (const relativePath of collectCliCompanionFiles(repoCompanionDirectory, fileSystem)) {
                ensureRepoCliFileMode(
                    path.join(repoCompanionDirectory, ...relativePath.split('/')),
                    REPO_CLI_COMPANION_MODE,
                    fileSystem
                );
            }
        }
        return repoCliPath;
    }

    const repoCliLockPath = path.join(path.dirname(repoCliPath), REPO_CLI_SYNC_LOCK_NAME);
    fileSystem.mkdirSync(path.dirname(repoCliPath), { recursive: true });
    acquireRepoCliSyncLock(repoCliLockPath, fileSystem);
    try {
        const compiledCliContent = normalizeRepoCliEntrypointContent(fileSystem.readFileSync(primaryCompiledPath));
        replaceRepoCliCompanionDirectory(compiledCompanionDirectory, repoCompanionDirectory, fileSystem);
        replaceRepoCliFile(repoCliPath, compiledCliContent, REPO_CLI_LAUNCHER_MODE, fileSystem);
    } finally {
        releaseRepoCliSyncLock(repoCliLockPath, fileSystem);
    }

    return repoCliPath;
}
