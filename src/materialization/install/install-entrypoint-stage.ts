import * as path from 'node:path';
import * as fs from 'node:fs';
import { isRecognizedPackageName } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import type { GardaCliMode } from '../command-constants';
import { SHARED_START_TASK_WORKFLOW_RELATIVE_PATH } from '../common';
import {
    buildCanonicalManagedBlock,
    buildRedirectManagedBlock,
    buildSharedStartTaskWorkflowContent
} from '../content-builders';
import type {
    GitHubSkillBridgeProfile,
    InstallFilesystemStage,
    ProviderOrchestratorProfile
} from './install-contracts';
import {
    buildProviderBridgeBlock,
    buildSkillBridgeBlock,
    findPreservedEntrypoints,
    removeUnselectedEntrypoints,
    syncPreservedEntrypoints
} from './install-unselected-entrypoints';

/**
 * Generated guidance names the source CLI only inside the Garda source checkout itself.
 * Detection must not depend on a built `bin/garda.js`, which is untracked and appears only after the build.
 */
export function resolveInstallCliMode(targetRoot: string): GardaCliMode {
    if (!pathExists(path.join(targetRoot, 'src', 'index.ts'))) return 'deployed';
    try {
        const manifest: unknown = JSON.parse(fs.readFileSync(path.join(targetRoot, 'package.json'), 'utf8'));
        return manifest !== null && typeof manifest === 'object' && 'name' in manifest
            && isRecognizedPackageName(manifest.name) ? 'source' : 'deployed';
    } catch {
        return 'deployed';
    }
}

export interface RunInstallPrimaryEntrypointStageOptions {
    sourceRoot: string;
    cliMode?: GardaCliMode;
    canonicalEntryFile: string;
    redirectEntryFiles: readonly string[];
    providerBridgePaths: readonly string[];
    filesystem: InstallFilesystemStage;
}

export function runInstallPrimaryEntrypointStage(
    options: RunInstallPrimaryEntrypointStageOptions
): void {
    const {
        sourceRoot,
        canonicalEntryFile,
        redirectEntryFiles,
        providerBridgePaths,
        filesystem,
        cliMode = 'deployed'
    } = options;
    const managedEntrypointTemplateContent = readTextFile(
        path.join(sourceRoot, 'entrypoints', 'canonical-rule-index.md')
    );
    const canonicalBlock = buildCanonicalManagedBlock(
        canonicalEntryFile,
        managedEntrypointTemplateContent,
        cliMode
    );
    filesystem.applyEntrypointManagedBlock(canonicalEntryFile, canonicalBlock);

    for (const redirectFile of redirectEntryFiles) {
        const redirectBlock = buildRedirectManagedBlock(
            redirectFile,
            canonicalEntryFile,
            [...providerBridgePaths],
            cliMode
        );
        filesystem.applyEntrypointManagedBlock(redirectFile, redirectBlock);
    }
}

export interface RunInstallProviderEntrypointStageOptions {
    targetRoot: string;
    canonicalEntryFile: string;
    redirectEntryFiles: readonly string[];
    providerOrchestratorProfiles: readonly ProviderOrchestratorProfile[];
    githubSkillBridgeProfiles: readonly GitHubSkillBridgeProfile[];
    providerMinimalism: boolean;
    reviewSkillBridgeHostEntrypoint: string;
    providerBridgePaths: readonly string[];
    filesystem: InstallFilesystemStage;
    cliMode?: GardaCliMode;
}

export interface InstallProviderEntrypointStageResult {
    preserved: number;
}

export function runInstallProviderEntrypointStage(
    options: RunInstallProviderEntrypointStageOptions
): InstallProviderEntrypointStageResult {
    const {
        targetRoot,
        canonicalEntryFile,
        redirectEntryFiles,
        providerOrchestratorProfiles,
        githubSkillBridgeProfiles,
        providerMinimalism,
        reviewSkillBridgeHostEntrypoint,
        providerBridgePaths,
        filesystem
    } = options;
    const cliMode = options.cliMode ?? resolveInstallCliMode(targetRoot);

    for (const profile of providerOrchestratorProfiles) {
        filesystem.applyEntrypointManagedBlock(
            profile.orchestratorRelativePath,
            buildProviderBridgeBlock(profile, canonicalEntryFile, cliMode)
        );
    }
    filesystem.applyEntrypointManagedBlock(
        SHARED_START_TASK_WORKFLOW_RELATIVE_PATH,
        buildSharedStartTaskWorkflowContent(canonicalEntryFile, cliMode)
    );

    for (const profile of githubSkillBridgeProfiles) {
        filesystem.applyEntrypointManagedBlock(
            profile.relativePath,
            buildSkillBridgeBlock(profile, canonicalEntryFile, cliMode)
        );
    }

    const selectedFiles = new Set([
        canonicalEntryFile,
        ...redirectEntryFiles,
        SHARED_START_TASK_WORKFLOW_RELATIVE_PATH,
        ...providerOrchestratorProfiles.map((profile) => profile.orchestratorRelativePath),
        ...githubSkillBridgeProfiles.map((profile) => profile.relativePath)
    ]);
    if (providerMinimalism) {
        removeUnselectedEntrypoints(targetRoot, selectedFiles, filesystem);
        return { preserved: 0 };
    }

    const preserved = findPreservedEntrypoints(targetRoot, selectedFiles, reviewSkillBridgeHostEntrypoint);
    syncPreservedEntrypoints(
        targetRoot,
        canonicalEntryFile,
        preserved.files,
        [...providerBridgePaths, ...preserved.bridgePaths],
        cliMode,
        filesystem
    );
    return { preserved: preserved.files.size };
}
