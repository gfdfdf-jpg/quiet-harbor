import * as fs from 'node:fs';
import * as path from 'node:path';
import { LATEST_FULL_SUITE_VALIDATION_POINTER_PATH } from '../../core/constants';
import { isPlainRecord } from '../../core/records';
import { readLatestScopeBudgetStatus } from '../../core/scope-budget-status';
import { resolveTaskResetAvailability } from '../../core/task-reset-availability';
import { normalizeQualityCheckRuleId } from '../../core/trust-boundary-analysis';
import {
    DEFAULT_OPTIONAL_QUALITY_CHECK_RULES,
    OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION
} from '../../core/workflow-config';
import {
    buildFullSuiteTimeoutForecast,
    formatFullSuiteTimeoutForecast,
    loadFullSuiteValidationConfig
} from '../../gates/full-suite/full-suite-validation';
import { joinOrchestratorPath } from '../../gates/shared/helpers';
import { formatQualityRulePackVersion } from './quality-baseline-labels';
import { readJsonObject } from './shared';
import { booleanValue, signal } from './system-state-signal';
import type {
    ReportSystemState,
    ReportSystemStateHealth,
    ReportSystemStateSignal,
    ReportWorkflowConfigTab
} from './types';

interface SystemStateFullSuiteTimeoutEvidence {
    attempts_count: number | null;
    max_attempts: number | null;
    attempts_exhausted: boolean | null;
    warning_only_continuation: boolean | null;
    latest_warning: string | null;
}

function settingValue(workflowTab: ReportWorkflowConfigTab, key: string): unknown {
    return workflowTab.settings.find((setting) => setting.key === key)?.value;
}

function optionalBoolean(value: unknown): boolean | null {
    return typeof value === 'boolean' ? value : null;
}

function optionalNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function getLatestFullSuiteValidationArtifactPath(repoRoot: string): string | null {
    const resolvedRoot = path.resolve(repoRoot);
    const pointerPath = joinOrchestratorPath(resolvedRoot, LATEST_FULL_SUITE_VALIDATION_POINTER_PATH);
    const pointer = readJsonObject(pointerPath);
    const rawArtifactPath = String(pointer?.artifact_path || '').trim();
    if (!rawArtifactPath) {
        return null;
    }
    const reviewsRoot = path.resolve(joinOrchestratorPath(resolvedRoot, 'runtime/reviews'));
    const artifactPath = path.resolve(path.isAbsolute(rawArtifactPath) ? rawArtifactPath : path.join(resolvedRoot, rawArtifactPath));
    const relativeToReviews = path.relative(reviewsRoot, artifactPath);
    if (relativeToReviews.startsWith('..') || path.isAbsolute(relativeToReviews)) {
        return null;
    }
    if (!/-full-suite-validation\.json$/u.test(path.basename(artifactPath))) {
        return null;
    }
    if (!fs.existsSync(artifactPath) || !fs.statSync(artifactPath).isFile()) {
        return null;
    }
    return artifactPath;
}

function readLatestFullSuiteTimeoutEvidence(repoRoot: string): SystemStateFullSuiteTimeoutEvidence {
    const artifactPath = getLatestFullSuiteValidationArtifactPath(repoRoot);
    const artifact = artifactPath ? readJsonObject(artifactPath) : null;
    const timeoutPolicy = isPlainRecord(artifact?.timeout_policy) ? artifact.timeout_policy : null;
    const attempts = Array.isArray(timeoutPolicy?.attempts) ? timeoutPolicy.attempts : null;
    const warnings = Array.isArray(artifact?.warnings)
        ? artifact.warnings.map((entry) => String(entry || '').trim()).filter(Boolean)
        : [];
    return {
        attempts_count: attempts ? attempts.length : null,
        max_attempts: optionalNumber(timeoutPolicy?.max_attempts),
        attempts_exhausted: optionalBoolean(timeoutPolicy?.attempts_exhausted),
        warning_only_continuation: optionalBoolean(timeoutPolicy?.warning_only_continuation),
        latest_warning: warnings.length > 0 ? warnings[warnings.length - 1] : null
    };
}

