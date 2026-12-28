import * as path from 'node:path';
import {
    UNCONFIGURED_COMPILE_GATE_COMMAND,
    UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND,
    resolveBundleName
} from '../core/constants';
import { pathExists, readTextFile, writeTextFile } from '../core/filesystem';
import { captureWorkflowConfigMigration, recordWorkflowConfigMigration } from '../core/workflow-config-migration';
import { readJsonFile, writeJsonFile } from '../core/json';
import { isPlainObject } from '../core/config-merge';
import { getWorkflowConfigPath, isConfiguredCompileGateCommand, syncWorkflowConfigWithTemplate,
    writeWorkflowConfigIfChanged } from '../core/workflow-config';
import { persistedInitAnswers, validateInitAnswers, serializeInitAnswers } from '../schemas/init-answers';
import { convertActiveAgentEntrypointFilesToString, getActiveAgentEntrypointFiles } from '../materialization/common';
import { normalizeCompileGateCommandCandidate } from '../materialization/init/compile-gate-command-selection';
import { resolveSuggestedCompileGateCommands, resolveSuggestedFullSuiteValidationCommand } from '../materialization/project-discovery';
import { runInstall } from '../materialization/install';
import { applyCompileGateCommandDefaults } from '../materialization/rule-materialization';
import { runVerify, type VerifyViolations } from '../validators/verify';
import { validateManifest } from '../validators/validate-manifest';
import {
    createAgentInitState,
    doesAgentInitStateMatchAnswers,
    readAgentInitStateSafe,
    writeAgentInitState,
    type AgentInitState as PersistedAgentInitState
} from '../runtime/agent-init-state';
import { writeProtectedControlPlaneManifest } from '../gates/shared/helpers';
import { readPreservableCompileGateCommandFromFile } from './agent-init/contract-migrations';
import { syncAssistantDefaults } from './agent-init/assistant-defaults';
import { syncOrdinaryDocPathsConfig } from './agent-init/ordinary-doc-paths-config';
import { bootstrapProjectMemory } from './agent-init/project-memory-bootstrap';
import { isSourceCheckoutRoot } from '../validators/workspace-layout/source-runtime';

type AgentInitState = Omit<PersistedAgentInitState, 'Version' | 'UpdatedAt'>;

interface AgentInitInstallOptions {
    targetRoot: string;
    bundleRoot: string;
    preserveExisting: boolean;
    alignExisting: boolean;
    runInit: boolean;
    answerDependentOnly: boolean;
    skipBackups: boolean;
    assistantLanguage: string;
    assistantBrevity: string;
    sourceOfTruth: string;
    initAnswersPath: string;
}

interface AgentInitVerifyOptions {
    targetRoot: string;
    sourceOfTruth: string;
    initAnswersPath: string;
}

interface AgentInitVerifyResult {
    passed: boolean;
    violations?: Partial<VerifyViolations>;
}

interface RunAgentInitOptions {
    targetRoot: string;
    bundleRoot?: string;
    initAnswersPath?: string;
    activeAgentFiles: string | string[] | null | undefined;
    projectRulesUpdated: unknown;
    skillsPrompted: unknown;
    ordinaryDocPaths?: unknown;
    installRunner?: (options: AgentInitInstallOptions) => void;
    verifyRunner?: (options: AgentInitVerifyOptions) => AgentInitVerifyResult;
    manifestRunner?: (manifestPath: string) => { passed: boolean };
}

