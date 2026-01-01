import { normalizeTaskValidationConfigNames } from '../../core/task-validation-names';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cloneJsonValue, isPlainObject, mergeConfig } from '../../core/config-merge';
import { pathExists } from '../../core/filesystem';
import { bindContainedDestination, writeContainedFile } from '../../core/contained-filesystem';
import { readJsonFile } from '../../core/json';
import {
    buildDefaultWorkflowConfig,
    buildWorkflowConfigReviewCycleLimitDiagnostic,
    mergeWorkflowConfigWithTemplate,
    OPTIONAL_QUALITY_CHECKS_ENABLED_NOTICE,
    readWorkflowConfigForMerge,
    shouldEmitOptionalQualityChecksEnabledNotice,
    type WorkflowConfigData,
    type WorkflowConfigReadStatus
} from '../../core/workflow-config';
import {
    buildProjectMemoryMaintenanceSummaryLine,
    normalizeProjectMemoryMaintenanceForDisplay
} from '../../core/project-memory-rollout';
import { normalizeReviewCatalog } from '../../core/review-catalog';
import { migrateLegacyManagedPathRegexes } from '../../policy/default-path-regexes';
import { resolveActiveTaskDiscovery } from '../../core/task-queue/active-task-state';
import { isSourceCheckoutRoot } from '../../validators/workspace-layout/source-runtime';
import { applyDiscoveredCompileGateCommand } from './compile-gate-command-selection';
import type { InitProjectDiscovery } from './init-contracts';
import { mergeProfilesConfigWithTemplate } from './profiles-config-merge';

export { selectCompileGateCommandForGuidance } from './compile-gate-command-selection';
export { mergeProfilesConfigWithTemplate } from './profiles-config-merge';

export const MANAGED_CONFIG_NAMES = [
    'review-capabilities',
    'review-catalog',
    'paths',
    'token-economy',
    'output-filters',
    'skill-packs',
    'optional-skill-selection-policy',
    'isolation-mode',
    'profiles',
    'review-artifact-storage',
    'runtime-retention',
    'workflow-config',
    'garda.config'
] as const;

type ManagedConfigName = (typeof MANAGED_CONFIG_NAMES)[number];

export interface RunInitConfigStageOptions {
    targetRoot: string;
    templateRoot: string;
    liveRoot: string;
    workflowConfigExistedBeforeRun: boolean;
    preserveLegacyWorkflowConfigOmission: boolean;
    turnTaskTestsOn?: boolean;
    discovery: InitProjectDiscovery;
    preservedCompileGateCommand: string | null;
    tokenEconomyEnabled: boolean;
    dryRun: boolean;
}

export interface InitConfigStageResult {
    configMergeStatuses: Record<string, string>;
    materializedWorkflowConfig: Record<string, unknown>;
    projectMemoryMaintenanceSummaryLine: string;
    optionalQualityChecksNotice: string | null;
}

export function getFullSuiteEnabledDiagnostic(config: Record<string, unknown>): string {
    config = normalizeTaskValidationConfigNames(config);
    const fullSuiteSection = isPlainObject(config.full_suite_validation)
        ? config.full_suite_validation
        : null;
    return typeof fullSuiteSection?.enabled === 'boolean'
        ? String(fullSuiteSection.enabled)
        : 'invalid';
}

function getProjectMemoryMaintenanceDiagnostic(
    config: Record<string, unknown>
): { enabled: string; mode: string } {
    const projectMemorySection = isPlainObject(config.project_memory_maintenance)
        ? normalizeProjectMemoryMaintenanceForDisplay(config.project_memory_maintenance)
        : null;
    return {
        enabled: projectMemorySection ? String(projectMemorySection.enabled) : 'invalid',
        mode: projectMemorySection ? String(projectMemorySection.enabled ? projectMemorySection.mode : 'off') : 'invalid'
    };
}

