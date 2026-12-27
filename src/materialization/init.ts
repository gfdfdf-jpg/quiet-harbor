import * as path from 'node:path';
import { mergeConfig } from '../core/config-merge';
import { ensureDirectory, pathExists } from '../core/filesystem';
import {
    DEFAULT_ASSISTANT_BREVITY,
    DEFAULT_ASSISTANT_LANGUAGE,
    DEFAULT_SOURCE_OF_TRUTH
} from '../core/constants';
import { PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT } from '../core/project-memory-rollout';
import { getWorkflowConfigPath } from '../core/workflow-config';
import {
    getActiveAgentEntrypointFiles,
    getCanonicalEntrypointFile,
    getProviderOrchestratorProfileDefinitions
} from './common';
import { getProjectDiscovery } from './project-discovery';
import { RULE_FILES } from './rule-materialization';
import { validateTargetRoot, withLifecycleOperationLock } from '../lifecycle/common';
import type { RunInitOptions } from './init/init-contracts';
import { runInitConfigStage, type InitConfigStageResult } from './init/init-config-stage';
import { runInitRuleStage, type InitRuleStageResult } from './init/init-rule-stage';
import { runInitReportingStage, type InitReportingStageResult } from './init/init-reporting-stage';

export { mergeConfig };
export { collectSourceInventory } from './init/init-filesystem';
export { USAGE_CONTRACT_MARKERS } from './init/init-reporting-stage';

/** The assistant settings and entrypoints that the options select, checked and normalized. */
function resolveInitSettings(options: Pick<
    RunInitOptions, 'assistantLanguage' | 'assistantBrevity' | 'sourceOfTruth' | 'activeAgentFilesSeed'
>) {
    const lang = (
        options.assistantLanguage || DEFAULT_ASSISTANT_LANGUAGE
    ).trim() || DEFAULT_ASSISTANT_LANGUAGE;
    const brevity = (
        options.assistantBrevity || DEFAULT_ASSISTANT_BREVITY
    ).trim().toLowerCase();
    if (!['concise', 'detailed'].includes(brevity)) {
        throw new Error(
            `Unsupported AssistantBrevity value '${brevity}'. Allowed values: concise, detailed.`
        );
    }

    const trimmedSoT = (options.sourceOfTruth || DEFAULT_SOURCE_OF_TRUTH).trim();
    const canonicalEntrypoint = getCanonicalEntrypointFile(trimmedSoT);
    const activeEntryFiles = getActiveAgentEntrypointFiles(options.activeAgentFilesSeed, trimmedSoT);
    const resolvedActiveEntryFiles = activeEntryFiles.length > 0
        ? activeEntryFiles
        : [canonicalEntrypoint];
    const providerOrchestratorProfiles = getProviderOrchestratorProfileDefinitions()
        .filter((profile) => resolvedActiveEntryFiles.includes(profile.entrypointFile));
    return { lang, brevity, trimmedSoT, canonicalEntrypoint, resolvedActiveEntryFiles, providerOrchestratorProfiles };
}

/** The part of the init result that the three stages report. */
function selectStageResultFields(
    ruleStage: InitRuleStageResult,
    configStage: InitConfigStageResult,
    reportingStage: InitReportingStageResult
) {
    const { configMergeStatuses } = configStage;
    return {
        gitignoreEntriesAdded: reportingStage.gitignoreEntriesAdded,
        agentignoreUpdated: reportingStage.agentignoreUpdated,
        ruleFilesMaterialized: RULE_FILES.length,
        supportDirectoriesSynced: ruleStage.copiedSupportDirs,
        seedOnlyDirectoriesSeeded: ruleStage.seededDirs,
        projectMemoryMigration: ruleStage.migrationResult,
        projectMemoryBootstrapReportPath: ruleStage.projectMemoryBootstrapReport.path,
        projectMemoryBootstrapReport: ruleStage.projectMemoryBootstrapReport.report,
        projectMemoryMaintenanceSummaryLine: configStage.projectMemoryMaintenanceSummaryLine,
        projectMemoryRefreshHandoffPrompt: PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT,
        optionalQualityChecksNotice: configStage.optionalQualityChecksNotice,
        projectMemoryValidation: ruleStage.projectMemoryValidation,
        reviewCapabilitiesConfigMergeStatus: configMergeStatuses['review-capabilities'] || 'n/a',
        pathsConfigMergeStatus: configMergeStatuses.paths || 'n/a',
        tokenEconomyConfigMergeStatus: configMergeStatuses['token-economy'] || 'n/a',
        outputFiltersConfigMergeStatus: configMergeStatuses['output-filters'] || 'n/a',
        skillPacksConfigMergeStatus: configMergeStatuses['skill-packs'] || 'n/a',
        optionalSkillSelectionPolicyConfigMergeStatus: configMergeStatuses['optional-skill-selection-policy'] || 'n/a',
        isolationModeConfigMergeStatus: configMergeStatuses['isolation-mode'] || 'n/a',
        profilesConfigMergeStatus: configMergeStatuses.profiles || 'n/a',
        reviewArtifactStorageConfigMergeStatus: configMergeStatuses['review-artifact-storage'] || 'n/a',
        runtimeRetentionConfigMergeStatus: configMergeStatuses['runtime-retention'] || 'n/a',
        workflowConfigMergeStatus: configMergeStatuses['workflow-config'] || 'n/a',
        gardaConfigMergeStatus: configMergeStatuses['garda.config'] || 'n/a',
        reviewCapabilitiesSync: reportingStage.reviewCapabilitiesSync,
        skillsIndexPath: reportingStage.skillsIndexPath,
        ruleSourceMap: ruleStage.ruleSourceMap,
        ruleRefresh: ruleStage.ruleSourceMap.filter(entry => entry.backupPath || entry.warning),
        sourceInventoryPath: reportingStage.sourceInventoryPath,
        initReportPath: reportingStage.initReportPath,
        projectDiscoveryPath: reportingStage.projectDiscoveryPath,
        usagePath: reportingStage.usagePath
    };
}

