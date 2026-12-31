import * as path from 'node:path';
import {
    DEFAULT_ASSISTANT_LANGUAGE,
    DEFAULT_SOURCE_OF_TRUTH
} from '../../../core/constants';
import { runUninstall } from '../../../lifecycle/uninstall';
import { getActiveAgentEntrypointFiles } from '../../../materialization/common';
import { runReinit } from '../../../materialization/reinit';
import { claudeOrchestratorAccessPrompt } from '../cli-prompts';
import {
    cyan,
    dim,
    getInitAnswerValue,
    green,
    normalizeActiveAgentFiles,
    normalizeAssistantBrevity,
    normalizeSourceOfTruth,
    PackageJsonLike,
    parseOptions,
    printHighlightedPair,
    promptSingleSelect,
    promptTextInput,
    readOptionalJsonFile,
    supportsInteractivePrompts,
    tryNormalizeAssistantBrevity,
    tryNormalizeSourceOfTruth,
    tryParseBooleanText,
    yellow
} from '../cli-helpers';
import {
    formatKeyValueOutput,
    normalizeYesNo,
    ParsedOptionsRecord
} from '../shared-command-utils';
import {
    handleStandardFlags,
    resolveInitAnswersPath,
    resolveWorkspacePaths
} from './workspace-helpers';

export { handleCleanup, handleGc } from './workspace-cleanup-command';

export const reinitDefinitions = {
    '--target-root': { key: 'targetRoot', type: 'string' },
    '--init-answers-path': { key: 'initAnswersPath', type: 'string' },
    '--no-prompt': { key: 'noPrompt', type: 'boolean' },
    '--skip-verify': { key: 'skipVerify', type: 'boolean' },
    '--skip-manifest-validation': { key: 'skipManifestValidation', type: 'boolean' },
    '--assistant-language': { key: 'assistantLanguage', type: 'string' },
    '--assistant-brevity': { key: 'assistantBrevity', type: 'string' },
    '--source-of-truth': { key: 'sourceOfTruth', type: 'string' },
    '--enforce-no-auto-commit': { key: 'enforceNoAutoCommit', type: 'string' },
    '--claude-orchestrator-full-access': { key: 'claudeOrchestratorFullAccess', type: 'string' },
    '--claude-full-access': { key: 'claudeOrchestratorFullAccess', type: 'string' },
    '--token-economy-enabled': { key: 'tokenEconomyEnabled', type: 'string' },
    '--provider-minimalism': { key: 'providerMinimalism', type: 'string' }
};

