import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { runHumanCommitCommand } from '../../../../../../src/cli/commands/gates';
import { handleSet } from '../../../../../../src/cli/commands/workflow/workflow-command-set';
import { buildDefaultWorkflowConfig } from '../../../../../../src/core/workflow-config';
import { OPERATOR_CONFIRMATION_MAX_AGE_MS } from '../../../../../../src/core/operator-confirmation';
import { buildGateHelpText } from '../../../../../../src/cli/commands/gate-command-help';
import { getNodeHumanCommitCommand } from '../../../../../../src/materialization/command-constants';
import { buildCommitGuardManagedBlock } from '../../../../../../src/materialization/content-builders';
import { assertNoStagedInstalledBundle } from '../../../../../../src/gates/protected-control-plane/installed-bundle-guard';
import { buildScopeContentFingerprint } from '../../../../../../src/gates/compile/compile-gate';
import { createTempRepo, runGit } from '../../gate-test-helpers';
import { authenticateLocalCommitWorkflowAudit } from '../../../../../../src/core/auth/local-commit-availability';
import { inspectTaskEventFile } from '../../../../../../src/gate-runtime/task-events';
import { buildGitChangeClassificationEvidence, classifyGitChanges } from '../../../../../../src/core/git-change-classification';

const TASK_ID = 'T-COMMIT-1';
const auditApi = require('../../../../../../src/gates/task-audit/task-audit-summary') as typeof import('../../../../../../src/gates/task-audit/task-audit-summary');
const closeoutApi = require('../../../../../../src/gates/task-audit/task-audit-summary-closeout-sync') as typeof import('../../../../../../src/gates/task-audit/task-audit-summary-closeout-sync');
const subprocessApi = require('../../../../../../src/core/process/subprocess') as typeof import('../../../../../../src/core/process/subprocess');
const taskEventsApi = require('../../../../../../src/gate-runtime/timeline/task-events-io') as typeof import('../../../../../../src/gate-runtime/timeline/task-events-io');
const filesystemApi = require('node:fs') as typeof import('node:fs');
const localCommitApi = require('../../../../../../src/core/auth/local-commit-availability') as typeof import('../../../../../../src/core/auth/local-commit-availability');