export interface AgentInitResult {
    targetRoot: string;
    bundleRoot: string;
    initAnswersPath: string;
    agentInitStatePath: string;
    activeAgentFiles: string[];
    projectRulesUpdated: boolean;
    skillsPromptCompleted: boolean;
    verifyPassed: boolean;
    manifestPassed: boolean;
    readyForTasks: boolean;
    /** The run asked only for the memory check, and memory, verify and manifest validation passed. */
    memoryStepPassed: boolean;
    ordinaryDocPaths: string[];
    ordinaryDocPathsDiscovered: string[];
    ordinaryDocPathsConfirmed: boolean;
    ordinaryDocPathsNeedsConfirmation: boolean;
    ordinaryDocPathsPersisted: boolean;
    ordinaryDocPathsConfigPath: string;
    ordinaryDocPathsEditHint: string;
    projectMemoryInitialized: boolean;
    projectMemoryValidated: boolean;
    projectMemoryMode: string;
    projectMemoryDir: string;
    projectMemoryReadFirst: string[];
    projectMemorySummaryRule: string;
    projectMemoryBootstrapReport: string;
    projectMemoryWarnings: string[];
    verifyResult: AgentInitVerifyResult;
    manifestResult: { passed: boolean };
    state: AgentInitState;
}

function normalizeOptionalCommand(value: unknown): string | null {
    const text = String(value || '').trim();
    return text || null;
}

function resolveDetectedCompileGateCommand(targetRoot: string): string | null {
    for (const candidate of resolveSuggestedCompileGateCommands(targetRoot)) {
        const command = normalizeCompileGateCommandCandidate(candidate, 'agent-init project discovery');
        if (command) {
            return command;
        }
    }
    return null;
}

function syncCompileGateCommandGuidance(bundleRoot: string, command: string): void {
    const commandsRulePath = path.join(bundleRoot, 'live', 'docs', 'agent-rules', '40-commands.md');
    if (!pathExists(commandsRulePath)) {
        return;
    }
    const currentContent = readTextFile(commandsRulePath);
    const updatedContent = applyCompileGateCommandDefaults(currentContent, '40-commands.md', [command]);
    if (updatedContent !== currentContent) {
        writeTextFile(commandsRulePath, updatedContent);
    }
}

function buildAgentInitWorkflowConfigMergeOptions(targetRoot: string) {
    return {
        preserveLegacyReviewExecutionPolicyOmission: true,
        preserveMovedProjectQualityRulesAsCustom: isSourceCheckoutRoot(targetRoot)
    };
}

function seedWorkflowConfigCompileGateCommand(targetRoot: string, bundleRoot: string): void {
    const workflowConfigPath = getWorkflowConfigPath(bundleRoot);
    const rawConfig = syncWorkflowConfigWithTemplate(bundleRoot, buildAgentInitWorkflowConfigMergeOptions(targetRoot));
    const existingSection = isPlainObject(rawConfig.compile_gate)
        ? rawConfig.compile_gate as Record<string, unknown>
        : {};
    if (isConfiguredCompileGateCommand(existingSection.command)) {
        syncCompileGateCommandGuidance(bundleRoot, String(existingSection.command));
        return;
    }

    const preservedCommand = readPreservableCompileGateCommandFromFile(path.join(
        bundleRoot,
        'live',
        'docs',
        'agent-rules',
        '40-commands.md'
    ));
    const detectedCommand = normalizeCompileGateCommandCandidate(
        preservedCommand,
        'agent-init preserved compile-gate command'
    ) || resolveDetectedCompileGateCommand(targetRoot);
    const nextConfig = {
        ...rawConfig,
        compile_gate: {
            ...existingSection,
            command: detectedCommand || UNCONFIGURED_COMPILE_GATE_COMMAND
        }
    };
    writeWorkflowConfigIfChanged(workflowConfigPath, nextConfig);
    syncCompileGateCommandGuidance(bundleRoot, detectedCommand || UNCONFIGURED_COMPILE_GATE_COMMAND);
}

