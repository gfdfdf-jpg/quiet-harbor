import * as path from 'node:path';
import { ALL_AGENT_ENTRYPOINT_FILES } from '../../core/constants';
import { pathExists, readTextFile } from '../../core/filesystem';
import type { GardaCliMode } from '../command-constants';
import {
    SHARED_START_TASK_WORKFLOW_RELATIVE_PATH,
    getGitHubSkillBridgeProfileDefinitions,
    getProviderOrchestratorProfileDefinitions
} from '../common';
import {
    MANAGED_END,
    MANAGED_START,
    buildGitHubSkillBridgeAgentContent,
    buildProviderOrchestratorAgentContent,
    buildRedirectManagedBlock
} from '../content-builders';
import type {
    GitHubSkillBridgeProfile,
    InstallFilesystemStage,
    ProviderOrchestratorProfile
} from './install-contracts';

export function buildProviderBridgeBlock(
    profile: ProviderOrchestratorProfile, canonicalEntryFile: string, cliMode: GardaCliMode
): string {
    return buildProviderOrchestratorAgentContent(
        profile.providerLabel,
        canonicalEntryFile,
        profile.orchestratorRelativePath,
        cliMode
    );
}

export function buildSkillBridgeBlock(
    profile: GitHubSkillBridgeProfile, canonicalEntryFile: string, cliMode: GardaCliMode
): string {
    return buildGitHubSkillBridgeAgentContent(
        profile.profileTitle,
        canonicalEntryFile,
        profile.skillPath,
        profile.reviewRequirement,
        profile.capabilityFlag,
        cliMode
    );
}

function listManagedFileCandidates(): string[] {
    return [
        ...ALL_AGENT_ENTRYPOINT_FILES,
        SHARED_START_TASK_WORKFLOW_RELATIVE_PATH,
        ...getProviderOrchestratorProfileDefinitions().map((profile) => profile.orchestratorRelativePath),
        ...getGitHubSkillBridgeProfileDefinitions().map((profile) => profile.relativePath)
    ];
}

function fileHasManagedMarkers(filePath: string): boolean {
    if (!pathExists(filePath)) return false;
    const content = readTextFile(filePath);
    return content.includes(MANAGED_START) && content.includes(MANAGED_END);
}

export function removeUnselectedEntrypoints(
    targetRoot: string, selectedFiles: ReadonlySet<string>, filesystem: InstallFilesystemStage
): void {
    for (const relativePath of listManagedFileCandidates()) {
        if (selectedFiles.has(relativePath)) {
            continue;
        }
        if (filesystem.removeManagedBlockOrFileOnDisk(path.join(targetRoot, relativePath), relativePath)) {
            filesystem.metrics.aligned++;
        }
    }
}

/** Finds managed files of providers that are not selected now, in the order they are synced. */
export function findPreservedEntrypoints(
    targetRoot: string, selectedFiles: ReadonlySet<string>, reviewSkillBridgeHostEntrypoint: string
): { files: Set<string>; bridgePaths: string[] } {
    const providerProfiles = getProviderOrchestratorProfileDefinitions();
    const files = new Set<string>();
    const bridgePaths: string[] = [];
    const isKnown = (relativePath: string): boolean => selectedFiles.has(relativePath) || files.has(relativePath);

    for (const relativePath of listManagedFileCandidates()) {
        if (isKnown(relativePath) || !fileHasManagedMarkers(path.join(targetRoot, relativePath))) {
            continue;
        }
        files.add(relativePath);

        if (!ALL_AGENT_ENTRYPOINT_FILES.includes(relativePath)) {
            if (providerProfiles.some((profile) => profile.orchestratorRelativePath === relativePath)) {
                bridgePaths.push(relativePath);
            }
            continue;
        }

        const bridgeRelativePath = providerProfiles.find(
            (profile) => profile.entrypointFile === relativePath
        )?.orchestratorRelativePath;
        if (bridgeRelativePath === undefined || isKnown(bridgeRelativePath)) {
            continue;
        }
        if (fileHasManagedMarkers(path.join(targetRoot, bridgeRelativePath))) {
            files.add(bridgeRelativePath);
            bridgePaths.push(bridgeRelativePath);
        }

        if (relativePath !== reviewSkillBridgeHostEntrypoint) {
            continue;
        }
        for (const { relativePath: skillRelativePath } of getGitHubSkillBridgeProfileDefinitions()) {
            if (!isKnown(skillRelativePath) && fileHasManagedMarkers(path.join(targetRoot, skillRelativePath))) {
                files.add(skillRelativePath);
            }
        }
    }
    return { files, bridgePaths };
}

export function syncPreservedEntrypoints(
    targetRoot: string, canonicalEntryFile: string, preservedFiles: ReadonlySet<string>,
    bridgePaths: string[], cliMode: GardaCliMode, filesystem: InstallFilesystemStage
): void {
    const providerProfiles = getProviderOrchestratorProfileDefinitions();
    const skillProfiles = getGitHubSkillBridgeProfileDefinitions();
    const buildBlock = (relativePath: string): string | null => {
        if (ALL_AGENT_ENTRYPOINT_FILES.includes(relativePath)) {
            return buildRedirectManagedBlock(relativePath, canonicalEntryFile, bridgePaths, cliMode);
        }
        const provider = providerProfiles.find((profile) => profile.orchestratorRelativePath === relativePath);
        if (provider) return buildProviderBridgeBlock(provider, canonicalEntryFile, cliMode);
        const skill = skillProfiles.find((profile) => profile.relativePath === relativePath);
        return skill ? buildSkillBridgeBlock(skill, canonicalEntryFile, cliMode) : null;
    };

    for (const relativePath of preservedFiles) {
        const block = buildBlock(relativePath);
        if (
            block !== null
            && filesystem.syncManagedBlockOnDisk(path.join(targetRoot, relativePath), relativePath, block)
        ) {
            filesystem.metrics.aligned++;
        }
    }
}