function buildWorkflowConfigMergeStatus(
    targetRoot: string,
    workflowConfigPath: string,
    existingConfig: Record<string, unknown> | null,
    materializedConfig: Record<string, unknown>
): string {
    const readStatus: WorkflowConfigReadStatus = existingConfig === null ? 'missing' : 'present';
    const relativePath = path.relative(targetRoot, workflowConfigPath).replace(/\\/g, '/');
    const enabledDiagnostic = getFullSuiteEnabledDiagnostic(materializedConfig);
    const projectMemoryDiagnostic = getProjectMemoryMaintenanceDiagnostic(materializedConfig);
    const reviewCycleDiagnostic = buildWorkflowConfigReviewCycleLimitDiagnostic(
        readStatus,
        existingConfig,
        materializedConfig
    );
    const suffix = [
        `path=${relativePath}`,
        `full_suite_validation.enabled=${enabledDiagnostic}`,
        `project_memory_maintenance.enabled=${projectMemoryDiagnostic.enabled}`,
        `project_memory_maintenance.mode=${projectMemoryDiagnostic.mode}`,
        reviewCycleDiagnostic
    ].join(' ');
    if (readStatus === 'present') {
        return `existing_values_preserved_and_missing_keys_filled ${suffix}`;
    }
    return `live_config_${readStatus}_template_applied ${suffix}`;
}

function selectOptionalQualityChecksNotice(
    existingConfig: Record<string, unknown> | null,
    materializedConfig: Record<string, unknown>
): string | null {
    const readStatus: WorkflowConfigReadStatus = existingConfig === null ? 'missing' : 'present';
    return shouldEmitOptionalQualityChecksEnabledNotice({ readStatus, existingConfig, materializedConfig })
        ? OPTIONAL_QUALITY_CHECKS_ENABLED_NOTICE
        : null;
}

function readExistingInitConfigs(
    targetRoot: string,
    templateRoot: string,
    liveRoot: string
): Map<string, Record<string, unknown> | null> {
    const configs = new Map<string, Record<string, unknown> | null>();
    // Reject any invalid existing input before this stage writes even an earlier config.
    for (const configName of MANAGED_CONFIG_NAMES) {
        if (!pathExists(path.join(templateRoot, `config/${configName}.json`))) continue;
        const configPath = path.join(liveRoot, `config/${configName}.json`);
        const binding = bindContainedDestination(targetRoot, configPath);
        if (binding.missingAt !== null) {
            configs.set(configName, null);
            continue;
        }
        let config: Record<string, unknown> | null = null;
        try {
            if (configName === 'workflow-config') {
                const result = readWorkflowConfigForMerge(configPath);
                if (result.status === 'present') config = result.config;
            } else {
                const parsed = readJsonFile(configPath);
                if (isPlainObject(parsed)) config = parsed;
            }
        } catch {
            // Report the failed input without exposing JSON contents or parser diagnostics.
        }
        if (config === null) {
            throw new Error(
                `Existing ${configName} configuration cannot be read as a JSON object. `
                + 'Repair the existing configuration before retrying; its contents have been preserved.'
            );
        }
        configs.set(configName, config);
    }
    return configs;
}

export function hasAnyActiveTask(targetRoot: string, bundleRoot: string): boolean {
    try {
        const discovery = resolveActiveTaskDiscovery(targetRoot, bundleRoot, undefined, {
            respectTerminalQueueStatus: true
        });
        return discovery.discoveryStatus !== 'complete' || discovery.activeTaskIds.size > 0;
    } catch {
        // An unreadable queue or runtime cannot prove that no task depends on the current config.
        return true;
    }
}

/**
 * Uncustomized legacy stack-specific defaults follow the current template. Active
 * tasks keep the exact classification config they started with; a later init migrates.
 */
