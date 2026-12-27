import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { authenticateLocalCommitWorkflowAudit, resolveLocalCommitAvailability } from '../../../../core/auth/local-commit-availability';
import { assertContainedDestination, assertExistingPathIdentity, bindContainedDestination } from '../../../../core/contained-filesystem';
import { resolveWorkflowConfigPath } from '../../../../core/full-suite-validation-config';
import { runGit } from '../../../../core/git-helpers';
import { TASK_QUEUE_FILENAME } from '../../../../core/orchestration-constants';

const SOURCE_INPUT_MAX_BYTES = 4 * 1024 * 1024;
const SOURCE_GIT_OPTIONS = { timeoutMs: 5_000, maxBuffer: SOURCE_INPUT_MAX_BYTES };

export interface IntermediateCompositionAuthority {
    stamp: string | null;
    error?: string;
}

interface IntermediateSourceSnapshot {
    repo_root: string;
    source_head_sha: string;
    source_tree_sha: string;
    source_status_sha256: string;
    clean_worktree: boolean;
    task_queue_sha256: string | null;
    workflow_config_sha256: string | null;
}

export interface IntermediateSourceComposition {
    schema_version: 1;
    status: 'STABLE_CLEAN' | 'CHANGED_OR_DIRTY' | 'UNAVAILABLE';
    before: IntermediateSourceSnapshot | null;
    after: IntermediateSourceSnapshot | null;
    unavailable_reasons: string[];
}

function readCompositionInputHash(repoRoot: string, filePath: string): string | null {
    const binding = bindContainedDestination(repoRoot, filePath);
    if (binding.missingAt) { assertContainedDestination(binding); return null; }
    const descriptor = fs.openSync(filePath,
        fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW || 0));
    try {
        const original = binding.existing[binding.existing.length - 1]!;
        const stat = fs.fstatSync(descriptor, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(SOURCE_INPUT_MAX_BYTES)
            || stat.dev !== original.dev || stat.ino !== original.ino
            || stat.mode !== original.mode || stat.birthtimeNs !== original.birthtimeNs) {
            throw new Error('Source composition requires an ordinary bounded input with intact path identity.');
        }
        const bytes = Buffer.alloc(Number(stat.size) + 1);
        let length = 0;
        while (length < bytes.length) {
            const count = fs.readSync(descriptor, bytes, length, bytes.length - length, null);
            if (count === 0) break;
            length += count;
        }
        const after = fs.fstatSync(descriptor, { bigint: true });
        assertExistingPathIdentity(binding);
        if (length !== Number(stat.size) || after.size !== stat.size
            || after.ctimeNs !== stat.ctimeNs || after.mtimeNs !== stat.mtimeNs) {
            throw new Error('Source composition input changed during its bounded read.');
        }
        return createHash('sha256').update(bytes.subarray(0, length)).digest('hex');
    } finally { fs.closeSync(descriptor); }
}

export function observeIntermediateSource(repoRoot: string): {
    snapshot: IntermediateSourceSnapshot | null; error: string | null;
} {
    try {
        const root = fs.realpathSync.native(repoRoot);
        const git = (args: string[]) => runGit(repoRoot, args, SOURCE_GIT_OPTIONS);
        const top = fs.realpathSync.native(git(['rev-parse', '--show-toplevel']).trim());
        if (top !== root) throw new Error('Source composition Git root differs from the command workspace.');
        const head = git(['rev-parse', '--verify', 'HEAD']).trim();
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) throw new Error('Source commit identity is unavailable.');
        const tree = git(['rev-parse', '--verify', `${head}^{tree}`]).trim();
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(tree)) throw new Error('Source tree identity is unavailable.');
        const statusArgs = ['status', '--porcelain=v1', '--untracked-files=all', '-z'];
        const status = git(statusArgs);
        const snapshot = {
            repo_root: root, source_head_sha: head, source_tree_sha: tree,
            source_status_sha256: createHash('sha256').update(status).digest('hex'),
            clean_worktree: status.length === 0,
            task_queue_sha256: readCompositionInputHash(repoRoot, path.join(repoRoot, TASK_QUEUE_FILENAME)),
            workflow_config_sha256: readCompositionInputHash(repoRoot, resolveWorkflowConfigPath(repoRoot))
        };
        if (git(['rev-parse', '--verify', 'HEAD']).trim() !== head || git(statusArgs) !== status) {
            throw new Error('Source composition changed during snapshot observation.');
        }
        return { snapshot, error: null };
    } catch (error: unknown) {
        // Optional observation failure is explicit metadata, never a command-success or acceptance claim.
        const reason = error instanceof Error ? error.message.split('\n')[0].slice(0, 240) : 'Source observation failed.';
        return { snapshot: null, error: reason };
    }
}

export function bindIntermediateSourceComposition(
    before: ReturnType<typeof observeIntermediateSource>, after: ReturnType<typeof observeIntermediateSource>
): IntermediateSourceComposition {
    const stable = before.snapshot?.clean_worktree === true && after.snapshot?.clean_worktree === true
        && JSON.stringify(before.snapshot) === JSON.stringify(after.snapshot);
    return {
        schema_version: 1,
        status: !before.snapshot || !after.snapshot ? 'UNAVAILABLE' : stable ? 'STABLE_CLEAN' : 'CHANGED_OR_DIRTY',
        before: before.snapshot, after: after.snapshot,
        unavailable_reasons: [before.error, after.error].filter((reason): reason is string => reason !== null)
    };
}

export function compositionAuthenticationError(error: unknown): string {
    return error instanceof Error ? error.message.split('\n')[0].slice(0, 240) : 'Native composition authentication unavailable.';
}

export function observeCompositionAuthority(repoRoot: string): IntermediateCompositionAuthority {
    try {
        if (!resolveLocalCommitAvailability(repoRoot).enabled) return { stamp: null };
        const authentication = authenticateLocalCommitWorkflowAudit(repoRoot,
            { event_source: 'native-intermediate-composition-authority', schema_version: 1 }, false).local_commit_authentication;
        return { stamp: authentication ? JSON.stringify(authentication) : null };
    } catch (error: unknown) {
        return { stamp: null, error: compositionAuthenticationError(error) };
    }
}
