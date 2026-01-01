import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import childProcess, { spawnSync } from 'node:child_process';
import { handleBuildScopedDiff } from '../../../../src/cli/commands/gate-build-handlers';
import { getClassificationRenameCount } from '../../../../src/cli/commands/gate-flows/compile/compile-flow-shared-evidence';
import { buildGitDiffSummary, buildChangedFileFingerprintEntries } from '../../../../src/gates/review-context/review-context-diff';

import { batchGitPathspecs } from '../../../../src/core/git-helpers';
import { parseUnifiedDiff } from '../../../../src/gate-runtime/review/scoped-diff';
import { buildUntrackedDiff } from '../../../../src/gates/preflight/scoped-diff-untracked';
import { filterMaterializedPlannedFiles } from '../../../../src/core/workspace-planned-files';
import type { WorkspaceSnapshot } from '../../../../src/gates/workspace/workspace-snapshot-cache';
import {
    buildScopedDiff,
    readClassificationChangedLines,
    runGitDiff,
    SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS
} from '../../../../src/gates/preflight/build-scoped-diff';

function sha256Text(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
}

test('Git pathspec batches stay within one command line and keep every path in order', () => {
    const pathspecs = Array.from({ length: 1200 }, (_, index) => `:(literal)src/feature-area/file-${index}-name.ts`);
    const batches = batchGitPathspecs(pathspecs);
    assert.ok(batches.length > 1);
    assert.ok(batches.every(batch => batch.length > 0 && batch.join(' ').length < 8000));
    assert.deepEqual(batches.flat(), pathspecs);
    assert.deepEqual(batchGitPathspecs([]), [[]]);
});

test('task scope Git queries accept a changed-file list longer than one command line', async (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-long-list-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    runGit(['init', repoRoot]);
    const files = Array.from({ length: 1200 }, (_, index) => `src/feature-area/file-${String(index).padStart(4, '0')}-name.ts`);
    fs.mkdirSync(path.join(repoRoot, 'src', 'feature-area'), { recursive: true });
    for (const file of files) fs.writeFileSync(path.join(repoRoot, file), 'export const value = 1;\n');
    runGit(['-C', repoRoot, 'add', '.']);
    runGit(['-C', repoRoot, '-c', 'user.name=Garda Test', '-c', 'user.email=garda@example.com', 'commit', '-m', 'seed']);
    for (const file of files) fs.writeFileSync(path.join(repoRoot, file), 'export const value = 2;\n');
    assert.ok(files.map(file => `:(literal)${file}`).join(' ').length > 32767);

    const snapshot = { changed_files: files, detection_source: 'explicit_changed_files', use_staged: false } as unknown as WorkspaceSnapshot;
    const changedLines = readClassificationChangedLines(repoRoot, snapshot);
    assert.equal(changedLines.size, files.length);
    assert.deepEqual(changedLines.get(files[files.length - 1]), ['-export const value = 1;', '+export const value = 2;']);
    assert.equal(getClassificationRenameCount(repoRoot, 'explicit_changed_files', files), 0);

    const preflightPath = path.join(repoRoot, 'T-702-preflight.json');
    fs.writeFileSync(preflightPath, JSON.stringify({ task_id: 'T-702', detection_source: 'explicit_changed_files', changed_files: files }));
    const summary = buildGitDiffSummary(repoRoot, files, { detection_source: 'explicit_changed_files' }, preflightPath);
    assert.equal(summary.error, null);
    assert.match(summary.stat ?? '', /file-0000-name\.ts/u);
    assert.match(summary.diff ?? '', /file-0000-name\.ts/u);
    assert.equal(buildChangedFileFingerprintEntries(repoRoot, files, { stagedScope: true }).length, files.length);

    const pathsConfigPath = path.join(repoRoot, 'paths.json');
    fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { security: ['feature-area'] } }));
    await handleBuildScopedDiff(['--repo-root', repoRoot, '--review-type', 'security', '--preflight-path', preflightPath,
        '--paths-config-path', pathsConfigPath]);
    const scopedDiff = fs.readFileSync(path.join(repoRoot, 'T-702-security-scoped.diff'), 'utf8');
    assert.match(scopedDiff, new RegExp(`b/${files[files.length - 1].replace(/[.]/gu, '\\.')}`, 'u'));
});

