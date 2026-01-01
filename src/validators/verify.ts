import { TASK_QUEUE_FILENAME } from '../core/orchestration-constants';
import * as path from 'node:path';
import { UNCONFIGURED_COMPILE_GATE_COMMAND, resolveBundleName } from '../core/constants';
import { pathExists, readTextFile } from '../core/filesystem';
import { isPlainRecord } from '../core/records';
import { getWorkflowConfigPath, isConfiguredCompileGateCommand } from '../core/workflow-config';
import { getManagedGitignoreEntries } from '../materialization/common';
import { excludeUserOwnedAgentsFile } from '../materialization/content-builders';
import { validateSkillPacks, validateSkillsIndex } from '../runtime/skills';
import { readVerifyInitAnswers } from './verify/init-answers';
import {
    detectCommandsViolations,
    detectCoreRuleViolations,
    detectEntrypointViolations,
    detectTaskModeRuleContractViolations
} from './verify/rule-contracts';
import {
    buildRequiredPaths,
    detectGitignoreViolations,
    detectManagedConfigViolations,
    detectMissingPaths,
    detectRuleFileViolations,
    detectVersionViolations,
    extractManagedBlock,
    getCanonicalEntrypoint
} from './workspace-layout';

export { parseBooleanLike, readVerifyInitAnswers } from './verify/init-answers';
export {
    detectCommandsViolations,
    detectCoreRuleViolations,
    detectEntrypointViolations,
    detectTaskModeRuleContractViolations
} from './verify/rule-contracts';

export interface VerifyViolations {
    missingPaths: string[];
    initAnswersContractViolations: string[];
    versionContractViolations: string[];
    reviewCapabilitiesContractViolations: string[];
    pathsContractViolations: string[];
    tokenEconomyContractViolations: string[];
    outputFiltersContractViolations: string[];
    skillPacksConfigContractViolations: string[];
    skillsIndexConfigContractViolations: string[];
    ruleFileViolations: string[];
    templatePlaceholderViolations: string[];
    commandsContractViolations: string[];
    manifestContractViolations: string[];
    coreRuleContractViolations: string[];
    entrypointContractViolations: string[];
    taskContractViolations: string[];
    qwenSettingsViolations: string[];
    skillsIndexContractViolations: string[];
    skillPackContractViolations: string[];
    gitignoreMissing: string[];
}

interface VerifyResult {
    passed: boolean;
    targetRoot: string;
    sourceOfTruth: string;
    canonicalEntrypoint: string | null;
    bundleVersion: string | null | undefined;
    requiredPathsChecked: number;
    violations: VerifyViolations;
    totalViolationCount: number;
}

interface RunVerifyOptions {
    targetRoot: string;
    initAnswersPath: string;
    sourceOfTruth: string;
}

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export function detectTaskViolations(targetRoot: string, canonicalEntrypoint: string | null): string[] {
    const violations: string[] = [];
    const taskPath = path.join(targetRoot, TASK_QUEUE_FILENAME);
    if (!pathExists(taskPath)) {
        violations.push('TASK.md missing.');
        return violations;
    }
    const content = readTextFile(taskPath);
    const managedBlock = extractManagedBlock(content);
    if (!managedBlock) {
        violations.push('TASK.md managed block missing.');
        return violations;
    }
    if (!/\|\s*ID\s*\|\s*Status\s*\|\s*Priority\s*\|\s*Area\s*\|\s*Title\s*\|\s*Owner\s*\|\s*Updated\s*\|\s*Profile\s*\|\s*Notes\s*\|/.test(managedBlock)) {
        violations.push('TASK.md queue header must include `Profile` column.');
    }
    if (managedBlock.includes('{{CANONICAL_ENTRYPOINT}}')) {
        violations.push('TASK.md contains unresolved `{{CANONICAL_ENTRYPOINT}}` placeholder.');
    }
    if (canonicalEntrypoint) {
        const expectedEntrypointLine = `Canonical instructions entrypoint for orchestration: \`${canonicalEntrypoint}\`.`;
        if (!managedBlock.includes(expectedEntrypointLine)) {
            violations.push(`TASK.md must reference canonical instructions entrypoint '${canonicalEntrypoint}'.`);
        }
    }
    return violations;
}

