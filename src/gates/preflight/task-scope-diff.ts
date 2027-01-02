import { parseUnifiedDiff, type DiffFileBlock } from '../../gate-runtime/scoped-diff';
import { parseSplitCheckpointDetectionSource } from '../split-required/split-checkpoint-scope';
import type { WorkspaceSnapshot } from '../workspace/workspace-snapshot-cache';
import { runGitDiffWithTargetArgs, toLiteralGitPathspecs } from './scoped-diff-git';
import {
    readUntrackedFileBody,
    SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS,
    SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS
} from './scoped-diff-untracked';

export function readClassificationChangedLines(repoRoot: string, snapshot: WorkspaceSnapshot) {
    return readClassificationDiff(repoRoot, snapshot).changedLinesByFile;
}

export function readClassificationDiff(repoRoot: string, snapshot: WorkspaceSnapshot) {
    const descriptionOnly = new Set<string>();
    const changedLines = new Map<string, string[]>();
    for (const block of readTaskScopeDiff(repoRoot, snapshot)) {
        const lines = block.hunks.flatMap(hunk => hunk.lines.filter(line => /^[+-]/u.test(line)));
        if (/(?:^|\/)package\.json$/u.test(block.filePath)
            && !changedLines.has(block.filePath) && replacesRootDescription(block, lines)) {
            descriptionOnly.add(block.filePath);
        } else {
            descriptionOnly.delete(block.filePath);
        }
        changedLines.set(block.filePath, [...(changedLines.get(block.filePath) ?? []), ...lines]);
    }
    return { changedLinesByFile: changedLines, descriptionOnly };
}

// Use only the selected Git diff, including staged/checkpoint snapshots. A prefix that
// cannot be closed as a root object is insufficient proof (e.g. scripts.description).
function replacesRootDescription(block: DiffFileBlock, lines: string[]): boolean {
    const [hunk] = block.hunks;
    if (block.hunks.length !== 1 || !/^@@ -1(?:,|\s)/u.test(hunk.header)
        || lines.length !== 2 || !lines[0].startsWith('-') || !lines[1].startsWith('+')
        || !lines.every(line => /^[+-]\s*"description"\s*:\s*"(?:[^"\\]|\\.)*"\s*,?\s*$/u.test(line))
        || lines[0].trimEnd().endsWith(',') !== lines[1].trimEnd().endsWith(',')) return false;
    const prefix = hunk.lines.slice(0, hunk.lines.indexOf(lines[0])).map(line => line.slice(1)).join('\n');
    try {
        const root = JSON.parse(prefix + lines[0].slice(1).replace(/,\s*$/u, '') + '}');
        return typeof root.description === 'string';
    } catch { return false; }
}

export function readTaskScopeDiff(repoRoot: string, snapshot: WorkspaceSnapshot): DiffFileBlock[] {
    const files = new Set(snapshot.changed_files);
    if (files.size === 0) return [];

    // Only the scope and both sides of each whole-repository rename touching it are diffed, so Git pairs each renamed
    // destination with its source instead of reporting the entire destination as added; the blocks are filtered below.
    const checkpoint = parseSplitCheckpointDetectionSource(snapshot.detection_source);
    const target = checkpoint ? [checkpoint.base_commit, checkpoint.checkpoint_commit]
        : [snapshot.use_staged ? '--cached' : 'HEAD'];
    const diff = runGitDiffWithTargetArgs(repoRoot, [
        '--relative', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
        '--output-indicator-new=+', '--output-indicator-old=-', '--output-indicator-context= ', ...target
    ], (renamePairs) => {
        const selected = new Set(files);
        for (const pair of renamePairs) if (pair.some(side => files.has(side))) pair.forEach(side => selected.add(side));
        return toLiteralGitPathspecs([...selected]);
    }, 'git classification diff');
    const blocks = parseUnifiedDiff(diff).filter(block => files.has(block.filePath) && !block.headerLines.some(line =>
        /^(?:Binary files |GIT binary patch$|(?:index |new file mode |deleted file mode )[^\n]*\b120000$)/u.test(line)));

    let remainingChars = SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS;
    for (const file of snapshot.git_change_classification?.untracked_files ?? []) {
        if (remainingChars <= 0) break;
        if (!files.has(file)) continue;
        const body = readUntrackedFileBody(repoRoot, file, Math.min(remainingChars, SCOPED_DIFF_UNTRACKED_FILE_MAX_CHARS));
        if (!body) continue;
        remainingChars -= body.body.length;
        if (body.truncated || body.body.startsWith('+[untracked file content omitted:')) continue;
        const lines = body.body.split('\n');
        blocks.push({ filePath: file, headerLines: [], hunks: [{ header: `@@ -0,0 +1,${lines.length} @@`, lines }] });
    }
    return blocks;
}