function materializePathsConfig(
    targetRoot: string,
    bundleRoot: string,
    templateConfig: Record<string, unknown>,
    existingConfig: Record<string, unknown> | null,
    dryRun: boolean
): Record<string, unknown> {
    if (existingConfig === null) {
        return mergeConfig(templateConfig, null);
    }
    const deferMigration = hasAnyActiveTask(targetRoot, bundleRoot);
    if (deferMigration && dryRun) {
        return cloneJsonValue(existingConfig);
    }
    const migratedConfig = mergeConfig(templateConfig, existingConfig);
    migrateLegacyManagedPathRegexes(migratedConfig, templateConfig);
    if (!deferMigration) {
        return migratedConfig;
    }
    const keptConfig = cloneJsonValue(existingConfig);
    if (!isDeepStrictEqual(keptConfig, migratedConfig)) {
        process.stderr.write('NOTICE: Stack-neutral default path patterns were not applied to '
            + 'live/config/paths.json because a task is active. After active tasks finish, run '
            + '"garda init --target-root . --init-answers-path garda-agent-orchestrator/runtime/init-answers.json" '
            + 'to apply them; customized patterns are never replaced.\n');
    }
    return keptConfig;
}

function materializeRuntimeRetentionConfig(
    templateConfig: Record<string, unknown>,
    existingConfig: Record<string, unknown> | null
): Record<string, unknown> {
    const materializedConfig = mergeConfig(templateConfig, existingConfig);
    if (existingConfig === null) {
        return materializedConfig;
    }
    const existingDaily = existingConfig.daily_maintenance;
    const existingPurge = existingConfig.purge;
    // Missing legacy mode fields meant preview; new defaults apply only to new installations.
    if (isPlainObject(materializedConfig.daily_maintenance)
        && (!isPlainObject(existingDaily) || !Object.hasOwn(existingDaily, 'dry_run'))) {
        materializedConfig.daily_maintenance.dry_run = true;
    }
    if (isPlainObject(materializedConfig.purge)
        && (!isPlainObject(existingPurge) || !Object.hasOwn(existingPurge, 'require_confirm'))) {
        materializedConfig.purge.require_confirm = true;
    }
    return materializedConfig;
}

/** Builds the live content of one managed config from its template and the existing live config. */
function materializeManagedConfig(
    configName: ManagedConfigName,
    templateConfig: Record<string, unknown>,
    existingConfig: Record<string, unknown> | null,
    catalogReviewTypeIds: readonly string[] | undefined,
    options: RunInitConfigStageOptions
): Record<string, unknown> {
    switch (configName) {
        case 'garda.config':
            return cloneJsonValue(templateConfig);
        case 'workflow-config':
            return applyDiscoveredCompileGateCommand(mergeWorkflowConfigWithTemplate(
                templateConfig as WorkflowConfigData,
                existingConfig,
                {
                    preserveLegacyReviewExecutionPolicyOmission: options.preserveLegacyWorkflowConfigOmission,
                    turnTaskTestsOn: options.turnTaskTestsOn,
                    preserveMovedProjectQualityRulesAsCustom: isSourceCheckoutRoot(options.targetRoot)
                }
            ), options.discovery, options.preservedCompileGateCommand);
        case 'profiles':
            return mergeProfilesConfigWithTemplate(templateConfig, existingConfig, {
                allowedReviewTypeIds: catalogReviewTypeIds
            });
        case 'paths':
            return materializePathsConfig(
                options.targetRoot, path.dirname(options.liveRoot), templateConfig, existingConfig, options.dryRun
            );
        case 'runtime-retention':
            return materializeRuntimeRetentionConfig(templateConfig, existingConfig);
        case 'token-economy': {
            const tokenEconomyConfig = mergeConfig(templateConfig, existingConfig);
            tokenEconomyConfig.enabled = options.tokenEconomyEnabled;
            return tokenEconomyConfig;
        }
        default:
            return mergeConfig(templateConfig, existingConfig);
    }
}

function buildConfigMergeStatus(
    targetRoot: string,
    configName: ManagedConfigName,
    configPath: string,
    existingConfig: Record<string, unknown> | null,
    materializedConfig: Record<string, unknown>
): string {
    if (configName === 'workflow-config') {
        return buildWorkflowConfigMergeStatus(targetRoot, configPath, existingConfig, materializedConfig);
    }
    if (configName === 'garda.config') {
        return existingConfig
            ? 'canonical_template_reapplied_existing_values_replaced'
            : 'canonical_template_applied';
    }
    return existingConfig
        ? 'existing_values_preserved_and_missing_keys_filled'
        : 'no_existing_live_config_template_applied';
}

