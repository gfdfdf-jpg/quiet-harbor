import { normalizeTaskValidationConfigNames } from './task-validation-names';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathExists } from './filesystem';
import { readJsonFile, writeJsonFile } from './json';
import { assertWorkflowTransactionReadable } from './workflow-transaction-state';
import { isPlainObject, mergeConfig } from './config-merge';
import { normalizeReviewCycleGuardConfig } from './review-cycle-guard';
import {
    mergeOptionalQualityChecksWithBaseline,
    normalizeOptionalQualityChecksConfig,
    type OptionalQualityChecksConfig
} from './optional-quality-checks';
import {
    DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG,
    normalizeOrchestratorWorkPolicyConfig,
    type OrchestratorWorkPolicyMode
} from './orchestrator-work-policy';
import { buildDefaultWorkflowConfig, type WorkflowConfigData } from './workflow-config-contract';
import {
    findOwnCaseInsensitiveKey,
    isExactLegacyReviewCycleGuardGeneratedDefault,
    migrateLegacyGeneratedDefaults,
    migrateLegacyOptionalQualityChecksGeneratedDefault
} from './workflow-config-generated-defaults';

export {
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES,
    DEFAULT_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    LEGACY_OPTIONAL_QUALITY_CHECK_RULES,
    MAX_OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL,
    OPS_SHELL_OPTIONAL_QUALITY_CHECK_RULES,
    OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_CONFIG_ONLY,
    OPTIONAL_QUALITY_CHECK_SCOPE_CATEGORY_TEST_ONLY,
    OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION,
    OPTIONAL_QUALITY_CHECKS_ENABLED_NOTICE,
    OPTIONAL_QUALITY_CHECKS_REVIEW_FAILURE_CADENCE_INTERVAL_KEY,
    buildOptionalQualityChecksRuleSetDiagnostics,
    buildDefaultOptionalQualityChecksConfig,
    formatOptionalQualityChecksRuleSetDiagnostics,
    getBaselineOptionalQualityCheckRule,
    getOptionalQualityCheckRuleScopeSkipReason,
    isOptionalQualityCheckRuleActiveForScope,
    isOptionalQualityCheckRuleExcludedForScope,
    hasOptionalQualityCheckRuleScopeInclusion,
    isExactLegacyOptionalQualityChecksGeneratedDefault,
    isBaselineOptionalQualityCheckRuleId,
    mergeOptionalQualityChecksWithBaseline,
    normalizeOptionalQualityCheckChangedFileRegexes,
    normalizeOptionalQualityCheckScopeCategories,
    normalizeOptionalQualityChecksConfig,
    resolveOptionalQualityChecksReviewFailureCadenceInterval
} from './optional-quality-checks';
export type {
    OptionalQualityCheckRule,
    OptionalQualityChecksConfig
} from './optional-quality-checks';
export {
    GARDA_NO_DELEGATE_ENV,
    DEFAULT_REVIEW_DELEGATION_CONFIG,
    isTruthyNoDelegateEnvValue,
    normalizeReviewDelegationConfig,
    resolveReviewDelegationConfigPath,
    resolveReviewDelegationPolicy
} from './review-delegation-policy';
export type {
    ReviewDelegationConfig,
    ReviewDelegationPolicyResult,
    ReviewDelegationPolicySource
} from './review-delegation-policy';
export {
    ORCHESTRATOR_WORK_POLICY_MODES,
    buildGardaSelfGuardPolicyChangeCommand,
    buildGardaSelfGuardPolicyChangeReference,
    formatGardaSelfGuardProtectedControlPlaneGuidance,
    normalizeOrchestratorWorkPolicyConfig
} from './orchestrator-work-policy';
export type {
    OrchestratorWorkPolicyConfig,
    OrchestratorWorkPolicyMode
} from './orchestrator-work-policy';
export * from './workflow-config-contract';
export {
    isExactLegacyProjectMemoryGeneratedDefault,
    isExactLegacyReviewCycleGuardGeneratedDefault,
    isExactLegacyScopeBudgetGuardGeneratedDefault
} from './workflow-config-generated-defaults';

export interface WorkflowConfigMergeOptions {
    preserveLegacyReviewExecutionPolicyOmission?: boolean;
    preserveMovedProjectQualityRulesAsCustom?: boolean;
    /** Update sets this when nobody has changed the task test setting by hand. */
    turnTaskTestsOn?: boolean;
}

export type WorkflowConfigReadStatus = 'present' | 'missing' | 'invalid_json' | 'non_object';

export interface WorkflowConfigReadResult {
    status: WorkflowConfigReadStatus;
    config: Record<string, unknown> | null;
}

function hasOwnCaseInsensitiveKey(record: Record<string, unknown>, expectedKey: string): boolean {
    return findOwnCaseInsensitiveKey(record, expectedKey) !== undefined;
}