export function buildWorkflowSignal(repoRoot: string, workflowTab: ReportWorkflowConfigTab): ReportSystemState['workflow'] {
    const compileCommand = String(settingValue(workflowTab, 'compile_gate.command') || '').trim() || null;
    const fullSuiteEnabled = booleanValue(settingValue(workflowTab, 'full_suite_validation.enabled'));
    const fullSuiteCommand = String(settingValue(workflowTab, 'full_suite_validation.command') || '').trim() || null;
    const taskReset = resolveTaskResetAvailability(repoRoot);
    let timeoutForecastLabel: string | null = null;
    let timeoutBlocker: boolean | null = null;
    let timeoutRetryCount: number | null = null;
    try {
        const config = loadFullSuiteValidationConfig(repoRoot);
        timeoutForecastLabel = formatFullSuiteTimeoutForecast(buildFullSuiteTimeoutForecast(repoRoot, config));
        timeoutBlocker = config.timeout_blocker !== false;
        timeoutRetryCount = typeof config.timeout_retry_count === 'number' && Number.isFinite(config.timeout_retry_count)
            ? config.timeout_retry_count
            : null;
    } catch {
        timeoutForecastLabel = null;
    }
    const timeoutEvidence = readLatestFullSuiteTimeoutEvidence(repoRoot);
    const missingCompile = !compileCommand || compileCommand === '__COMPILE_GATE_COMMAND_UNCONFIGURED__';
    const status: ReportSystemStateHealth = workflowTab.status === 'invalid' || missingCompile
        ? 'error'
        : workflowTab.status === 'missing' || (taskReset.configuredEnabled && !taskReset.enabled)
            ? 'attention'
            : 'ok';
    return {
        ...signal(
            'workflow-readiness',
            'Workflow readiness',
            status,
            missingCompile
                ? 'Compile-gate command is not configured.'
                : taskReset.configuredEnabled && !taskReset.enabled
                    ? 'Task reset is enabled in config but audited readiness is missing.'
                    : 'Workflow config is readable and core lifecycle settings are available.',
            missingCompile
                ? 'Run agent-init or workflow set to record a project-specific compile/build/type-check command.'
                : taskReset.configuredEnabled && !taskReset.enabled
                    ? taskReset.remediationCommand
                    : null,
            {
                compile_command: compileCommand,
                full_suite_enabled: fullSuiteEnabled,
                full_suite_command: fullSuiteCommand,
                task_reset_ready: taskReset.enabled
            },
            workflowTab.config_path
        ),
        compile_command: compileCommand,
        full_suite_enabled: fullSuiteEnabled,
        full_suite_command: fullSuiteCommand,
        full_suite_timeout_forecast_label: timeoutForecastLabel,
        full_suite_timeout_blocker: timeoutBlocker,
        full_suite_timeout_retry_count: timeoutRetryCount,
        full_suite_timeout_attempts_count: timeoutEvidence.attempts_count,
        full_suite_timeout_max_attempts: timeoutEvidence.max_attempts,
        full_suite_timeout_attempts_exhausted: timeoutEvidence.attempts_exhausted,
        full_suite_timeout_warning_only_continuation: timeoutEvidence.warning_only_continuation,
        full_suite_timeout_latest_warning: timeoutEvidence.latest_warning,
        task_reset_ready: taskReset.enabled
    };
}