function initWhileLocked(
    options: RunInitOptions, templateRoot: string, normalizedTarget: string, workflowConfigExistedBeforeRun: boolean
) {
    const {
        targetRoot,
        bundleRoot,
        dryRun = false,
        enforceNoAutoCommit = false,
        claudeOrchestratorFullAccess = false,
        tokenEconomyEnabled = true,
        providerMinimalism = true,
        preserveLegacyReviewExecutionPolicyOmission = false,
        turnTaskTestsOn = false,
        preservedCompileGateCommand = null
    } = options;
    const liveRoot = path.join(bundleRoot, 'live');
    const liveRuleRoot = path.join(liveRoot, 'docs/agent-rules');
    const projectName = path.basename(normalizedTarget);
    const timestampIso = new Date().toISOString();
    const settings = resolveInitSettings(options);

    if (!dryRun) {
        ensureDirectory(liveRoot);
        ensureDirectory(liveRuleRoot);
    }

    const discovery = getProjectDiscovery(targetRoot);
    const ruleStage = runInitRuleStage({
        targetRoot,
        bundleRoot,
        templateRoot,
        liveRoot,
        templateRuleRoot: path.join(templateRoot, 'docs/agent-rules'),
        liveRuleRoot,
        workflowConfigPath: getWorkflowConfigPath(bundleRoot),
        dryRun,
        timestampIso,
        lang: settings.lang,
        brevity: settings.brevity,
        discovery,
        preservedCompileGateCommand
    });
    const configStage = runInitConfigStage({
        targetRoot,
        templateRoot,
        liveRoot,
        workflowConfigExistedBeforeRun,
        preserveLegacyWorkflowConfigOmission: (
            preserveLegacyReviewExecutionPolicyOmission
            && !workflowConfigExistedBeforeRun
        ),
        turnTaskTestsOn,
        discovery,
        preservedCompileGateCommand,
        tokenEconomyEnabled,
        dryRun
    });
    const reportingStage = runInitReportingStage({
        targetRoot,
        normalizedTarget,
        bundleRoot,
        liveRoot,
        dryRun,
        timestampIso,
        projectName,
        ...settings,
        claudeOrchestratorFullAccess,
        providerMinimalism,
        ruleSourceMap: ruleStage.ruleSourceMap,
        copiedSupportDirs: ruleStage.copiedSupportDirs,
        enforceNoAutoCommit,
        tokenEconomyEnabled,
        discovery,
        projectMemoryBootstrapReport: ruleStage.projectMemoryBootstrapReport.report,
        legacyStyleGuidanceActive: ruleStage.legacyStyleGuidanceActive,
        migrationResult: ruleStage.migrationResult,
        ...configStage
    });

    return {
        targetRoot: normalizedTarget,
        projectName,
        liveRoot,
        assistantLanguage: settings.lang,
        assistantBrevity: settings.brevity,
        sourceOfTruth: settings.trimmedSoT,
        enforceNoAutoCommit,
        claudeOrchestratorFullAccess,
        tokenEconomyEnabled,
        providerMinimalism,
        activeAgentFiles: settings.resolvedActiveEntryFiles,
        ...selectStageResultFields(ruleStage, configStage, reportingStage)
    };
}

export function runInit(options: RunInitOptions) {
    const { targetRoot, bundleRoot, dryRun = false, lifecycleLockAlreadyHeld = false } = options;
    const templateRoot = path.join(bundleRoot, 'template');
    const workflowConfigExistedBeforeRun = pathExists(getWorkflowConfigPath(bundleRoot));

    if (!pathExists(templateRoot)) {
        throw new Error(`Template directory not found: ${templateRoot}`);
    }
    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);

    const init = () => initWhileLocked(options, templateRoot, normalizedTarget, workflowConfigExistedBeforeRun);
    return lifecycleLockAlreadyHeld
        ? init()
        : withLifecycleOperationLock(normalizedTarget, 'init', init, { readOnly: dryRun });
}
