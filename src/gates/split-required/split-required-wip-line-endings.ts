import type { SplitRequiredWipTrackedFileEvidence } from './split-required-wip-contracts';
import { readStableRepoFile, sha256Buffer } from './split-required-wip-capture-files';
import { writeRepoFileReplacingRegular } from './split-required-wip-restore-file-mutation';

// Git patches describe normalized blobs. Keep just the information lost on checkout.
export function captureLineEndings(bytes: Buffer): string | undefined {
    if (bytes.includes(0) || !bytes.includes(10)) return undefined;
    let count = 0;
    let crlf = 0;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== 10) continue;
        count++;
        if (bytes[i - 1] === 13) crlf++;
    }
    if (!crlf || crlf === count) return crlf ? 'crlf' : 'lf';
    const bits = Buffer.alloc(Math.ceil(count / 8));
    let line = 0;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] !== 10) continue;
        if (bytes[i - 1] === 13) bits[line >> 3] |= 1 << (line & 7);
        line++;
    }
    return 'mixed:' + bits.toString('base64');
}

export function originalLineEndings(bytes: Buffer, entry: SplitRequiredWipTrackedFileEvidence): Buffer {
    const layout = entry.worktree_eol;
    if (!layout || sha256Buffer(bytes) === entry.worktree_sha256) return bytes;
    const mixed = layout.startsWith('mixed:') ? Buffer.from(layout.slice(6), 'base64') : null;
    const result = Buffer.allocUnsafe(bytes.length * 2);
    let line = 0;
    let end = 0;
    for (let i = 0; i < bytes.length; i++) {
        if (bytes[i] === 10) {
            if (bytes[i - 1] === 13) end--;
            if (mixed ? mixed[line >> 3] & (1 << (line & 7)) : layout === 'crlf') result[end++] = 13;
            line++;
        }
        result[end++] = bytes[i];
    }
    const restored = result.subarray(0, end);
    // A real three-way merge or a concurrent edit must never be replaced by old worktree bytes.
    return sha256Buffer(restored) === entry.worktree_sha256 ? restored : bytes;
}

export function restoreTrackedLineEndings(repoRoot: string, entries: readonly SplitRequiredWipTrackedFileEvidence[]): void {
    for (const entry of entries) {
        if (!entry.worktree_eol) continue;
        const { content, identity } = readStableRepoFile(repoRoot, entry.path, 'restored tracked WIP');
        const restored = originalLineEndings(content, entry);
        if (restored === content) continue;
        writeRepoFileReplacingRegular(repoRoot, entry.path, restored, identity.mode & 0o777,
            { identity, requireSnapshot: true, content }, () => undefined);
    }
}
