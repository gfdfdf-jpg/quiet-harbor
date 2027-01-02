import * as fs from 'node:fs';
import * as path from 'node:path';
import { stringSha256 } from '../../gate-runtime/hash';
import { fileSha256, normalizePath } from '../shared/helpers';

function readTextFileBounded(filePath: string, maxChars: number): {
    text: string | null;
    charCount: number;
    truncated: boolean;
    skippedReason?: string | null;
} {
    try {
        const stat = fs.lstatSync(filePath);
        if (stat.isSymbolicLink()) {
            return { text: null, charCount: 0, truncated: false, skippedReason: 'symbolic_link' };
        }
        if (!stat.isFile() || stat.size === 0) {
            return { text: null, charCount: 0, truncated: false };
        }
        const file = fs.openSync(filePath, 'r');
        try {
            const buffer = Buffer.alloc(Math.min(stat.size, maxChars + 4096));
            const bytesRead = fs.readSync(file, buffer, 0, buffer.length, 0);
            const text = buffer.subarray(0, bytesRead).toString('utf8');
            const truncated = text.length > maxChars || stat.size > bytesRead;
            const boundedText = text.slice(0, maxChars);
            return {
                text: boundedText.length > 0 ? boundedText : null,
                charCount: Math.max(stat.size, text.length),
                truncated
            };
        } finally {
            fs.closeSync(file);
        }
    } catch {
        return { text: null, charCount: 0, truncated: false };
    }
}

function resolveRepoRelativePath(repoRoot: string, relativeFile: string): string | null {
    const resolvedRoot = path.resolve(repoRoot);
    const resolvedPath = path.resolve(resolvedRoot, relativeFile);
    const relativeFromRoot = path.relative(resolvedRoot, resolvedPath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return null;
    }
    try {
        const stat = fs.lstatSync(resolvedPath);
        if (stat.isSymbolicLink()) {
            return resolvedPath;
        }
        const realRoot = fs.realpathSync.native(resolvedRoot);
        const realPath = fs.realpathSync.native(resolvedPath);
        const realRelativeFromRoot = path.relative(realRoot, realPath);
        if (!realRelativeFromRoot || realRelativeFromRoot.startsWith('..') || path.isAbsolute(realRelativeFromRoot)) {
            return null;
        }
        return resolvedPath;
    } catch {
        return null;
    }
}

export function isReviewableExplicitWorktreeFile(repoRoot: string, relativeFile: string, trackedFiles: Set<string>): boolean {
    const absolutePath = resolveRepoRelativePath(repoRoot, relativeFile);
    if (!absolutePath || trackedFiles.has(normalizePath(relativeFile))) {
        return false;
    }
    try {
        const stat = fs.lstatSync(absolutePath);
        return stat.isFile() || stat.isSymbolicLink();
    } catch {
        return false;
    }
}

/** Shows untracked files as added files within one shared character budget. */
export function renderUntrackedFileDiff(
    repoRoot: string,
    untrackedFiles: readonly string[],
    maxChars: number
): { text: string | null; charCount: number; truncated: boolean } {
    const chunks: string[] = [];
    let charCount = 0;
    let truncated = false;
    for (const relativeFile of untrackedFiles) {
        const absolutePath = resolveRepoRelativePath(repoRoot, relativeFile);
        const content = absolutePath
            ? readTextFileBounded(absolutePath, Math.max(0, maxChars - charCount))
            : { text: null, charCount: 0, truncated: false, skippedReason: 'outside_repo' };
        const fileMode = content.skippedReason === 'symbolic_link' ? '120000' : '100644';
        const header = `diff --git a/${relativeFile} b/${relativeFile}\nnew file mode ${fileMode}\n--- /dev/null\n+++ b/${relativeFile}\n`;
        const body = content.text
            ? content.text.split('\n').map((line) => `+${line}`).join('\n')
            : content.skippedReason
                ? `+[untracked file content omitted: ${content.skippedReason}]`
            : '';
        const chunk = `${header}${body}`;
        chunks.push(chunk);
        charCount += chunk.length;
        truncated = truncated || content.truncated || charCount >= maxChars;
        if (charCount >= maxChars) {
            break;
        }
    }
    const text = chunks.join('\n').slice(0, maxChars);
    return { text: text || null, charCount, truncated };
}

export function readWorktreeFileFingerprintEntry(
    resolvedRoot: string,
    realRoot: string | null,
    relativeFile: string
): Record<string, unknown> {
    const absolutePath = path.resolve(resolvedRoot, relativeFile);
    const relativeFromRoot = path.relative(resolvedRoot, absolutePath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return { path: relativeFile, status: 'outside_repo' };
    }
    try {
        const stat = fs.lstatSync(absolutePath);
        const base = {
            path: relativeFile,
            mode: stat.mode,
            size: stat.size,
            mtime_ms: stat.mtimeMs,
            ctime_ms: stat.ctimeMs
        };
        if (stat.isSymbolicLink()) {
            return {
                ...base,
                status: 'symbolic_link',
                link_sha256: stringSha256(fs.readlinkSync(absolutePath)) || null
            };
        }
        if (realRoot) {
            const realPath = fs.realpathSync.native(absolutePath);
            const realRelativeFromRoot = path.relative(realRoot, realPath);
            if (!realRelativeFromRoot || realRelativeFromRoot.startsWith('..') || path.isAbsolute(realRelativeFromRoot)) {
                return { ...base, status: 'outside_repo' };
            }
        }
        if (stat.isFile()) {
            return {
                ...base,
                status: 'file',
                sha256: fileSha256(absolutePath) || null
            };
        }
        if (stat.isDirectory()) {
            return { ...base, status: 'directory' };
        }
        return { ...base, status: 'special' };
    } catch {
        return { path: relativeFile, status: 'missing' };
    }
}
