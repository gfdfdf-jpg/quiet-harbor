import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as git from '../../../src/core/git-helpers';
import { readStagedBlobFingerprints } from '../../../src/core/staged-index-fingerprints';
import { scopeGitFixture } from '../scope-integrity-fixtures';

// An unavailable or corrupt index is never empty authority.
test('reading staged fingerprints outside a Git worktree fails when files are requested', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-no-git-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    assert.throws(() => readStagedBlobFingerprints(root, ['src/app.ts']), /git .*ls-files.*failed/iu);
    assert.deepEqual([...readStagedBlobFingerprints(root, [])], [], 'no requested authority needs no Git query');
});

const oid = 'a'.repeat(40);
for (const [label, output] of [
    ['truncated NUL record', `100644 ${oid} 0\tsrc/app.ts`],
    ['bad object ID', '100644 invalid 0\tsrc/app.ts\0'],
    ['missing path separator', `100644 ${oid} 0 src/app.ts\0`],
    ['unmerged requested entry', `100644 ${oid} 2\tsrc/app.ts\0`],
    ['duplicate requested entry', `100644 ${oid} 0\tsrc/app.ts\0`.repeat(2)],
    ['empty interior record', `100644 ${oid} 0\tsrc/app.ts\0\0`]
] as const) {
    test(`staged fingerprints are refused for a malformed index listing: ${label}`, t => {
        const query = t.mock.method(git, 'runGitBinary', () => Buffer.from(output));
        assert.throws(() => readStagedBlobFingerprints(os.tmpdir(), ['src/app.ts']), /authority|index|record|entry/iu);
        assert.equal(query.mock.callCount(), 1);
    });
}

test('staged fingerprints keep exact paths with spaces and secret-like names', t => {
    const root = scopeGitFixture(t);
    const file = 'src/auth/token space.ts';
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'export const auth = 1;\n');
    git.runGit(root, ['add', '--', file]);
    const before = readStagedBlobFingerprints(root, [file]);
    fs.writeFileSync(path.join(root, file), 'export const auth = 2;\n');
    assert.match(before.get(file) || '', /^staged:100644:[a-f0-9]{40,64}$/u);
    assert.deepEqual(readStagedBlobFingerprints(root, [file]), before);
});