export function shouldEmitOptionalQualityChecksEnabledNotice(options: {
    readStatus: WorkflowConfigReadStatus;
    existingConfig: Record<string, unknown> | null;
    materializedConfig: Record<string, unknown>;
}): boolean {
    const optionalQualityChecks = normalizeOptionalQualityChecksConfig(options.materializedConfig.optional_quality_checks);
    if (!optionalQualityChecks.enabled) {
        return false;
    }
    if (options.readStatus !== 'present' || !isPlainObject(options.existingConfig)) {
        return true;
    }
    return !hasOwnCaseInsensitiveKey(options.existingConfig, 'optional_quality_checks');
}

export function readOrchestratorWorkPolicyModeForBundle(bundleRoot: string): OrchestratorWorkPolicyMode {
    assertWorkflowTransactionReadable(bundleRoot);
    const workflowConfigPath = getWorkflowConfigPath(bundleRoot);
    if (!pathExists(workflowConfigPath)) {
        return DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG.mode;
    }
    try {
        const parsed = readJsonFile(workflowConfigPath);
        if (!isPlainObject(parsed)) {
            return DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG.mode;
        }
        return normalizeOrchestratorWorkPolicyConfig(parsed.orchestrator_work_policy).mode;
    } catch {
        return DEFAULT_ORCHESTRATOR_WORK_POLICY_CONFIG.mode;
    }
}

export function isGardaSelfGuardDenyAgentEntryForBundle(
    isOrchestratorSourceCheckout: boolean,
    bundleRoot: string
): boolean {
    return !isOrchestratorSourceCheckout
        && readOrchestratorWorkPolicyModeForBundle(bundleRoot) === 'deny_agent_entry';
}

export function getWorkflowConfigPath(bundleRoot: string): string {
    return path.join(bundleRoot, 'live', 'config', 'workflow-config.json');
}

export function hasMaterializedWorkflowConfigBaseline(bundleRoot: string): boolean {
    return pathExists(path.join(bundleRoot, 'live', 'version.json'));
}

function getWorkflowConfigTemplatePath(bundleRoot: string): string {
    return path.join(bundleRoot, 'template', 'config', 'workflow-config.json');
}

function warnWorkflowConfigTemplateFallback(templatePath: string, reason: string): void {
    process.stderr.write(
        `WARNING: WORKFLOW_CONFIG_TEMPLATE_FALLBACK: path=${templatePath.replace(/\\/g, '/')}; reason=${reason}; using built-in defaults.\n`
    );
}

export function resolveWorkflowConfigTemplateDefaults(templateConfig: Record<string, unknown>): WorkflowConfigData {
    return mergeConfig(buildDefaultWorkflowConfig(), templateConfig) as WorkflowConfigData;
}

function readWorkflowConfigTemplate(bundleRoot: string): WorkflowConfigData {
    const templatePath = getWorkflowConfigTemplatePath(bundleRoot);
    if (!pathExists(templatePath)) {
        return buildDefaultWorkflowConfig();
    }

    try {
        const parsed = readJsonFile(templatePath);
        if (!isPlainObject(parsed)) {
            warnWorkflowConfigTemplateFallback(templatePath, 'non_object_template');
            return buildDefaultWorkflowConfig();
        }
        return resolveWorkflowConfigTemplateDefaults(parsed);
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        warnWorkflowConfigTemplateFallback(templatePath, `invalid_json_template:${message}`);
        return buildDefaultWorkflowConfig();
    }
}

function resolveOptionalQualityChecksForMerge(existingConfig: Record<string, unknown> | null): unknown {
    if (!isPlainObject(existingConfig)) {
        return undefined;
    }
    const optionalChecksKey = findOwnCaseInsensitiveKey(existingConfig, 'optional_quality_checks');
    return optionalChecksKey === undefined
        ? undefined
        : existingConfig[optionalChecksKey];
}

export function buildWorkflowConfigReviewCycleLimitDiagnostic(
    readStatus: WorkflowConfigReadStatus,
    existingConfig: Record<string, unknown> | null,
    materializedConfig: Record<string, unknown>
): string {
    const reviewCycleGuard = normalizeReviewCycleGuardConfig(materializedConfig.review_cycle_guard);
    let limitStatus = 'template_default_applied';
    if (readStatus === 'present' && isPlainObject(existingConfig)) {
        const reviewCycleKey = findOwnCaseInsensitiveKey(existingConfig, 'review_cycle_guard');
        if (reviewCycleKey === undefined) {
            limitStatus = 'missing_keys_filled_from_template';
        } else if (isExactLegacyReviewCycleGuardGeneratedDefault(existingConfig[reviewCycleKey])) {
            limitStatus = 'migrated_from_old_default';
        } else {
            limitStatus = 'custom_preserved';
        }
    }

    return [
        `review_cycle_guard.max_failed_non_test_reviews=${reviewCycleGuard.max_failed_non_test_reviews}`,
        `review_cycle_guard.max_total_non_test_reviews=${reviewCycleGuard.max_total_non_test_reviews}`,
        `review_cycle_guard.limit_status=${limitStatus}`
    ].join(' ');
}