export function buildScopeBudgetSignal(
    repoRoot: string,
    workflowTab: ReportWorkflowConfigTab,
    taskId: string | null
): ReportSystemState['scope_budget'] {
    const resolvedRoot = path.resolve(repoRoot);
    const preflightPath = taskId
        ? path.join(resolvedRoot, 'garda-agent-orchestrator', 'runtime', 'reviews', `${taskId}-preflight.json`)
        : null;
    const evaluation = readLatestScopeBudgetStatus({
        targetRoot: repoRoot,
        bundleRoot: path.join(resolvedRoot, 'garda-agent-orchestrator'),
        preflightPath,
        workflowConfigPath: workflowTab.config_path
    });
    const status: ReportSystemStateHealth = evaluation.status === 'BLOCK'
        ? 'error'
        : evaluation.status === 'WARN'
            ? 'attention'
            : evaluation.status === 'unavailable'
                ? 'unknown'
                : 'ok';
    return {
        ...signal(
            'scope-budget',
            'Scope budget guard',
            status,
            evaluation.summary_line,
            evaluation.status === 'BLOCK'
                ? 'Split the task or reduce scope before continuing the guarded lifecycle.'
                : evaluation.status === 'WARN'
                    ? 'Continuation is allowed, but monitor scope before adding more changes.'
                    : evaluation.unavailable_reason
                        ? 'Run classify-change/compile for the current task so report data can bind to a preflight artifact.'
                        : null,
            evaluation,
            evaluation.preflight_path || workflowTab.config_path
        ),
        evaluation
    };
}

export function buildQualityBaselineSignal(workflowTab: ReportWorkflowConfigTab): ReportSystemStateSignal {
    const shippedRuleIds = DEFAULT_OPTIONAL_QUALITY_CHECK_RULES.map((rule) => rule.id);
    const shippedRuleIdSet = new Set(shippedRuleIds);
    const rawConfig = readJsonObject(workflowTab.config_path);
    const rawOptionalChecks = isPlainRecord(rawConfig?.optional_quality_checks) ? rawConfig.optional_quality_checks : null;
    const rawRules = Array.isArray(rawOptionalChecks?.rules) ? rawOptionalChecks.rules : [];
    const configuredRules = rawRules
            .filter(isPlainRecord)
            .map((rule) => ({
                id: normalizeQualityCheckRuleId(rule.id)
            }))
            .filter((rule) => rule.id);
    const installedRules = configuredRules.filter((rule) => shippedRuleIdSet.has(rule.id));
    const installedRuleIds = new Set(installedRules.map((rule) => rule.id));
    const missingRuleIds = shippedRuleIds.filter((ruleId) => !installedRuleIds.has(ruleId));
    const customRuleCount = configuredRules.filter((rule) => !shippedRuleIdSet.has(rule.id)).length;
    const rawBaselineVersion = typeof rawOptionalChecks?.baseline_version === 'string'
        ? rawOptionalChecks.baseline_version.trim()
        : '';
    const installedVersion = rawBaselineVersion;
    const versionMatches = installedVersion === OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION;
    const healthStatus: ReportSystemStateHealth = workflowTab.status === 'invalid'
        ? 'error'
        : workflowTab.status !== 'present'
            ? 'unknown'
            : missingRuleIds.length > 0 || !versionMatches
                ? 'attention'
                : 'ok';
    const summary = workflowTab.status !== 'present'
        ? 'Quality rule-pack health is unavailable because workflow config is not loaded.'
        : missingRuleIds.length > 0
            ? `${missingRuleIds.length} shipped quality rule(s) are missing from the installed workflow config.`
            : !versionMatches
                ? 'Installed quality rule-pack version is older than the shipped baseline.'
                : 'Installed quality rule-pack matches the shipped baseline.';
    const remediation = healthStatus === 'attention' || healthStatus === 'error'
        ? 'Run update or workflow validation so shipped baseline rules are materialized without resetting custom rules.'
        : null;
    return signal(
        'quality-baseline',
        'Installed quality rules',
        healthStatus,
        summary,
        remediation,
        {
            installed_baseline_version: installedVersion || null,
            shipped_baseline_version: OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION,
            installed_baseline_label: formatQualityRulePackVersion(installedVersion),
            shipped_baseline_label: formatQualityRulePackVersion(OPTIONAL_QUALITY_CHECKS_BASELINE_VERSION),
            installed_baseline_rule_count: installedRules.length,
            shipped_baseline_rule_count: shippedRuleIds.length,
            missing_shipped_rule_ids: missingRuleIds,
            custom_rule_count: customRuleCount
        },
        workflowTab.config_path
    );
}
