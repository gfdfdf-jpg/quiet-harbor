import * as fs from 'node:fs';
import * as path from 'node:path';
import { INSTALLED_BUNDLE_GUIDANCE, installedBundleScopePaths } from '../../../../gates/protected-control-plane/installed-bundle-guard';
import { fsyncDirectoryBestEffort } from '../../../../core/filesystem';
import { assertContainedDestination, bindContainedDestination, ensureContainedDirectory } from '../../../../core/contained-filesystem';
import {
    assertPublishedNativeCommitIdentity,
    runNativeCommitHook,
    type PreparedNativeCommit
} from './local-commit-git';
import { assertOperatorScopeConfirmationFresh, type OperatorCommitInvocation } from './local-commit-invocation';

function hasDirectOperatorCheckout(prepared: PreparedNativeCommit, branch: string): boolean {
    // Recursing through another symbolic ref would leave part of the checkout identity unlocked.
    return prepared.git(['symbolic-ref', '--quiet', '--no-recurse', 'HEAD']).replace(/\r?\n$/u, '') === branch
        && prepared.git(['for-each-ref', '--format=%(symref)', '--', branch]).trim() === '';
}

export function assertOperatorCommitReady(
    invocation: OperatorCommitInvocation, prepared: PreparedNativeCommit
): void {
    const scope = invocation.operatorScope;
    assertOperatorScopeConfirmationFresh(invocation);
    prepared.git(['check-ref-format', scope.branch]);
    if ('refs/heads/' + prepared.git(['branch', '--show-current']).replace(/\r?\n$/u, '') !== scope.branch
        || !hasDirectOperatorCheckout(prepared, scope.branch)) {
        throw new Error('Operator-scope branch differs from the approved branch; review and confirm the current scope.');
    }
    if (prepared.head !== scope.head || prepared.readHead() !== scope.head) {
        throw new Error('Operator-scope parent differs from the approved HEAD; review and confirm the current scope.');
    }
    if (prepared.git(['rev-parse', 'HEAD^{tree}']).trim() === scope.tree) {
        throw new Error('Operator-scope commit requires nonempty staged changes.');
    }
    bindContainedDestination(invocation.cwd, prepared.commitIndex);
    if (prepared.git(['write-tree'], undefined, true).trim() !== scope.tree
        || prepared.git(['diff-index', '--cached', '--no-renames', '--ignore-submodules=none',
            '--name-only', '-z', scope.tree, '--'])) {
        throw new Error('Operator-scope staged changes differ from the approved tree; review and confirm the current scope.');
    }
    const protectedPaths = installedBundleScopePaths(invocation.cwd, prepared.git(['diff-tree', '--no-commit-id', '-r',
        '--no-renames', '--diff-filter=d', '--name-only', '-z', scope.head, scope.tree, '--']).split('\0').filter(Boolean));
    if (protectedPaths.length) {
        throw new Error('Installed Garda bundle cannot be committed: ' + protectedPaths.join(', ') + '. ' + INSTALLED_BUNDLE_GUIDANCE);
    }
}