export async function handleReinit(commandArgv: string[], packageJson: PackageJsonLike): Promise<void> {
    const { options: rawOptions } = parseOptions(commandArgv, reinitDefinitions);
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const { targetRoot, bundlePath } = resolveWorkspacePaths(options.targetRoot, 'reinit');

    const initAnswersPath = resolveInitAnswersPath(options.initAnswersPath, targetRoot, bundlePath);
    const resolvedInitAnswersPath = path.resolve(targetRoot, initAnswersPath);
    const existingAnswers = readOptionalJsonFile(resolvedInitAnswersPath) || {};

    const interactiveReinit = !options.noPrompt;
    const canUseInteractivePrompts = interactiveReinit && supportsInteractivePrompts();

    let assistantLanguage = (options.assistantLanguage !== undefined ? String(options.assistantLanguage) : null) || getInitAnswerValue(existingAnswers, 'AssistantLanguage') || DEFAULT_ASSISTANT_LANGUAGE;
    let assistantBrevity = tryNormalizeAssistantBrevity(options.assistantBrevity ?? getInitAnswerValue(existingAnswers, 'AssistantBrevity'), 'concise');
    const sourceOfTruth = tryNormalizeSourceOfTruth(options.sourceOfTruth ?? getInitAnswerValue(existingAnswers, 'SourceOfTruth'), DEFAULT_SOURCE_OF_TRUTH);
    const activeAgentFiles = getInitAnswerValue(existingAnswers, 'ActiveAgentFiles');
    let enforceNoAutoCommit = tryParseBooleanText(options.enforceNoAutoCommit ?? getInitAnswerValue(existingAnswers, 'EnforceNoAutoCommit'), true);
    let claudeOrchestratorFullAccess = tryParseBooleanText(options.claudeOrchestratorFullAccess ?? getInitAnswerValue(existingAnswers, 'ClaudeOrchestratorFullAccess'), false);
    const tokenEconomyEnabled = tryParseBooleanText(options.tokenEconomyEnabled ?? getInitAnswerValue(existingAnswers, 'TokenEconomyEnabled'), true);
    let providerMinimalism = tryParseBooleanText(options.providerMinimalism ?? getInitAnswerValue(existingAnswers, 'ProviderMinimalism'), true);

    if (canUseInteractivePrompts) {
        assistantLanguage = await promptTextInput('Set communication language', String(assistantLanguage));
        assistantBrevity = await promptSingleSelect({
            title: 'Set default response brevity',
            defaultLabel: String(assistantBrevity),
            defaultValue: String(assistantBrevity),
            options: [
                { label: 'concise', value: 'concise' },
                { label: 'detailed', value: 'detailed' }
            ]
        });
        enforceNoAutoCommit = await promptSingleSelect({
            title: 'Set no-auto-commit guard mode',
            defaultLabel: enforceNoAutoCommit ? 'Yes' : 'No',
            defaultValue: enforceNoAutoCommit ? 'true' : 'false',
            options: [
                { label: 'No', value: 'false' },
                { label: 'Yes', value: 'true' }
            ]
        }) === 'true';
        const selectedAgentFiles = normalizeActiveAgentFiles(activeAgentFiles, sourceOfTruth);
        if (getActiveAgentEntrypointFiles(selectedAgentFiles, sourceOfTruth).includes('CLAUDE.md')) {
            claudeOrchestratorFullAccess = await promptSingleSelect(claudeOrchestratorAccessPrompt(claudeOrchestratorFullAccess)) === 'true';
        }
        providerMinimalism = await promptSingleSelect({
            title: 'Set provider entrypoint minimalism mode',
            defaultLabel: providerMinimalism ? 'Yes' : 'No',
            defaultValue: providerMinimalism ? 'true' : 'false',
            options: [
                { label: 'Yes', value: 'true' },
                { label: 'No', value: 'false' }
            ]
        }) === 'true';
    }

    const overrides: Record<string, string> = {
        AssistantLanguage: String(assistantLanguage),
        AssistantBrevity: normalizeAssistantBrevity(assistantBrevity),
        SourceOfTruth: normalizeSourceOfTruth(sourceOfTruth),
        ActiveAgentFiles: normalizeActiveAgentFiles(activeAgentFiles, sourceOfTruth) || '',
        EnforceNoAutoCommit: String(enforceNoAutoCommit),
        ClaudeOrchestratorFullAccess: String(claudeOrchestratorFullAccess),
        TokenEconomyEnabled: String(tokenEconomyEnabled),
        ProviderMinimalism: String(providerMinimalism)
    };

    const reinitResult = runReinit({
        targetRoot,
        bundleRoot: bundlePath,
        initAnswersPath,
        overrides,
        skipVerify: options.skipVerify === true,
        skipManifestValidation: options.skipManifestValidation === true
    }) as Record<string, unknown>;
    console.log('Reinit: PASSED');
    formatKeyValueOutput(reinitResult, [
        'targetRoot',
        'initAnswersPath',
        'assistantLanguage',
        'assistantBrevity',
        'sourceOfTruth',
        'enforceNoAutoCommit',
        'claudeOrchestratorFullAccess',
        'tokenEconomyEnabled',
        'providerMinimalism',
        'coreRuleUpdated',
        'tokenEconomyConfigUpdated',
        'verifyStatus',
        'manifestValidationStatus'
    ]);
}

