import * as path from 'node:path';
import { pathExists, readTextFile } from '../../core/filesystem';
import { bindContainedDestination, writeContainedFile } from '../../core/contained-filesystem';
import {
    PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT
} from '../../core/project-memory-rollout';
import {
    buildNextStepNavigatorGuidance,
    buildTaskStartNavigatorPrompt,
    FOREIGN_CHANGES_RULE
} from '../../core/onboarding-contract';
import { buildSetupStartBannerSentence } from '../../core/orchestrator-start-banner';
import { writeProtectedControlPlaneManifest } from '../../gates/shared';
import { computeReviewCapabilities, syncReviewCapabilities, writeSkillsIndex } from '../../runtime/skills';
import { getReviewCapabilitiesConfigPath } from '../../runtime/skill-activation';
import { readReviewCapabilitiesConfigFile } from '../../core/review-capabilities';
import { isDeepStrictEqual } from 'node:util';
import {
    buildGitignoreEntries,
    excludeUserOwnedAgentsFile,
    syncManagedAgentignoreActiveBlockInContent,
    syncManagedGitignoreBlockInContent
} from '../content-builders';
import {
    getProviderOrchestratorProfileDefinitions
} from '../common';
import {
    buildProjectDiscoveryLines
} from '../project-discovery';
import {
    getNodeBundleCliCommand,
    getNodeHumanCommitCommand,
    getNodeInteractiveUpdateCommand,
    getNodeNonInteractiveUpdateCommand
} from '../command-constants';
import { buildMigrationReportLines, type ProjectMemoryMigrationResult } from '../project-memory/project-memory-migration';
import type { ProjectMemoryBootstrapReport } from '../project-memory/project-memory-builder';
import { RULE_FILES } from '../rule-materialization';
import type {
    InitProjectDiscovery,
    ReviewCapabilitiesSyncResult,
    RuleSourceMapEntry,
    SourceInventory
} from './init-contracts';
import {
    buildSourceInventoryLines,
    collectSourceInventory
} from './init-filesystem';
import { hasAnyActiveTask } from './init-config-stage';
import { buildInitReportLines } from './init-report';

interface BuildUsageOptions {
    lang: string;
    brevity: string;
    canonicalEntrypoint: string;
    enforceNoAutoCommit: boolean;
}

export interface RunInitReportingStageOptions {
    targetRoot: string;
    normalizedTarget: string;
    bundleRoot: string;
    liveRoot: string;
    dryRun: boolean;
    timestampIso: string;
    projectName: string;
    resolvedActiveEntryFiles: string[];
    providerOrchestratorProfiles: ReturnType<typeof getProviderOrchestratorProfileDefinitions>;
    claudeOrchestratorFullAccess: boolean;
    providerMinimalism: boolean;
    ruleSourceMap: RuleSourceMapEntry[];
    copiedSupportDirs: number;
    configMergeStatuses: Record<string, string>;
    lang: string;
    brevity: string;
    trimmedSoT: string;
    canonicalEntrypoint: string;
    enforceNoAutoCommit: boolean;
    tokenEconomyEnabled: boolean;
    discovery: InitProjectDiscovery;
    projectMemoryBootstrapReport: ProjectMemoryBootstrapReport;
    projectMemoryMaintenanceSummaryLine: string;
    optionalQualityChecksNotice: string | null;
    legacyStyleGuidanceActive: boolean;
    migrationResult: ProjectMemoryMigrationResult;
    materializedWorkflowConfig: Record<string, unknown>;
}

export interface InitReportingStageResult {
    sourceInventory: SourceInventory;
    reviewCapabilitiesSync: ReviewCapabilitiesSyncResult | null;
    gitignoreEntriesAdded: number;
    agentignoreUpdated: boolean;
    skillsIndexPath: string;
    sourceInventoryPath: string;
    initReportPath: string;
    projectDiscoveryPath: string;
    usagePath: string;
}

export const USAGE_CONTRACT_MARKERS = {
    executeTasks: '<!-- garda:usage-contract:execute-tasks -->',
    profilesAndConfig: '<!-- garda:usage-contract:profiles-and-config -->',
    fullSuiteValidation: '<!-- garda:usage-contract:full-suite-validation -->',
    indexingNote: '<!-- garda:usage-contract:indexing-note -->'
} as const;