export function consumeOperatorCommitConfirmation(
    invocation: OperatorCommitInvocation, prepared: PreparedNativeCommit
): void {
    const scope = invocation.operatorScope;
    const metadata = path.resolve(invocation.cwd, prepared.git(['rev-parse', '--git-common-dir']).replace(/\r?\n$/u, ''));
    // The local worktree's Git metadata owns consumption across all linked checkouts.
    const namespace = bindContainedDestination(path.parse(metadata).root, metadata);
    if (namespace.missingAt) throw new Error('Operator-scope common Git metadata is unavailable.');
    const directory = path.join(namespace.path, 'garda-consumed-operator-commits');
    ensureContainedDirectory(namespace.path, directory);
    fsyncDirectoryBestEffort(namespace.path);
    const receipt = path.join(directory, scope.confirmedAtUtc.replace(/[^0-9]/gu, '') + '.json');
    assertContainedDestination(bindContainedDestination(namespace.path, receipt));
    assertContainedDestination(namespace);
    // Reserve before hooks; ambiguous failures consume the approval instead of permitting replay.
    let fd: number;
    try { fd = fs.openSync(receipt, 'wx', 0o600); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new Error('Operator-scope confirmation was already used; obtain a new explicit yes.');
        }
        throw error;
    }
    try { fs.writeFileSync(fd, JSON.stringify(scope) + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    fsyncDirectoryBestEffort(directory);
}

export function publishOperatorRef(
    prepared: PreparedNativeCommit, invocation: OperatorCommitInvocation, commit: string, reflog: string
): void {
    // Check after all final Git inspections, immediately before dispatching publication.
    assertOperatorScopeConfirmationFresh(invocation);
    const scope = invocation.operatorScope;
    // Even if checkout changes after the last inspection, never publish through moving HEAD.
    try { prepared.git(['update-ref', '--no-deref', '-m', reflog, scope.branch, commit, scope.head]); }
    catch (updateError) {
        let observed: string;
        try { observed = prepared.git(['rev-parse', '--verify', scope.branch]).trim(); }
        catch (inspectionError) {
            throw new Error('Git did not report the operator ref update and the approved branch could not be inspected. '
                + 'Inspect the branch before attempting another approval.', { cause: new AggregateError([updateError, inspectionError]) });
        }
        if (observed === scope.head) throw updateError;
        if (observed !== commit) {
            throw new Error('Git did not report the operator ref update and the branch moved to an unexpected commit. '
                + 'Inspect branch history before retrying.', { cause: updateError });
        }
        assertPublishedNativeCommitIdentity(prepared, scope.tree, commit, scope.branch);
        process.stderr.write('Git did not report the ref update result; verified the intended operator commit and will run the post-commit hook.\n');
    }
}

export async function runOperatorPostCommitHook(
    invocation: OperatorCommitInvocation, prepared: PreparedNativeCommit, commit: string
): Promise<number> {
    const { branch } = invocation.operatorScope;
    const locks: Array<{ parent: ReturnType<typeof bindContainedDestination>; lockPath: string; fd: number }> = [];
    const errors: unknown[] = [];
    let result: number | undefined;
    // Git reads remain available to the hook; cooperating Git writers cannot move either ref under it.
    try {
        try {
            for (const ref of ['HEAD', branch]) {
                const refPath = prepared.git(['rev-parse', '--path-format=absolute', '--git-path', ref]).replace(/\r?\n$/u, '');
                if (!path.isAbsolute(refPath)) throw new Error('Git did not identify an absolute operator commit ref path.');
                const parent = bindContainedDestination(path.parse(refPath).root, path.dirname(refPath));
                assertContainedDestination(parent);
                const lockPath = refPath + '.lock';
                locks.push({ parent, lockPath, fd: fs.openSync(lockPath, 'wx', 0o600) });
            }
            if (!hasDirectOperatorCheckout(prepared, branch) || prepared.readHead() !== commit) {
                throw new Error('The active checkout no longer matches the approved commit.');
            }
        } catch (error) {
            throw new Error('Cannot run the post-commit hook in the approved checkout. Preserve the published commit for diagnosis.',
                { cause: error });
        }
        result = await runNativeCommitHook(invocation.cwd, prepared, 'post-commit');
    } catch (error) {
        errors.push(error);
    } finally {
        for (const { parent, lockPath, fd } of locks.reverse()) {
            try {
                let owned: fs.BigIntStats;
                try { owned = fs.fstatSync(fd, { bigint: true }); }
                finally { fs.closeSync(fd); }
                assertContainedDestination(parent);
                const current = fs.lstatSync(lockPath, { bigint: true });
                if (owned.dev !== current.dev || owned.ino !== current.ino) errors.push(new Error('Git ref lock changed: ' + lockPath));
                else fs.unlinkSync(lockPath);
            } catch (error) { errors.push(error); }
        }
    }
    if (result === undefined && errors.length === 1) throw errors[0];
    if (errors.length || result === undefined) throw new AggregateError(errors, 'Could not finish operator post-commit cleanup; inspect the published commit.');
    return result;
}

export function verifyOperatorCommit(
    invocation: OperatorCommitInvocation, prepared: PreparedNativeCommit,
    publishedCommit: string | undefined, postCommitHookSucceeded: boolean
): void {
    // Even a lost Git response is reconciled before the normal post-commit flow.
    if (!publishedCommit) return;
    const { branch, tree } = invocation.operatorScope;
    assertPublishedNativeCommitIdentity(prepared, tree, publishedCommit, branch);
    if (postCommitHookSucceeded) process.stdout.write('Operator local commit verified: ' + publishedCommit + '. No task acceptance was recorded.\n');
}