export function detectQwenSettingsViolations(targetRoot: string, canonicalEntrypoint: string | null): string[] {
    const violations: string[] = [];
    const settingsPath = path.join(targetRoot, '.qwen/settings.json');
    if (!pathExists(settingsPath)) return violations;
    let settings: unknown;
    try {
        settings = JSON.parse(readTextFile(settingsPath));
    } catch (e: unknown) {
        violations.push('.qwen/settings.json is not valid JSON: ' + getErrorMessage(e));
        return violations;
    }
    const fileNames: string[] = [];
    if (isPlainRecord(settings)) {
        const contextValue = settings.context;
        if (isPlainRecord(contextValue) && contextValue.fileName) {
            const rawFileNames = Array.isArray(contextValue.fileName) ? contextValue.fileName : [contextValue.fileName];
            for (const rawFileName of rawFileNames) {
                if (rawFileName && typeof rawFileName === 'string' && rawFileName.trim()) {
                    fileNames.push(rawFileName.trim());
                }
            }
        }
    }
    const uniqueFileNames = Array.from(new Set(fileNames));
    if (canonicalEntrypoint && !uniqueFileNames.includes(canonicalEntrypoint)) {
        violations.push(`.qwen/settings.json must include context.fileName entry \`${canonicalEntrypoint}\`.`);
    }
    return violations;
}

export function detectManifestContractViolations(targetRoot: string): string[] {
    const violations: string[] = [];
    const manifestPath = path.join(targetRoot, resolveBundleName() + '/MANIFEST.md');
    if (!pathExists(manifestPath)) return violations;
    const content = readTextFile(manifestPath);
    if (!content.includes('live/USAGE.md')) violations.push("MANIFEST.md must include 'live/USAGE.md'.");
    return violations;
}

function isManagedConfigMapped(targetRoot: string, configName: string): boolean {
    const rootConfigPath = path.join(targetRoot, resolveBundleName(), 'live', 'config', 'garda.config.json');
    if (!pathExists(rootConfigPath)) return false;
    try {
        const raw = JSON.parse(readTextFile(rootConfigPath));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
        const configs = (raw as Record<string, unknown>).configs;
        if (!configs || typeof configs !== 'object' || Array.isArray(configs)) return false;
        const mappedPath = (configs as Record<string, unknown>)[configName];
        return typeof mappedPath === 'string' && mappedPath.trim().length > 0;
    } catch {
        return false;
    }
}

function detectWorkflowCompileGateCommandViolations(targetRoot: string): string[] {
    const bundlePath = path.join(targetRoot, resolveBundleName());
    const workflowConfigPath = getWorkflowConfigPath(bundlePath);
    const relativeWorkflowConfigPath = path.relative(targetRoot, workflowConfigPath).replace(/\\/g, '/');
    if (!pathExists(workflowConfigPath)) {
        return [`${relativeWorkflowConfigPath} is missing compile_gate.command; PROJECT_COMMANDS_PENDING until agent-init or workflow set records a project-specific command.`];
    }

    try {
        const parsed = JSON.parse(readTextFile(workflowConfigPath)) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return [];
        }
        const rawSection = parsed.compile_gate;
        if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
            return [`${relativeWorkflowConfigPath} must include compile_gate.command; PROJECT_COMMANDS_PENDING until agent-init or workflow set records a project-specific command.`];
        }
        const section = rawSection as Record<string, unknown>;
        const command = typeof section.command === 'string' && section.command.trim()
            ? section.command.trim()
            : UNCONFIGURED_COMPILE_GATE_COMMAND;
        if (!isConfiguredCompileGateCommand(command)) {
            return [`${relativeWorkflowConfigPath} compile_gate.command is unconfigured; PROJECT_COMMANDS_PENDING until agent-init or workflow set records a project-specific command.`];
        }
    } catch {
        return [];
    }
    return [];
}

function collectSkillContractViolations(bundleRoot: string): Pick<VerifyViolations, 'skillPackContractViolations' | 'skillsIndexContractViolations'> {
    try {
        const skillPackValidation = validateSkillPacks(bundleRoot);
        const skillsIndexValidation = validateSkillsIndex(bundleRoot);
        return {
            skillPackContractViolations: skillPackValidation.issues,
            skillsIndexContractViolations: skillsIndexValidation.issues
        };
    } catch (error: unknown) {
        const issue = `Skill validation failed: ${getErrorMessage(error)}`;
        return {
            skillPackContractViolations: [issue],
            skillsIndexContractViolations: [issue]
        };
    }
}