/** Replaces only the two header lines of USAGE.md that `buildUsageLines` writes from the answers. */
export function applyUsageAssistantDefaults(content: string, language: string, brevity: string): string {
    return content.replace(/^(# Usage Instructions\r?\n\r?\nPath: `garda-agent-orchestrator\/live\/USAGE\.md`\r?\n\r?\n)Language: .*(\r?\n)Default response brevity: .*/,
        (_header, heading: string, newline: string) => `${heading}Language: ${language}${newline}Default response brevity: ${brevity}`);
}

function buildUsageLines(opts: BuildUsageOptions): string[] {
    const {
        lang,
        brevity,
        canonicalEntrypoint,
        enforceNoAutoCommit
    } = opts;
    const cliCommand = getNodeBundleCliCommand();
    const commitGuardLine = enforceNoAutoCommit
        ? `Hard no-auto-commit guard is enabled. It blocks detected agent-session commits while normal human commits remain available; for intentional manual commits from the same agent shell use: \`${getNodeHumanCommitCommand()}\`.`
        : 'Hard no-auto-commit guard is disabled.';
    const fullSuiteLine = `- Run \`${cliCommand} workflow show --target-root "."\` for current task test settings. Follow \`next-step\` when task-test-validation is required.`;

    return [
        '# Usage Instructions', '',
        'Path: `garda-agent-orchestrator/live/USAGE.md`', '',
        `Language: ${lang}`,
        `Default response brevity: ${brevity}`, '',
        USAGE_CONTRACT_MARKERS.executeTasks,
        '## Execute Tasks',
        'Start by selecting a row from root `TASK.md` and tell the agent:',
        `- ${buildTaskStartNavigatorPrompt()}`,
        `- ${buildNextStepNavigatorGuidance(cliCommand)}`,
        `- ${buildSetupStartBannerSentence()}`,
        '- `next-step` owns the executable gate order. Static gate lists are policy context, not commands to guess by hand.',
        '- When independent review is required, launch a fresh sub-agent using your provider/internal tools and record the review only through Garda review gates.', '',
        USAGE_CONTRACT_MARKERS.profilesAndConfig,
        '## Profiles And Config',
        '- Active profile selection comes from `garda-agent-orchestrator/live/config/profiles.json`; the root `TASK.md` `Profile` column may override it per task, while `default` inherits the workspace active profile.',
        '- Inspect profiles with `node garda-agent-orchestrator/bin/garda.js profile current --target-root "."` or `profile list`; switch with `profile use <name>`; create a user profile with `profile create <name> ...`.',
        '- Review execution modes live in `garda-agent-orchestrator/live/config/workflow-config.json`; inspect with `node garda-agent-orchestrator/bin/garda.js workflow show --target-root "."` and explain with `workflow explain`.',
        '- Optional review capabilities live in `garda-agent-orchestrator/live/config/review-capabilities.json`; inspect or change them with `node garda-agent-orchestrator/bin/garda.js review-capabilities list|enable|disable ... --target-root "."`.',
        '- Optional custom review definitions live in `garda-agent-orchestrator/live/config/review-catalog.json`; inspect validated lanes and profile/dependency resolution with `node garda-agent-orchestrator/bin/garda.js review-catalog list|show|explain|validate ... --target-root "."`. Missing catalogs remain legacy-compatible.',
        '- Review-catalog mutations are guarded preview/confirm/apply operations, affect future task snapshots only, and must not be performed by loading or hand-editing the full catalog during ordinary task execution.',
        '- Scope budget, review-cycle guard, task-reset availability, and project-memory maintenance are workflow settings. Change them only through `node garda-agent-orchestrator/bin/garda.js workflow set ... --target-root "."`.',
        '- Ordinary document path exceptions live in `garda-agent-orchestrator/live/config/paths.json` as `ordinary_doc_paths`; they are auditable planning/changelog doc exceptions, not a global ignore list.', '',
        USAGE_CONTRACT_MARKERS.fullSuiteValidation,
        '## Task Test Validation',
        fullSuiteLine,
        '- Task test out-of-scope handling is configured in `workflow-config.json`; do not change it to bypass a failing gate.', '',
        USAGE_CONTRACT_MARKERS.indexingNote,
        '## Indexing Note',
        '- Where the host supports indexing controls, exclude `garda-agent-orchestrator/` from application-code, stack-detection, and IDE/AI semantic indexing. Keep explicit Garda rule/config/skill paths and `bin/garda.js` readable to agents.',
        '- Do not infer the project stack or commands from the orchestrator bundle; inspect the host repository outside `garda-agent-orchestrator/` for application evidence.', '',
        '## Scope Safety',
        `- ${FOREIGN_CHANGES_RULE}`,
        '- Keep generated runtime artifacts out of task scope unless the task explicitly owns them.', '',
        '## Update Workspace',
        `- Interactive update: \`${getNodeInteractiveUpdateCommand()}\``,
        `- Non-interactive apply: \`${getNodeNonInteractiveUpdateCommand()}\``,
        `- Project memory init/refresh prompt after setup/update: ${PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT}`, '',
        `Canonical instructions entrypoint for orchestration: \`${canonicalEntrypoint}\`.`,
        `Hard stop: first open \`${canonicalEntrypoint}\` and follow its routing links. Only then execute any task from \`TASK.md\`.`,
        'Orchestrator mode starts when task execution is requested from this file (`TASK.md`).',
        'If needed, the agent can add new tasks from user requests and then execute them in orchestrator mode.',
        commitGuardLine, '',
        'Tasks are managed in root `TASK.md`.',
        'This file can be replaced by the setup agent with project-specific instructions.'
    ];
}

// Review capabilities are frozen into each task's review policy; an update with an active task keeps
// the current file so the task continues, and reports the change a later init will apply.
function syncReviewCapabilitiesUnlessTaskActive(targetRoot: string, bundleRoot: string): ReviewCapabilitiesSyncResult {
    const configPath = getReviewCapabilitiesConfigPath(bundleRoot);
    if (!pathExists(configPath) || !hasAnyActiveTask(targetRoot, bundleRoot)) {
        return syncReviewCapabilities(bundleRoot);
    }
    const current = readReviewCapabilitiesConfigFile(configPath);
    const computed = computeReviewCapabilities(bundleRoot);
    if (!isDeepStrictEqual({ ...current }, { ...computed })) {
        process.stderr.write('NOTICE: Review capabilities were left unchanged because a task is active. After active '
            + 'tasks finish, run "garda init --target-root . --init-answers-path garda-agent-orchestrator/runtime/init-answers.json" '
            + 'to apply them.\n');
    }
    return { configPath, capabilities: current };
}

/** Refreshes the managed .gitignore block and returns the number of entries it added. */
function syncGitignore(options: Pick<RunInitReportingStageOptions,
    'normalizedTarget' | 'resolvedActiveEntryFiles' | 'providerOrchestratorProfiles'
    | 'claudeOrchestratorFullAccess' | 'providerMinimalism' | 'dryRun'>): number {
    const gitignorePath = path.join(options.normalizedTarget, '.gitignore');
    const gitignoreEntries = excludeUserOwnedAgentsFile(options.normalizedTarget, buildGitignoreEntries(
        options.resolvedActiveEntryFiles,
        options.providerOrchestratorProfiles,
        options.claudeOrchestratorFullAccess,
        pathExists(path.join(options.normalizedTarget, '.qwen', 'settings.json')),
        options.providerMinimalism
    ));

    bindContainedDestination(options.normalizedTarget, gitignorePath);
    const existingGitignoreContent = pathExists(gitignorePath)
        ? readTextFile(gitignorePath)
        : '';
    const gitignoreSync = syncManagedGitignoreBlockInContent(
        existingGitignoreContent,
        gitignoreEntries,
        options.claudeOrchestratorFullAccess
    );
    if (!options.dryRun && gitignoreSync.changed) {
        writeContainedFile(options.normalizedTarget, gitignorePath, gitignoreSync.content);
    }
    return gitignoreSync.addedEntries;
}

/** Refreshes the managed .agentignore block and reports whether its text changed. */
function syncAgentignore(options: Pick<RunInitReportingStageOptions, 'normalizedTarget' | 'bundleRoot' | 'dryRun'>): boolean {
    const agentignorePath = path.join(options.normalizedTarget, '.agentignore');
    bindContainedDestination(options.normalizedTarget, agentignorePath);
    const existingAgentignoreContent = pathExists(agentignorePath)
        ? readTextFile(agentignorePath)
        : '';
    const agentignoreSync = syncManagedAgentignoreActiveBlockInContent(
        existingAgentignoreContent,
        path.basename(options.bundleRoot)
    );
    if (!options.dryRun && agentignoreSync.changed) {
        writeContainedFile(options.normalizedTarget, agentignorePath, agentignoreSync.content);
    }
    return agentignoreSync.changed;
}

export function runInitReportingStage(
    options: RunInitReportingStageOptions
): InitReportingStageResult {
    const sourceInventoryPath = path.join(options.liveRoot, 'source-inventory.md');
    const initReportPath = path.join(options.liveRoot, 'init-report.md');
    const projectDiscoveryPath = path.join(options.liveRoot, 'project-discovery.md');
    const usagePath = path.join(options.liveRoot, 'USAGE.md');
    const skillsIndexPath = path.join(options.liveRoot, 'config', 'skills-index.json');
    const sourceInventory = collectSourceInventory(options.targetRoot);
    const reviewCapabilitiesSync = options.dryRun
        ? null
        : syncReviewCapabilitiesUnlessTaskActive(options.targetRoot, options.bundleRoot);
    const gitignoreEntriesAdded = syncGitignore(options);
    const agentignoreUpdated = syncAgentignore(options);

    if (!options.dryRun) {
        const inventoryLines = buildSourceInventoryLines(
            sourceInventory,
            options.timestampIso
        );
        writeContainedFile(options.normalizedTarget, sourceInventoryPath, inventoryLines.join('\r\n'));

        const initReportLines = buildInitReportLines({
            timestampIso: options.timestampIso,
            projectName: options.projectName,
            targetRoot: options.targetRoot,
            ruleSourceMap: options.ruleSourceMap,
            ruleFiles: RULE_FILES,
            copiedSupportDirs: options.copiedSupportDirs,
            configMergeStatuses: options.configMergeStatuses,
            lang: options.lang,
            brevity: options.brevity,
            trimmedSoT: options.trimmedSoT,
            enforceNoAutoCommit: options.enforceNoAutoCommit,
            tokenEconomyEnabled: options.tokenEconomyEnabled,
            discovery: options.discovery,
            sourceInventory,
            reviewCapabilitiesSync,
            projectMemoryBootstrapReport: options.projectMemoryBootstrapReport,
            projectMemoryMaintenanceSummaryLine: options.projectMemoryMaintenanceSummaryLine,
            projectMemoryRefreshHandoffPrompt: PROJECT_MEMORY_REFRESH_HANDOFF_PROMPT,
            optionalQualityChecksNotice: options.optionalQualityChecksNotice,
            legacyStyleGuidanceActive: options.legacyStyleGuidanceActive
        });
        initReportLines.push(...buildMigrationReportLines(options.migrationResult));
        writeContainedFile(options.normalizedTarget, initReportPath, initReportLines.join('\r\n'));

        const discoveryLines = buildProjectDiscoveryLines(
            options.discovery,
            options.timestampIso
        );
        writeContainedFile(options.normalizedTarget, projectDiscoveryPath, discoveryLines.join('\r\n'));

        if (!pathExists(usagePath)) {
            const usageLines = buildUsageLines({
                lang: options.lang,
                brevity: options.brevity,
                canonicalEntrypoint: options.canonicalEntrypoint,
                enforceNoAutoCommit: options.enforceNoAutoCommit
            });
            writeContainedFile(options.normalizedTarget, usagePath, usageLines.join('\r\n'));
        }

        writeSkillsIndex(options.bundleRoot);
        writeProtectedControlPlaneManifest(options.normalizedTarget);
    }

    return {
        sourceInventory,
        reviewCapabilitiesSync,
        gitignoreEntriesAdded,
        agentignoreUpdated,
        skillsIndexPath,
        sourceInventoryPath,
        initReportPath,
        projectDiscoveryPath,
        usagePath
    };
}
