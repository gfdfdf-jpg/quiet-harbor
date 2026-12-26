import {
    PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT,
    readProjectMemoryMaintenanceRolloutSummaryFromBundle
} from '../../core/project-memory-rollout';
import { runInit } from '../../materialization/init';
import type { RuleRefreshEntry } from '../../materialization/rule-refresh-files';
import { syncOptionalRuleSupportFiles } from '../../materialization/rule-support-files';
import { toObjectRecord } from '../check-update/check-update-utils';
import type { ResolvedUpdateSources } from './update-source';

export interface MaterializationRunnerOptions {
    targetRoot: string;
    bundleRoot: string;
    dryRun?: boolean;
    assistantLanguage: string;
    assistantBrevity: string;
    sourceOfTruth: string;
    enforceNoAutoCommit: boolean;
    claudeOrchestratorFullAccess: boolean;
    tokenEconomyEnabled: boolean;
    providerMinimalism: boolean;
    activeAgentFilesSeed: string | null;
    preserveLegacyReviewExecutionPolicyOmission?: boolean;
    turnTaskTestsOn?: boolean;
    preservedCompileGateCommand?: string | null;
    lifecycleLockAlreadyHeld?: boolean;
}

export type MaterializationRunner = (options: MaterializationRunnerOptions) => Record<string, unknown> | void;

export interface ProjectMemoryLifecycleDiagnostics {
    copiedFiles: string[];
    preservedFiles: string[];
    missingTemplateFiles: string[];
    templateUpdateNotices: string[];
    bootstrapReportPath: string | null;
}

/** What the update report shows about the refreshed rules, workflow config and project memory. */
interface MaterializationOutcome {
    ruleRefresh: RuleRefreshEntry[];
    workflowConfigMergeStatus: string | null;
    optionalQualityChecksNotice: string | null;
    projectMemoryDiagnostics: ProjectMemoryLifecycleDiagnostics | null;
    projectMemoryMaintenanceSummaryLine: string;
    projectMemoryRefreshHandoffPrompt: string;
}

function getStringOrNull(value: unknown): string | null {
    return typeof value === 'string' ? value : null;
}

function getNonBlankString(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value : null;
}

function getStringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
        : [];
}

function getRuleRefresh(entries: unknown): RuleRefreshEntry[] {
    if (!Array.isArray(entries)) return [];
    return entries.filter((entry): entry is RuleRefreshEntry => Boolean(entry && typeof entry === 'object'
        && typeof entry.ruleFile === 'string'
        && (entry.backupPath === undefined || typeof entry.backupPath === 'string')
        && (entry.warning === undefined || typeof entry.warning === 'string')));
}

function getTemplateUpdateNotices(notices: unknown): string[] {
    return (Array.isArray(notices) ? notices : [])
        .map((entry) => {
            const notice = toObjectRecord(entry);
            const livePath = getStringOrNull(notice?.livePath);
            const templatePath = getStringOrNull(notice?.templatePath);
            return livePath && templatePath
                ? `${livePath} preserved; template guidance available at ${templatePath}`
                : null;
        })
        .filter((entry): entry is string => Boolean(entry));
}

function getProjectMemoryDiagnostics(result: Record<string, unknown>): ProjectMemoryLifecycleDiagnostics | null {
    const seed = toObjectRecord(toObjectRecord(result.projectMemoryBootstrapReport)?.seed);
    if (!seed) {
        return null;
    }
    return {
        copiedFiles: getStringArray(seed.copied_files),
        preservedFiles: getStringArray(seed.preserved_files),
        missingTemplateFiles: getStringArray(seed.missing_template_files),
        templateUpdateNotices: getTemplateUpdateNotices(seed.template_update_notices),
        bootstrapReportPath: getStringOrNull(result.projectMemoryBootstrapReportPath)
    };
}

export function runUpdateMaterializationStage(
    targetRoot: string, bundleRoot: string, sources: ResolvedUpdateSources, preservedCompileGateCommand: string | null,
    turnTaskTestsOn: boolean, lifecycleLockAlreadyHeld: boolean, materializationRunner: MaterializationRunner | null | undefined
): MaterializationOutcome {
    const runnerOptions: MaterializationRunnerOptions = {
        targetRoot,
        bundleRoot,
        assistantLanguage: sources.assistantLanguage,
        assistantBrevity: sources.assistantBrevity,
        sourceOfTruth: sources.sourceOfTruth,
        enforceNoAutoCommit: sources.enforceNoAutoCommit,
        claudeOrchestratorFullAccess: sources.claudeOrchestratorFullAccess,
        tokenEconomyEnabled: sources.tokenEconomyEnabled,
        providerMinimalism: sources.providerMinimalism,
        activeAgentFilesSeed: sources.activeAgentFilesSeed,
        preserveLegacyReviewExecutionPolicyOmission: true,
        turnTaskTestsOn,
        preservedCompileGateCommand,
        lifecycleLockAlreadyHeld
    };
    const result = toObjectRecord(materializationRunner
        ? materializationRunner(runnerOptions)
        : runInit({ ...runnerOptions, dryRun: false })) ?? {};
    syncOptionalRuleSupportFiles({ bundleRoot });

    return {
        ruleRefresh: getRuleRefresh(result.ruleRefresh),
        workflowConfigMergeStatus: getNonBlankString(result.workflowConfigMergeStatus),
        optionalQualityChecksNotice: getNonBlankString(result.optionalQualityChecksNotice),
        projectMemoryDiagnostics: getProjectMemoryDiagnostics(result),
        projectMemoryMaintenanceSummaryLine: getStringOrNull(result.projectMemoryMaintenanceSummaryLine)
            || readProjectMemoryMaintenanceRolloutSummaryFromBundle(bundleRoot).summary_line,
        projectMemoryRefreshHandoffPrompt: getStringOrNull(result.projectMemoryRefreshHandoffPrompt)
            || PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT
    };
}