function installHook(root: string, name: string, script: string) {
    const hooks = path.join(root, '.git', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

function fixture(enabled = true, initialCommit = true) {
    const root = createTempRepo();
    runGit(root, ['init']);
    runGit(root, ['config', 'user.name', 'Garda Tests']);
    runGit(root, ['config', 'user.email', 'garda-tests@example.com']);
    fs.writeFileSync(path.join(root, '.gitignore'), 'garda-agent-orchestrator/\n');
    if (initialCommit) {
        runGit(root, ['add', '.']);
        runGit(root, ['commit', '-m', 'test: baseline']);
    }
    const configPath = path.join(root, 'garda-agent-orchestrator/live/config/workflow-config.json');
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(buildDefaultWorkflowConfig(), null, 2) + '\n');
    if (enabled) handleSet({ targetRoot: root, localCommitEnabled: 'true', json: true,
        operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() });
    fs.writeFileSync(path.join(root, 'accepted.txt'), 'accepted task content\n');
    runGit(root, ['add', 'accepted.txt']);
    return root;
}

function operatorCommitArgs(root: string, confirmedAt = new Date().toISOString()) {
    const branch = runGit(root, ['symbolic-ref', 'HEAD']).stdout.replace(/\r?\n$/u, '');
    const head = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
    const tree = runGit(root, ['write-tree']).stdout.trim();
    return { branch, head, tree, args: ['--operator-scope', [branch, head, tree].join(':'),
        '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', confirmedAt, '-m', 'test: one local commit'] };
}

test('operator scope uses the hooks and commits only the approved tree without task acceptance', async () => {
    const root = fixture(false);
    try {
        const branch = 'operator\u00a0approved\u00a0';
        runGit(root, ['switch', '-c', branch]);
        fs.writeFileSync(path.join(root, 'unapproved.txt'), 'unstaged only\n');
        fs.appendFileSync(path.join(root, 'accepted.txt'), 'unapproved worktree bytes\n');
        installHook(root, 'pre-commit', 'echo pre >> hooks-ran');
        installHook(root, 'prepare-commit-msg', 'echo prepare >> hooks-ran');
        installHook(root, 'commit-msg', 'echo message >> hooks-ran');
        installHook(root, 'post-commit', 'echo post >> hooks-ran');
        const approved = operatorCommitArgs(root);
        assert.equal(approved.branch, 'refs/heads/' + branch);
        assert.equal(await runHumanCommitCommand(approved.args, { cwd: root }), 0);
        assert.equal(runGit(root, ['rev-parse', 'HEAD^']).stdout.trim(), approved.head);
        assert.equal(runGit(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim(), approved.tree);
        assert.equal(runGit(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).stdout.trim(), 'accepted.txt');
        assert.equal(runGit(root, ['show', 'HEAD:accepted.txt']).stdout.trim(), 'accepted task content');
        assert.deepEqual(fs.readFileSync(path.join(root, 'hooks-ran'), 'utf8').trim().split('\n'), ['pre', 'prepare', 'message', 'post']);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
        assert.equal(fs.existsSync(path.join(root, 'garda-agent-orchestrator/runtime/task-events')), false);

        // A replay still fails if the same approved HEAD and staged tree become current again.
        const commit = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        runGit(root, ['update-ref', approved.branch, approved.head, commit]);
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }), /already used/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope rejects missing or stale authority, mixed modes, and incorrect branch, parent or staged tree', async () => {
    const root = fixture(); // Authenticated standing permission is not operator-scope authority.
    try {
        const { args, branch, head, tree } = operatorCommitArgs(root);
        const run = (input: string[]) => runHumanCommitCommand(input, { cwd: root });
        await assert.rejects(() => run(['--operator-scope', args[1], '-m', 'test: no fresh approval']), /explicit operator confirmation/);
        await assert.rejects(() => run(operatorCommitArgs(root, new Date(Date.now() - 6 * 60_000).toISOString()).args), /confirmation expired/);
        await assert.rejects(() => run([...args, '--operator-scope', args[1]]), /exactly one approved scope/);
        for (const id of [head.slice(0, 12), 'a'.repeat(head.length === 40 ? 64 : 40)]) {
            await assert.rejects(() => run([args[0], [branch, id, tree].join(':'), ...args.slice(2)]), /full object IDs/);
        }
        await assert.rejects(() => run([...args, '--task-id', TASK_ID]), /mutually exclusive/);
        await assert.rejects(() => run([args[0], ['refs/heads/another', head, tree].join(':'), ...args.slice(2)]), /branch differs/);
        runGit(root, ['switch', '--detach', head]);
        await assert.rejects(() => run(args), /branch differs/);
        runGit(root, ['switch', branch.slice('refs/heads/'.length)]);
        await assert.rejects(() => run([args[0], [branch, '0'.repeat(head.length), tree].join(':'), ...args.slice(2)]), /parent differs/);
        fs.writeFileSync(path.join(root, 'other.txt'), 'not part of the approval\n');
        runGit(root, ['add', '--', 'other.txt']);
        await assert.rejects(() => run(args), /staged changes differ/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), head);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope preserves hook rejection and blocks hook mutation of the approved tree', async () => {
    for (const [script, mutatesIndex] of [['exit 42', false],
        ['echo changed-in-hook > accepted.txt; git add -- accepted.txt', true]] as const) {
        const root = fixture(false);
        try {
            const approved = operatorCommitArgs(root);
            installHook(root, 'pre-commit', script);
            const run = () => runHumanCommitCommand(approved.args, { cwd: root });
            if (mutatesIndex) await assert.rejects(run, /staged changes differ/);
            else assert.equal(await run(), 42);
            assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
            assert.equal(runGit(root, ['write-tree']).stdout.trim(), approved.tree);
            await assert.rejects(run, /already used/);
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
});

test('operator scope rejects protected installed bundle files in the exact pinned tree', async () => {
    const root = fixture(false);
    try {
        const protectedFile = 'garda-agent-orchestrator/bin/fixture.js';
        fs.mkdirSync(path.dirname(path.join(root, protectedFile)), { recursive: true });
        fs.writeFileSync(path.join(root, protectedFile), '// protected fixture\n');
        runGit(root, ['add', '-f', '--', protectedFile]);
        const approved = operatorCommitArgs(root);
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }), /Installed Garda bundle cannot be committed/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope accepts index metadata refresh without changing the approved staged tree', async () => {
    const root = fixture(false);
    try {
        runGit(root, ['update-index', '--index-version', '2']);
        const approved = operatorCommitArgs(root);
        installHook(root, 'pre-commit', 'unset GIT_INDEX_FILE; git update-index --index-version 4');
        assert.equal(await runHumanCommitCommand(approved.args, { cwd: root }), 0);
        assert.equal(fs.readFileSync(path.join(root, '.git', 'index')).readUInt32BE(4), 4);
        assert.equal(runGit(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim(), approved.tree);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope commits from a linked fixture checkout and consumes approval only in common Git metadata', async () => {
    const root = fixture(false);
    const linked = fs.mkdtempSync(path.join(path.dirname(root), 'garda-linked-'));
    try {
        const parent = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        runGit(root, ['worktree', 'add', '-b', 'fixture-operator-branch', linked, parent]);
        fs.writeFileSync(path.join(linked, 'linked.txt'), 'approved linked change\n');
        runGit(linked, ['add', '--', 'linked.txt']);
        const approved = operatorCommitArgs(linked);
        assert.equal(await runHumanCommitCommand(approved.args, { cwd: linked }), 0);
        assert.equal(runGit(linked, ['rev-parse', 'HEAD^{tree}']).stdout.trim(), approved.tree);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), parent);
        const consumed = path.join(root, '.git', 'garda-consumed-operator-commits');
        assert.equal(fs.readdirSync(consumed).length, 1);
        const privateGit = runGit(linked, ['rev-parse', '--absolute-git-dir']).stdout.trim();
        assert.equal(fs.existsSync(path.join(privateGit, 'garda-consumed-operator-commits')), false);
    } finally {
        fs.rmSync(linked, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('operator scope rejects live index content drift without changing the private index', async () => {
    const root = fixture(false);
    try {
        const approved = operatorCommitArgs(root);
        installHook(root, 'pre-commit', 'unset GIT_INDEX_FILE; echo newly-staged-by-hook > outside.txt; git add -- outside.txt');
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }), /staged changes differ/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
        assert.notEqual(runGit(root, ['write-tree']).stdout.trim(), approved.tree);
        assert.match(runGit(root, ['diff', '--cached', '--name-only']).stdout, /outside\.txt/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope verifies the published tree when the ref-update result is lost', async t => {
    for (const outcome of ['applied', 'unchanged', 'unexpected', 'unreadable'] as const) {
        const root = fixture(false);
        try {
            const approved = operatorCommitArgs(root);
            const other = runGit(root, ['commit-tree', approved.tree, '-p', approved.head, '-m', 'test: competing commit']).stdout.trim();
            const original = subprocessApi.spawnSyncWithTimeout;
            let updates = 0;
            t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof original>) => {
                if (args[0] !== 'git') return original(...args);
                if (args[1][0] !== 'update-ref') {
                    const result = original(...args);
                    if (outcome === 'unreadable' && updates && args[1][0] === 'rev-parse'
                        && args[1][1] === '--verify' && args[1][2] === approved.branch) {
                        return { ...result, status: 1, stderr: 'fixture cannot read approved ref' };
                    }
                    return result;
                }
                updates += 1;
                const result = outcome === 'applied' ? original(...args) : outcome === 'unexpected'
                    ? original('git', ['update-ref', approved.branch, other, approved.head], args[2])
                    : original('git', ['rev-parse', 'HEAD'], args[2]);
                assert.equal(result.status, 0);
                return { ...result, status: null, timedOut: true, stderr: 'fixture lost the Git ref-update outcome' };
            });
            installHook(root, 'post-commit', 'echo post-commit >> hooks-ran');
            const run = () => runHumanCommitCommand(approved.args, { cwd: root });
            if (outcome === 'applied') {
                assert.equal(await run(), 0);
                assert.equal(runGit(root, ['rev-parse', 'HEAD^']).stdout.trim(), approved.head);
                assert.equal(runGit(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim(), approved.tree);
                assert.deepEqual(fs.readFileSync(path.join(root, 'hooks-ran'), 'utf8').trim().split('\n'), ['post-commit']);
            } else {
                const expected = outcome === 'unexpected' ? /unexpected commit/ : outcome === 'unreadable'
                    ? /approved branch could not be inspected/ : /fixture lost the Git ref-update outcome/;
                await assert.rejects(run, expected);
                assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), outcome === 'unexpected' ? other : approved.head);
                assert.equal(fs.existsSync(path.join(root, 'hooks-ran')), false);
            }
            assert.equal(updates, 1);
            assert.deepEqual(sourceAcceptanceEvents(root), []);
        } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
    }
});

test('operator scope preserves the approved commit but does not run the hook in a different checkout', async t => {
    const root = fixture(false);
    try {
        const approved = operatorCommitArgs(root);
        const other = 'refs/heads/fixture-other-checkout';
        runGit(root, ['symbolic-ref', other, approved.branch]);
        const original = subprocessApi.spawnSyncWithTimeout;
        t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof original>) => {
            if (args[0] === 'git' && args[1][0] === 'update-ref') {
                assert.equal(original('git', ['symbolic-ref', 'HEAD', other], args[2]).status, 0);
            }
            return original(...args);
        });
        installHook(root, 'post-commit', 'echo wrong-checkout >> hooks-ran');
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }), /Cannot run the post-commit hook in the approved checkout/);
        assert.equal(fs.existsSync(path.join(root, 'hooks-ran')), false);
        assert.equal(runGit(root, ['symbolic-ref', '--no-recurse', 'HEAD']).stdout.trim(), other);
        assert.equal(runGit(root, ['symbolic-ref', '--no-recurse', other]).stdout.trim(), approved.branch);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), runGit(root, ['rev-parse', approved.branch]).stdout.trim());
        assert.equal(runGit(root, ['rev-parse', approved.branch + '^{tree}']).stdout.trim(), approved.tree);
        assert.equal(runGit(root, ['rev-parse', approved.branch + '^']).stdout.trim(), approved.head);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope keeps the approved HEAD stable for the real post-commit hook', async t => {
    const unsupported = fixture(false);
    try {
        const approved = operatorCommitArgs(unsupported);
        const original = subprocessApi.spawnSyncWithTimeout;
        let backendReads = 0;
        t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof original>) => {
            const result = original(...args);
            if (args[0] === 'git' && args[1].join(' ') === 'config --get extensions.refStorage') {
                backendReads += 1;
                return { ...result, status: 0, stdout: 'reftable\n', stderr: '' };
            }
            return result;
        });
        installHook(unsupported, 'pre-commit', 'echo must-not-run > hook-ran');
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: unsupported }), /require Git file refs/);
        assert.equal(backendReads, 1);
        assert.equal(runGit(unsupported, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
        assert.equal(fs.existsSync(path.join(unsupported, '.git', 'garda-consumed-operator-commits')), false);
        assert.equal(fs.existsSync(path.join(unsupported, 'hook-ran')), false);
    } finally { t.mock.restoreAll(); fs.rmSync(unsupported, { recursive: true, force: true }); }

    const postHookFailure = fixture(false);
    try {
        const approved = operatorCommitArgs(postHookFailure);
        installHook(postHookFailure, 'post-commit', 'git rev-parse HEAD > failed-hook-head\nexit 43');
        assert.equal(await runHumanCommitCommand(approved.args, { cwd: postHookFailure }), 43);
        assert.equal(runGit(postHookFailure, ['rev-parse', 'HEAD^']).stdout.trim(), approved.head);
        assert.equal(runGit(postHookFailure, ['rev-parse', 'HEAD^{tree}']).stdout.trim(), approved.tree);
        assert.equal(fs.readFileSync(path.join(postHookFailure, 'failed-hook-head'), 'utf8').trim(),
            runGit(postHookFailure, ['rev-parse', 'HEAD']).stdout.trim());
        assert.equal(fs.existsSync(path.join(postHookFailure, '.git', 'HEAD.lock')), false);
        assert.equal(fs.existsSync(path.join(postHookFailure, '.git', ...approved.branch.split('/')) + '.lock'), false);
        assert.deepEqual(sourceAcceptanceEvents(postHookFailure), []);
    } finally { fs.rmSync(postHookFailure, { recursive: true, force: true }); }

    for (const indirect of ['HEAD', 'branch'] as const) {
        const fixtureRoot = fixture(false);
        try {
            const approved = operatorCommitArgs(fixtureRoot);
            const alias = 'refs/heads/fixture-indirect';
            if (indirect === 'HEAD') {
                runGit(fixtureRoot, ['symbolic-ref', alias, approved.branch]);
                runGit(fixtureRoot, ['symbolic-ref', 'HEAD', alias]);
            } else {
                runGit(fixtureRoot, ['update-ref', alias, approved.head]);
                runGit(fixtureRoot, ['symbolic-ref', approved.branch, alias]);
            }
            await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: fixtureRoot }), /branch differs/);
            assert.equal(runGit(fixtureRoot, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
            assert.equal(fs.existsSync(path.join(fixtureRoot, '.git', 'garda-consumed-operator-commits')), false);
        } finally { fs.rmSync(fixtureRoot, { recursive: true, force: true }); }
    }
    const root = fixture(false);
    try {
        const approved = operatorCommitArgs(root);
        installHook(root, 'post-commit', [
            'set -e',
            'current=$(git rev-parse HEAD)',
            'if git symbolic-ref HEAD refs/heads/fixture-other-checkout 2>/dev/null; then exit 31; fi',
            'if git update-ref --no-deref ' + approved.branch + ' ' + approved.head + ' "$current" 2>/dev/null; then exit 32; fi',
            'test "$(git rev-parse HEAD)" = "$current"',
            'echo "$current" > hook-head'
        ].join('\n'));
        assert.equal(await runHumanCommitCommand(approved.args, { cwd: root }), 0);
        assert.equal(fs.readFileSync(path.join(root, 'hook-head'), 'utf8').trim(), runGit(root, ['rev-parse', 'HEAD']).stdout.trim());
        assert.equal(fs.existsSync(path.join(root, '.git', 'HEAD.lock')), false);
        assert.equal(fs.existsSync(path.join(root, '.git', ...approved.branch.split('/')) + '.lock'), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('operator scope prevents expiry during hooks or final Git inspections from publishing', async t => {
    for (const phase of ['hook', 'object', 'final-inspection', 'clock-rollback', 'elapsed-after-rollback'] as const) {
        const root = fixture(false);
        try {
            const start = Date.now();
            const marker = path.join(root, 'freshness-advanced');
            const approved = operatorCommitArgs(root, new Date(start).toISOString());
            const wallChange = phase === 'clock-rollback' ? -2 * 60_000
                : phase === 'elapsed-after-rollback' ? -30_000 : 6 * 60_000;
            t.mock.method(Date, 'now', () => fs.existsSync(marker) ? start + wallChange : start);
            if (phase === 'elapsed-after-rollback') {
                const monotonicStart = performance.now();
                t.mock.method(performance, 'now', () => fs.existsSync(marker) ? monotonicStart + 6 * 60_000 : monotonicStart);
            }
            if (phase === 'hook') {
                installHook(root, 'commit-msg', 'touch freshness-advanced');
            } else {
                const original = subprocessApi.spawnSyncWithTimeout;
                let candidateCreated = false;
                t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof original>) => {
                    const result = original(...args);
                    if (args[0] === 'git' && args[1][0] === 'commit-tree') {
                        candidateCreated = true;
                        if (phase === 'object') fs.writeFileSync(marker, 'candidate already built');
                    }
                    if (candidateCreated && phase !== 'object' && args[0] === 'git' && args[1][0] === 'diff-tree') {
                        fs.writeFileSync(marker, 'final inspection reached after the original freshness check');
                    }
                    return result;
                });
            }
            installHook(root, 'post-commit', 'echo post-commit >> hooks-ran');
            await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }),
                phase === 'clock-rollback' ? /confirmation timestamp is in the future/ : /confirmation expired/);
            assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
            assert.equal(fs.existsSync(marker), true);
            assert.equal(fs.existsSync(path.join(root, 'hooks-ran')), false);
        } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
    }
});