function detectLiveConfigViolations(targetRoot: string, fileName: string): string[] {
    return detectManagedConfigViolations(targetRoot, `${resolveBundleName()}/live/config/${fileName}`);
}

/** Config files without a violation category of their own are reported with the manifest contract. */
function detectUncategorizedConfigViolations(targetRoot: string): string[] {
    const fileNames = [
        ...(isManagedConfigMapped(targetRoot, 'optional-skill-selection-policy') ? ['optional-skill-selection-policy.json'] : []),
        'isolation-mode.json',
        'profiles.json',
        'review-artifact-storage.json',
        'runtime-retention.json',
        'garda.config.json'
    ];
    return fileNames.flatMap((fileName) => detectLiveConfigViolations(targetRoot, fileName));
}

export function runVerify(options: RunVerifyOptions): VerifyResult {
    const targetRoot = path.resolve(options.targetRoot);
    const sourceOfTruth = options.sourceOfTruth.trim();
    const canonicalEntrypoint = getCanonicalEntrypoint(sourceOfTruth);
    const initAnswers = readVerifyInitAnswers(targetRoot, options.initAnswersPath, sourceOfTruth);
    const requiredPaths = buildRequiredPaths({
        activeAgentFiles: initAnswers.activeAgentFiles,
        claudeOrchestratorFullAccess: initAnswers.claudeOrchestratorFullAccess
    });
    const missingPaths = detectMissingPaths(targetRoot, requiredPaths);
    const versionViolations = detectVersionViolations(targetRoot, sourceOfTruth, canonicalEntrypoint);
    const reviewCapabilitiesViolations = detectLiveConfigViolations(targetRoot, 'review-capabilities.json');
    const pathsViolations = detectLiveConfigViolations(targetRoot, 'paths.json');
    const tokenEconomyViolations = detectLiveConfigViolations(targetRoot, 'token-economy.json');
    const outputFiltersViolations = detectLiveConfigViolations(targetRoot, 'output-filters.json');
    const skillPacksConfigViolations = detectLiveConfigViolations(targetRoot, 'skill-packs.json');
    const uncategorizedConfigViolations = detectUncategorizedConfigViolations(targetRoot);
    const skillsIndexConfigViolations = detectLiveConfigViolations(targetRoot, 'skills-index.json');
    const ruleFileResult = detectRuleFileViolations(targetRoot);
    const taskModeViolations = detectTaskModeRuleContractViolations(targetRoot);
    const commandsViolations = detectCommandsViolations(targetRoot);
    const workflowCompileGateCommandViolations = detectWorkflowCompileGateCommandViolations(targetRoot);
    const coreRuleViolations = detectCoreRuleViolations(targetRoot, initAnswers.assistantLanguage, initAnswers.assistantBrevity);
    const taskViolations = detectTaskViolations(targetRoot, canonicalEntrypoint);
    const entrypointViolations = detectEntrypointViolations(targetRoot, canonicalEntrypoint);
    const qwenSettingsViolations = detectQwenSettingsViolations(targetRoot, canonicalEntrypoint);
    const skillContractViolations = collectSkillContractViolations(path.join(targetRoot, resolveBundleName()));
    const managedGitignoreEntries = excludeUserOwnedAgentsFile(targetRoot, getManagedGitignoreEntries(
        initAnswers.claudeOrchestratorFullAccess,
        initAnswers.providerMinimalism && initAnswers.activeAgentFiles.length > 0 ? initAnswers.activeAgentFiles : undefined
    ));
    const gitignoreMissing = detectGitignoreViolations(targetRoot, managedGitignoreEntries);
    const manifestViolations = detectManifestContractViolations(targetRoot);

    const violations: VerifyViolations = {
        missingPaths,
        initAnswersContractViolations: initAnswers.violations,
        versionContractViolations: versionViolations.violations,
        reviewCapabilitiesContractViolations: reviewCapabilitiesViolations,
        pathsContractViolations: pathsViolations,
        tokenEconomyContractViolations: tokenEconomyViolations,
        outputFiltersContractViolations: outputFiltersViolations,
        skillPacksConfigContractViolations: skillPacksConfigViolations,
        skillsIndexConfigContractViolations: skillsIndexConfigViolations,
        ruleFileViolations: ruleFileResult.ruleFileViolations.concat(taskModeViolations),
        templatePlaceholderViolations: ruleFileResult.templatePlaceholderViolations,
        commandsContractViolations: commandsViolations.concat(workflowCompileGateCommandViolations),
        manifestContractViolations: manifestViolations.concat(uncategorizedConfigViolations),
        coreRuleContractViolations: coreRuleViolations,
        entrypointContractViolations: entrypointViolations,
        taskContractViolations: taskViolations,
        qwenSettingsViolations,
        ...skillContractViolations,
        gitignoreMissing
    };

    const totalViolationCount = (Object.keys(violations) as Array<keyof VerifyViolations>)
        .reduce((total, key) => total + violations[key].length, 0);

    return {
        passed: totalViolationCount === 0,
        targetRoot,
        sourceOfTruth,
        canonicalEntrypoint,
        bundleVersion: versionViolations.bundleVersion,
        requiredPathsChecked: requiredPaths.length,
        violations,
        totalViolationCount
    };
}

