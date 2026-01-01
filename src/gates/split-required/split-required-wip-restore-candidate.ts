import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { lstatFileIdentitySync } from '../../core/file-stat';
import type { GitTreeEntry } from '../../core/git-helpers';
import { normalizePath } from '../shared/helpers';
import {
    getHeadCommit,
    normalizeGitPath,
    resolveRepoPath,
    sha256FileRequired
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipManifest,
    SplitRequiredWipPatchEvidence,
    SplitRequiredWipTrackedFileEvidence
} from './split-required-wip-contracts';
import {
    currentIndexPath,
    gitEnvironment,
    gitFailureMessage,
    runGitStatus,
    selectedIndexEntries,
    unauthorizedIndexChanges
} from './split-required-wip-restore-index';
import {
    buildGitApplyIncludeArgs,
    hasPatchContent,
    selectedTargetState
} from './split-required-wip-restore-workspace';

export interface AdvancedRestorePlan {
    tempRoot: string;
    retainedIndexPath?: string;
    candidateIndexPath: string;
    candidateWorktreeRoot: string;
    currentHead: string;
    currentIndexSha256: string;
    targetSha256: Map<string, string | null>;
}

export interface SplitRequiredWipRestoreArtifactSnapshots {
    patches: {
        staged: Buffer;
        unstaged: Buffer;
    };
    untrackedFiles: ReadonlyMap<string, Buffer>;
}

interface RestorePlanWorkspace {
    tempRoot: string;
    indexPath: string;
    candidateIndexPath: string;
    unstagedIndexPath: string;
    candidateWorktreeRoot: string;
}

function createRestorePlanWorkspace(repoRoot: string): RestorePlanWorkspace {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-wip-restore-'));
    return {
        tempRoot,
        indexPath: currentIndexPath(repoRoot),
        candidateIndexPath: path.join(tempRoot, 'candidate.index'),
        unstagedIndexPath: path.join(tempRoot, 'unstaged.index'),
        candidateWorktreeRoot: path.join(tempRoot, 'worktree')
    };
}

function applyPatchToCandidateIndex(params: {
    repoRoot: string;
    patch: SplitRequiredWipPatchEvidence;
    label: 'staged' | 'unstaged';
    beforeIndexPath: string;
    targetIndexPath: string;
    includeArgs: string[];
    selectedPaths: Set<string>;
    patchContent?: Buffer;
}): string | null {
    if (!hasPatchContent(params.patch)) {
        return null;
    }
    const useSnapshot = params.patchContent !== undefined;
    const args = ['apply', '--3way', '--cached', ...params.includeArgs, useSnapshot ? '-' : params.patch.path];
    const applied = runGitStatus(
        params.repoRoot,
        args,
        gitEnvironment(params.targetIndexPath),
        params.patchContent
    );
    if (applied.status !== 0) {
        return gitFailureMessage(args, applied);
    }
    const unauthorized = unauthorizedIndexChanges(
        params.repoRoot,
        params.beforeIndexPath,
        params.targetIndexPath,
        params.selectedPaths
    );
    return unauthorized.length > 0
        ? `${params.label} patch changed unauthorized paths: ${unauthorized.join(', ')}`
        : null;
}

function buildCandidateIndexes(
    repoRoot: string,
    workspace: RestorePlanWorkspace,
    manifest: SplitRequiredWipManifest,
    selectedPaths: Set<string>,
    artifactSnapshots?: SplitRequiredWipRestoreArtifactSnapshots
): string | null {
    const includeArgs = buildGitApplyIncludeArgs(selectedPaths);
    fs.copyFileSync(workspace.indexPath, workspace.candidateIndexPath);
    const stagedFailure = applyPatchToCandidateIndex({
        repoRoot,
        patch: manifest.patches.staged,
        label: 'staged',
        beforeIndexPath: workspace.indexPath,
        targetIndexPath: workspace.candidateIndexPath,
        includeArgs,
        selectedPaths,
        patchContent: artifactSnapshots?.patches.staged
    });
    if (stagedFailure) {
        return stagedFailure;
    }
    fs.copyFileSync(workspace.candidateIndexPath, workspace.unstagedIndexPath);
    return applyPatchToCandidateIndex({
        repoRoot,
        patch: manifest.patches.unstaged,
        label: 'unstaged',
        beforeIndexPath: workspace.candidateIndexPath,
        targetIndexPath: workspace.unstagedIndexPath,
        includeArgs,
        selectedPaths,
        patchContent: artifactSnapshots?.patches.unstaged
    });
}