export function handleUninstall(commandArgv: string[], packageJson: PackageJsonLike): void {
    const uninstallDefinitions = {
        '--target-root': { key: 'targetRoot', type: 'string' },
        '--init-answers-path': { key: 'initAnswersPath', type: 'string' },
        '--no-prompt': { key: 'noPrompt', type: 'boolean' },
        '--dry-run': { key: 'dryRun', type: 'boolean' },
        '--skip-backups': { key: 'skipBackups', type: 'boolean' },
        '--keep-primary-entrypoint': { key: 'keepPrimaryEntrypoint', type: 'string' },
        '--keep-task-file': { key: 'keepTaskFile', type: 'string' },
        '--keep-runtime-artifacts': { key: 'keepRuntimeArtifacts', type: 'string' },
        '--json': { key: 'json', type: 'boolean' }
    };
    const { options: rawOptions } = parseOptions(commandArgv, uninstallDefinitions);
    const options = rawOptions as ParsedOptionsRecord;

    if (handleStandardFlags(options, packageJson)) return;

    const { targetRoot, bundlePath } = resolveWorkspacePaths(options.targetRoot, 'uninstall');
    const uninstallResult = runUninstall({
        targetRoot,
        bundleRoot: bundlePath,
        initAnswersPath: resolveInitAnswersPath(options.initAnswersPath, targetRoot, bundlePath),
        noPrompt: options.noPrompt === true,
        dryRun: options.dryRun === true,
        skipBackups: options.skipBackups === true,
        keepPrimaryEntrypoint: options.keepPrimaryEntrypoint !== undefined
            ? normalizeYesNo(options.keepPrimaryEntrypoint, 'KeepPrimaryEntrypoint')
            : undefined,
        keepTaskFile: options.keepTaskFile !== undefined
            ? normalizeYesNo(options.keepTaskFile, 'KeepTaskFile')
            : undefined,
        keepRuntimeArtifacts: options.keepRuntimeArtifacts !== undefined
            ? normalizeYesNo(options.keepRuntimeArtifacts, 'KeepRuntimeArtifacts')
            : undefined
    });

    if (options.json === true) {
        console.log(JSON.stringify(uninstallResult, null, 2));
        return;
    }

    formatKeyValueOutput(uninstallResult as unknown as Record<string, unknown>, [
        'targetRoot', 'keepPrimaryEntrypoint', 'keepTaskFile',
        'taskFileDecision', 'taskFileRecoveryPath',
        'keepRuntimeArtifacts', 'dryRun', 'backupRoot',
        'preservedRuntimePath', 'filesDeleted', 'directoriesDeleted',
        'filesRestored', 'itemsBackedUp', 'rollbackStatus',
        'warningsCount'
    ]);
    console.log(`Result: ${uninstallResult.result || 'SUCCESS'}`);
    console.log(green('Uninstall complete.'));
    if (uninstallResult.filesRestored > 0) {
        printHighlightedPair('Restored user files:', String(uninstallResult.filesRestored), {
            labelColor: cyan,
            valueColor: green
        });
    }
    if (uninstallResult.backupRoot && uninstallResult.backupRoot !== '<none>' && uninstallResult.itemsBackedUp > 0) {
        console.log(yellow('Backup files were created.'));
        printHighlightedPair('Backup path:', uninstallResult.backupRoot, {
            labelColor: yellow,
            valueColor: cyan
        });
        printHighlightedPair('Backed up items:', String(uninstallResult.itemsBackedUp), {
            labelColor: yellow,
            valueColor: green
        });
        if (uninstallResult.preservedRuntimePath && uninstallResult.preservedRuntimePath !== '<none>') {
            printHighlightedPair('Preserved runtime:', uninstallResult.preservedRuntimePath, {
                labelColor: yellow,
                valueColor: cyan
            });
        }
    } else {
        console.log(dim('No backup files were created during uninstall.'));
    }
    if (Array.isArray(uninstallResult.warnings) && uninstallResult.warnings.length > 0) {
        console.log(yellow('Warnings:'));
        for (const warning of uninstallResult.warnings) {
            console.log(`  - ${warning}`);
        }
    }
}