function seedWorkflowConfigFullSuiteCommand(
    targetRoot: string,
    bundleRoot: string,
    previousState: AgentInitState | null
): string | null {
    const detectedCommand = resolveSuggestedFullSuiteValidationCommand(targetRoot)
        || UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND;
    const workflowConfigPath = getWorkflowConfigPath(bundleRoot);
    const rawConfig = syncWorkflowConfigWithTemplate(bundleRoot, buildAgentInitWorkflowConfigMergeOptions(targetRoot));

    const existingSection = isPlainObject(rawConfig.full_suite_validation)
        ? rawConfig.full_suite_validation as Record<string, unknown>
        : {};
    const currentCommand = normalizeOptionalCommand(existingSection.command);
    const previousSeededCommand = normalizeOptionalCommand(previousState?.LastSeededFullSuiteCommand);
    const shouldReplaceCommand = !currentCommand
        || currentCommand === UNCONFIGURED_FULL_SUITE_VALIDATION_COMMAND;

    const nextCommand = shouldReplaceCommand ? detectedCommand : currentCommand;
    const nextConfig = {
        ...rawConfig,
        full_suite_validation: {
            ...existingSection,
            enabled: existingSection.enabled === true,
            command: nextCommand,
        }
    };

    const nextSeededCommand = shouldReplaceCommand ? detectedCommand : previousSeededCommand;
    writeWorkflowConfigIfChanged(workflowConfigPath, nextConfig);
    return nextSeededCommand;
}

function resolvePathInsideTarget(targetRoot: string, relativeOrAbsolutePath: string): string {
    return path.isAbsolute(relativeOrAbsolutePath)
        ? relativeOrAbsolutePath
        : path.resolve(targetRoot, relativeOrAbsolutePath);
}

function parseBooleanYesNo(value: unknown, fieldName: string): boolean {
    if (value === true || value === false) {
        return value;
    }

    const normalized = String(value || '').trim().toLowerCase();
    if (normalized === 'yes' || normalized === 'true' || normalized === '1') {
        return true;
    }
    if (normalized === 'no' || normalized === 'false' || normalized === '0') {
        return false;
    }
    throw new Error(`${fieldName} must be yes or no.`);
}

function readActiveInitAnswers(initAnswersPath: string, activeAgentFiles: RunAgentInitOptions['activeAgentFiles']) {
    const answers = validateInitAnswers(readJsonFile(initAnswersPath));
    const normalizedActiveFiles = getActiveAgentEntrypointFiles(activeAgentFiles ?? answers.ActiveAgentFiles, answers.SourceOfTruth);
    if (normalizedActiveFiles.length === 0) {
        throw new Error('ActiveAgentFiles must resolve to at least one canonical entrypoint.');
    }

    const serializedAnswers = serializeInitAnswers({
        ...answers,
        CollectedVia: activeAgentFiles == null ? answers.CollectedVia : 'AGENT_INIT_PROMPT.md',
        ActiveAgentFiles: convertActiveAgentEntrypointFilesToString(normalizedActiveFiles)
    });
    return { serializedAnswers, normalizedActiveFiles };
}

