import { createHash } from 'node:crypto';
import * as path from 'node:path';

import {
    MAX_RESTORE_ARTIFACT_BYTES,
    MAX_RESTORE_ARTIFACT_AGGREGATE_BYTES,
    normalizeGitPath,
    resolveInputPathInsideRepo
} from './split-required-wip-contracts';
import type {
    SplitRequiredWipManifest,
    SplitRequiredWipUntrackedFileEvidence
} from './split-required-wip-contracts';
import type { SplitRequiredWipRestoreArtifactSnapshots } from './split-required-wip-restore-candidate';
import { readAuthenticatedRepoFileSnapshot } from './split-required-wip-restore-plan';

function readAuthenticatedArtifactSnapshot(
    repoRoot: string,
    label: string,
    inputPath: string,
    expectedSha256: string,
    expectedBytes: number
): Buffer {
    if (!Number.isSafeInteger(expectedBytes)
        || expectedBytes < 0
        || expectedBytes > MAX_RESTORE_ARTIFACT_BYTES) {
        throw new Error(`${label} byte length exceeds the restore artifact limit.`);
    }
    const artifactPath = resolveInputPathInsideRepo(repoRoot, inputPath, label);
    const relativePath = normalizeGitPath(path.relative(repoRoot, artifactPath));
    const snapshot = readAuthenticatedRepoFileSnapshot(
        repoRoot,
        relativePath,
        MAX_RESTORE_ARTIFACT_BYTES
    );
    if (!snapshot.exists || snapshot.content === null || snapshot.identity === null) {
        throw new Error(`${label} must remain a regular file while being authenticated.`);
    }
    if (snapshot.identity.size !== expectedBytes) {
        throw new Error(`${label} identity or byte length changed while opening.`);
    }
    const actualSha256 = createHash('sha256').update(snapshot.content).digest('hex');
    if (actualSha256 !== expectedSha256) {
        throw new Error(
            `${label} sha256 mismatch: expected=${expectedSha256}; actual=${actualSha256}`
        );
    }
    return snapshot.content;
}

export function validateRestoreArtifactAggregateBytes(
    manifest: SplitRequiredWipManifest,
    selectedUntrackedFiles: readonly SplitRequiredWipUntrackedFileEvidence[]
): void {
    const retainedBytes = [
        manifest.patches.staged.bytes,
        manifest.patches.unstaged.bytes,
        ...selectedUntrackedFiles.map((entry) => entry.bytes)
    ].reduce((total, value) => total + value, 0);
    if (!Number.isSafeInteger(retainedBytes)
        || retainedBytes > MAX_RESTORE_ARTIFACT_AGGREGATE_BYTES) {
        throw new Error(
            `selected restore artifacts exceed the ${MAX_RESTORE_ARTIFACT_AGGREGATE_BYTES} byte aggregate limit.`
        );
    }
}

export function captureRestoreArtifactSnapshots(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    selectedUntrackedFiles: readonly SplitRequiredWipUntrackedFileEvidence[]
): SplitRequiredWipRestoreArtifactSnapshots {
    const staged = readAuthenticatedArtifactSnapshot(
        repoRoot,
        'staged patch',
        manifest.patches.staged.path,
        manifest.patches.staged.sha256,
        manifest.patches.staged.bytes
    );
    const unstaged = readAuthenticatedArtifactSnapshot(
        repoRoot,
        'unstaged patch',
        manifest.patches.unstaged.path,
        manifest.patches.unstaged.sha256,
        manifest.patches.unstaged.bytes
    );
    const untrackedFiles = new Map<string, Buffer>();
    for (const entry of selectedUntrackedFiles) {
        untrackedFiles.set(normalizeGitPath(entry.path), readAuthenticatedArtifactSnapshot(
            repoRoot,
            `untracked artifact ${entry.path}`,
            entry.artifact_path,
            entry.sha256,
            entry.bytes
        ));
    }
    return {
        patches: { staged, unstaged },
        untrackedFiles
    };
}

export function validateSelectedUntrackedArtifactReferences(
    repoRoot: string,
    selectedUntrackedFiles: readonly SplitRequiredWipUntrackedFileEvidence[]
): string[] {
    const violations: string[] = [];
    for (const entry of selectedUntrackedFiles) {
        try {
            readAuthenticatedArtifactSnapshot(
                repoRoot,
                `untracked artifact ${entry.path}`,
                entry.artifact_path,
                entry.sha256,
                entry.bytes
            );
        } catch (error: unknown) {
            violations.push(error instanceof Error ? error.message : String(error));
        }
    }
    return violations;
}