export function mergeWorkflowConfigWithTemplate(
    templateConfig: WorkflowConfigData,
    existingConfig: Record<string, unknown> | null,
    options: WorkflowConfigMergeOptions = {}
): Record<string, unknown> {
    templateConfig = normalizeTaskValidationConfigNames(templateConfig) as WorkflowConfigData;
    existingConfig = existingConfig && normalizeTaskValidationConfigNames(existingConfig);
    const existingConfigForMerge = migrateLegacyGeneratedDefaults(existingConfig);
    const nextConfig = mergeConfig(templateConfig, existingConfigForMerge);
    const existingConfigOmittedReviewExecutionPolicy = isPlainObject(existingConfig)
        && !hasOwnCaseInsensitiveKey(existingConfig, 'review_execution_policy');
    const preserveMissingConfigLegacyOmission = existingConfig === null
        && options.preserveLegacyReviewExecutionPolicyOmission === true;

    if (existingConfigOmittedReviewExecutionPolicy || preserveMissingConfigLegacyOmission) {
        delete nextConfig.review_execution_policy;
    }
    if (options.turnTaskTestsOn && isPlainObject(nextConfig.full_suite_validation)) {
        nextConfig.full_suite_validation = { ...nextConfig.full_suite_validation, enabled: true };
    }
    nextConfig.optional_quality_checks = migrateOptionalQualityChecksToBaseline(
        templateConfig.optional_quality_checks, existingConfigForMerge, options);
    return nextConfig;
}

/**
 * The optional-quality-checks block of `existingConfig` migrated to the template's baseline exactly as update migrates
 * it: an exact earlier generated default is refreshed, deprecated baseline rules are dropped (or kept as their moved
 * custom rules), stale baseline rules take the shipped definition, and the baseline version is stamped. Every writer
 * that stamps the baseline version goes through this merge, so a stamp never claims rules it did not migrate.
 */
export function migrateOptionalQualityChecksToBaseline(
    templateOptionalQualityChecks: unknown,
    existingConfig: Record<string, unknown> | null,
    options: Pick<WorkflowConfigMergeOptions, 'preserveMovedProjectQualityRulesAsCustom'> = {}
): OptionalQualityChecksConfig {
    return mergeOptionalQualityChecksWithBaseline(
        templateOptionalQualityChecks,
        resolveOptionalQualityChecksForMerge(migrateLegacyOptionalQualityChecksGeneratedDefault(existingConfig)),
        { preserveMovedProjectRulesAsCustom: options.preserveMovedProjectQualityRulesAsCustom === true }
    );
}

export function readWorkflowConfigForMerge(workflowConfigPath: string): WorkflowConfigReadResult {
    assertWorkflowTransactionReadable(path.dirname(path.dirname(path.dirname(workflowConfigPath))));
    try {
        let fileInfo: fs.Stats;
        try {
            fileInfo = fs.lstatSync(workflowConfigPath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            assertWorkflowConfigAncestorsReadable(workflowConfigPath);
            return { status: 'missing', config: null };
        }
        if (!(fileInfo.isSymbolicLink() ? fs.statSync(workflowConfigPath) : fileInfo).isFile()) {
            return { status: 'invalid_json', config: null };
        }
        const parsed = readJsonFile(workflowConfigPath);
        if (!isPlainObject(parsed)) {
            return { status: 'non_object', config: null };
        }
        return { status: 'present', config: parsed };
    } catch {
        return { status: 'invalid_json', config: null };
    }
}

function assertWorkflowConfigAncestorsReadable(workflowConfigPath: string): void {
    let ancestor = path.dirname(path.resolve(workflowConfigPath));
    while (true) {
        let fileInfo: fs.Stats;
        try {
            fileInfo = fs.lstatSync(ancestor);
        } catch (error) {
            const parent = path.dirname(ancestor);
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) throw error;
            ancestor = parent;
            continue;
        }
        if (!(fileInfo.isSymbolicLink() ? fs.statSync(ancestor) : fileInfo).isDirectory()) {
            throw new Error('Workflow-config ancestor is not a readable directory.');
        }
        return;
    }
}

export function syncWorkflowConfigWithTemplate(
    bundleRoot: string,
    options: WorkflowConfigMergeOptions = {}
): Record<string, unknown> {
    const workflowConfigPath = getWorkflowConfigPath(bundleRoot);
    const existing = readWorkflowConfigForMerge(workflowConfigPath);
    if (existing.status !== 'present' && existing.status !== 'missing') {
        throw new Error(
            `Existing workflow-config cannot be read as a JSON object (status=${existing.status}). `
            + 'Repair the existing configuration before retrying; its contents have been preserved.'
        );
    }
    const templateConfig = readWorkflowConfigTemplate(bundleRoot);

    const nextConfig = mergeWorkflowConfigWithTemplate(templateConfig, existing.config, options);
    if (!isDeepStrictEqual(existing.config, nextConfig)) writeJsonFile(workflowConfigPath, nextConfig);
    return nextConfig;
}

export function writeWorkflowConfigIfChanged(configPath: string, config: Record<string, unknown>): void {
    const existing = readWorkflowConfigForMerge(configPath);
    if (existing.status !== 'present' && existing.status !== 'missing') {
        throw new Error('Existing workflow-config is unreadable; preserve it and repair before writing settings.');
    }
    if (!isDeepStrictEqual(existing.config, config)) writeJsonFile(configPath, config);
}