/** Names what the merge wrote before it failed. A merged config that was ready before it is still written. */
function buildFailedConfigMergeStatus(existingConfig: Record<string, unknown> | null, mergedConfigReady: boolean): string {
    if (!mergedConfigReady) return 'merge_failed_nothing_written';
    return existingConfig
        ? 'existing_values_preserved_and_missing_keys_filled'
        : 'no_existing_live_config_template_applied';
}

export function runInitConfigStage(
    options: RunInitConfigStageOptions
): InitConfigStageResult {
    const { targetRoot, templateRoot, liveRoot, dryRun } = options;
    const existingConfigs = readExistingInitConfigs(targetRoot, templateRoot, liveRoot);
    // A workflow config that the caller did not see before the run is treated as missing.
    if (options.preserveLegacyWorkflowConfigOmission || !options.workflowConfigExistedBeforeRun) {
        existingConfigs.set('workflow-config', null);
    }
    const configMergeStatuses: Record<string, string> = {};
    let projectMemoryMaintenanceSummaryLine = buildProjectMemoryMaintenanceSummaryLine(
        buildDefaultWorkflowConfig().project_memory_maintenance
    );
    let materializedWorkflowConfig: Record<string, unknown> = buildDefaultWorkflowConfig();
    let optionalQualityChecksNotice: string | null = null;
    let catalogReviewTypeIds: string[] | undefined;

    for (const configName of MANAGED_CONFIG_NAMES) {
        const templateConfigPath = path.join(templateRoot, `config/${configName}.json`);
        const destConfigPath = path.join(liveRoot, `config/${configName}.json`);
        let pendingWrite: string | null = null;
        let preserveExistingConfig = false;

        if (!pathExists(templateConfigPath)) {
            configMergeStatuses[configName] = 'template_missing_preservation_skipped';
            continue;
        }

        try {
            const templateConfig = cloneJsonValue(readJsonFile(templateConfigPath) as Record<string, unknown>);
            const existingConfig = existingConfigs.get(configName) ?? null;
            const materializedConfig = materializeManagedConfig(
                configName, templateConfig, existingConfig, catalogReviewTypeIds, options
            );

            if (configName === 'review-catalog') {
                catalogReviewTypeIds = normalizeReviewCatalog(materializedConfig)
                    .review_types.map(({ id }) => id);
            }
            if (configName === 'workflow-config') {
                materializedWorkflowConfig = materializedConfig;
                projectMemoryMaintenanceSummaryLine = buildProjectMemoryMaintenanceSummaryLine(
                    normalizeProjectMemoryMaintenanceForDisplay(materializedConfig.project_memory_maintenance)
                );
                optionalQualityChecksNotice = selectOptionalQualityChecksNotice(existingConfig, materializedConfig);
            }

            if (!dryRun) {
                preserveExistingConfig = configName !== 'garda.config'
                    && existingConfig !== null
                    && isDeepStrictEqual(existingConfig, materializedConfig);
                if (!preserveExistingConfig) {
                    pendingWrite = JSON.stringify(materializedConfig, null, 2);
                }
            }

            configMergeStatuses[configName] = buildConfigMergeStatus(
                targetRoot, configName, destConfigPath, existingConfig, materializedConfig
            );
        } catch {
            configMergeStatuses[configName] = buildFailedConfigMergeStatus(
                existingConfigs.get(configName) ?? null, pendingWrite !== null || preserveExistingConfig
            );
        }
        if (preserveExistingConfig) {
            bindContainedDestination(targetRoot, destConfigPath);
        } else if (pendingWrite !== null) {
            writeContainedFile(targetRoot, destConfigPath, pendingWrite);
        }
    }

    return {
        configMergeStatuses,
        materializedWorkflowConfig,
        projectMemoryMaintenanceSummaryLine,
        optionalQualityChecksNotice
    };
}
