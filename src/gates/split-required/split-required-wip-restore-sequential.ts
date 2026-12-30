import { restoreTrackedLineEndings } from './split-required-wip-line-endings';
import { normalizeGitPath, restoredUntrackedMode } from './split-required-wip-contracts';
import type {
    SplitRequiredWipManifest,
    SplitRequiredWipTrackedFileEvidence,
    SplitRequiredWipUntrackedFileEvidence
} from './split-required-wip-contracts';
import type { SplitRequiredWipRestoreArtifactSnapshots } from './split-required-wip-restore-candidate';
import { writeExclusiveRepoFileWithRemovalHandle } from './split-required-wip-restore-file-mutation';
import type { AuthenticatedRepoFileRemovalHandle } from './split-required-wip-restore-file-mutation';
import { gitFailureMessage, runGitStatus } from './split-required-wip-restore-index';
import { buildGitApplyIncludeArgs, hasPatchContent } from './split-required-wip-restore-workspace';

interface AppliedPatch {
    label: 'staged' | 'unstaged';
    reverseArgs: string[];
    content: Buffer;
}

function applyPatchSnapshot(
    repoRoot: string,
    args: string[],
    content: Buffer,
    allowFailure = false
): boolean {
    const result = runGitStatus(repoRoot, [...args, '-'], process.env, content);
    if (result.status !== 0 && !allowFailure) {
        throw new Error(gitFailureMessage([...args, '-'], result));
    }
    return result.status === 0;
}

function requireArtifactSnapshots(
    artifactSnapshots: SplitRequiredWipRestoreArtifactSnapshots | null
): SplitRequiredWipRestoreArtifactSnapshots {
    if (!artifactSnapshots) {
        throw new Error('authenticated restore artifact snapshots are missing.');
    }
    return artifactSnapshots;
}

function rollbackSequentialRestore(
    repoRoot: string,
    appliedPatches: readonly AppliedPatch[],
    createdUntrackedFiles: ReadonlyMap<string, AuthenticatedRepoFileRemovalHandle>
): string[] {
    const rollbackFailures: string[] = [];
    for (const removalHandle of [...createdUntrackedFiles.values()].reverse()) {
        try {
            removalHandle.remove();
        } catch (rollbackError: unknown) {
            rollbackFailures.push(
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
            );
        } finally {
            try {
                removalHandle.close();
            } catch (closeError: unknown) {
                rollbackFailures.push(
                    closeError instanceof Error ? closeError.message : String(closeError)
                );
            }
        }
    }
    for (const patch of [...appliedPatches].reverse()) {
        if (!applyPatchSnapshot(repoRoot, patch.reverseArgs, patch.content, true)) {
            rollbackFailures.push(`failed to reverse the applied ${patch.label} patch`);
        }
    }
    return rollbackFailures;
}

/** Restores the captured patches and files onto the original HEAD, or undoes every step and returns the failure. */
export function applySequentialRestore(params: {
    repoRoot: string;
    patches: SplitRequiredWipManifest['patches'];
    selectedPaths: Set<string>;
    selectedTrackedFiles: readonly SplitRequiredWipTrackedFileEvidence[];
    selectedUntrackedFiles: readonly SplitRequiredWipUntrackedFileEvidence[];
    artifactSnapshots: SplitRequiredWipRestoreArtifactSnapshots | null;
    recordRestore?: (files: Set<string>) => void;
}): { restoredFiles: Set<string>; failure: string | null } {
    const { repoRoot, artifactSnapshots } = params;
    const restoredFiles = new Set<string>();
    const includeArgs = buildGitApplyIncludeArgs(params.selectedPaths);
    const appliedPatches: AppliedPatch[] = [];
    const createdUntrackedFiles = new Map<string, AuthenticatedRepoFileRemovalHandle>();
    try {
        if (hasPatchContent(params.patches.staged)) {
            const content = requireArtifactSnapshots(artifactSnapshots).patches.staged;
            applyPatchSnapshot(repoRoot, ['apply', ...includeArgs, '--check', '--index'], content);
            // A combined --index write caches the checkout size before the original endings are restored.
            for (const target of [['--cached'], []]) {
                applyPatchSnapshot(repoRoot, ['apply', ...includeArgs, ...target], content);
                appliedPatches.push({ label: 'staged', reverseArgs: ['apply', ...includeArgs, '--reverse', ...target], content });
            }
            for (const entry of params.selectedTrackedFiles.filter((file) => file.staged)) {
                restoredFiles.add(entry.path);
            }
        }
        if (hasPatchContent(params.patches.unstaged)) {
            const content = requireArtifactSnapshots(artifactSnapshots).patches.unstaged;
            applyPatchSnapshot(repoRoot, ['apply', ...includeArgs, '--check'], content);
            applyPatchSnapshot(repoRoot, ['apply', ...includeArgs], content);
            appliedPatches.push({
                label: 'unstaged',
                reverseArgs: ['apply', ...includeArgs, '--reverse'],
                content
            });
            for (const entry of params.selectedTrackedFiles.filter((file) => file.unstaged)) {
                restoredFiles.add(entry.path);
            }
        }
        for (const entry of params.selectedUntrackedFiles) {
            const normalizedPath = normalizeGitPath(entry.path);
            const content = artifactSnapshots?.untrackedFiles.get(normalizedPath);
            if (content === undefined) {
                throw new Error(`authenticated untracked artifact snapshot is missing: ${entry.path}`);
            }
            const removalHandle = writeExclusiveRepoFileWithRemovalHandle(
                repoRoot,
                normalizedPath,
                content,
                restoredUntrackedMode(entry)
            );
            createdUntrackedFiles.set(normalizedPath, removalHandle);
            restoredFiles.add(entry.path);
        }
        restoreTrackedLineEndings(repoRoot, params.selectedTrackedFiles);
        params.recordRestore?.(restoredFiles);
    } catch (error: unknown) {
        const rollbackFailures = rollbackSequentialRestore(repoRoot, appliedPatches, createdUntrackedFiles);
        const message = error instanceof Error ? error.message : String(error);
        const rollbackSuffix = rollbackFailures.length === 0
            ? ''
            : `; rollback failures: ${rollbackFailures.join(' | ')}`;
        return { restoredFiles: new Set(), failure: `patch restore failed: ${message}${rollbackSuffix}` };
    }
    for (const removalHandle of createdUntrackedFiles.values()) {
        removalHandle.close();
    }
    return { restoredFiles, failure: null };
}
