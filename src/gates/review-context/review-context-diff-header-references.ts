import { extractFilePathFromDiffLine } from '../../gate-runtime/scoped-diff';
import { normalizePath } from '../shared/helpers';

function extractUnifiedDiffMarkerPath(line: string, marker: '---' | '+++'): string | null {
    const prefix = `${marker} `;
    if (!line.startsWith(prefix)) {
        return null;
    }

    const rawPath = line.substring(prefix.length).split('\t')[0];
    if (rawPath === '/dev/null') {
        return null;
    }
    if (rawPath.startsWith('a/') || rawPath.startsWith('b/')) {
        return normalizePath(rawPath.substring(2));
    }
    return '';
}

function parseUnifiedDiffHunkCounts(line: string): { oldRemaining: number; newRemaining: number } | null {
    const match = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (!match) {
        return null;
    }
    return {
        oldRemaining: match[1] == null ? 1 : Number(match[1]),
        newRemaining: match[2] == null ? 1 : Number(match[2])
    };
}

function consumeUnifiedDiffHunkLine(
    line: string,
    counts: { oldRemaining: number; newRemaining: number }
): { oldRemaining: number; newRemaining: number } {
    if (line.startsWith('\\')) {
        return counts;
    }
    if (line.startsWith(' ')) {
        return {
            oldRemaining: Math.max(0, counts.oldRemaining - 1),
            newRemaining: Math.max(0, counts.newRemaining - 1)
        };
    }
    if (line.startsWith('-')) {
        return {
            oldRemaining: Math.max(0, counts.oldRemaining - 1),
            newRemaining: counts.newRemaining
        };
    }
    if (line.startsWith('+')) {
        return {
            oldRemaining: counts.oldRemaining,
            newRemaining: Math.max(0, counts.newRemaining - 1)
        };
    }
    return counts;
}

export function collectDiffHeaderReferencedFiles(
    diffText: string,
    expectedFileSet: ReadonlySet<string>
): { filePaths: string[]; unparseableCount: number } {
    const filePaths = new Set<string>();
    let unparseableCount = 0;
    let hunkCounts: { oldRemaining: number; newRemaining: number } | null = null;
    let currentDiffPath: string | null = null;
    let beforeFirstHunkInCurrentBlock = false;
    const lines = diffText
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .split('\n');

    for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (line.startsWith('diff --git ')) {
            const diffPath = normalizePath(extractFilePathFromDiffLine(line));
            if (diffPath) {
                filePaths.add(diffPath);
            } else {
                unparseableCount++;
            }
            currentDiffPath = diffPath || null;
            beforeFirstHunkInCurrentBlock = true;
            hunkCounts = null;
            continue;
        }

        const nextHunkCounts = parseUnifiedDiffHunkCounts(line);
        if (nextHunkCounts) {
            beforeFirstHunkInCurrentBlock = false;
            hunkCounts = nextHunkCounts;
            continue;
        }

        if (hunkCounts && (hunkCounts.oldRemaining > 0 || hunkCounts.newRemaining > 0)) {
            hunkCounts = consumeUnifiedDiffHunkLine(line, hunkCounts);
            continue;
        }

        const previousLine = index > 0 ? lines[index - 1] : '';
        const nextLine = index + 1 < lines.length ? lines[index + 1] : '';
        if (line.startsWith('--- ') && nextLine.startsWith('+++ ')) {
            const oldPath = extractUnifiedDiffMarkerPath(line, '---');
            const newPath = extractUnifiedDiffMarkerPath(nextLine, '+++');
            if (oldPath === '' || newPath === '') {
                unparseableCount++;
                index++;
                continue;
            }

            const pairPaths = [oldPath, newPath]
                .filter((filePath): filePath is string => filePath != null);
            const currentFilePath = currentDiffPath;
            const pairBelongsToCurrentDiffHeader = beforeFirstHunkInCurrentBlock
                && currentFilePath != null
                && expectedFileSet.has(currentFilePath)
                && (newPath === currentFilePath || (newPath == null && oldPath === currentFilePath));
            if (pairBelongsToCurrentDiffHeader && currentFilePath != null) {
                filePaths.add(currentFilePath);
            } else {
                pairPaths.forEach((filePath) => filePaths.add(filePath));
            }
            index++;
            continue;
        }

        if (line.startsWith('+++ ') && !previousLine.startsWith('--- ')) {
            const markerPath = extractUnifiedDiffMarkerPath(line, '+++');
            if (markerPath === '') {
                unparseableCount++;
            } else if (markerPath != null) {
                filePaths.add(markerPath);
            }
            continue;
        }
    }

    return {
        filePaths: [...filePaths].sort(),
        unparseableCount
    };
}
