import * as fs from 'node:fs';
import * as path from 'node:path';
import { isLowNoiseRuntimeWritesEnabled } from '../gate-runtime/derived-runtime-writes';

export const DEFAULT_METRICS_MAX_LINES = 2000;

// Chunk size for streaming file reads (64 KB balances syscall count vs memory)
const STREAM_CHUNK_SIZE = 64 * 1024;

const METRICS_LOCK_STALE_MS = 30 * 1000;
const METRICS_LOCK_WAIT_MS = 1000;
const METRICS_LOCK_RETRY_MS = 10;
const METRICS_LOCK_OWNER_FILE = 'owner.json';

function nowUtc(): string {
    return new Date().toISOString();
}

function sleepSync(ms: number): void {
    if (ms <= 0) return;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function metricsLockPath(metricsPath: string): string {
    return `${metricsPath}.lock`;
}

function removeDirectoryBestEffort(dirPath: string): void {
    try {
        fs.rmSync(dirPath, { recursive: true, force: true });
    } catch {
        // best-effort
    }
}

function isProcessAlive(pid: unknown): boolean {
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
        return false;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function readMetricsLockOwner(lockPath: string): Record<string, unknown> | null {
    try {
        const parsed = JSON.parse(fs.readFileSync(path.join(lockPath, METRICS_LOCK_OWNER_FILE), 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

function isMetricsLockStale(lockPath: string): boolean {
    try {
        const owner = readMetricsLockOwner(lockPath);
        if (owner && isProcessAlive(owner.pid)) {
            return false;
        }
        let observedMtimeMs = fs.statSync(lockPath).mtimeMs;
        try {
            observedMtimeMs = Math.max(
                observedMtimeMs,
                fs.statSync(path.join(lockPath, METRICS_LOCK_OWNER_FILE)).mtimeMs
            );
        } catch {
            // owner metadata is diagnostic; the lock directory still carries staleness.
        }
        return Date.now() - observedMtimeMs > METRICS_LOCK_STALE_MS;
    } catch {
        return false;
    }
}

function acquireMetricsFileLock(metricsPath: string): string | null {
    const lockPath = metricsLockPath(metricsPath);
    const startedAt = Date.now();
    try {
        fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
    } catch {
        return null;
    }
    while (Date.now() - startedAt <= METRICS_LOCK_WAIT_MS) {
        try {
            fs.mkdirSync(lockPath);
            try {
                fs.writeFileSync(path.join(lockPath, METRICS_LOCK_OWNER_FILE), JSON.stringify({
                    pid: process.pid,
                    started_at_utc: nowUtc()
                }), 'utf8');
            } catch {
                // lock directory is the ownership primitive; owner metadata is diagnostic only
            }
            return lockPath;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST') {
                return null;
            }
            if (isMetricsLockStale(lockPath)) {
                removeDirectoryBestEffort(lockPath);
                continue;
            }
            sleepSync(METRICS_LOCK_RETRY_MS);
        }
    }
    return null;
}

export function withMetricsFileLock<T>(metricsPath: string, fallback: T, callback: () => T): T {
    const lockPath = acquireMetricsFileLock(metricsPath);
    if (!lockPath) {
        return fallback;
    }
    try {
        return callback();
    } finally {
        removeDirectoryBestEffort(lockPath);
    }
}

export function writeFileAtomic(filePath: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tempPath = path.join(
        path.dirname(filePath),
        `.${path.basename(filePath)}.${process.pid}.${Date.now()}.tmp`
    );
    try {
        fs.writeFileSync(tempPath, content);
        fs.renameSync(tempPath, filePath);
    } catch (error) {
        try { fs.rmSync(tempPath, { force: true }); } catch { /* best-effort */ }
        throw error;
    }
}

/**
 * Count non-empty lines in a file using chunked streaming reads.
 * Avoids loading the entire file into memory.
 */
export function countFileLinesStreaming(filePath: string): number {
    let fd: number;
    try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile() || stat.size === 0) return 0;
        fd = fs.openSync(filePath, 'r');
    } catch {
        return 0;
    }
    try {
        const buf = Buffer.alloc(STREAM_CHUNK_SIZE);
        let count = 0;
        let lineHasContent = false;
        let position = 0;
        while (true) {
            const bytesRead = fs.readSync(fd, buf, 0, buf.length, position);
            if (bytesRead === 0) break;
            for (let i = 0; i < bytesRead; i++) {
                if (buf[i] !== 0x0A) {
                    lineHasContent = true;
                    continue;
                }
                if (lineHasContent) count++;
                lineHasContent = false;
            }
            position += bytesRead;
        }
        if (lineHasContent) count++;
        return count;
    } finally {
        fs.closeSync(fd);
    }
}

/** The offset just after the given number of non-empty lines, or 0 when the file holds fewer complete lines. */
function findOffsetAfterLines(fd: number, fileSize: number, lineCount: number): number {
    const buf = Buffer.alloc(STREAM_CHUNK_SIZE);
    let passed = 0;
    let position = 0;
    let lineHasContent = false;
    while (position < fileSize) {
        const bytesRead = fs.readSync(fd, buf, 0, buf.length, position);
        if (bytesRead === 0) break;
        for (let i = 0; i < bytesRead; i++) {
            if (buf[i] !== 0x0A) {
                lineHasContent = true;
                continue;
            }
            if (lineHasContent) passed++;
            if (lineHasContent && passed >= lineCount) return position + i + 1;
            lineHasContent = false;
        }
        position += bytesRead;
    }
    return 0;
}

/**
 * Prune metrics JSONL file to retain at most `maxLines` recent non-empty lines.
 * Uses streaming reads to avoid loading the entire file into memory.
 * When `knownLineCount` is provided (e.g. from a prior streaming count plus
 * appended entries), the re-count is skipped entirely.
 */
export function pruneMetricsFileUnlocked(
    metricsPath: string,
    maxLines: number = DEFAULT_METRICS_MAX_LINES,
    knownLineCount?: number
): { pruned: boolean; linesBefore: number; linesAfter: number } {
    if (!fs.existsSync(metricsPath)) {
        return { pruned: false, linesBefore: 0, linesAfter: 0 };
    }

    const linesBefore = knownLineCount ?? countFileLinesStreaming(metricsPath);

    if (linesBefore <= maxLines) {
        return { pruned: false, linesBefore, linesAfter: linesBefore };
    }

    const linesToSkip = linesBefore - maxLines;

    let fd: number;
    try {
        fd = fs.openSync(metricsPath, 'r');
    } catch {
        return { pruned: false, linesBefore, linesAfter: linesBefore };
    }

    try {
        const fileSize = fs.fstatSync(fd).size;
        const cutOffset = findOffsetAfterLines(fd, fileSize, linesToSkip);
        const tailSize = Math.max(0, fileSize - cutOffset);
        const tail = Buffer.alloc(tailSize);
        if (tailSize > 0) {
            fs.readSync(fd, tail, 0, tailSize, cutOffset);
        }
        fs.closeSync(fd);

        try {
            writeFileAtomic(metricsPath, tail);
        } catch {
            return { pruned: false, linesBefore, linesAfter: linesBefore };
        }
        return { pruned: true, linesBefore, linesAfter: tailSize > 0 ? maxLines : 0 };
    } catch {
        try { fs.closeSync(fd); } catch { /* already closed or invalid */ }
        return { pruned: false, linesBefore, linesAfter: linesBefore };
    }
}

export function pruneMetricsFile(
    metricsPath: string,
    maxLines: number = DEFAULT_METRICS_MAX_LINES,
    knownLineCount?: number
): { pruned: boolean; linesBefore: number; linesAfter: number } {
    if (!fs.existsSync(metricsPath)) {
        return { pruned: false, linesBefore: 0, linesAfter: 0 };
    }

    return withMetricsFileLock(
        metricsPath,
        { pruned: false, linesBefore: 0, linesAfter: 0 },
        () => pruneMetricsFileUnlocked(metricsPath, maxLines, knownLineCount)
    );
}

export function appendMetricLinesUnlocked(metricsPath: string, lines: string[]): boolean {
    if (!metricsPath || lines.length === 0) return true;
    try {
        fs.mkdirSync(path.dirname(metricsPath), { recursive: true });
        fs.appendFileSync(metricsPath, lines.join('\n') + '\n', 'utf8');
        return true;
    } catch {
        // best-effort
        return false;
    }
}

export function appendMetricJsonLines(metricsPath: string, entries: readonly Record<string, unknown>[]): boolean {
    if (!metricsPath || entries.length === 0) return true;
    if (isLowNoiseRuntimeWritesEnabled()) return true;
    const lines = entries.map(entry => JSON.stringify(entry));
    return withMetricsFileLock(metricsPath, false, () => appendMetricLinesUnlocked(metricsPath, lines));
}