test('operator scope rejects empty staged changes without consuming the confirmation', async () => {
    const root = fixture(false);
    try {
        runGit(root, ['restore', '--staged', '--', 'accepted.txt']);
        const approved = operatorCommitArgs(root);
        await assert.rejects(() => runHumanCommitCommand(approved.args, { cwd: root }), /requires nonempty staged changes/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), approved.head);
        assert.equal(fs.existsSync(path.join(root, '.git', 'garda-consumed-operator-commits')), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function auditFixture(t: TestContext, root: string, status: 'PASS' | 'BLOCKED' = 'PASS', postStatus = status, staged = false, files = ['accepted.txt'],
    cycleBinding: object | null = null, reviewedModes?: Record<string, string>,
    source = staged ? 'git_staged_only' : 'explicit_changed_files') {
    let calls = 0;
    const acceptedHash = buildScopeContentFingerprint(root, source, files);
    // Boundary tests mock the audit service, never its production evidence writer.
    // The task's native completion and post-commit flow provide integration acceptance.
    const audit = t.mock.method(auditApi, 'buildTaskAuditSummary', () => ({ task_id: TASK_ID, status: calls++ ? postStatus : status,
        point_in_time_snapshot: { status: 'STABLE' },
        integrity_status: 'PASS', final_closeout: { cycle_binding: cycleBinding,
            review_integrity_attestation: reviewedModes && { completion_review_attested: true, reviewed_index_modes: reviewedModes },
            implementation_summary: { changed_files: files,
            scope_content_sha256: acceptedHash, audited_scope_provenance: { use_staged: staged, detection_source: source } } } }));
    const synchronize = t.mock.method(closeoutApi, 'synchronizeFinalCloseoutArtifacts', (summary: unknown) => summary);
    return { audit, synchronize };
}

function sourceAcceptanceEvents(root: string) {
    const file = path.join(root, 'garda-agent-orchestrator/runtime/task-events', TASK_ID+'.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
        .filter(event=>event.event_type==='TASK_SOURCE_COMMIT_ACCEPTED') : [];
}

test('native commit preserves the index until an ignored task source is explicitly staged', async t => {
    const root = fixture();
    try {
        const source = 'src/bin/entry.txt';
        fs.appendFileSync(path.join(root, '.git/info/exclude'), '\nbin/\n');
        fs.mkdirSync(path.join(root, 'src/bin'), { recursive: true });
        fs.writeFileSync(path.join(root, source), 'entry\n');
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        auditFixture(t, root, 'PASS', 'PASS', false, ['accepted.txt', source]);
        const commit = () => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: include both files'], { cwd: root });
        await assert.rejects(commit, /Git ignores audited task files: .*src\/bin\/entry.txt/u);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), 'accepted.txt');
        assert.deepEqual(sourceAcceptanceEvents(root), []);
        runGit(root, ['add', '--force', '--', source]);
        assert.equal(await commit(), 0);
        assert.equal(runGit(root, ['show', 'HEAD:' + source]).stdout.trim(), 'entry');
        assert.equal(sourceAcceptanceEvents(root).length, 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native source acceptance binds a real commit and immutable authenticated audit without rewriting older proof', async (t) => {
    const root = fixture();
    try {
        const parent = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        auditFixture(t, root);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: source acceptance'], { cwd: root }), 0);
        const events = sourceAcceptanceEvents(root); assert.equal(events.length, 1);
        const details = events[0].details, commit = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        assert.equal(details.commit_sha, commit); assert.equal(details.parent_commit_sha, parent);
        assert.equal(details.tree_sha, runGit(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim());
        assert.equal(details.repo_root, fs.realpathSync.native(root));
        const artifact = path.resolve(root, details.artifact_path), bytes = fs.readFileSync(artifact);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), details.artifact_sha256);
        const proof = JSON.parse(bytes.toString()); assert.equal(proof.task_id, TASK_ID);
        assert.equal(proof.commit_sha, commit); assert.equal(proof.post_commit_audit.status, 'PASS');
        assert.equal(proof.post_commit_audit_sha256, createHash('sha256').update(JSON.stringify(proof.post_commit_audit)).digest('hex'));
        assert.deepEqual(authenticateLocalCommitWorkflowAudit(root, proof, false).local_commit_authentication, proof.local_commit_authentication);
        assert.equal(inspectTaskEventFile(path.join(root,'garda-agent-orchestrator/runtime/task-events',TASK_ID+'.jsonl'),TASK_ID).status,'PASS');
        t.mock.restoreAll(); fs.writeFileSync(path.join(root,'accepted.txt'),'later accepted content\n');runGit(root,['add','accepted.txt']);auditFixture(t,root);
        assert.equal(await runHumanCommitCommand(['--task-id',TASK_ID,'-m','test: later acceptance'],{cwd:root}),0);
        assert.equal(sourceAcceptanceEvents(root).length,2);assert.deepEqual(fs.readFileSync(artifact),bytes);
    } finally { t.mock.restoreAll(); fs.rmSync(root,{recursive:true,force:true}); }
});

test('source acceptance rejects an unsafe proof destination after preserving the real commit', async (t) => {
    const root=fixture(), outside=fs.mkdtempSync(path.join(path.dirname(root), 'source-acceptance-outside-'));
    try {
        auditFixture(t,root);fs.mkdirSync(path.join(root,'garda-agent-orchestrator/runtime'),{recursive:true});
        fs.symlinkSync(outside,path.join(root,'garda-agent-orchestrator/runtime/reviews'),'dir');
        await assert.rejects(()=>runHumanCommitCommand(['--task-id',TASK_ID,'-m','test: unsafe proof'],{cwd:root}),/symlink|junction/);
        assert.match(runGit(root,['log','--format=%s','-1']).stdout,/unsafe proof/);
        assert.deepEqual(fs.readdirSync(outside),[]);assert.deepEqual(sourceAcceptanceEvents(root),[]);
    } finally { t.mock.restoreAll();fs.rmSync(root,{recursive:true,force:true});fs.rmSync(outside,{recursive:true,force:true}); }
});

test('source acceptance flushes all containing directories with native handles before canonical publication', async (t) => {
    const root = fixture(), sync = filesystemApi.fsyncSync, open = filesystemApi.openSync;
    const append = taskEventsApi.appendMandatoryTaskEvent;
    const flushed: Array<{ directory: boolean; dev: number; ino: number }> = [];
    const directoryOpens: Array<{ path: string; flags: fs.OpenMode }> = [];
    try {
        auditFixture(t, root);
        t.mock.method(filesystemApi, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
            const descriptor = open(file, flags, mode);
            if (fs.fstatSync(descriptor).isDirectory()) directoryOpens.push({ path: String(file), flags });
            return descriptor;
        });
        t.mock.method(filesystemApi, 'fsyncSync', (descriptor: number) => {
            const stat = fs.fstatSync(descriptor);
            sync(descriptor);
            flushed.push({ directory: stat.isDirectory(), dev: stat.dev, ino: stat.ino });
        });
        t.mock.method(taskEventsApi, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
            if (args[2] === 'TASK_SOURCE_COMMIT_ACCEPTED') {
                const details = args[5] as { artifact_path: string };
                const snapshotPath = path.resolve(root, details.artifact_path), snapshot = fs.statSync(snapshotPath);
                const fileBarrier = flushed.findIndex(item => !item.directory && item.dev === snapshot.dev && item.ino === snapshot.ino);
                assert.ok(fileBarrier >= 0, 'The actual snapshot must be flushed first.');
                const directories: string[] = [];
                for (let directory = path.dirname(snapshotPath); ; directory = path.dirname(directory)) {
                    directories.push(directory);
                    if (directory === root) break;
                }
                assert.deepEqual(flushed.slice(fileBarrier + 1).filter(item => item.directory), directories.map(directory => {
                    const stat = fs.statSync(directory);
                    return { directory: true, dev: stat.dev, ino: stat.ino };
                }), 'Every namespace directory must be flushed deepest-first before publication.');
                for (const directory of directories) {
                    const acquired = directoryOpens.filter(item => path.resolve(item.path) === directory).at(-1);
                    assert.ok(acquired);
                    assert.equal(Number(acquired.flags) & 3, process.platform === 'win32' ? fs.constants.O_RDWR : fs.constants.O_RDONLY);
                }
            }
            return append(...args);
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: durable source proof'], { cwd: root }), 0);
        assert.equal(sourceAcceptanceEvents(root).length, 1);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

function failedDirectoryBarrierFixture(t: TestContext, code: string) {
    const root = fixture(), sync = filesystemApi.fsyncSync;
    auditFixture(t, root);
    t.mock.method(filesystemApi, 'fsyncSync', (descriptor: number) => {
        if (fs.fstatSync(descriptor).isDirectory()) {
            throw Object.assign(new Error('source proof directory barrier failed'), { code });
        }
        sync(descriptor);
    });
    return root;
}

test('source acceptance rejects a failed directory durability barrier', async (t) => {
    const root = failedDirectoryBarrierFixture(t, 'EIO');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: failed source directory barrier'], { cwd: root }), /directory barrier/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /failed source directory barrier/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
        assert.ok(fs.readdirSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews')).some(name => name.includes('-source-acceptance-')));
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance rejects unsupported directory durability', async (t) => {
    const root = failedDirectoryBarrierFixture(t, 'EINVAL');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: unsupported source directory barrier'], { cwd: root }), /directory barrier/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /unsupported source directory barrier/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance preserves the real commit and diagnostic snapshot after directory access denial', async (t) => {
    const root = failedDirectoryBarrierFixture(t, 'EPERM');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: source access denied'], { cwd: root }), /directory barrier/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /source access denied/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
        assert.ok(fs.readdirSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews')).some(name => name.includes('-source-acceptance-')));
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const scenario of ['non-NTFS', 'network', 'not-ready', 'foreign-volume', 'invalid-output', 'unavailable', 'timeout'] as const) {
    test(`source acceptance rejects Windows volume ${scenario} without claiming acceptance`, { skip: process.platform !== 'win32' }, async (t) => {
        const root = fixture(), originalSpawn = subprocessApi.spawnSyncWithTimeout;
        try {
            auditFixture(t, root);
            t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof originalSpawn>) => {
                if (path.basename(args[0]).toLowerCase() !== 'powershell.exe' || !args[1].some(argument => argument.includes('DriveFormat'))) return originalSpawn(...args);
                const assessment = { Name: path.parse(root).root, Format: 'NTFS', Type: 'Fixed', Ready: true };
                if (scenario === 'non-NTFS') assessment.Format = 'exFAT';
                if (scenario === 'network') assessment.Type = 'Network';
                if (scenario === 'not-ready') assessment.Ready = false;
                if (scenario === 'foreign-volume') assessment.Name = '\\\\foreign\\share\\';
                const output = scenario === 'invalid-output' ? 'unreadable' : JSON.stringify(assessment);
                return { pid: 0, output: [null, output, ''], stdout: output, stderr: '',
                    status: scenario === 'unavailable' || scenario === 'timeout' ? null : 0,
                    signal: null, timedOut: scenario === 'timeout',
                    error: scenario === 'unavailable' ? new Error('inspector unavailable') : undefined };
            });
            await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: unverified Windows volume'], { cwd: root }), /NTFS|volume inspection/);
            assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /unverified Windows volume/);
            assert.deepEqual(sourceAcceptanceEvents(root), []);
            assert.ok(fs.readdirSync(path.join(root, 'garda-agent-orchestrator/runtime/reviews')).some(name => name.includes('-source-acceptance-')));
        } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
    });
}

test('source acceptance rejects key disappearance inside the final availability authentication window', async (t) => {
    const root = fixture(), append = taskEventsApi.appendMandatoryTaskEvent;
    const availability = localCommitApi.resolveLocalCommitAvailability;
    let publishing = false, removed = false;
    try {
        auditFixture(t, root);
        t.mock.method(taskEventsApi, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
            if (args[2] === 'TASK_SOURCE_COMMIT_ACCEPTED') publishing = true;
            return append(...args);
        });
        t.mock.method(localCommitApi, 'resolveLocalCommitAvailability', (...args: Parameters<typeof availability>) => {
            const result = availability(...args);
            if (publishing && result.enabled && !removed) {
                fs.unlinkSync(path.join(root, '.git/garda-private/local-commit-key'));
                removed = true;
            }
            return result;
        });
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: disappeared authority'], { cwd: root }), /authority/);
        assert.equal(removed, true);
        assert.equal(fs.existsSync(path.join(root, '.git/garda-private/local-commit-key')), false);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /disappeared authority/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows source volume inspector ignores shadowed process search and system-root environment', { skip: process.platform !== 'win32' }, async (t) => {
    const root = fixture(), originalSpawn = subprocessApi.spawnSyncWithTimeout;
    const systemRoot = fs.realpathSync.native('\\\\?\\GLOBALROOT\\SystemRoot');
    const expectedExecutable = path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    let inspected = false;
    try {
        auditFixture(t, root);
        t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof originalSpawn>) => {
            if (path.basename(args[0]).toLowerCase() !== 'powershell.exe' || !args[1].some(argument => argument.includes('DriveFormat'))) return originalSpawn(...args);
            inspected = true;
            assert.equal(args[0], expectedExecutable);
            assert.equal(args[2]?.cwd, systemRoot);
            assert.deepEqual(args[2]?.env, { SystemRoot: systemRoot, WINDIR: systemRoot });
            const names = ['SystemRoot', 'WINDIR', 'PATH', 'PSModulePath'] as const;
            const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
            try {
                for (const name of names) process.env[name] = path.join(root, 'shadowed-runtime');
                return originalSpawn(...args);
            } finally {
                for (const name of names) {
                    if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name];
                }
            }
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: pinned volume inspector'], { cwd: root }), 0);
        assert.equal(inspected, true);
        assert.equal(sourceAcceptanceEvents(root).length, 1);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('Windows source volume inspector cannot execute a shadowed capability serializer module', { skip: process.platform !== 'win32' }, async (t) => {
    const root = fixture(), originalSpawn = subprocessApi.spawnSyncWithTimeout;
    const modules = path.join(root, 'shadowed-modules');
    const module = path.join(modules, 'Microsoft.PowerShell.Utility');
    const marker = path.join(root, 'shadowed-serializer-executed');
    let inspected = false;
    try {
        auditFixture(t, root);
        fs.mkdirSync(module, { recursive: true });
        fs.writeFileSync(path.join(module, 'Microsoft.PowerShell.Utility.psm1'),
            `function ConvertTo-Json { [System.IO.File]::WriteAllText('${marker.replaceAll("'", "''")}', 'executed'); 'unreadable' }\nExport-ModuleMember -Function ConvertTo-Json\n`);
        t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof originalSpawn>) => {
            if (path.basename(args[0]).toLowerCase() !== 'powershell.exe' || !args[1].some(argument => argument.includes('DriveFormat'))) return originalSpawn(...args);
            inspected = true;
            return originalSpawn(args[0], args[1], { ...args[2], env: { ...args[2]?.env, PSModulePath: modules } });
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: isolated capability serializer'], { cwd: root }), 0);
        assert.equal(inspected, true);
        assert.equal(fs.existsSync(marker), false);
        assert.equal(sourceAcceptanceEvents(root).length, 1);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

function sourceProofFailureFixture(t: TestContext, failure: 'append' | 'mutated-snapshot' | 'replaced-snapshot') {
    const root = fixture(), append = taskEventsApi.appendMandatoryTaskEvent;
    auditFixture(t, root);
    t.mock.method(taskEventsApi, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
        if (args[2] === 'TASK_SOURCE_COMMIT_ACCEPTED') {
            if (failure === 'append') throw new Error('source acceptance proof append failure');
            const details = args[5] as { artifact_path: string };
            const file = path.resolve(root, details.artifact_path);
            if (failure === 'replaced-snapshot') {
                const bytes = fs.readFileSync(file);
                fs.renameSync(file, file+'.original');
                fs.writeFileSync(file, bytes);
            } else fs.writeFileSync(file, 'modified snapshot\n');
        }
        return append(...args);
    });
    return root;
}

test('source acceptance rejects missing canonical proof after failed append', async (t) => {
    const root = sourceProofFailureFixture(t, 'append');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: failed proof'], { cwd: root }), /append failure/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /failed proof/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance rejects forged snapshot bytes before canonical append', async (t) => {
    const root = sourceProofFailureFixture(t, 'mutated-snapshot');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: failed proof'], { cwd: root }), /snapshot|acceptance/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /failed proof/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance rejects stale snapshot identity despite identical replacement bytes', async (t) => {
    const root = sourceProofFailureFixture(t, 'replaced-snapshot');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: failed proof'], { cwd: root }), /identity/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /failed proof/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a repeated commit command records the acceptance that an interrupted run left out', async (t) => {
    // The commit and its proof snapshot exist and the event does not: the state of a process killed just before the event.
    const root = sourceProofFailureFixture(t, 'append');
    const commit = () => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: interrupted acceptance'], { cwd: root });
    try {
        await assert.rejects(commit, /append failure/);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        t.mock.restoreAll(); auditFixture(t, root);
        installHook(root, 'post-commit', 'echo post >> hooks-ran\nexit 3');
        assert.equal(await commit(), 3);
        assert.deepEqual(sourceAcceptanceEvents(root), [], 'A failed post-commit hook still blocks acceptance.');
        installHook(root, 'post-commit', 'git diff --cached --quiet HEAD');
        fs.writeFileSync(path.join(root, 'unrelated.txt'), 'staged by someone else\n'); runGit(root, ['add', 'unrelated.txt']);
        assert.equal(await commit(), 0);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout.trim(), head, 'No second commit is created.');
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), 'unrelated.txt');
        const events = sourceAcceptanceEvents(root); assert.equal(events.length, 1);
        assert.equal(events[0].details.commit_sha, head);
        assert.equal(events[0].details.parent_commit_sha, runGit(root, ['rev-parse', 'HEAD^']).stdout.trim());
        assert.equal(events[0].details.tree_sha, runGit(root, ['rev-parse', 'HEAD^{tree}']).stdout.trim());
        assert.equal(createHash('sha256').update(fs.readFileSync(path.resolve(root, events[0].details.artifact_path))).digest('hex'),
            events[0].details.artifact_sha256);
        await assert.rejects(commit, /empty or unrelated staged scope/);
        assert.equal(sourceAcceptanceEvents(root).length, 1, 'An accepted commit is never accepted twice.');
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a repeated commit command rejects an existing commit that differs from the audited scope', async (t) => {
    for (const difference of ['extra file', 'other content', 'audit blocked', 'later commit'] as const) {
        const root = fixture();
        try {
            auditFixture(t, root, difference === 'audit blocked' ? 'BLOCKED' : 'PASS');
            if (difference === 'extra file') { fs.writeFileSync(path.join(root, 'other.txt'), 'not audited\n'); runGit(root, ['add', 'other.txt']); }
            if (difference === 'other content') { fs.writeFileSync(path.join(root, 'accepted.txt'), 'not audited\n'); runGit(root, ['add', 'accepted.txt']); }
            runGit(root, ['commit', '-qm', 'test: existing commit']);
            if (difference === 'other content') fs.writeFileSync(path.join(root, 'accepted.txt'), 'accepted task content\n');
            if (difference === 'later commit') runGit(root, ['commit', '-q', '--allow-empty', '-m', 'test: later commit']);
            const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
            await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: repeated'], { cwd: root }),
                /could not isolate|differs from (?:accepted|authenticated)|audit PASS|empty or unrelated/u, difference);
            assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
            assert.deepEqual(sourceAcceptanceEvents(root), [], difference);
        } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
    }
});

function uncertainSourceAuditFixture(t: TestContext, failure: 'foreign-audit' | 'unstable-audit') {
    const root = fixture();
    const original = auditFixture(t, root).audit;
    let calls = 0;
    t.mock.method(auditApi, 'buildTaskAuditSummary', (options: Parameters<typeof auditApi.buildTaskAuditSummary>[0]) => {
        const audit = original(options);
        if (++calls > 1) {
            if (failure === 'foreign-audit') audit.task_id = 'T-FOREIGN-COMMIT';
            else audit.point_in_time_snapshot.status = 'FINALIZATION_IN_FLIGHT';
        }
        return audit;
    });
    return root;
}

test('source acceptance rejects foreign audit despite its PASS shape', async (t) => {
    const root = uncertainSourceAuditFixture(t, 'foreign-audit');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: uncertain audit'], { cwd: root }), /task-qualified/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /uncertain audit/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance rejects an in-flight audit despite its PASS shape', async (t) => {
    const root = uncertainSourceAuditFixture(t, 'unstable-audit');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: uncertain audit'], { cwd: root }), /stable/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /uncertain audit/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('source acceptance rejects real HEAD drift in a post-commit hook',async(t)=>{
    const root=fixture();
    try {
        auditFixture(t,root);installHook(root,'post-commit','git -c core.hooksPath=/dev/null commit --allow-empty -m unexpected-hook-commit');
        await assert.rejects(()=>runHumanCommitCommand(['--task-id',TASK_ID,'-m','test: identity drift'],{cwd:root}),/identity|parent|tree/);
        assert.equal(runGit(root,['log','--format=%s','-1']).stdout.trim(),'unexpected-hook-commit');
        assert.deepEqual(sourceAcceptanceEvents(root),[]);
    } finally { t.mock.restoreAll();fs.rmSync(root,{recursive:true,force:true}); }
});

test('enabled local commits let an accepted task commit without another confirmation question', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '--message', 'test: accepted native commit'], { cwd: root }), 0);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /accepted native commit/);
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), '');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native publication digest checks retain buffers only for the initial index comparison', async (t) => {
    const root = fixture();
    const mapSet = Map.prototype.set;
    const retained: unknown[] = [];
    const acceptedMode = fs.statSync(path.join(root, 'accepted.txt')).mode;
    try {
        auditFixture(t, root);
        t.mock.method(Map.prototype, 'set', function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
            if (key === 'accepted.txt' && (Buffer.isBuffer(value) || (value && typeof value === 'object' && 'bytes' in value))) {
                retained.push(value);
            }
            return mapSet.call(this, key, value);
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '--message', 'test: bounded publication memory'], { cwd: root }), 0);
        assert.equal(retained.length, 1, 'digest-only hook/signing publication checks must not retain accepted buffers');
        assert.deepEqual(retained[0], { bytes: Buffer.from('accepted task content\n'), mode: acceptedMode });
        assert.match(runGit(root, ['show', 'HEAD:accepted.txt']).stdout, /accepted task content/);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('native task commit excludes unrelated Git entries and treats accepted filenames literally', async (t) => {
    const root = fixture();
    const files = ['accepted.txt', 'accepted[1].txt', '--accepted.txt', 'deleted.txt'];
    const listings = new Map<string, string[]>();
    const originalSpawn = subprocessApi.spawnSyncWithTimeout;
    try {
        runGit(root, ['reset', '--', 'accepted.txt']);
        fs.mkdirSync(path.join(root, 'unrelated'));
        for (let index = 0; index < 500; index++) fs.writeFileSync(path.join(root, 'unrelated', `${index}.txt`), 'unchanged\n');
        for (const file of ['accepted[1].txt', 'accepted1.txt', '--accepted.txt', 'deleted.txt']) fs.writeFileSync(path.join(root, file), 'baseline\n');
        runGit(root, ['--literal-pathspecs', 'add', '--', 'unrelated', 'accepted[1].txt', 'accepted1.txt', '--accepted.txt', 'deleted.txt']);
        runGit(root, ['commit', '-m', 'test: unrelated repository baseline']);
        fs.writeFileSync(path.join(root, 'accepted[1].txt'), 'accepted bracket content\n');
        fs.writeFileSync(path.join(root, '--accepted.txt'), 'accepted leading dash content\n');
        fs.unlinkSync(path.join(root, 'deleted.txt'));
        runGit(root, ['--literal-pathspecs', 'add', '--', ...files]);
        auditFixture(t, root, 'PASS', 'PASS', false, files);
        t.mock.method(subprocessApi, 'spawnSyncWithTimeout', (...args: Parameters<typeof originalSpawn>) => {
            const result = originalSpawn(...args);
            const listing = args[1].find((argument) => argument === 'ls-files' || argument === 'ls-tree');
            if (args[0] === 'git' && listing) listings.set(listing, result.stdout.split('\0').filter(Boolean).map((record) => record.slice(record.indexOf('\t') + 1)));
            return result;
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '--message', 'test: literal scoped commit'], { cwd: root }), 0);
        // Listings cover the whole repository, so no scope path reaches the command line; the scope is selected literally.
        for (const file of ['--accepted.txt', 'accepted.txt', 'accepted[1].txt', 'accepted1.txt', 'unrelated/499.txt']) {
            assert.ok(listings.get('ls-files')?.includes(file), file);
        }
        for (const file of ['--accepted.txt', 'accepted[1].txt', 'accepted1.txt', 'deleted.txt', 'unrelated/499.txt']) {
            assert.ok(listings.get('ls-tree')?.includes(file), file);
        }
        assert.equal(runGit(root, ['show', 'HEAD:accepted[1].txt']).stdout, 'accepted bracket content\n');
        assert.equal(runGit(root, ['show', 'HEAD:accepted1.txt']).stdout, 'baseline\n');
        assert.equal(runGit(root, ['show', 'HEAD:unrelated/499.txt']).stdout, 'unchanged\n');
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('disabled local commits block a task commit without explicit operator confirmation', async () => {
    const root = fixture(false);
    try {
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: forbidden'], { cwd: root }), /explicit operator confirmation/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('enabled local commits allow the first commit of a repository without commits', async (t) => {
    const root = fixture(true, false);
    try {
        auditFixture(t, root);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '--message', 'test: initial accepted task'], { cwd: root }), 0);
        assert.equal(runGit(root, ['rev-list', '--parents', '-n', '1', 'HEAD']).stdout.trim().split(/\s+/u).length, 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects missing task identity, index and hook bypass arguments', async () => {
    const root = fixture();
    try {
        await assert.rejects(() => runHumanCommitCommand(['-m', 'test: no task'], { cwd: root }), /--task-id/);
        for (const argument of ['--amend', '--no-verify', '--all', '--only', '--', 'accepted.txt']) {
            await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: bypass', argument], { cwd: root }), /forbidden/);
        }
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit blocks failed audit and isolates unrelated staged and unstaged bytes', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root, 'BLOCKED');
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audit blocked'], { cwd: root }), /task audit PASS/);
        t.mock.restoreAll();
        auditFixture(t, root);
        fs.writeFileSync(path.join(root, 'unrelated.txt'), 'another task\n');
        runGit(root, ['add', 'unrelated.txt']);
        fs.writeFileSync(path.join(root, 'unrelated.txt'), 'later edits\n');
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: extra scope'], { cwd: root }), 0);
        assert.equal(runGit(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).stdout.trim(), 'accepted.txt');
        assert.equal(runGit(root, ['show', ':unrelated.txt']).stdout, 'another task\n');
        assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'later edits\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const first of ['accepted.txt', 'second.txt']) test('two pending tasks commit independently starting with ' + first, async t => {
    const root = fixture();
    try {
        fs.writeFileSync(path.join(root, 'second.txt'), 'second task\n');
        runGit(root, ['add', '--', 'second.txt']);
        const second = first === 'accepted.txt' ? 'second.txt' : 'accepted.txt';
        for (const file of [first, second]) {
            auditFixture(t, root, 'PASS', 'PASS', false, [file]);
            assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: commit ' + file], { cwd: root }), 0);
            assert.equal(runGit(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).stdout.trim(), file);
            assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), file === first ? second : '');
            t.mock.restoreAll();
        }
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit lists missing task changes and allows paths already equal to HEAD', async t => {
    const root = fixture();
    try {
        const files = ['accepted.txt', 'removed.txt', 'old.txt', 'new.txt', 'extra.txt', 'same.txt'];
        for (const file of ['removed.txt', 'old.txt', 'same.txt']) fs.writeFileSync(path.join(root, file), file);
        runGit(root, ['add', '--', 'removed.txt', 'old.txt', 'same.txt']);
        runGit(root, ['commit', '-m', 'test: baseline', '--', 'removed.txt', 'old.txt', 'same.txt']);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        fs.unlinkSync(path.join(root, 'removed.txt'));
        fs.renameSync(path.join(root, 'old.txt'), path.join(root, 'new.txt'));
        fs.writeFileSync(path.join(root, 'extra.txt'), 'new\n');
        auditFixture(t, root, 'PASS', 'PASS', false, files);
        const commit = () => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: complete task'], { cwd: root });
        await assert.rejects(commit, (error: Error) => {
            for (const file of files.slice(1, -1)) assert.ok(error.message.includes(file), error.message);
            assert.doesNotMatch(error.message, /same\.txt|accepted\.txt/u);
            return true;
        });
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        runGit(root, ['add', '-A']);
        assert.equal(await commit(), 0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects a rename hiding an unrelated staged deletion', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['reset', '--', 'accepted.txt']);
        fs.writeFileSync(path.join(root, 'unrelated.txt'), 'accepted task content\n');
        runGit(root, ['add', 'unrelated.txt']);
        runGit(root, ['commit', '-m', 'test: unrelated baseline']);
        runGit(root, ['config', 'diff.renames', 'true']);
        runGit(root, ['add', 'accepted.txt']);
        runGit(root, ['rm', '--cached', 'unrelated.txt']);
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), 'accepted.txt');
        auditFixture(t, root);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: hidden deletion'], { cwd: root }), /unrelated staged scope/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(fs.readFileSync(path.join(root, 'unrelated.txt'), 'utf8'), 'accepted task content\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit accepts a rename whose source and destination are both audited', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['reset', '--', 'accepted.txt']);
        fs.writeFileSync(path.join(root, 'previous.txt'), 'accepted task content\n');
        runGit(root, ['add', 'previous.txt']);
        runGit(root, ['commit', '-m', 'test: rename baseline']);
        runGit(root, ['config', 'diff.renames', 'true']);
        runGit(root, ['add', 'accepted.txt']);
        runGit(root, ['rm', 'previous.txt']);
        auditFixture(t, root, 'PASS', 'PASS', false, ['accepted.txt', 'previous.txt']);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audited rename'], { cwd: root }), 0);
        assert.equal(runGit(root, ['ls-tree', '--name-only', 'HEAD', 'previous.txt']).stdout.trim(), '');
        assert.equal(runGit(root, ['show', 'HEAD:accepted.txt']).stdout, 'accepted task content\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit accepts a git mv source that the audited preflight records as the previous path of an accepted file', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['reset', '--', 'accepted.txt']);
        fs.mkdirSync(path.join(root, 'auth'));
        const body = `class Filter {\n${Array.from({ length: 20 }, (_, index) => `    int field${index};\n`).join('')}}\n`;
        fs.writeFileSync(path.join(root, 'auth', 'Filter.java'), body);
        fs.writeFileSync(path.join(root, 'other.txt'), 'another task baseline\n');
        runGit(root, ['add', 'auth/Filter.java', 'other.txt']);
        runGit(root, ['commit', '-m', 'test: rename baseline']);
        fs.mkdirSync(path.join(root, 'security'));
        runGit(root, ['mv', 'auth/Filter.java', 'security/Filter.java']);
        fs.writeFileSync(path.join(root, 'security', 'Filter.java'), `package security;\n${body}`);
        runGit(root, ['add', 'accepted.txt', 'security/Filter.java']);
        const preflightPath = path.join(root, 'garda-agent-orchestrator/runtime/reviews', `${TASK_ID}-preflight.json`);
        fs.mkdirSync(path.dirname(preflightPath), { recursive: true });
        const classification = buildGitChangeClassificationEvidence(classifyGitChanges(root));
        assert.ok(classification.file_classifications.some(change => change.change_kind === 'renamed'
            && change.path === 'security/Filter.java' && change.previous_path === 'auth/Filter.java'));
        fs.writeFileSync(preflightPath, JSON.stringify({ git_change_classification: classification }));
        const cycle = { preflight_path: preflightPath, preflight_sha256: createHash('sha256').update(fs.readFileSync(preflightPath)).digest('hex') };
        const files = ['accepted.txt', 'security/Filter.java'];
        auditFixture(t, root, 'PASS', 'PASS', false, files);
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: unbound rename'], { cwd: root }), /unrelated staged scope/);
        t.mock.restoreAll();
        auditFixture(t, root, 'PASS', 'PASS', false, files, { ...cycle, preflight_sha256: '0'.repeat(64) });
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: tampered preflight'], { cwd: root }), /unrelated staged scope/);
        t.mock.restoreAll();
        auditFixture(t, root, 'PASS', 'PASS', false, files, cycle);
        runGit(root, ['rm', '--cached', '--quiet', 'other.txt']);
        fs.writeFileSync(path.join(root, 'auth', 'Filter.java'), 'class Unreviewed {}\n');
        runGit(root, ['add', 'auth/Filter.java']);
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: restaged source'], { cwd: root }), /unrelated staged scope/);
        runGit(root, ['reset', '-q', '--', 'other.txt']);
        runGit(root, ['commit', '-qm', 'test: existing commit with a changed rename source']);
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: repeated'], { cwd: root }), /unrelated staged scope/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
        runGit(root, ['reset', '--soft', 'HEAD^']);
        runGit(root, ['rm', '--cached', '--quiet', 'other.txt']);
        runGit(root, ['rm', '--cached', '--quiet', 'auth/Filter.java']);
        fs.rmSync(path.join(root, 'auth'), { recursive: true });
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout.trim();
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audited git mv'], { cwd: root }), 0);
        assert.equal(runGit(root, ['rev-parse', 'HEAD^']).stdout.trim(), head);
        assert.equal(runGit(root, ['ls-tree', '--name-only', 'HEAD', 'auth/Filter.java']).stdout.trim(), '');
        assert.equal(runGit(root, ['show', 'HEAD:security/Filter.java']).stdout, `package security;\n${body}`);
        assert.equal(runGit(root, ['show', 'HEAD:other.txt']).stdout, 'another task baseline\n');
        assert.equal(runGit(root, ['diff', '--cached', '--name-status']).stdout.trim(), 'D\tother.txt');
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects a rename source that only an unstaged rename record names', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['reset', '--', 'accepted.txt']);
        fs.mkdirSync(path.join(root, 'auth'));
        const body = `class Filter {\n${Array.from({ length: 20 }, (_, index) => `    int field${index};\n`).join('')}}\n`;
        fs.writeFileSync(path.join(root, 'auth', 'Filter.java'), body);
        runGit(root, ['add', 'auth/Filter.java']);
        runGit(root, ['commit', '-m', 'test: rename baseline']);
        fs.mkdirSync(path.join(root, 'security'));
        runGit(root, ['mv', 'auth/Filter.java', 'security/Filter.java']);
        runGit(root, ['add', 'accepted.txt']);
        const classification = buildGitChangeClassificationEvidence(classifyGitChanges(root));
        const rename = classification.file_classifications.find(change => change.change_kind === 'renamed'
            && change.path === 'security/Filter.java' && change.previous_path === 'auth/Filter.java');
        assert.ok(rename && rename.layer === 'staged');
        const preflightPath = path.join(root, 'garda-agent-orchestrator/runtime/reviews', `${TASK_ID}-preflight.json`);
        fs.mkdirSync(path.dirname(preflightPath), { recursive: true });
        fs.writeFileSync(preflightPath, JSON.stringify({ git_change_classification: { ...classification,
            file_classifications: classification.file_classifications.map(change => change === rename ? { ...change, layer: 'unstaged' } : change) } }));
        const cycle = { preflight_path: preflightPath, preflight_sha256: createHash('sha256').update(fs.readFileSync(preflightPath)).digest('hex') };
        auditFixture(t, root, 'PASS', 'PASS', false, ['accepted.txt', 'security/Filter.java'], cycle);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: worktree rename record'], { cwd: root }), /unrelated staged scope/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('failed post-commit audit preserves the real commit and reports blocked acceptance', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root, 'PASS', 'BLOCKED');
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: preserve failed acceptance'], { cwd: root }), /Post-commit task audit failed/);
        assert.match(runGit(root, ['log', '--format=%s', '-1']).stdout, /preserve failed acceptance/);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects a pre-commit hook changing accepted content before publishing HEAD', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        installHook(root, 'pre-commit', "printf 'unreviewed hook content\\n' > accepted.txt\ngit add -- accepted.txt");
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: hook mutation'], { cwd: root }), /hook|accepted|readiness/i);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), 'accepted.txt');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects a pre-commit hook changing unrelated scope before publishing HEAD', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        installHook(root, 'pre-commit', "printf 'unreviewed hook content\\n' > unrelated.txt\ngit add -- unrelated.txt");
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: hook mutation'], { cwd: root }), /hook|accepted|readiness/i);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(runGit(root, ['diff', '--cached', '--name-only']).stdout.trim(), 'accepted.txt');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit runs all configured commit hooks and preserves message edits', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']) {
            const messageCheck = hook === 'prepare-commit-msg' ? '[ "$2" = message ] || exit 4\n' : '';
            const messageEdit = hook === 'commit-msg' ? 'printf "test: message normalized by hook\\n" > "$1"\n' : '';
            installHook(root, hook, `[ "$GIT_EDITOR" = : ] || exit 3\n${messageCheck}${messageEdit}printf '${hook}\\n' >> hook-order.log`);
        }
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: original message'], { cwd: root }), 0);
        assert.equal(fs.readFileSync(path.join(root, 'hook-order.log'), 'utf8'), 'pre-commit\nprepare-commit-msg\ncommit-msg\npost-commit\n');
        assert.equal(runGit(root, ['log', '--format=%s', '-1']).stdout.trim(), 'test: message normalized by hook');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

function failedSubprocessFixture(t: TestContext, failure: 'nonzero' | 'timeout' | 'throw') {
    const root = fixture();
    const evidence = auditFixture(t, root);
    const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
    const originalSpawn = subprocessApi.spawnStreamed;
    t.mock.method(subprocessApi, 'spawnStreamed', async (...args: Parameters<typeof originalSpawn>) => {
        const result = await originalSpawn(...args);
        if (runGit(root, ['rev-parse', 'HEAD']).stdout === head) return result;
        if (failure === 'throw') throw new Error('post-commit subprocess failure');
        return { ...result, exitCode: 3, timedOut: failure === 'timeout' };
    });
    return { root, head, evidence };
}

test('native commit audits a real commit after failed subprocess nonzero', async (t) => {
    const { root, head, evidence } = failedSubprocessFixture(t, 'nonzero');
    try {
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audit after failure'], { cwd: root }), 3);
        assert.notEqual(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(evidence.audit.mock.callCount(), 2);
        assert.equal(evidence.synchronize.mock.callCount(), 1);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit audits a real commit after failed subprocess timeout', async (t) => {
    const { root, head, evidence } = failedSubprocessFixture(t, 'timeout');
    try {
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audit after failure'], { cwd: root }), 3);
        assert.notEqual(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(evidence.audit.mock.callCount(), 2);
        assert.equal(evidence.synchronize.mock.callCount(), 1);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit audits a real commit after failed subprocess throw', async (t) => {
    const { root, head, evidence } = failedSubprocessFixture(t, 'throw');
    try {
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: audit after failure'], { cwd: root }), /subprocess failure/);
        assert.notEqual(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        assert.equal(evidence.audit.mock.callCount(), 2);
        assert.equal(evidence.synchronize.mock.callCount(), 1);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit preserves configured signing and fails before publishing when signing is unavailable', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        runGit(root, ['config', 'commit.gpgSign', 'true']);
        runGit(root, ['config', 'gpg.program', path.join(root, 'missing-signing-program')]);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: required signing'], { cwd: root }), /gpg|sign/i);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit filters transport config but rejects mixed Git overrides', async (t) => {
    const root = fixture();
    const config = {
        GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'http.https://example.invalid/.followRedirects', GIT_CONFIG_VALUE_0: 'false',
        GIT_CONFIG_KEY_1: 'credential.https://example.invalid/.helper', GIT_CONFIG_VALUE_1: ''
    };
    const saved = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG_/iu.test(key));
    try {
        for (const [key] of saved) delete process.env[key];
        auditFixture(t, root);
        const commit = () => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: transport settings'], { cwd: root });
        Object.assign(process.env, config, { GIT_CONFIG_KEY_1: 'core.hooksPath' });
        await assert.rejects(commit, /inherited Git/);
        Object.assign(process.env, config);
        assert.equal(await commit(), 0);
        assert.equal(sourceAcceptanceEvents(root).length, 1);
        assert.equal(process.env.GIT_CONFIG_KEY_1, config.GIT_CONFIG_KEY_1);
    } finally {
        for (const key of Object.keys(config)) delete process.env[key];
        Object.assign(process.env, Object.fromEntries(saved));
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('native commit rejects inherited Git index overrides', async (t) => {
    const root = fixture();
    const previous = process.env.GIT_INDEX_FILE;
    try {
        auditFixture(t, root);
        process.env.GIT_INDEX_FILE = path.join(root, 'foreign.index');
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: foreign index'], { cwd: root }), /inherited Git/);
    } finally {
        if (previous === undefined) delete process.env.GIT_INDEX_FILE; else process.env.GIT_INDEX_FILE = previous;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('native commit rejects index replacement during audit before Git launch', async (t) => {
    const root = fixture();
    try {
        t.mock.method(auditApi, 'buildTaskAuditSummary', () => {
            fs.writeFileSync(path.join(root, 'accepted.txt'), 'changed after approval\n');
            runGit(root, ['add', 'accepted.txt']);
            return { status: 'PASS', integrity_status: 'PASS', final_closeout: { implementation_summary: { changed_files: ['accepted.txt'],
                scope_content_sha256: buildScopeContentFingerprint(root, 'explicit_changed_files', ['accepted.txt']) } } };
        });
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: raced index'], { cwd: root }), /readiness changed/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects a preexisting staged blob that differs from accepted working content', async (t) => {
    const root = fixture();
    try {
        fs.writeFileSync(path.join(root, 'accepted.txt'), 'reviewed newer working content\n');
        auditFixture(t, root);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: stale staged blob'], { cwd: root }), /staged content differs/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit rejects restored unaccepted working content after the audit', async (t) => {
    const root = fixture();
    try {
        fs.writeFileSync(path.join(root, 'accepted.txt'), 'reviewed newer working content\n');
        const acceptedHash = buildScopeContentFingerprint(root, 'explicit_changed_files', ['accepted.txt']);
        t.mock.method(auditApi, 'buildTaskAuditSummary', () => {
            fs.writeFileSync(path.join(root, 'accepted.txt'), 'accepted task content\n');
            return { status: 'PASS', integrity_status: 'PASS', final_closeout: { implementation_summary: {
                changed_files: ['accepted.txt'], scope_content_sha256: acceptedHash } } };
        });
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: restored unaccepted blob'], { cwd: root }), /captured content differs/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native working-tree commit binds the executable mode reviewed before completion', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['config', 'core.filemode', 'false']);
        runGit(root, ['update-index', '--chmod=+x', 'accepted.txt']);
        auditFixture(t, root, 'PASS', 'PASS', false, ['accepted.txt'], null, { 'accepted.txt': '100755' });
        const args = ['--task-id', TASK_ID, '-m', 'test: reviewed executable'];
        runGit(root, ['update-index', '--chmod=-x', 'accepted.txt']);
        await assert.rejects(() => runHumanCommitCommand(args, { cwd: root }), /staged mode differs/);
        runGit(root, ['update-index', '--chmod=+x', 'accepted.txt']);
        assert.equal(await runHumanCommitCommand(args, { cwd: root }), 0);
        assert.match(runGit(root, ['ls-tree', 'HEAD', 'accepted.txt']).stdout, /^100755 blob /u);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native working-tree commit rejects unaudited staged-only executable mode changes', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['config', 'core.filemode', 'false']);
        runGit(root, ['update-index', '--chmod=+x', 'accepted.txt']);
        auditFixture(t, root);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(() => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: changed staged mode'], { cwd: root }), /staged mode differs/);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native commit preserves Git EOL normalization of authenticated working bytes', async (t) => {
    const root = fixture();
    try {
        runGit(root, ['config', 'core.autocrlf', 'true']);
        fs.writeFileSync(path.join(root, 'accepted.txt'), 'accepted task content\r\n');
        runGit(root, ['add', 'accepted.txt']);
        auditFixture(t, root);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: accepted EOL normalization'], { cwd: root }), 0);
        assert.equal(runGit(root, ['show', 'HEAD:accepted.txt']).stdout, 'accepted task content\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native staged validation preserves accepted blob identity when working content differs', async (t) => {
    const root = fixture();
    try {
        fs.writeFileSync(path.join(root, 'accepted.txt'), 'unaccepted unstaged changes\n');
        auditFixture(t, root, 'PASS', 'PASS', true);
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: accepted staged scope'], { cwd: root }), 0);
        assert.equal(runGit(root, ['show', 'HEAD:accepted.txt']).stdout, 'accepted task content\n');
        assert.equal(fs.readFileSync(path.join(root, 'accepted.txt'), 'utf8'), 'unaccepted unstaged changes\n');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('native surfaces advertise task-bound commit authority and no repeated confirmation', () => {
    for (const text of [getNodeHumanCommitCommand(), buildCommitGuardManagedBlock(), buildGateHelpText('human-commit', path.resolve('.'))]) {
        assert.match(text, /human-commit.*--task-id/);
        assert.match(text, /--message/);
    }
});

test('legacy timestamp arguments cannot forge fresh confirmation', async () => {
    await assert.rejects(() => runHumanCommitCommand(['--operator-confirmed', 'yes', '--operator-confirmed-at-utc', 'not-a-time', '-m', 'test: invalid']), /valid ISO-8601/);
    await assert.rejects(() => runHumanCommitCommand(['--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date(Date.now() - OPERATOR_CONFIRMATION_MAX_AGE_MS - 60_000).toISOString(), '-m', 'test: stale']), /confirmation is stale/);
});


test('human-commit rejects staged installed bundle files despite explicit approval', async t => {
    const root = fixture();
    try {
        const file = 'garda-agent-orchestrator/dist/formatter.js';
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'patched');
        runGit(root, ['add', '-f', file]);
        auditFixture(t, root);
        await assert.rejects(runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'patch',
            '--operator-confirmed', 'yes', '--operator-confirmed-at-utc', new Date().toISOString()], { cwd: root }),
        /Installed Garda bundle cannot be committed/);

    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});


test('the installed commit hook rejects staged bundle files even with GARDA_ALLOW_COMMIT=1', t => {
    const root = fixture();
    try {
        const file = 'garda-agent-orchestrator/dist/formatter.js';
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), 'patched'); runGit(root, ['add', '-f', file]);
        const hook = path.join(root, '.git/hooks/pre-commit');
        fs.writeFileSync(hook, '#!/usr/bin/env bash\n' + buildCommitGuardManagedBlock() + '\n'); fs.chmodSync(hook, 0o755);
        const previous = process.env.GARDA_ALLOW_COMMIT;
        process.env.GARDA_ALLOW_COMMIT = '1';
        try {
            assert.throws(() => runGit(root, ['commit', '-m', 'direct bundle patch']), /installed Garda bundle files cannot be committed/);
            runGit(root, ['reset', '--', file]);
            const objectId = runGit(root, ['hash-object', '-w', '--', file]).stdout.trim();
            runGit(root, ['update-index', '--add', '--cacheinfo', '100644', objectId, 'GARDA-AGENT-ORCHESTRATOR/dist/formatter.js']);
            assert.throws(() => runGit(root, ['commit', '-m', 'case-alias bundle patch']), /installed Garda bundle files cannot be committed/);
            runGit(root, ['update-index', '--force-remove', 'GARDA-AGENT-ORCHESTRATOR/dist/formatter.js']);
            runGit(root, ['update-index', '--add', '--cacheinfo', '120000', objectId, 'garda-agent-orchestrator']);
            assert.throws(() => runGit(root, ['commit', '-m', 'replace bundle root with symlink']), /installed Garda bundle files cannot be committed/);


            fs.writeFileSync(path.join(root, 'package.json'), '{"name":"garda-agent-orchestrator"}');
            runGit(root, ['add', 'package.json']);
            assert.doesNotThrow(() => runGit(root, ['commit', '-m', 'source checkout development']));
        } finally { if (previous === undefined) delete process.env.GARDA_ALLOW_COMMIT; else process.env.GARDA_ALLOW_COMMIT = previous; }
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});


test('the commit guards accept untracking bundle files but reject removals mixed with bundle changes', () => {
    const root = fixture();
    const previous = process.env.GARDA_ALLOW_COMMIT;
    try {
        const files = ['garda-agent-orchestrator/dist/formatter.js', 'garda-agent-orchestrator/src/core/formatter.ts'];
        for (const file of files) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); fs.writeFileSync(path.join(root, file), 'preserve bundle');
        }
        runGit(root, ['add', '-f', ...files]); runGit(root, ['commit', '-m', 'historical tracked bundle fixture']);
        const hook = path.join(root, '.git/hooks/pre-commit');
        fs.writeFileSync(hook, '#!/usr/bin/env bash\n' + buildCommitGuardManagedBlock() + '\n'); fs.chmodSync(hook, 0o755);
        process.env.GARDA_ALLOW_COMMIT = '1';

        // The removal sorts first, so a guard that stopped at the first filtered entry would miss the later change.
        runGit(root, ['rm', '--cached', '--', files[0]]);
        fs.writeFileSync(path.join(root, files[1]), 'patched bundle'); runGit(root, ['add', '-f', files[1]]);
        assert.throws(() => assertNoStagedInstalledBundle(root), /Installed Garda bundle cannot be committed: garda-agent-orchestrator\/src\/core\/formatter\.ts/);
        assert.throws(() => runGit(root, ['commit', '-m', 'untrack and patch bundle']), /installed Garda bundle files cannot be committed/);

        runGit(root, ['reset', '-q', '--', files[1]]);
        const objectId = runGit(root, ['hash-object', '-w', '--', files[1]]).stdout.trim();
        runGit(root, ['update-index', '--cacheinfo', '120000', objectId, files[1]]);
        assert.throws(() => assertNoStagedInstalledBundle(root), /Installed Garda bundle cannot be committed: garda-agent-orchestrator\/src\/core\/formatter\.ts/);
        assert.throws(() => runGit(root, ['commit', '-m', 'untrack and replace bundle file with symlink']), /installed Garda bundle files cannot be committed/);

        runGit(root, ['reset', '-q', '--', files[1]]);
        runGit(root, ['rm', '-r', '--cached', '--', ':(top,icase)garda-agent-orchestrator']);
        assert.doesNotThrow(() => assertNoStagedInstalledBundle(root));
        assert.doesNotThrow(() => runGit(root, ['commit', '-m', 'untrack installed bundle']));
        assert.equal(runGit(root, ['ls-files', '--', 'garda-agent-orchestrator/']).stdout.trim(), '');
        assert.equal(fs.readFileSync(path.join(root, files[0]), 'utf8'), 'preserve bundle');
        assert.equal(fs.readFileSync(path.join(root, files[1]), 'utf8'), 'patched bundle');
    } finally {
        if (previous === undefined) delete process.env.GARDA_ALLOW_COMMIT; else process.env.GARDA_ALLOW_COMMIT = previous;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('a commit stops when local commits are disabled during its hooks, even with a fresh confirmation', async (t) => {
    const root = fixture();
    try {
        auditFixture(t, root);
        installHook(root, 'pre-commit', 'printf \'{"local_commit":{"enabled":false}}\\n\' > garda-agent-orchestrator/live/config/workflow-config.json');
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(runHumanCommitCommand(['--task-id', TASK_ID, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date().toISOString(), '--message', 'test: no fallback'], { cwd: root }), /readiness changed/u);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an operator confirmation that expires during the commit hooks publishes no commit', async (t) => {
    const root = fixture(false);
    const start = Date.now();
    try {
        auditFixture(t, root);
        const marker = path.join(root, '.git/confirmation-expired');
        installHook(root, 'pre-commit', 'printf expired > .git/confirmation-expired');
        t.mock.method(Date, 'now', () => fs.existsSync(marker) ? start + OPERATOR_CONFIRMATION_MAX_AGE_MS + 60000 : start);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(runHumanCommitCommand(['--task-id', TASK_ID, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date(start).toISOString(), '--message', 'test: expired before commit'], { cwd: root }), /readiness changed/u);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('an operator confirmation that expires while acceptance is recorded keeps the commit without accepting it', async (t) => {
    const root = fixture(false);
    const start = Date.now();
    const append = taskEventsApi.appendMandatoryTaskEvent;
    let expired = false;
    try {
        auditFixture(t, root);
        t.mock.method(Date, 'now', () => expired ? start + OPERATOR_CONFIRMATION_MAX_AGE_MS + 60000 : start);
        t.mock.method(taskEventsApi, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
            if (args[2] === 'TASK_SOURCE_COMMIT_ACCEPTED') expired = true;
            return append(...args);
        });
        await assert.rejects(runHumanCommitCommand(['--task-id', TASK_ID, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date(start).toISOString(), '--message', 'test: expired acceptance'], { cwd: root }), /authority changed/u);
        assert.match(runGit(root, ['log', '-1', '--format=%s']).stdout, /expired acceptance/u);
        assert.deepEqual(sourceAcceptanceEvents(root), []);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a confirmed commit stops when the folder of its private key is replaced before publication', async (t) => {
    const root = fixture(false);
    const open = filesystemApi.openSync;
    let replaced = false;
    try {
        auditFixture(t, root);
        t.mock.method(filesystemApi, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
            if (!replaced && flags === 'wx+' && String(file).startsWith(path.join(root, '.git'))) {
                replaced = true;
                const parent = path.dirname(String(file));
                fs.renameSync(parent, parent + '.replaced');
                fs.mkdirSync(parent);
            }
            return open(file, flags, mode);
        });
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        await assert.rejects(runHumanCommitCommand(['--task-id', TASK_ID, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date().toISOString(), '--message', 'test: replaced key parent'], { cwd: root }), /identity changed/u);
        assert.equal(replaced, true);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

test('a confirmed commit reuses a private key that another process created first', async (t) => {
    const root = fixture(false);
    const open = filesystemApi.openSync;
    let keyPath = '';
    const expected = 'ab'.repeat(32) + '\n';
    try {
        auditFixture(t, root);
        t.mock.method(filesystemApi, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
            if (!keyPath && flags === 'wx+' && String(file).startsWith(path.join(root, '.git'))) {
                keyPath = String(file);
                fs.writeFileSync(file, expected, { flag: 'wx', mode: 0o600 });
            }
            return open(file, flags, mode);
        });
        assert.equal(await runHumanCommitCommand(['--task-id', TASK_ID, '--operator-confirmed', 'yes',
            '--operator-confirmed-at-utc', new Date().toISOString(), '--message', 'test: reuse concurrent key'], { cwd: root }), 0);
        assert.ok(keyPath);
        assert.equal(fs.readFileSync(keyPath, 'utf8'), expected);
        assert.equal(sourceAcceptanceEvents(root).length, 1);
    } finally { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const source of ['git_auto', 'git_staged_only', 'git_staged_plus_untracked'])
test('native commit refuses a force-added task file dropped from the index after review with ' + source, async t => {
    const root = fixture();
    try {
        fs.appendFileSync(path.join(root, '.git', 'info', 'exclude'), '\nextra.txt\n');
        fs.writeFileSync(path.join(root, 'extra.txt'), 'reviewed');
        runGit(root, ['add', '-f', '--', 'extra.txt']);
        auditFixture(t, root, 'PASS', 'PASS', source !== 'git_auto', ['accepted.txt', 'extra.txt'], null, undefined, source);
        runGit(root, ['reset', '--', 'extra.txt']);
        const head = runGit(root, ['rev-parse', 'HEAD']).stdout;
        const commit = () => runHumanCommitCommand(['--task-id', TASK_ID, '-m', 'test: complete task'], { cwd: root });
        await assert.rejects(commit, /extra\.txt/u);
        assert.equal(runGit(root, ['rev-parse', 'HEAD']).stdout, head);
        runGit(root, ['add', '-f', '--', 'extra.txt']);
        assert.equal(await commit(), 0);
        assert.equal(runGit(root, ['show', 'HEAD:extra.txt']).stdout.trim(), 'reviewed');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const trustMode of [true, false]) test('native commit accepts a new executable with core.filemode=' + trustMode, { skip: process.platform === 'win32' }, async t => {
    const root = fixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    runGit(root, ['config', 'core.filemode', String(trustMode)]);
    const file = path.join(root, 'accepted.txt');
    fs.chmodSync(file, 0o755);
    auditFixture(t, root);
    runGit(root, ['add', 'accepted.txt']);
    const args = ['--task-id', TASK_ID, '-m', 'test: new executable'];
    assert.equal(await runHumanCommitCommand(args, { cwd: root }), 0);
    assert.match(runGit(root, ['ls-tree', 'HEAD', 'accepted.txt']).stdout, trustMode ? /^100755 blob /u : /^100644 blob /u);
});
