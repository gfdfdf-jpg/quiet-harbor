import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface ReviewEvidenceLineCount {
    count: number;
    source: 'current' | 'head' | 'bound-snapshot' | 'reviewed';
}

export interface ReviewEvidenceLineOptions {
    repoRoot?: string;
    evidenceSnapshotCommit?: string;
    reviewedText?: ReadonlyMap<string, string>;
}

function countReviewEvidenceLines(content: string): number {
    const lines = content.replace(/\r\n?/gu, '\n').split('\n');
    if (lines.at(-1) === '') {
        lines.pop();
    }
    // An empty file has no lines, but a review must still be able to point at it as `file:1`.
    return Math.max(lines.length, 1);
}

export function createChangedFileLineCountResolver(
    options: ReviewEvidenceLineOptions = {}
): (filePath: string) => ReviewEvidenceLineCount | null {
    const lineCountCache = new Map<string, ReviewEvidenceLineCount | null>();
    return (filePath: string): ReviewEvidenceLineCount | null => {
        if (!options.repoRoot) {
            return null;
        }
        if (lineCountCache.has(filePath)) {
            return lineCountCache.get(filePath) || null;
        }
        const repoRoot = path.resolve(options.repoRoot);
        const resolvedPath = path.resolve(repoRoot, filePath);
        const relativePath = path.relative(repoRoot, resolvedPath);
        if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
            lineCountCache.set(filePath, null);
            return null;
        }
        const reviewed = options.reviewedText?.get(filePath);
        if (reviewed !== undefined) {
            const result = { count: countReviewEvidenceLines(reviewed), source: 'reviewed' as const };
            lineCountCache.set(filePath, result);
            return result;
        }
        try {
            const result = {
                count: countReviewEvidenceLines(fs.readFileSync(resolvedPath, 'utf8')),
                source: 'current' as const
            };
            lineCountCache.set(filePath, result);
            return result;
        } catch {
            try {
                const evidenceSnapshotCommit = String(options.evidenceSnapshotCommit || '').trim();
                const hasBoundSnapshot = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(evidenceSnapshotCommit);
                const snapshotContent = execFileSync(
                    'git',
                    ['show', `${hasBoundSnapshot ? evidenceSnapshotCommit : 'HEAD'}:${filePath}`],
                    {
                        cwd: repoRoot,
                        maxBuffer: 8 * 1024 * 1024,
                        encoding: 'utf8',
                        stdio: ['ignore', 'pipe', 'ignore']
                    }
                );
                const result = {
                    count: countReviewEvidenceLines(snapshotContent),
                    source: hasBoundSnapshot ? 'bound-snapshot' as const : 'head' as const
                };
                lineCountCache.set(filePath, result);
                return result;
            } catch {
                lineCountCache.set(filePath, null);
                return null;
            }
        }
    };
}

export function formatReviewEvidenceLineCountSource(source: ReviewEvidenceLineCount['source']): string {
    if (source === 'reviewed') return 'reviewed file';
    return source === 'head'
        ? 'deleted-file HEAD snapshot'
        : source === 'bound-snapshot'
        ? 'authenticated pre-change snapshot'
        : 'current file';
}