function buildAgentInitResult(
    identity: Pick<AgentInitResult, 'targetRoot' | 'bundleRoot' | 'initAnswersPath' | 'agentInitStatePath' | 'activeAgentFiles'>,
    state: AgentInitState,
    ordinaryDocPathsResult: ReturnType<typeof syncOrdinaryDocPathsConfig>,
    projectMemoryResult: ReturnType<typeof bootstrapProjectMemory>,
    { verifyResult, manifestResult }: Pick<AgentInitResult, 'verifyResult' | 'manifestResult'>,
    refreshOnly: boolean
): AgentInitResult {
    return {
        ...identity,
        projectRulesUpdated: state.ProjectRulesUpdated,
        skillsPromptCompleted: state.SkillsPromptCompleted,
        verifyPassed: verifyResult.passed,
        manifestPassed: manifestResult.passed,
        ordinaryDocPaths: ordinaryDocPathsResult.paths,
        ordinaryDocPathsDiscovered: ordinaryDocPathsResult.discovered,
        ordinaryDocPathsConfirmed: ordinaryDocPathsResult.confirmed,
        ordinaryDocPathsNeedsConfirmation: ordinaryDocPathsResult.needsConfirmation,
        ordinaryDocPathsPersisted: ordinaryDocPathsResult.persisted,
        ordinaryDocPathsConfigPath: ordinaryDocPathsResult.configPath,
        ordinaryDocPathsEditHint: ordinaryDocPathsResult.editHint,
        projectMemoryInitialized: state.ProjectMemoryInitialized,
        projectMemoryValidated: state.ProjectMemoryValidated,
        projectMemoryMode: state.ProjectMemoryMode || projectMemoryResult.mode,
        projectMemoryDir: state.ProjectMemoryDir || projectMemoryResult.dir,
        projectMemoryReadFirst: state.ProjectMemoryReadFirst,
        projectMemorySummaryRule: state.ProjectMemorySummaryRule || projectMemoryResult.summaryRule,
        projectMemoryBootstrapReport: state.ProjectMemoryBootstrapReport || projectMemoryResult.bootstrapReport,
        projectMemoryWarnings: state.ProjectMemoryWarnings,
        readyForTasks: (
            state.AssistantLanguageConfirmed
            && state.ActiveAgentFilesConfirmed
            && state.ProjectRulesUpdated
            && state.SkillsPromptCompleted
            && state.OrdinaryDocPathsConfirmed
            && state.VerificationPassed
            && state.ManifestValidationPassed
            && state.ProjectMemoryInitialized
            && state.ProjectMemoryValidated
        ),
        memoryStepPassed: refreshOnly && state.ProjectMemoryInitialized && state.ProjectMemoryValidated
            && verifyResult.passed && manifestResult.passed,
        verifyResult,
        manifestResult,
        state
    };
}