function commitSeed(repoRoot: string, files: Record<string, string>): void {
    runGit(['init', repoRoot]);
    for (const [file, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, file), text);
    }
    runGit(['-C', repoRoot, 'add', '.']);
    runGit(['-C', repoRoot, '-c', 'user.name=Garda Test', '-c', 'user.email=garda@example.com', 'commit', '-m', 'seed']);
}

test('task scope Git queries keep a rename whose other side lies outside the scope', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-rename-boundary-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const body = Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
    commitSeed(repoRoot, { 'src/old-name.ts': body });
    runGit(['-C', repoRoot, 'mv', 'src/old-name.ts', 'src/new-name.ts']);
    fs.writeFileSync(path.join(repoRoot, 'src', 'new-name.ts'), body.replace('value0 = 0;', 'value0 = 100;'));

    // The whole diff is filtered: either side of the rename keeps the entry, and an explicit-scope move counts once,
    // exactly as git_auto counts the same move.
    assert.equal(getClassificationRenameCount(repoRoot, 'explicit_changed_files', ['src/new-name.ts']), 1);
    assert.equal(getClassificationRenameCount(repoRoot, 'explicit_changed_files', ['src/old-name.ts']), 1);
    assert.equal(getClassificationRenameCount(repoRoot, 'git_auto', []), 1);
    assert.equal(getClassificationRenameCount(repoRoot, 'explicit_changed_files', ['src/unrelated.ts']), 0);

    // An unrelated dirty file stays out of the classification patch: only the scope and its rename partner are diffed.
    fs.writeFileSync(path.join(repoRoot, 'src', 'unrelated-dirty.ts'), 'export const dirty = 1;\n');
    runGit(['-C', repoRoot, 'add', 'src/unrelated-dirty.ts']);
    const patchCalls: string[][] = [];
    const originalExecFileSync = childProcess.execFileSync;
    const execMock = context.mock.method(childProcess, 'execFileSync', ((file: string, args: string[], options: object) => {
        if (file === 'git' && args.includes('diff') && !args.includes('--name-status')) patchCalls.push(args);
        return originalExecFileSync(file, args, options);
    }) as typeof originalExecFileSync);
    const snapshot = { changed_files: ['src/new-name.ts'], detection_source: 'explicit_changed_files', use_staged: false } as unknown as WorkspaceSnapshot;
    // Git pairs the destination with its source outside the scope, so only the edited line counts as changed.
    assert.deepEqual(readClassificationChangedLines(repoRoot, snapshot).get('src/new-name.ts'),
        ['-export const value0 = 0;', '+export const value0 = 100;']);
    execMock.mock.restore();
    assert.equal(patchCalls.length, 1);
    assert.deepEqual(patchCalls[0].slice(patchCalls[0].indexOf('--') + 1).sort(),
        [':(literal)src/new-name.ts', ':(literal)src/old-name.ts']);
});

test('patch queries keep a rename across a pathspec batch boundary of a 5000-path list in one batch', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-rename-batch-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const body = Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
    commitSeed(repoRoot, { 'src/old-name.ts': body });
    runGit(['-C', repoRoot, 'mv', 'src/old-name.ts', 'src/new-name.ts']);
    fs.writeFileSync(path.join(repoRoot, 'src', 'new-name.ts'), body.replace('value0 = 0;', 'value0 = 100;'));
    const planned = Array.from({ length: 4998 }, (_, index) => `:(literal)src/planned/not-created-${String(index).padStart(4, '0')}.ts`);
    const pathspecs = [':(literal)src/old-name.ts', ...planned, ':(literal)src/new-name.ts'];
    const plain = batchGitPathspecs(pathspecs);
    assert.ok(plain.length > 1 && plain[0].includes(pathspecs[0]) && !plain[0].includes(pathspecs[4999]));

    const paired = batchGitPathspecs(pathspecs, () => [['src/old-name.ts', 'src/new-name.ts']]);
    assert.ok(paired.every(batch => batch.length > 0));
    assert.deepEqual(paired.flat().sort(), [...pathspecs].sort());
    assert.ok(paired.some(batch => batch.includes(pathspecs[0]) && batch.includes(pathspecs[4999])));

    const diff = runGitDiff(repoRoot, false, pathspecs);
    assert.match(diff, /rename from src\/old-name\.ts\nrename to src\/new-name\.ts/u);
    assert.doesNotMatch(diff, /deleted file mode|new file mode/u);
    const preflightPath = path.join(repoRoot, 'T-704-preflight.json');
    fs.writeFileSync(preflightPath, '{}');
    const files = pathspecs.map(pathspec => pathspec.replace(/^:\(literal\)/u, ''));
    const summary = buildGitDiffSummary(repoRoot, files, { detection_source: 'explicit_changed_files' }, preflightPath);
    assert.equal(summary.error, null);
    assert.match(summary.diff ?? '', /rename from src\/old-name\.ts/u);
    assert.doesNotMatch(summary.diff ?? '', /deleted file mode|new file mode/u);
});

