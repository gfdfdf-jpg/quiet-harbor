import * as path from 'node:path';
import { pathExists, readTextFile } from '../core/filesystem';
import { readJsonFile } from '../core/json';
import { resolvePathInsideRoot } from '../core/paths';
import { validateTargetRoot, withLifecycleOperationLock } from '../lifecycle/common';
import { validateInitAnswers } from '../schemas/init-answers';
import { convertActiveAgentEntrypointFilesToString } from './common';
import { applyCommitGuardHook } from './install/commit-guard-hook';
import { createUniqueInstallBackupRoot } from './install/install-backups';
import type { InstallFilesystemStage, RunInstallOptions } from './install/install-contracts';
import { selectInstallEntrypoints } from './install/install-entrypoint-selection';
import {
    resolveInstallCliMode,
    runInstallPrimaryEntrypointStage,
    runInstallProviderEntrypointStage
} from './install/install-entrypoint-stage';
import { runInstallFinalizationStage } from './install/install-finalization-stage';
import { createInstallFilesystemStage } from './install/install-filesystem-stage';
import {
    runInstallEditorSettingsStage,
    runInstallIgnoreStage
} from './install/install-settings-stage';
import { runInstallTaskStage } from './install/install-task-stage';
import { readSwitchModeState } from './switch-mode';

export { applyCommitGuardHook } from './install/commit-guard-hook';

interface InstallParameters {
    language: string;
    brevity: string;
    sourceOfTruth: string;
}

function selectInitResultFields(initResult: Record<string, unknown> | null) {
    const getString = (field: string): string | null => {
        const value = initResult?.[field];
        return typeof value === 'string' ? value : null;
    };
    return {
        workflowConfigMergeStatus: getString('workflowConfigMergeStatus'),
        optionalQualityChecksNotice: getString('optionalQualityChecksNotice'),
        projectMemoryMaintenanceSummaryLine: getString('projectMemoryMaintenanceSummaryLine'),
        projectMemoryRefreshHandoffPrompt: getString('projectMemoryRefreshHandoffPrompt')
    };
}

/** Reads the init answers (a dry run may preview unsaved ones) and requires them to match this install's parameters. */
function readMatchingInitAnswers(
    initAnswersPath: string, previewAnswers: unknown, parameters: InstallParameters
): ReturnType<typeof validateInitAnswers> {
    if (!previewAnswers && !pathExists(initAnswersPath)) {
        throw new Error(`Init answers file not found: ${initAnswersPath}`);
    }
    const initAnswers = validateInitAnswers(previewAnswers || readJsonFile(initAnswersPath));

    if (
        initAnswers.AssistantLanguage.toLowerCase()
        !== parameters.language.toLowerCase()
    ) {
        throw new Error(
            `AssistantLanguage parameter '${parameters.language}' does not match init answers artifact value '${initAnswers.AssistantLanguage}'.`
        );
    }
    if (initAnswers.AssistantBrevity !== parameters.brevity) {
        throw new Error(
            `AssistantBrevity parameter '${parameters.brevity}' does not match init answers artifact value '${initAnswers.AssistantBrevity}'.`
        );
    }
    if (
        initAnswers.SourceOfTruth.toUpperCase().replace(/\s+/g, '')
        !== parameters.sourceOfTruth.toUpperCase().replace(/\s+/g, '')
    ) {
        throw new Error(
            `SourceOfTruth parameter '${parameters.sourceOfTruth}' does not match init answers artifact value '${initAnswers.SourceOfTruth}'.`
        );
    }
    return initAnswers;
}

function readBundleVersion(bundleRoot: string): string {
    const bundleVersionPath = path.join(bundleRoot, 'VERSION');
    if (!pathExists(bundleVersionPath)) {
        throw new Error(`Bundle version file not found: ${bundleVersionPath}`);
    }
    const bundleVersion = readTextFile(bundleVersionPath).trim();
    if (!bundleVersion) {
        throw new Error(`Bundle version file is empty: ${bundleVersionPath}`);
    }
    return bundleVersion;
}