const VERIFY_RESULT_COUNT_LABELS: Array<[keyof VerifyViolations, string]> = [
    ['reviewCapabilitiesContractViolations', 'ReviewCapabilitiesContractViolationCount'],
    ['pathsContractViolations', 'PathsContractViolationCount'],
    ['tokenEconomyContractViolations', 'TokenEconomyContractViolationCount'],
    ['outputFiltersContractViolations', 'OutputFiltersContractViolationCount'],
    ['skillPacksConfigContractViolations', 'SkillPacksConfigContractViolationCount'],
    ['skillsIndexConfigContractViolations', 'SkillsIndexConfigContractViolationCount'],
    ['versionContractViolations', 'VersionContractViolationCount'],
    ['ruleFileViolations', 'RuleFileViolationCount'],
    ['templatePlaceholderViolations', 'TemplatePlaceholderViolationCount'],
    ['commandsContractViolations', 'CommandsContractViolationCount'],
    ['manifestContractViolations', 'ManifestContractViolationCount'],
    ['initAnswersContractViolations', 'InitAnswersContractViolationCount'],
    ['coreRuleContractViolations', 'CoreRuleContractViolationCount'],
    ['entrypointContractViolations', 'EntrypointContractViolationCount'],
    ['taskContractViolations', 'TaskContractViolationCount'],
    ['qwenSettingsViolations', 'QwenSettingsViolationCount'],
    ['skillsIndexContractViolations', 'SkillsIndexContractViolationCount'],
    ['skillPackContractViolations', 'SkillPackContractViolationCount']
];

/** Every found violation under the name of its check. */
export function formatVerifyViolations(violations: Partial<VerifyViolations>): string[] {
    return Object.entries(violations).flatMap(([violationKey, items]) =>
        items && items.length > 0 ? [`${violationKey}:`, ...items.map(item => ` - ${item}`)] : []);
}

export function formatVerifyResult(result: VerifyResult): string {
    const lines: string[] = [];
    lines.push(`TargetRoot: ${result.targetRoot}`);
    lines.push(`SourceOfTruth: ${result.sourceOfTruth}`);
    lines.push(`CanonicalEntrypoint: ${result.canonicalEntrypoint || 'n/a'}`);
    lines.push(`RequiredPathsChecked: ${result.requiredPathsChecked}`);
    lines.push(`MissingPathCount: ${result.violations.missingPaths.length}`);
    for (const [violationKey, label] of VERIFY_RESULT_COUNT_LABELS.slice(0, 6)) {
        lines.push(`${label}: ${result.violations[violationKey].length}`);
    }
    lines.push(`BundleVersion: ${result.bundleVersion || 'n/a'}`);
    for (const [violationKey, label] of VERIFY_RESULT_COUNT_LABELS.slice(6)) {
        lines.push(`${label}: ${result.violations[violationKey].length}`);
    }
    lines.push(...formatVerifyViolations(result.violations));
    if (!result.passed) {
        lines.push('Verification failed. Resolve listed issues and rerun.');
    } else {
        lines.push('Verification: PASSED');
    }
    return lines.join('\n');
}

/**
 * Format verify result in compact mode.
 * On success: single summary line. On failure: full output (delegates to formatVerifyResult).
 */
export function formatVerifyResultCompact(result: VerifyResult): string {
    if (!result.passed) {
        return formatVerifyResult(result);
    }
    return `Verification: PASSED | paths=${result.requiredPathsChecked} | violations=0`;
}