test('task scope Git listings accept 5000 paths, far beyond one command line', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-5000-paths-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const body = Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index};`).join('\n') + '\n';
    commitSeed(repoRoot, { 'src/app.ts': 'export const app = 1;\n', 'src/renamed-source.ts': body });
    fs.writeFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const app = 2;\n');
    runGit(['-C', repoRoot, 'mv', 'src/renamed-source.ts', 'src/renamed-target.ts']);
    const planned = Array.from({ length: 5000 }, (_, index) => `src/planned/not-created-${String(index).padStart(4, '0')}.ts`);
    assert.ok(planned.map(file => `:(literal)${file}`).join(' ').length > 4 * 32767);

    const scope = [...planned, 'src/app.ts', 'src/renamed-target.ts'];
    assert.equal(getClassificationRenameCount(repoRoot, 'explicit_changed_files', scope), 1);
    const snapshot = { changed_files: scope, detection_source: 'explicit_changed_files', use_staged: false } as unknown as WorkspaceSnapshot;
    const changedLines = readClassificationChangedLines(repoRoot, snapshot);
    assert.deepEqual(changedLines.get('src/app.ts'), ['-export const app = 1;', '+export const app = 2;']);
    assert.deepEqual(changedLines.get('src/renamed-target.ts') ?? [], []);
    // Never-created planned files leave the scope; the moved source stays because HEAD records it.
    assert.deepEqual(filterMaterializedPlannedFiles(repoRoot, [...planned, 'src/renamed-source.ts'], []), ['src/renamed-source.ts']);
});

test('review diff accepts a raw fingerprint that overflows its buffer as truncated', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'review-diff-raw-overflow-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    runGit(['init', repoRoot]);
    fs.mkdirSync(path.join(repoRoot, 'many'), { recursive: true });
    const names = Array.from({ length: 1000 }, (_, index) => `many/f${index}.txt`);
    for (const name of names) fs.writeFileSync(path.join(repoRoot, name), 'one\n');
    runGit(['-C', repoRoot, 'add', '.']);
    runGit(['-C', repoRoot, '-c', 'user.name=Garda Test', '-c', 'user.email=garda@example.com', 'commit', '-m', 'seed']);
    for (const name of names) fs.writeFileSync(path.join(repoRoot, name), 'two\n');
    const preflightPath = path.join(repoRoot, 'T-703-preflight.json');
    fs.writeFileSync(preflightPath, '{}');
    // One directory pathspec makes a single --raw call print far more than its 20000-character buffer.
    const summary = buildGitDiffSummary(repoRoot, ['many'], { detection_source: 'git_auto' }, preflightPath);
    assert.equal(summary.error, null);
    assert.match(summary.diff ?? '', /many\/f0\.txt/u);
});

test('scoped diff refuses a blank expected digest and a failed Git diff before publication', async (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-refusals-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    runGit(['init', repoRoot]);
    runGit(['-C', repoRoot, '-c', 'user.name=Garda Test', '-c', 'user.email=garda@example.com', 'commit', '--allow-empty', '-m', 'seed']);
    const preflightPath = path.join(repoRoot, 'T-701-preflight.json');
    const pathsConfigPath = path.join(repoRoot, 'paths.json');
    const outputPath = path.join(repoRoot, 'T-701-security-scoped.diff');
    fs.writeFileSync(preflightPath, JSON.stringify({
        task_id: 'T-701', detection_source: 'explicit_changed_files', changed_files: ['new.txt']
    }));
    fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { security: ['new'] } }));
    fs.writeFileSync(path.join(repoRoot, 'new.txt'), 'new\n');
    const args = ['--repo-root', repoRoot, '--review-type', 'security', '--preflight-path', preflightPath,
        '--paths-config-path', pathsConfigPath];
    for (const digest of ['', '   ']) {
        await assert.rejects(handleBuildScopedDiff([...args, `--expected-preflight-sha256=${digest}`]),
            /expected-preflight-sha256.*empty/u);
    }
    assert.equal(fs.existsSync(outputPath), false);
    const corruptIndex = path.join(repoRoot, 'invalid-index');
    fs.writeFileSync(corruptIndex, 'invalid index');
    const previousIndex = process.env.GIT_INDEX_FILE;
    process.env.GIT_INDEX_FILE = corruptIndex;
    try {
        await assert.rejects(handleBuildScopedDiff(args), /git diff.*(exited|failed)/u);
        assert.equal(fs.existsSync(outputPath), false);
        assert.throws(() => buildGitDiffSummary(repoRoot, ['new.txt'], { detection_source: 'git_staged_only' }, preflightPath),
            /git diff --stat failed/u);
        assert.throws(() => buildChangedFileFingerprintEntries(repoRoot, ['new.txt'], { stagedScope: true }),
            /git ls-files .* failed/u);
        assert.throws(() => getClassificationRenameCount(repoRoot, 'git_staged_only', ['new.txt']), /git diff .* failed/u);
    } finally {
        if (previousIndex === undefined) delete process.env.GIT_INDEX_FILE;
        else process.env.GIT_INDEX_FILE = previousIndex;
    }
});

function sleepSync(delayMs: number): void {
    if (delayMs <= 0) {
        return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
}

function runGit(args: readonly string[]): void {
    const gitArgs = [
        '-c', 'init.defaultBranch=main',
        '-c', 'commit.gpgsign=false',
        '-c', 'tag.gpgsign=false',
        '-c', 'core.autocrlf=false',
        '-c', 'core.eol=lf',
        '-c', 'core.safecrlf=false',
        ...args
    ];
    const retryDelaysMs = [0, 25, 100];
    let lastResult: ReturnType<typeof spawnSync> | null = null;
    for (const delayMs of retryDelaysMs) {
        sleepSync(delayMs);
        const result = spawnSync('git', gitArgs, {
            encoding: 'utf8',
            windowsHide: true
        });
        lastResult = result;
        if (result.status === 0) {
            return;
        }
    }

    const stdout = String(lastResult?.stdout || '').trim();
    const stderr = String(lastResult?.stderr || '').trim();
    assert.fail(`git ${args.join(' ')} failed with status ${lastResult?.status}: ${[stdout, stderr].filter(Boolean).join('\n')}`);
}

test('runGitDiff handles repo roots and pathspecs with spaces', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-'));
    const repoRoot = path.join(tempDir, 'repo with spaces');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'app with spaces.ts');

    try {
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);

        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);

        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');

        const diff = runGitDiff(repoRoot, false, ['src/app with spaces.ts']);
        assert.match(diff, /diff --git a\/src\/app with spaces\.ts b\/src\/app with spaces\.ts/);
        assert.match(diff, /\+export const value = 2;/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('runGitDiff disables configured external diff and textconv helpers', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-hardened-'));
    const repoRoot = path.join(tempDir, 'repo');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'app.ts');

    try {
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);

        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        runGit(['-C', repoRoot, 'config', 'diff.external', 'definitely-missing-garda-diff-helper']);
        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');

        const diff = runGitDiff(repoRoot, false, ['src/app.ts']);
        assert.match(diff, /\+export const value = 2;/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff reads a split-checkpoint range instead of an empty clean worktree diff', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-split-checkpoint-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const changedFilePath = path.join(repoRoot, 'src', 'app.ts');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(path.dirname(changedFilePath), { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'baseline']);
        const baseCommit = String(spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout).trim();
        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', 'src/app.ts']);
        runGit(['-C', repoRoot, 'commit', '-m', 'checkpoint(split): preserve T-902 dirty diff before decomposition']);
        const checkpointCommit = String(spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout).trim();
        const taskMarker = String.fromCharCode(96);
        fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
            '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
            '|---|---|---|---|---|---|---|---|---|',
            '| T-902 | DECOMPOSED | P1 | workflow | Parent | gpt-5 | 2026-07-12 | balanced | Split checkpoint '
                + taskMarker + checkpointCommit + taskMarker + ' preserves parent work. Child tasks: '
                + taskMarker + 'T-902-1' + taskMarker + '. |',
            '| T-902-1 | TODO | P1 | workflow | Child | gpt-5 | 2026-07-12 | balanced | Child of '
                + taskMarker + 'T-902' + taskMarker + '. Checkpoint: ' + taskMarker + checkpointCommit
                + taskMarker + '. Checkpoint files: ' + taskMarker + 'src/app.ts' + taskMarker + '. |'
        ].join('\n'), 'utf8');
        const preflightPath = path.join(reviewsRoot, 'T-902-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-902-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-902-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-902-1',
            detection_source: `git_split_checkpoint:${baseCommit}:${checkpointCommit}`,
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });

        const output = fs.readFileSync(outputPath, 'utf8');
        assert.match(output, /-export const value = 1;/);
        assert.match(output, /\+export const value = 2;/);
        assert.equal(result.include_untracked, false);
        assert.equal(result.use_staged, false);
        assert.deepEqual(result.split_checkpoint, {
            base_commit: baseCommit,
            checkpoint_commit: checkpointCommit
        });
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-902-1',
            detection_source: 'git_split_checkpoint:' + checkpointCommit + ':' + checkpointCommit,
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        assert.throws(
            () => buildScopedDiff({
                reviewType: 'security',
                preflightPath,
                pathsConfigPath,
                outputPath,
                metadataPath,
                repoRoot
            }),
            /does not match the authenticated task checkpoint scope/
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff projects staged baseline trust triggers into scoped metadata', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-staged-trust-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const changedFilePath = path.join(repoRoot, 'src', 'app.ts');
    const trustInputSha256 = sha256Text('staged trust input');
    const expectedViolationsSha256 = sha256Text('staged trust violation');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(path.dirname(changedFilePath), { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-966-3-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-966-3-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-966-3-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-966-3',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/app.ts'],
            triggers: {
                dirty_workspace_staged_baseline_trust_status: 'FAIL',
                dirty_workspace_staged_baseline_trust_violations: ['staged trust violation'],
                dirty_workspace_staged_baseline_trust_input_sha256: trustInputSha256
            }
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });

        assert.equal(result.staged_baseline_trust_status, 'FAIL');
        assert.equal(result.staged_baseline_trust_input_sha256, trustInputSha256);
        assert.equal(result.staged_baseline_trust_violations_sha256, expectedViolationsSha256);
        assert.equal(JSON.parse(fs.readFileSync(metadataPath, 'utf8')).staged_baseline_trust_input_sha256, trustInputSha256);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff fails fast when the metadata artifact is locked by a live writer', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-locked-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'app.ts');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);

        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-700-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-700-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-700-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-700',
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const lockPath = `${metadataPath}.lock`;
        fs.mkdirSync(lockPath, { recursive: true });
        fs.writeFileSync(path.join(lockPath, 'owner.json'), JSON.stringify({
            pid: process.pid,
            hostname: os.hostname(),
            created_at_utc: new Date().toISOString()
        }, null, 2) + '\n', 'utf8');

        assert.throws(
            () => buildScopedDiff({
                reviewType: 'security',
                preflightPath,
                pathsConfigPath,
                outputPath,
                metadataPath,
                repoRoot
            }),
            /Timed out acquiring file lock/
        );
        assert.equal(fs.existsSync(outputPath), false);
        assert.equal(fs.existsSync(metadataPath), false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff treats git pathspecs literally and rejects pathspec magic', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-literal-pathspec-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(path.join(srcDir, '[ab].ts'), 'export const literal = 1;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'a.ts'), 'export const broadened = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        fs.writeFileSync(path.join(srcDir, '[ab].ts'), 'export const literal = 2;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'a.ts'), 'export const broadened = 2;\n', 'utf8');

        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');
        const preflightPath = path.join(reviewsRoot, 'T-702-preflight.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-702',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/[ab].ts']
        }, null, 2), 'utf8');
        const outputPath = path.join(reviewsRoot, 'T-702-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-702-security-scoped.json');
        buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });

        const output = fs.readFileSync(outputPath, 'utf8');
        assert.match(output, /diff --git a\/src\/\[ab\]\.ts b\/src\/\[ab\]\.ts/);
        assert.doesNotMatch(output, /diff --git a\/src\/a\.ts b\/src\/a\.ts/);

        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-702',
            detection_source: 'explicit_changed_files',
            changed_files: [':(glob)src/*.ts']
        }, null, 2), 'utf8');
        assert.throws(
            () => buildScopedDiff({
                reviewType: 'security',
                preflightPath,
                pathsConfigPath,
                outputPath,
                metadataPath,
                repoRoot
            }),
            /unsafe path/
        );
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff derives staged mode from staged-only preflight scope', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-staged-mode-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'app.ts');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(changedFilePath, 'export const value = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);

        fs.writeFileSync(changedFilePath, 'export const value = 2;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', 'src/app.ts']);
        fs.writeFileSync(changedFilePath, 'export const value = 3;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-703-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-703-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-703-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-703',
            detection_source: 'git_staged_only',
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });
        const output = fs.readFileSync(outputPath, 'utf8');

        assert.match(output, /\+export const value = 2;/);
        assert.doesNotMatch(output, /\+export const value = 3;/);
        assert.equal(result.detection_source, 'git_staged_only');
        assert.equal(result.use_staged, true);
        assert.equal(result.use_staged_source, 'preflight_detection_source');
        assert.equal(result.include_untracked, false);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff fallback stays limited to preflight changed files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-fallback-scope-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const scoped = 1;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'unrelated.ts'), 'export const unrelated = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const scoped = 2;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'unrelated.ts'), 'export const unrelated = 2;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-704-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-704-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-704-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-704',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^security-only/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });
        const output = fs.readFileSync(outputPath, 'utf8');

        assert.equal(result.fallback_to_full_diff, true);
        assert.match(output, /diff --git a\/src\/app\.ts b\/src\/app\.ts/);
        assert.doesNotMatch(output, /diff --git a\/src\/unrelated\.ts b\/src\/unrelated\.ts/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff artifact fallback stays limited to preflight changed files', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-artifact-fallback-scope-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const scoped = 1;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'unrelated.ts'), 'export const unrelated = 1;\n', 'utf8');
        runGit(['-C', repoRoot, 'add', '.']);
        runGit(['-C', repoRoot, 'commit', '-m', 'initial']);
        fs.writeFileSync(path.join(srcDir, 'app.ts'), 'export const scoped = 2;\n', 'utf8');
        fs.writeFileSync(path.join(srcDir, 'unrelated.ts'), 'export const unrelated = 2;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-705-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const fullDiffPath = path.join(reviewsRoot, 'T-705-full.diff');
        const outputPath = path.join(reviewsRoot, 'T-705-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-705-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-705',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/app.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^security-only/']
            }
        }, null, 2), 'utf8');
        fs.writeFileSync(fullDiffPath, runGitDiff(repoRoot, false, []), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            fullDiffPath,
            repoRoot
        });
        const output = fs.readFileSync(outputPath, 'utf8');

        assert.equal(result.fallback_to_full_diff, true);
        assert.equal(result.full_diff_source, 'artifact_scoped');
        assert.match(output, /diff --git a\/src\/app\.ts b\/src\/app\.ts/);
        assert.doesNotMatch(output, /diff --git a\/src\/unrelated\.ts b\/src\/unrelated\.ts/);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff includes untracked explicit changed files in scoped metadata', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-untracked-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'new-auth.ts');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        runGit(['-C', repoRoot, 'commit', '--allow-empty', '-m', 'initial']);
        fs.writeFileSync(changedFilePath, '++ hello\nexport const auth = true;\n', 'utf8');

        const preflightPath = path.join(reviewsRoot, 'T-701-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-701-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-701-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-701',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/new-auth.ts'],
            metrics: {
                changed_files_sha256: 'b'.repeat(64),
                scope_content_sha256: 'c'.repeat(64),
                scope_sha256: 'd'.repeat(64)
            }
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });

        const output = fs.readFileSync(outputPath, 'utf8');
        assert.match(output, /diff --git a\/src\/new-auth\.ts b\/src\/new-auth\.ts/);
        assert.match(output, /\+export const auth = true;/);
        const [block] = parseUnifiedDiff(output);
        assert.equal(block.filePath, 'src/new-auth.ts');
        assert.equal(block.hunks[0].header, '@@ -0,0 +1,2 @@');
        assert.equal(block.hunks[0].lines[0], '+++ hello');
        assert.equal(result.include_untracked, true);
        assert.equal(typeof result.preflight_sha256, 'string');
        assert.equal(String(result.preflight_sha256).length, 64);
        assert.equal(result.changed_files_sha256, 'b'.repeat(64));
        assert.equal(result.scope_content_sha256, 'c'.repeat(64));
        assert.equal(result.scope_sha256, 'd'.repeat(64));
        assert.equal(result.output_diff_sha256, sha256Text(output));
        assert.deepEqual(result.changed_files, ['src/new-auth.ts']);
        assert.equal(result.changed_files_count, 1);
        assert.deepEqual(result.untracked_files, ['src/new-auth.ts']);
        assert.ok(Number(result.output_diff_line_count) > 0);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff counts only emitted untracked lines for empty, unterminated and clipped files', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-hunk-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    runGit(['init', root]);
    const diff = (content: string) => {
        fs.writeFileSync(path.join(root, 'new.ts'), content);
        return buildUntrackedDiff(root, ['new.ts']);
    };
    assert.doesNotMatch(diff('').text, /@@/u);
    assert.match(diff('one\r\ntwo\n').text, /@@ -0,0 \+1,2 @@\n\+one\n\+two$/u);
    assert.match(diff('one\r\ntwo').text, /@@ -0,0 \+1,2 @@\n\+one\n\+two\n\\ No newline at end of file$/u);
    const clipped = diff('a\n'.repeat(SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS / 2));
    assert.ok(clipped.truncated && clipped.text.length <= SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS);
    const [, count, body] = /@@ -0,0 \+1,(\d+) @@\n(.*)$/su.exec(clipped.text)!;
    assert.equal(Number(count), body.split('\n').length);
});

test('buildScopedDiff retains untracked binary paths without exposing bytes as review text', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-binary-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    runGit(['init', repoRoot]);
    runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
    runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
    runGit(['-C', repoRoot, 'commit', '--allow-empty', '-m', 'baseline']);
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    fs.mkdirSync(reviewsRoot, { recursive: true });
    const preflightPath = path.join(reviewsRoot, 'T-707-preflight.json');
    const pathsConfigPath = path.join(reviewsRoot, 'paths.json');
    const outputPath = path.join(reviewsRoot, 'scoped.diff');
    const metadataPath = path.join(reviewsRoot, 'scoped.json');
    fs.writeFileSync(preflightPath, JSON.stringify({
        task_id: 'T-707', detection_source: 'explicit_changed_files', changed_files: ['fixture.tgz']
    }));
    fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { security: ['^fixture'] } }));
    for (const bytes of [Buffer.from('binary\0DO_NOT_EXPOSE\n'), Buffer.from([0xff, 0x0a, 0x61])]) {
        fs.writeFileSync(path.join(repoRoot, 'fixture.tgz'), bytes);
        const result = buildScopedDiff({ reviewType: 'security', preflightPath, pathsConfigPath,
            outputPath, metadataPath, repoRoot });
        const output = fs.readFileSync(outputPath, 'utf8');
        assert.match(output, /diff --git a\/fixture\.tgz b\/fixture\.tgz/u);
        assert.match(output, /untracked file content omitted: binary/u);
        assert.doesNotMatch(output, /DO_NOT_EXPOSE|\u0000|\uFFFD/u);
        assert.deepEqual(result.untracked_files, ['fixture.tgz']);
        assert.equal(result.untracked_diff_truncated, false);
    }
    fs.writeFileSync(path.join(repoRoot, 'fixture.tgz'), `A${'é'.repeat(SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS + 4096)}`);
    const unicodeResult = buildScopedDiff({ reviewType: 'security', preflightPath, pathsConfigPath,
        outputPath, metadataPath, repoRoot });
    const unicodeOutput = fs.readFileSync(outputPath, 'utf8');
    assert.match(unicodeOutput, /\+Aé/u);
    assert.doesNotMatch(unicodeOutput, /omitted: binary|\uFFFD/u);
    assert.equal(unicodeResult.untracked_diff_truncated, true);
});

test('buildScopedDiff bounds large untracked file content in scoped output', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-untracked-large-'));
    const repoRoot = path.join(tempDir, 'repo');
    const orchestratorRoot = path.join(repoRoot, 'garda-agent-orchestrator');
    const reviewsRoot = path.join(orchestratorRoot, 'runtime', 'reviews');
    const liveConfigRoot = path.join(orchestratorRoot, 'live', 'config');
    const srcDir = path.join(repoRoot, 'src');
    const changedFilePath = path.join(srcDir, 'large.ts');

    try {
        fs.mkdirSync(reviewsRoot, { recursive: true });
        fs.mkdirSync(liveConfigRoot, { recursive: true });
        fs.mkdirSync(srcDir, { recursive: true });
        runGit(['init', repoRoot]);
        runGit(['-C', repoRoot, 'config', 'user.name', 'Garda Test']);
        runGit(['-C', repoRoot, 'config', 'user.email', 'garda@example.com']);
        runGit(['-C', repoRoot, 'commit', '--allow-empty', '-m', 'initial']);
        fs.writeFileSync(
            changedFilePath,
            `${'x'.repeat(SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS + 4096)}\nTAIL_SHOULD_NOT_APPEAR\n`,
            'utf8'
        );

        const preflightPath = path.join(reviewsRoot, 'T-706-preflight.json');
        const pathsConfigPath = path.join(liveConfigRoot, 'paths.json');
        const outputPath = path.join(reviewsRoot, 'T-706-security-scoped.diff');
        const metadataPath = path.join(reviewsRoot, 'T-706-security-scoped.json');
        fs.writeFileSync(preflightPath, JSON.stringify({
            task_id: 'T-706',
            detection_source: 'explicit_changed_files',
            changed_files: ['src/large.ts']
        }, null, 2), 'utf8');
        fs.writeFileSync(pathsConfigPath, JSON.stringify({
            triggers: {
                security: ['^src/']
            }
        }, null, 2), 'utf8');

        const result = buildScopedDiff({
            reviewType: 'security',
            preflightPath,
            pathsConfigPath,
            outputPath,
            metadataPath,
            repoRoot
        });

        const output = fs.readFileSync(outputPath, 'utf8');
        assert.match(output, /diff --git a\/src\/large\.ts b\/src\/large\.ts/);
        assert.match(output, /\[untracked file content truncated:/);
        assert.doesNotMatch(output, /TAIL_SHOULD_NOT_APPEAR/);
        assert.equal(result.untracked_diff_truncated, true);
        assert.ok(output.length <= SCOPED_DIFF_UNTRACKED_TOTAL_MAX_CHARS + 1);
        assert.deepEqual(result.untracked_files, ['src/large.ts']);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
});

test('buildScopedDiff falls back to every task file, untracked ones included, and records the hunk filter', (context) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'scoped-diff-untracked-fallback-'));
    context.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    commitSeed(repoRoot, { 'src/tracked.ts': 'export const value = 1;\n' });
    fs.writeFileSync(path.join(repoRoot, 'src', 'tracked.ts'), 'export const value = 2;\n');
    fs.writeFileSync(path.join(repoRoot, 'src', 'new.ts'), 'export const added = 1;\n');
    const preflightPath = path.join(repoRoot, 'T-705-preflight.json');
    const pathsConfigPath = path.join(repoRoot, 'paths.json');
    const outputPath = path.join(repoRoot, 'T-705-api-scoped.diff');
    fs.writeFileSync(preflightPath, JSON.stringify({ detection_source: 'git_auto', changed_files: ['src/new.ts', 'src/tracked.ts'] }));
    fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { api: ['^api/'] } }));
    const options = { repoRoot, reviewType: 'api', preflightPath, pathsConfigPath, outputPath,
        metadataPath: path.join(repoRoot, 'T-705-api-scoped.json') };

    const full = buildScopedDiff(options);
    assert.equal(full.fallback_to_full_diff, true);
    assert.equal(full.full_diff_source, 'git_plus_untracked');
    assert.deepEqual(full.untracked_files, ['src/new.ts']);
    assert.equal(full.scoped_diff_line_count, 0);
    assert.equal('hunk_filter' in full, false);
    assert.match(fs.readFileSync(outputPath, 'utf8'), /value = 2;[\s\S]*\+export const added = 1;/u);

    const filtered = buildScopedDiff({ ...options, hunkLevel: true });
    assert.deepEqual(Object.keys(filtered.hunk_filter as object),
        ['total_file_blocks', 'included_file_blocks', 'total_hunks', 'included_hunks', 'hunk_level_filtered']);
    assert.equal((filtered.hunk_filter as { total_file_blocks: number }).total_file_blocks, 2);
});