interface WorkspaceFilesOptions {
    sourceRoot: string;
    targetRoot: string;
    bundleRoot: string;
    dryRun: boolean;
    preserveExisting: boolean;
    answerDependentOnly: boolean;
    initAnswers: ReturnType<typeof validateInitAnswers>;
    entrypoints: ReturnType<typeof selectInstallEntrypoints>;
    filesystem: InstallFilesystemStage;
}

/** Brings the task queue, entrypoints, editor settings, ignore files and commit guard hook in line with the answers. */
function syncWorkspaceFiles(options: WorkspaceFilesOptions) {
    const { sourceRoot, targetRoot, bundleRoot, dryRun, preserveExisting, initAnswers, entrypoints, filesystem } = options;
    const { canonicalEntryFile, redirectEntryFiles, providerOrchestratorProfiles, providerBridgePaths } = entrypoints;
    const enableClaudeOrchestratorFullAccess = initAnswers.ClaudeOrchestratorFullAccess;
    const providerMinimalism = initAnswers.ProviderMinimalism;

    runInstallTaskStage({
        sourceRoot,
        targetRoot,
        dryRun,
        preserveExisting,
        answerDependentOnly: options.answerDependentOnly,
        filesystem
    });
    const cliMode = resolveInstallCliMode(targetRoot);
    runInstallPrimaryEntrypointStage({
        sourceRoot,
        cliMode,
        canonicalEntryFile,
        redirectEntryFiles,
        providerBridgePaths,
        filesystem
    });
    const { qwenExists, ...editorSettings } = runInstallEditorSettingsStage({
        targetRoot,
        dryRun,
        preserveExisting,
        canonicalEntryFile,
        enableClaudeOrchestratorFullAccess,
        filesystem
    });
    const providerEntrypoints = runInstallProviderEntrypointStage({
        targetRoot,
        canonicalEntryFile,
        redirectEntryFiles,
        providerOrchestratorProfiles,
        githubSkillBridgeProfiles: entrypoints.githubSkillBridgeProfiles,
        providerMinimalism,
        reviewSkillBridgeHostEntrypoint: entrypoints.reviewSkillBridgeHostEntrypoint,
        providerBridgePaths,
        filesystem,
        cliMode
    });
    const ignoreSettings = runInstallIgnoreStage({
        targetRoot,
        bundleRoot,
        dryRun,
        activeEntryFiles: entrypoints.activeEntryFiles,
        providerOrchestratorProfiles,
        enableClaudeOrchestratorFullAccess,
        providerMinimalism,
        qwenExists,
        filesystem
    });
    const preCommitHookUpdated = applyCommitGuardHook(
        targetRoot,
        initAnswers.EnforceNoAutoCommit,
        dryRun,
        filesystem.backupFile
    );
    return {
        filesPreserved: providerEntrypoints.preserved,
        settings: { ...ignoreSettings, ...editorSettings },
        preCommitHookUpdated
    };
}

