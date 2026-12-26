import {
    batchGitPathspecs, readGitRenamePairs, runGitDiffWithHeadFallback, type GitRenamePair
} from '../../core/git-helpers';
import { DEFAULT_GIT_TIMEOUT_MS } from '../../core/subprocess';

const GIT_DIFF_HARDENING_ARGS = ['--no-ext-diff', '--no-textconv', '--no-color'];

export function runGitDiffWithTargetArgs(
    gitRoot: string,
    targetArgs: string[],
    pathspecs: string[] | ((renamePairs: readonly GitRenamePair[]) => string[]),
    commandLabel: string
): string {
    // core.quotePath=false keeps non-ASCII paths readable in the reviewer patch headers.
    const gitArgs = ['-c', 'core.quotePath=false', 'diff', ...GIT_DIFF_HARDENING_ARGS, ...targetArgs];
    const options = { maxBuffer: 50 * 1024 * 1024, timeoutMs: DEFAULT_GIT_TIMEOUT_MS };
    try {
        let renamePairs: readonly GitRenamePair[] | undefined;
        const readRenamePairs = () => renamePairs ??= readGitRenamePairs(gitRoot, gitArgs, { timeoutMs: DEFAULT_GIT_TIMEOUT_MS });
        const selected = typeof pathspecs === 'function' ? pathspecs(readRenamePairs()) : pathspecs;
        return batchGitPathspecs(selected, readRenamePairs).map(batch => runGitDiffWithHeadFallback(gitRoot,
            batch.length > 0 ? [...gitArgs, '--', ...batch] : gitArgs, options)).join('');
    } catch (error) {
        throw new Error(`${commandLabel} failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

/**
 * Run git diff and return stdout text.
 */
export function runGitDiff(gitRoot: string, useStaged: boolean, pathspecs: string[]): string {
    return runGitDiffWithTargetArgs(gitRoot, [useStaged ? '--staged' : 'HEAD'], pathspecs, 'git diff');
}

export function runGitSplitCheckpointDiff(
    gitRoot: string,
    baseCommit: string,
    checkpointCommit: string,
    pathspecs: string[]
): string {
    return runGitDiffWithTargetArgs(
        gitRoot,
        [baseCommit, checkpointCommit],
        pathspecs,
        'git split-checkpoint diff'
    );
}

export function toLiteralGitPathspecs(pathspecs: string[]): string[] {
    return pathspecs.map((pathspec) => `:(literal)${pathspec}`);
}