function materializeCandidateWorktree(
    repoRoot: string,
    workspace: RestorePlanWorkspace,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[]
): string | null {
    const environment = gitEnvironment(workspace.unstagedIndexPath);
    let indexEntries: Map<string, GitTreeEntry>;
    try {
        indexEntries = selectedIndexEntries(
            repoRoot,
            workspace.unstagedIndexPath,
            selectedTrackedFiles.map((entry) => normalizeGitPath(entry.path))
        );
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return `failed to inspect candidate index targets: ${message}`;
    }
    const checkoutPaths: string[] = [];
    for (const entry of selectedTrackedFiles) {
        const relativePath = normalizeGitPath(entry.path);
        const stageZeroEntry = indexEntries.get(relativePath);
        if (!stageZeroEntry) {
            continue;
        }
        if (stageZeroEntry.mode === '120000') {
            return `candidate index target is a symbolic link: ${entry.path}`;
        }
        if (!stageZeroEntry.mode.startsWith('100')) {
            return `candidate index target is not a regular file: ${entry.path}`;
        }
        checkoutPaths.push(relativePath);
    }
    if (checkoutPaths.length > 0) {
        const args = [
            'checkout-index',
            '--force',
            `--prefix=${normalizePath(workspace.candidateWorktreeRoot)}/`,
            '-z',
            '--stdin'
        ];
        const checkedOut = runGitStatus(
            repoRoot,
            args,
            environment,
            Buffer.from(`${checkoutPaths.join('\0')}\0`, 'utf8')
        );
        if (checkedOut.status !== 0) {
            return gitFailureMessage(args, checkedOut);
        }
    }
    return null;
}

function validateCandidateTrackedFiles(
    workspace: RestorePlanWorkspace,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[]
): string | null {
    for (const entry of selectedTrackedFiles) {
        const candidatePath = resolveRepoPath(workspace.candidateWorktreeRoot, entry.path);
        try {
            if (lstatFileIdentitySync(candidatePath).isSymbolicLink()) {
                return `candidate restore target is a symbolic link: ${entry.path}`;
            }
        } catch (error: unknown) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error;
            }
        }
    }
    return null;
}

export function planAdvancedRestore(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    selectedPaths: Set<string>,
    selectedTrackedFiles: SplitRequiredWipTrackedFileEvidence[],
    artifactSnapshots?: SplitRequiredWipRestoreArtifactSnapshots
): { plan: AdvancedRestorePlan | null; violations: string[] } {
    const workspace = createRestorePlanWorkspace(repoRoot);
    const fail = (message: string): { plan: null; violations: string[] } => {
        fs.rmSync(workspace.tempRoot, { recursive: true, force: true });
        return { plan: null, violations: [`three-way restore failed: ${message}`] };
    };
    try {
        fs.mkdirSync(workspace.candidateWorktreeRoot, { recursive: true });
        const failure = buildCandidateIndexes(
            repoRoot,
            workspace,
            manifest,
            selectedPaths,
            artifactSnapshots
        )
            || materializeCandidateWorktree(repoRoot, workspace, selectedTrackedFiles)
            || validateCandidateTrackedFiles(workspace, selectedTrackedFiles);
        if (failure) {
            return fail(failure);
        }
        return {
            plan: {
                tempRoot: workspace.tempRoot,
                candidateIndexPath: workspace.candidateIndexPath,
                candidateWorktreeRoot: workspace.candidateWorktreeRoot,
                currentHead: getHeadCommit(repoRoot),
                currentIndexSha256: sha256FileRequired(workspace.indexPath),
                targetSha256: selectedTargetState(repoRoot, selectedPaths)
            },
            violations: []
        };
    } catch (error: unknown) {
        return fail(error instanceof Error ? error.message : String(error));
    }
}
