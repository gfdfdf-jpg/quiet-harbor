import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    DEFAULT_ASSISTANT_LANGUAGE,
    DEFAULT_SOURCE_OF_TRUTH
} from '../../core/constants';
import { getActiveAgentEntrypointFiles } from '../../materialization/common';
import { persistedInitAnswers, serializeInitAnswers } from '../../schemas/init-answers';
import { claudeOrchestratorAccessPrompt } from './cli-prompts';
import {
    getInitAnswerValue,
    normalizeActiveAgentFiles,
    normalizeAssistantBrevity,
    normalizeSourceOfTruth,
    parseOptionalText,
    promptSingleSelect,
    promptTextInput,
    readOptionalJsonFile,
    resolvePathInsideRoot,
    tryNormalizeAssistantBrevity,
    tryNormalizeSourceOfTruth,
    tryParseBooleanText
} from './cli-helpers';

export interface SetupOptions {
    help?: boolean;
    version?: boolean;
    targetRoot?: string;
    initAnswersPath?: string;
    repoUrl?: string;
    branch?: string;
    dryRun?: boolean;
    runVerify?: boolean;
    noPrompt?: boolean;
    skipVerify?: boolean;
    skipManifestValidation?: boolean;
    preserveAgentState?: boolean;
    assistantLanguage?: string;
    assistantBrevity?: string;
    activeAgentFiles?: string;
    sourceOfTruth?: string;
    enforceNoAutoCommit?: string;
    claudeOrchestratorFullAccess?: string;
    tokenEconomyEnabled?: string;
    providerMinimalism?: string;
}

interface SetupAnswers {
    assistantLanguage: string;
    assistantBrevity: string;
    sourceOfTruth: string;
    enforceNoAutoCommit: boolean | string;
    claudeOrchestratorFullAccess: boolean | string;
    tokenEconomyEnabled: boolean;
    providerMinimalism: boolean | string;
    activeAgentFiles: string | null;
}

function readSetupInitAnswers(targetRoot: string, initAnswersPath: string): Record<string, unknown> {
    const resolvedInitAnswersPath = resolvePathInsideRoot(targetRoot, initAnswersPath, 'InitAnswersPath', { allowMissing: true });
    return readOptionalJsonFile(resolvedInitAnswersPath) || {};
}

export function getSetupAnswerDefaults(targetRoot: string, initAnswersPath: string, options: SetupOptions): SetupAnswers {
    return buildSetupAnswerDefaults(readSetupInitAnswers(targetRoot, initAnswersPath), options);
}

function buildSetupAnswerDefaults(existingAnswers: Record<string, unknown>, options: SetupOptions): SetupAnswers {
    const sourceOfTruth = tryNormalizeSourceOfTruth(
        options.sourceOfTruth ?? getInitAnswerValue(existingAnswers, 'SourceOfTruth'),
        DEFAULT_SOURCE_OF_TRUTH
    );
    return {
        assistantLanguage:
            parseOptionalText(options.assistantLanguage)
            || parseOptionalText(getInitAnswerValue(existingAnswers, 'AssistantLanguage'))
            || DEFAULT_ASSISTANT_LANGUAGE,
        assistantBrevity: tryNormalizeAssistantBrevity(
            options.assistantBrevity ?? getInitAnswerValue(existingAnswers, 'AssistantBrevity'),
            'concise'
        ),
        sourceOfTruth,
        enforceNoAutoCommit: tryParseBooleanText(
            options.enforceNoAutoCommit ?? getInitAnswerValue(existingAnswers, 'EnforceNoAutoCommit'),
            true
        ),
        claudeOrchestratorFullAccess: tryParseBooleanText(
            options.claudeOrchestratorFullAccess ?? getInitAnswerValue(existingAnswers, 'ClaudeOrchestratorFullAccess'),
            false
        ),
        tokenEconomyEnabled: tryParseBooleanText(
            options.tokenEconomyEnabled ?? getInitAnswerValue(existingAnswers, 'TokenEconomyEnabled'),
            true
        ),
        providerMinimalism: tryParseBooleanText(
            options.providerMinimalism ?? getInitAnswerValue(existingAnswers, 'ProviderMinimalism'),
            true
        ),
        activeAgentFiles: normalizeActiveAgentFiles(
            options.activeAgentFiles ?? getInitAnswerValue(existingAnswers, 'ActiveAgentFiles'), sourceOfTruth
        )
    };
}

