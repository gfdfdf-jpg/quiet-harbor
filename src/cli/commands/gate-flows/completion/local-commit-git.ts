import * as fs from 'node:fs';
import * as path from 'node:path';
import { EXIT_GENERAL_FAILURE } from '../../../exit-codes';
import {
    DEFAULT_GIT_TIMEOUT_MS,
    spawnSyncWithTimeout,
    spawnStreamed
} from '../../../../core/subprocess';
import { bindContainedDestination, ensureContainedDirectory } from '../../../../core/contained-filesystem';
import { resolveOrchestratorRoot } from '../compile/gate-flow-helpers';

/** The checked repository, its HEAD at the start of the command and a private copy of its index. */
export type PreparedNativeCommit = ReturnType<typeof prepareNativeCommit>;

/** A host can supply URL transport settings to all children. Local Git and hooks run without them. */
function hasOnlyTransportConfig(env: NodeJS.ProcessEnv): boolean {
    const count = env.GIT_CONFIG_COUNT;
    const keys = Object.keys(env).filter(key => /^GIT_CONFIG_/iu.test(key));
    if (!count || !/^(?:0|[1-9]\d*)$/u.test(count) || keys.length !== 1 + 2 * Number(count)) return false;
    for (let i = 0; i < Number(count); i++) {
        const key = env['GIT_CONFIG_KEY_' + i] ?? '';
        if (!/^(?:http|credential)\..+$/iu.test(key) || env['GIT_CONFIG_VALUE_' + i] === undefined) return false;
    }
    return true;
}

export function prepareNativeCommit(cwd: string) {
    const transportOnly = hasOnlyTransportConfig(process.env);
    if (Object.entries(process.env).some(([key, value]) => value
        && !(transportOnly && /^GIT_CONFIG_/iu.test(key))
        && /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|NAMESPACE|CONFIG(?:_.*)?|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|CEILING_DIRECTORIES)$/iu.test(key))) {
        throw new Error('Native local commits reject inherited Git workspace, index and configuration overrides.');
    }
    const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
    const git = (args: string[], input?: Buffer, useCommitIndex = false, maxBuffer?: number) => {
        const result = spawnSyncWithTimeout('git', args, { cwd, input, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, maxBuffer,
            env: useCommitIndex ? { ...environment, GIT_INDEX_FILE: commitIndex } : environment });
        if (result.status !== 0) throw new Error(`Native commit Git inspection failed: ${result.stderr}`);
        return result.stdout;
    };
    const readHead = () => {
        const result = spawnSyncWithTimeout('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, env: environment });
        if (result.status === 0) return result.stdout.trim();
        if (result.status === 1) return null;
        throw new Error(`Native commit HEAD inspection failed: ${result.stderr}`);
    };
    const head = readHead();
    for (const operation of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']) {
        if (fs.existsSync(path.resolve(cwd, git(['rev-parse', '--git-path', operation]).trim()))) {
            throw new Error('Native local commits require an ordinary task commit outside an active merge, rebase or sequencer.');
        }
    }
    const indexPath = path.resolve(cwd, git(['rev-parse', '--git-path', 'index']).trim());
    const indexDirectory = path.join(resolveOrchestratorRoot(cwd), 'runtime', 'tmp');
    ensureContainedDirectory(cwd, indexDirectory);
    const commitIndex = path.join(indexDirectory, `local-commit-${process.pid}-${Date.now()}.index`);
    bindContainedDestination(cwd, commitIndex);
    fs.copyFileSync(indexPath, commitIndex, fs.constants.COPYFILE_EXCL);
    return { environment, git, readHead, head, indexPath, commitIndex };
}

export async function runNativeCommitHook(
    cwd: string, prepared: PreparedNativeCommit, hook: string, args: string[] = []
): Promise<number> {
    const result = await spawnStreamed('git', ['hook', 'run', '--ignore-missing', hook, ...(args.length ? ['--', ...args] : [])], {
        cwd, inheritStdio: true, timeoutMs: DEFAULT_GIT_TIMEOUT_MS,
        env: { ...prepared.environment, GARDA_ALLOW_COMMIT: '1', GIT_INDEX_FILE: prepared.commitIndex, GIT_EDITOR: ':' }, envMode: 'replace'
    });
    return result.exitCode || (result.timedOut || result.cancelled || result.sinkError ? EXIT_GENERAL_FAILURE : 0);
}

export function readNativeCommitSetting(prepared: PreparedNativeCommit, cwd: string, key: string, boolean = false): string | null {
    const result = spawnSyncWithTimeout('git', ['config', ...(boolean ? ['--type=bool'] : []), '--get', key], {
        cwd, encoding: 'utf8', timeoutMs: DEFAULT_GIT_TIMEOUT_MS, env: prepared.environment
    });
    if (result.status === 1) return null;
    if (result.status !== 0) throw new Error(`Native commit configuration inspection failed: ${result.stderr}`);
    return result.stdout.trim();
}

export function createAcceptedNativeCommit(cwd: string, prepared: PreparedNativeCommit, tree: string): string {
    const messagePath = `${prepared.commitIndex}.message`;
    bindContainedDestination(cwd, messagePath);
    let message = fs.readFileSync(messagePath);
    const cleanup = readNativeCommitSetting(prepared, cwd, 'commit.cleanup') ?? 'default';
    if (!['default', 'whitespace', 'verbatim', 'strip', 'scissors'].includes(cleanup)) throw new Error(`Unsupported Git commit.cleanup: ${cleanup}.`);
    if (cleanup !== 'verbatim') message = Buffer.from(prepared.git(['stripspace', ...(cleanup === 'strip' ? ['--strip-comments'] : [])], message));
    if (!message.toString('utf8').trim()) throw new Error('Native commits require a nonempty commit message after hooks and cleanup.');
    const signing = readNativeCommitSetting(prepared, cwd, 'commit.gpgSign', true) === 'true' ? ['-S'] : [];
    // Publishing a pinned object prevents hook/background index writes from changing the accepted tree.
    return prepared.git(['commit-tree', tree, ...(prepared.head ? ['-p', prepared.head] : []), ...signing, '-F', '-'], message).trim();
}

export function assertPublishedNativeCommitIdentity(
    prepared: PreparedNativeCommit,
    acceptedTree: string | undefined, publishedCommit: string | undefined, ref = 'HEAD'
): void {
    const currentCommit = ref === 'HEAD' ? prepared.readHead() : prepared.git(['rev-parse', '--verify', ref]).trim();
    if (!acceptedTree || !publishedCommit || currentCommit !== publishedCommit
        || prepared.git(['rev-parse', ref + '^{tree}']).trim() !== acceptedTree) {
        throw new Error('Local commit identity or tree changed; post-commit acceptance is blocked. Preserve the commit for diagnosis.');
    }
    const parentMatches = prepared.head === null
        ? prepared.git(['rev-list', '--parents', '-n', '1', ref]).trim().split(/\s+/u).length === 1
        : prepared.git(['rev-parse', ref + '^']).trim() === prepared.head;
    if (!parentMatches) throw new Error('Local commit parent changed; post-commit acceptance is blocked.');
}