export function runAgentInit(options: RunAgentInitOptions): AgentInitResult {
    const {
        targetRoot,
        bundleRoot = path.join(targetRoot, resolveBundleName()),
        initAnswersPath = path.join(resolveBundleName(), 'runtime', 'init-answers.json'),
        activeAgentFiles,
        projectRulesUpdated,
        skillsPrompted,
        ordinaryDocPaths,
        installRunner = runInstall,
        verifyRunner = runVerify,
        manifestRunner = validateManifest
    } = options;

    const normalizedTargetRoot = path.resolve(targetRoot);
    const normalizedBundleRoot = path.resolve(bundleRoot);
    const resolvedInitAnswersPath = resolvePathInsideTarget(normalizedTargetRoot, initAnswersPath);
    const previousState = readAgentInitStateSafe(normalizedTargetRoot).state;
    const rulesUpdated = parseBooleanYesNo(projectRulesUpdated, 'ProjectRulesUpdated');
    const prompted = parseBooleanYesNo(skillsPrompted, 'SkillsPrompted');
    const bundleVersionPath = path.join(normalizedBundleRoot, 'VERSION');
    const orchestratorVersion = pathExists(bundleVersionPath)
        ? (readTextFile(bundleVersionPath).trim() || null)
        : null;

    if (!pathExists(normalizedBundleRoot)) {
        throw new Error(`Deployed bundle not found: ${normalizedBundleRoot}`);
    }
    if (!pathExists(resolvedInitAnswersPath)) {
        throw new Error(`Init answers artifact not found: ${resolvedInitAnswersPath}`);
    }

    const { serializedAnswers, normalizedActiveFiles } = readActiveInitAnswers(resolvedInitAnswersPath, activeAgentFiles);
    const workflowMigration = captureWorkflowConfigMigration(normalizedTargetRoot);
    writeJsonFile(resolvedInitAnswersPath, persistedInitAnswers(serializedAnswers));

    installRunner({
        targetRoot: normalizedTargetRoot,
        bundleRoot: normalizedBundleRoot,
        preserveExisting: true,
        alignExisting: true,
        runInit: false,
        answerDependentOnly: true,
        skipBackups: true,
        assistantLanguage: serializedAnswers.AssistantLanguage,
        assistantBrevity: serializedAnswers.AssistantBrevity,
        sourceOfTruth: serializedAnswers.SourceOfTruth,
        initAnswersPath: resolvedInitAnswersPath
    });
    syncAssistantDefaults(normalizedBundleRoot, serializedAnswers.AssistantLanguage, serializedAnswers.AssistantBrevity);

    const projectMemoryResult = bootstrapProjectMemory(normalizedBundleRoot, new Date().toISOString());
    const memoryReady = projectMemoryResult.initialized && projectMemoryResult.validated;
    // A memory refresh supplies no new approvals. Preserve only matching workspace checkpoints.
    const refreshOnly = !rulesUpdated && !prompted && ordinaryDocPaths === undefined;
    const applySettings = memoryReady && !refreshOnly;
    const matchingState = doesAgentInitStateMatchAnswers(previousState, {
        AssistantLanguage: serializedAnswers.AssistantLanguage,
        SourceOfTruth: serializedAnswers.SourceOfTruth,
        ActiveAgentFiles: normalizedActiveFiles
    }) ? previousState : null;
    if (applySettings) seedWorkflowConfigCompileGateCommand(normalizedTargetRoot, normalizedBundleRoot);
    const seededFullSuiteCommand = applySettings
        ? seedWorkflowConfigFullSuiteCommand(normalizedTargetRoot, normalizedBundleRoot, previousState)
        : previousState?.LastSeededFullSuiteCommand ?? null;
    const ordinaryDocPathsResult = syncOrdinaryDocPathsConfig(
        normalizedTargetRoot, normalizedBundleRoot, memoryReady, ordinaryDocPaths, matchingState
    );

    const verifyResult = verifyRunner({
        targetRoot: normalizedTargetRoot,
        sourceOfTruth: serializedAnswers.SourceOfTruth,
        initAnswersPath: resolvedInitAnswersPath
    });
    const manifestResult = manifestRunner(path.join(normalizedBundleRoot, 'MANIFEST.md'));

    const state = createAgentInitState({
        OrchestratorVersion: orchestratorVersion,
        AssistantLanguage: serializedAnswers.AssistantLanguage,
        SourceOfTruth: serializedAnswers.SourceOfTruth,
        AssistantLanguageConfirmed: true,
        ActiveAgentFilesConfirmed: true,
        ProjectRulesUpdated: applySettings ? rulesUpdated : matchingState?.ProjectRulesUpdated === true,
        SkillsPromptCompleted: applySettings ? prompted : matchingState?.SkillsPromptCompleted === true,
        OrdinaryDocPathsConfirmed: ordinaryDocPathsResult.confirmed,
        OrdinaryDocPaths: ordinaryDocPathsResult.confirmed ? ordinaryDocPathsResult.paths : [],
        VerificationPassed: verifyResult.passed,
        ManifestValidationPassed: manifestResult.passed,
        ActiveAgentFiles: normalizedActiveFiles,
        LastSeededFullSuiteCommand: seededFullSuiteCommand,
        ProjectMemoryInitialized: projectMemoryResult.initialized,
        ProjectMemoryValidated: projectMemoryResult.validated,
        ProjectMemoryMode: projectMemoryResult.mode,
        ProjectMemoryDir: projectMemoryResult.dir,
        ProjectMemoryReadFirst: projectMemoryResult.readFirst,
        ProjectMemorySummaryRule: projectMemoryResult.summaryRule,
        ProjectMemoryBootstrapReport: projectMemoryResult.bootstrapReport,
        ProjectMemoryWarnings: projectMemoryResult.warnings
    }) as AgentInitState;
    const statePath = writeAgentInitState(normalizedTargetRoot, state);
    recordWorkflowConfigMigration(normalizedTargetRoot, workflowMigration, {
        initializeUnconfiguredCommands: applySettings
    });
    writeProtectedControlPlaneManifest(normalizedTargetRoot);

    return buildAgentInitResult({
        targetRoot: normalizedTargetRoot,
        bundleRoot: normalizedBundleRoot,
        initAnswersPath: resolvedInitAnswersPath,
        agentInitStatePath: statePath,
        activeAgentFiles: normalizedActiveFiles
    }, state, ordinaryDocPathsResult, projectMemoryResult, { verifyResult, manifestResult }, refreshOnly);
}