export async function collectSetupAnswersInteractively(
    targetRoot: string,
    initAnswersPath: string,
    options: SetupOptions
): Promise<SetupAnswers> {
    const existingAnswers = readSetupInitAnswers(targetRoot, initAnswersPath);
    const defaults = buildSetupAnswerDefaults(existingAnswers, options);

    const assistantLanguage = await promptTextInput('Set communication language', defaults.assistantLanguage);
    const assistantBrevity = await promptSingleSelect({
        title: 'Set default response brevity',
        defaultLabel: defaults.assistantBrevity,
        defaultValue: defaults.assistantBrevity,
        options: [
            { label: 'concise', value: 'concise' },
            { label: 'detailed', value: 'detailed' }
        ]
    });
    const sourceOfTruth = defaults.sourceOfTruth;
    const enforceNoAutoCommit = await promptSingleSelect({
        title: 'Set no-auto-commit guard mode',
        defaultLabel: defaults.enforceNoAutoCommit ? 'Yes' : 'No',
        defaultValue: defaults.enforceNoAutoCommit ? 'true' : 'false',
        options: [
            { label: 'No', value: 'false' },
            { label: 'Yes', value: 'true' }
        ]
    });
    const activeAgentFiles = normalizeActiveAgentFiles(
        options.activeAgentFiles ?? getInitAnswerValue(existingAnswers, 'ActiveAgentFiles'), sourceOfTruth
    );
    let claudeOrchestratorFullAccess = defaults.claudeOrchestratorFullAccess;
    if (getActiveAgentEntrypointFiles(activeAgentFiles, sourceOfTruth).includes('CLAUDE.md')) {
        claudeOrchestratorFullAccess = await promptSingleSelect(
            claudeOrchestratorAccessPrompt(defaults.claudeOrchestratorFullAccess === true)
        );
    }
    return {
        assistantLanguage,
        assistantBrevity,
        sourceOfTruth,
        enforceNoAutoCommit,
        claudeOrchestratorFullAccess,
        tokenEconomyEnabled: defaults.tokenEconomyEnabled,
        providerMinimalism: defaults.providerMinimalism,
        activeAgentFiles
    };
}

export function normalizeSetupAnswers(answers: SetupAnswers) {
    return {
        assistantLanguage: answers.assistantLanguage,
        assistantBrevity: normalizeAssistantBrevity(answers.assistantBrevity),
        sourceOfTruth: normalizeSourceOfTruth(answers.sourceOfTruth),
        enforceNoAutoCommit: String(answers.enforceNoAutoCommit) === 'true',
        claudeOrchestratorFullAccess: String(answers.claudeOrchestratorFullAccess) === 'true',
        tokenEconomyEnabled: answers.tokenEconomyEnabled,
        providerMinimalism: String(answers.providerMinimalism) === 'true',
        activeAgentFiles: answers.activeAgentFiles || []
    };
}

/** The init answers artifact that setup writes; a dry run previews the same content without writing it. */
export function buildSetupInitAnswers(
    answers: ReturnType<typeof normalizeSetupAnswers>,
    collectedVia: 'CLI_INTERACTIVE' | 'CLI_NONINTERACTIVE'
) {
    const serialized = serializeInitAnswers({
        AssistantLanguage: answers.assistantLanguage,
        AssistantBrevity: answers.assistantBrevity,
        SourceOfTruth: answers.sourceOfTruth,
        EnforceNoAutoCommit: answers.enforceNoAutoCommit,
        ClaudeOrchestratorFullAccess: answers.claudeOrchestratorFullAccess,
        TokenEconomyEnabled: answers.tokenEconomyEnabled,
        ProviderMinimalism: answers.providerMinimalism,
        CollectedVia: collectedVia,
        ActiveAgentFiles: answers.activeAgentFiles
    });
    return persistedInitAnswers(serialized);
}

export function writeSetupInitAnswers(initAnswersPath: string, initAnswers: ReturnType<typeof buildSetupInitAnswers>): void {
    const initAnswersDir = path.dirname(initAnswersPath);
    if (!fs.existsSync(initAnswersDir)) {
        fs.mkdirSync(initAnswersDir, { recursive: true });
    }
    fs.writeFileSync(initAnswersPath, JSON.stringify(initAnswers, null, 2), 'utf8');
}
