import * as fs from 'node:fs';
import * as path from 'node:path';
import { filterUntrackedBuildOutputPaths } from '../../core/build-output-paths';
import { createGitPathSelector, runGit } from '../../core/git-helpers';
import { splitNulRecords } from '../../core/git-path-output';
import { DEFAULT_GIT_TIMEOUT_MS } from '../../core/subprocess';
import { normalizePath } from '../shared/helpers';

export const SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS = 1024 * 1024;
export const SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS = 1024 * 1024;

function resolveGitRelativePath(gitRoot: string, relativeFile: string): string | null {
    const normalizedFile = normalizePath(relativeFile);
    if (
        !normalizedFile
        || normalizedFile === '.'
        || normalizedFile === '..'
        || normalizedFile.startsWith('../')
        || normalizedFile.endsWith('/..')
        || normalizedFile.includes('/../')
        || normalizedFile.startsWith(':')
        || path.isAbsolute(normalizedFile)
    ) {
        return null;
    }
    const resolvedGitRoot = path.resolve(gitRoot);
    const resolvedPath = path.resolve(resolvedGitRoot, normalizedFile);
    const relativeFromRoot = path.relative(resolvedGitRoot, resolvedPath);
    if (!relativeFromRoot || relativeFromRoot.startsWith('..') || path.isAbsolute(relativeFromRoot)) {
        return null;
    }
    return resolvedPath;
}

function listUntrackedFiles(gitRoot: string, pathspecs: string[]): string[] {
    // The whole listing is filtered here, so a long list never reaches the command line.
    const selected = pathspecs.length > 0
        ? createGitPathSelector(pathspecs.map((pathspec) => pathspec.replace(/^:\(literal\)/u, '')))
        : () => true;
    const output = splitNulRecords(runGit(gitRoot, ['ls-files', '-z', '--others', '--exclude-standard'], {
        maxBuffer: 50 * 1024 * 1024, timeoutMs: DEFAULT_GIT_TIMEOUT_MS
    })).filter(selected);
    return filterUntrackedBuildOutputPaths(gitRoot, output)
        .map((entry) => normalizePath(entry))
        .filter((entry) => entry.length > 0);
}

export function readUntrackedFileBody(gitRoot: string, relativeFile: string, maxChars: number): { body: string; mode: string; truncated: boolean; noFinalNewline?: boolean } | null {
    const absolutePath = resolveGitRelativePath(gitRoot, relativeFile);
    if (!absolutePath) {
        return null;
    }
    try {
        const stat = fs.lstatSync(absolutePath);
        if (stat.isSymbolicLink()) {
            return {
                mode: '120000',
                body: '+[untracked file content omitted: symbolic_link]',
                truncated: false
            };
        }
        if (!stat.isFile()) {
            return null;
        }
        const effectiveMaxChars = Math.max(0, maxChars);
        const file = fs.openSync(absolutePath, 'r');
        let content = '';
        let truncated = false;
        try {
            const buffer = Buffer.alloc(Math.min(stat.size, effectiveMaxChars + 4096));
            const bytesRead = fs.readSync(file, buffer, 0, buffer.length, 0);
            const bytes = buffer.subarray(0, bytesRead);
            let rawContent: string;
            try {
                if (bytes.includes(0)) throw new TypeError('Binary content');
                rawContent = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: bytesRead < stat.size });
            } catch {
                return { mode: '100644', body: '+[untracked file content omitted: binary]', truncated: false };
            }
            content = rawContent.slice(0, effectiveMaxChars);
            truncated = rawContent.length > effectiveMaxChars || stat.size > bytesRead;
        } finally {
            fs.closeSync(file);
        }
        const truncatedMarker = truncated
            ? `\n+[untracked file content truncated: ${stat.size} bytes exceeds scoped-diff untracked limit]`
            : '';
        return {
            mode: '100644',
            noFinalNewline: !truncated && !!content && !content.endsWith('\n'),
            body: `${content.split(/\r?\n/).map((line) => `+${line}`).join('\n')}${truncatedMarker}`,
            truncated
        };
    } catch {
        return null;
    }
}

export function buildUntrackedDiff(gitRoot: string, pathspecs: string[]): { text: string; files: string[]; truncated: boolean } {
    const untrackedFiles = listUntrackedFiles(gitRoot, pathspecs);
    const chunks: string[] = [];
    const includedFiles: string[] = [];
    let outputCharCount = 0;
    let truncated = false;
    for (const relativeFile of untrackedFiles) {
        const remainingChars = SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS - outputCharCount - (chunks.length ? 1 : 0);
        const header = (mode: string) => [
            `diff --git a/${relativeFile} b/${relativeFile}`,
            `new file mode ${mode}`,
            '--- /dev/null',
            `+++ b/${relativeFile}`
        ].join('\n');
        const hunkHeader = (lines: number) => `\n@@ -0,0 +1,${lines} @@\n`;
        const bodyBudget = remainingChars - header('100644').length - hunkHeader(remainingChars).length;
        if (bodyBudget <= 0) {
            truncated = true;
            break;
        }
        const markerReserveChars = 256;
        const fileBody = readUntrackedFileBody(
            gitRoot,
            relativeFile,
            Math.min(SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS, Math.max(0, bodyBudget - markerReserveChars))
        );
        if (!fileBody) {
            continue;
        }
        // The last split segment after a terminal newline (also the sole segment of an empty file) is not an added line.
        const added = fileBody.body.replace(/(?:^|\n)\+$/u, '');
        const body = added.slice(0, bodyBudget).replace(/\n$/u, '');
        const marker = fileBody.noFinalNewline && body === added ? '\n\\ No newline at end of file' : '';
        const hunk = body ? hunkHeader(body.split('\n').length) + body + marker : '';
        const chunk = header(fileBody.mode) + hunk;
        chunks.push(chunk);
        outputCharCount += chunk.length + (chunks.length > 1 ? 1 : 0);
        truncated = truncated || fileBody.truncated || body.length < added.length;
        includedFiles.push(relativeFile);
    }
    return {
        text: chunks.join('\n'),
        files: includedFiles,
        truncated
    };
}