function installWhileLocked(
    options: RunInstallOptions, sourceRoot: string, normalizedTarget: string, parameters: InstallParameters
) {
    const {
        targetRoot,
        bundleRoot,
        dryRun = false,
        preserveExisting = true,
        alignExisting = true,
        runInit = true,
        answerDependentOnly = false,
        skipBackups = false,
        preserveLegacyReviewExecutionPolicyOmission = false,
        initRunner
    } = options;
    const resolvedInitPath = resolvePathInsideRoot(targetRoot, options.initAnswersPath);
    const initAnswers = readMatchingInitAnswers(resolvedInitPath, dryRun ? options.previewAnswers : null, parameters);
    const switchModeBeforeInstall = readSwitchModeState(targetRoot, bundleRoot);
    const entrypoints = selectInstallEntrypoints(initAnswers);

    const { timestamp, backupRoot } = createUniqueInstallBackupRoot(bundleRoot);
    const deploymentDate = new Date().toISOString().slice(0, 10);
    const bundleVersion = readBundleVersion(bundleRoot);

    const filesystem = createInstallFilesystemStage({
        targetRoot,
        backupRoot,
        dryRun,
        skipBackups,
        deploymentDate,
        canonicalEntryFile: entrypoints.canonicalEntryFile,
        sharedCanonicalEntryFile: entrypoints.sharedCanonicalEntryFile
    });
    filesystem.writeBackupManifest(timestamp);

    const workspaceFiles = syncWorkspaceFiles({
        sourceRoot,
        targetRoot,
        bundleRoot,
        dryRun,
        preserveExisting,
        answerDependentOnly,
        initAnswers,
        entrypoints,
        filesystem
    });
    const finalization = runInstallFinalizationStage({
        targetRoot,
        normalizedTarget,
        liveVersionPath: path.join(bundleRoot, 'live', 'version.json'),
        dryRun,
        switchModeBeforeInstall,
        bundleVersion,
        resolvedInitPath,
        sourceOfTruth: initAnswers.SourceOfTruth,
        canonicalEntryFile: entrypoints.canonicalEntryFile,
        activeEntryFiles: entrypoints.activeEntryFiles,
        assistantLanguage: parameters.language,
        assistantBrevity: parameters.brevity,
        enforceNoAutoCommit: initAnswers.EnforceNoAutoCommit,
        enableClaudeOrchestratorFullAccess: initAnswers.ClaudeOrchestratorFullAccess,
        tokenEconomyEnabled: initAnswers.TokenEconomyEnabled,
        providerMinimalism: initAnswers.ProviderMinimalism,
        runInit,
        initRunner,
        activeEntryFilesSeed: entrypoints.activeEntryFilesSeed,
        preserveLegacyReviewExecutionPolicyOmission
    });
    const { metrics } = filesystem;

    return {
        targetRoot: normalizedTarget,
        templateRoot: sourceRoot,
        preserveExisting,
        alignExisting,
        runInit,
        answerDependentOnly,
        skipBackups,
        initAnswersPath: resolvedInitPath,
        deploymentDate,
        bundleVersion,
        assistantLanguage: parameters.language,
        assistantBrevity: parameters.brevity,
        sourceOfTruth: initAnswers.SourceOfTruth,
        enforceNoAutoCommit: initAnswers.EnforceNoAutoCommit,
        claudeOrchestratorFullAccess: initAnswers.ClaudeOrchestratorFullAccess,
        tokenEconomyEnabled: initAnswers.TokenEconomyEnabled,
        providerMinimalism: initAnswers.ProviderMinimalism,
        canonicalEntrypoint: entrypoints.canonicalEntryFile,
        activeAgentFiles: convertActiveAgentEntrypointFilesToString(entrypoints.activeEntryFiles),
        filesDeployed: metrics.deployed,
        filesForcedOverwrite: metrics.forcedOverwrites,
        filesSkippedExisting: metrics.skippedExisting,
        filesAligned: metrics.aligned,
        filesPreserved: workspaceFiles.filesPreserved,
        filesBackedUp: metrics.backedUp,
        ...workspaceFiles.settings,
        initInvoked: finalization.initInvoked,
        preCommitHookUpdated: workspaceFiles.preCommitHookUpdated,
        liveVersionWritten: finalization.liveVersionWritten,
        protectedControlPlaneManifestWritten: finalization.protectedControlPlaneManifestWritten,
        ...selectInitResultFields(finalization.initResult),
        backupRoot: dryRun ? null : backupRoot
    };
}

export function runInstall(options: RunInstallOptions) {
    const {
        targetRoot,
        bundleRoot,
        dryRun = false,
        assistantLanguage,
        assistantBrevity,
        sourceOfTruth,
        lifecycleLockAlreadyHeld = false
    } = options;
    const sourceRoot = path.join(bundleRoot, 'template');

    if (!pathExists(sourceRoot)) {
        throw new Error(`Template directory not found: ${sourceRoot}`);
    }

    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);

    const trimmedLanguage = (assistantLanguage || '').trim();
    if (!trimmedLanguage) {
        throw new Error('AssistantLanguage must not be empty.');
    }
    const parameters: InstallParameters = {
        language: trimmedLanguage,
        brevity: (assistantBrevity || '').trim().toLowerCase(),
        sourceOfTruth: (sourceOfTruth || '').trim()
    };
    const install = () => installWhileLocked(options, sourceRoot, normalizedTarget, parameters);
    return dryRun || lifecycleLockAlreadyHeld
        ? install()
        : withLifecycleOperationLock(normalizedTarget, 'install', install);
}
