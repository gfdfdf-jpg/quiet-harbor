import { lstatFileIdentitySync } from '../../core/file-stat';
import { readStableRepoFile, sha256Buffer } from './split-required-wip-capture-files';
import { collectImplementationChanges, collectVisibleUntrackedFiles } from './split-required-wip-capture-inventory';
import type { TrackedChangeFiles } from './split-required-wip-capture-inventory';
import { buildCurrentPatch } from './split-required-wip-capture-preparation';
import { getHeadCommit, resolveRepoPath } from './split-required-wip-contracts';
import type { SplitRequiredWipManifest } from './split-required-wip-contracts';

export type SplitRequiredWipCheckoutState = 'suspended' | 'restored' | 'indeterminate';

interface CheckoutInspection {
    checkoutState: SplitRequiredWipCheckoutState;
    violations: string[];
}

function isRepoPathAbsent(repoRoot: string, relativePath: string): boolean {
    try {
        lstatFileIdentitySync(resolveRepoPath(repoRoot, relativePath));
        return false;
    } catch (error: unknown) {
        return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
    }
}

function describeTrackedPatchDrift(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    currentTracked: TrackedChangeFiles
): string[] {
    const violations: string[] = [];
    const expectedTrackedPaths = manifest.tracked_files.map((entry) => entry.path).sort();
    if (JSON.stringify(currentTracked.all) !== JSON.stringify(expectedTrackedPaths)) {
        violations.push('tracked WIP path set does not match the retained capture.');
    }
    const expectedStaged = new Set(
        manifest.tracked_files.filter((entry) => entry.staged).map((entry) => entry.path)
    );
    const expectedUnstaged = new Set(
        manifest.tracked_files.filter((entry) => entry.unstaged).map((entry) => entry.path)
    );
    if (JSON.stringify([...currentTracked.staged].sort()) !== JSON.stringify([...expectedStaged].sort())) {
        violations.push('staged WIP path set does not match the retained capture.');
    }
    if (JSON.stringify([...currentTracked.unstaged].sort()) !== JSON.stringify([...expectedUnstaged].sort())) {
        violations.push('unstaged WIP path set does not match the retained capture.');
    }
    const stagedPatch = buildCurrentPatch(repoRoot, ['diff', '--binary', '--cached'], expectedStaged);
    const unstagedPatch = buildCurrentPatch(repoRoot, ['diff', '--binary'], expectedUnstaged);
    if (sha256Buffer(stagedPatch) !== manifest.patches.staged.sha256
        || stagedPatch.byteLength !== manifest.patches.staged.bytes) {
        violations.push('staged WIP content does not match the retained capture.');
    }
    if (sha256Buffer(unstagedPatch) !== manifest.patches.unstaged.sha256
        || unstagedPatch.byteLength !== manifest.patches.unstaged.bytes) {
        violations.push('unstaged WIP content does not match the retained capture.');
    }
    return violations;
}

function describeRestoredFileDrift(
    repoRoot: string,
    manifest: SplitRequiredWipManifest,
    visibleUntrackedFiles: string[]
): string[] {
    const violations: string[] = [];
    for (const entry of manifest.tracked_files) {
        if (entry.worktree_sha256 === null) {
            if (!isRepoPathAbsent(repoRoot, entry.path)) {
                violations.push(`restored tracked WIP path should be absent: ${entry.path}`);
            }
            continue;
        }
        const currentSource = readStableRepoFile(repoRoot, entry.path, 'restored tracked WIP source');
        if (sha256Buffer(currentSource.content) !== entry.worktree_sha256) {
            violations.push(`restored tracked WIP content changed: ${entry.path}`);
        }
    }
    const expectedUntrackedPaths = new Set(manifest.untracked_files.map((entry) => entry.path));
    if (visibleUntrackedFiles.some((relativePath) => !expectedUntrackedPaths.has(relativePath))) {
        violations.push('visible untracked WIP path set does not match the retained capture.');
    }
    for (const entry of manifest.untracked_files) {
        const currentSource = readStableRepoFile(repoRoot, entry.path, 'restored untracked WIP source');
        if (currentSource.content.byteLength !== entry.bytes
            || sha256Buffer(currentSource.content) !== entry.sha256) {
            violations.push(`restored untracked WIP content changed: ${entry.path}`);
        }
    }
    return violations;
}

function describeHeadChange(repoRoot: string, inspectedHead: string): string[] {
    const finalHead = getHeadCommit(repoRoot);
    return finalHead === inspectedHead
        ? []
        : [`split-required WIP checkout state identity changed during inspection: expected HEAD ${inspectedHead}; found ${finalHead}`];
}

export function inspectCapturedWorkspaceSuspension(
    repoRoot: string,
    manifest: SplitRequiredWipManifest
): CheckoutInspection {
    try {
        const currentHead = getHeadCommit(repoRoot);
        if (currentHead !== manifest.base_commit) {
            return {
                checkoutState: 'indeterminate',
                violations: [
                    `split-required WIP checkout state identity mismatch: expected HEAD ${manifest.base_commit}; found ${currentHead}`
                ]
            };
        }
        const currentTracked = collectImplementationChanges(repoRoot);
        const visibleUntrackedFiles = collectVisibleUntrackedFiles(repoRoot);
        const capturedUntrackedAbsent = manifest.untracked_files.every((entry) => (
            isRepoPathAbsent(repoRoot, entry.path)
        ));
        if (currentTracked.all.length === 0
            && visibleUntrackedFiles.length === 0
            && capturedUntrackedAbsent) {
            const violations = describeHeadChange(repoRoot, currentHead);
            return { checkoutState: violations.length === 0 ? 'suspended' : 'indeterminate', violations };
        }

        const restoredViolations = [
            ...describeTrackedPatchDrift(repoRoot, manifest, currentTracked),
            ...describeRestoredFileDrift(repoRoot, manifest, visibleUntrackedFiles),
            ...describeHeadChange(repoRoot, currentHead)
        ];
        return restoredViolations.length === 0
            ? { checkoutState: 'restored', violations: [] }
            : {
                checkoutState: 'indeterminate',
                violations: [
                    'retained split-required WIP checkout is neither verified suspended nor restored.',
                    ...restoredViolations
                ]
            };
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            checkoutState: 'indeterminate',
            violations: [`split-required WIP checkout state inspection failed: ${message}`]
        };
    }
}
