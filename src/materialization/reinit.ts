import * as fs from 'node:fs';
import * as path from 'node:path';
import { ensureDirectory, pathExists, readTextFile } from '../core/filesystem';
import { readJsonFile, writeJsonFile } from '../core/json';
import { validateInitAnswers, serializeInitAnswers } from '../schemas/init-answers';
import {
    buildRefreshAgentInitState,
    doesAgentInitStateMatchAnswers,
    readAgentInitStateSafe,
    writeAgentInitState,
    type AgentInitState
} from '../runtime/agent-init-state';
import { getCanonicalEntrypointFile, convertActiveAgentEntrypointFilesToString } from './common';
import { GARDA_OWNED_RULE_FILES, MIXED_RULE_FILES, refreshMixedRule } from './rule-refresh';
import { newRuleRefreshId, writeRefreshedRule, writeRuleRefreshReport, type RuleRefreshEntry } from './rule-refresh-files';
import { applyAssistantDefaults } from './rule-materialization';
import { generateProjectMemorySummary } from './rule-materialization';
import { runInstall } from './install';
import { writeProtectedControlPlaneManifest } from '../gates/shared/helpers';
import { getExpectedBundleInvariantPaths, validateBundleInvariants } from '../validators/workspace-layout';
import { resolveBundleName } from '../core/constants';
import { cleanupStaleTaskEventLocks } from '../gate-runtime/task-events';
import { syncAssistantDefaults } from '../lifecycle/agent-init/assistant-defaults';
import { validateTargetRoot, withLifecycleOperationLock } from '../lifecycle/common';
import {
    seedProjectMemoryFromTemplate,
    validateSeededProjectMemory,
    writeProjectMemoryBootstrapReport
} from './project-memory/project-memory-builder';

interface ReinitOptions {
    targetRoot: string;
    bundleRoot: string;
    initAnswersPath?: string;
    overrides?: Record<string, unknown>;
    skipVerify?: boolean;
    skipManifestValidation?: boolean;
}

export interface ReinitChange {
    key: string;
    action: string;
    value: string;
    source: string;
    note: string;
}

interface InitAnswerInference {
    source: 'version.json' | 'token-economy.json';
    property: string;
}

interface InitAnswerSchemaEntry {
    key: string;
    defaultValue: string;
    inferFrom: InitAnswerInference[] | null;
}

interface RecollectInitAnswersOptions {
    existingAnswers?: Record<string, unknown> | null;
    liveVersion?: Record<string, unknown> | null;
    tokenEconomyConfig?: Record<string, unknown> | null;
    overrides?: Record<string, unknown>;
    changes?: ReinitChange[];
}

type RecollectedInitAnswers = Record<string, string> & { CollectedVia: string };

function asObjectRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function readOptionalJsonObject(filePath: string): Record<string, unknown> | null {
    if (!pathExists(filePath)) return null;
    try {
        return asObjectRecord(readJsonFile(filePath));
    } catch {
        return null;
    }
}

function refreshManagedRules(
    targetRoot: string, bundleRoot: string, sourceRoot: string, language: string, brevity: string
): { ruleRefresh: RuleRefreshEntry[]; coreRuleUpdated: boolean } {
    const refreshId = newRuleRefreshId();
    const ruleRefresh: RuleRefreshEntry[] = [];
    let coreRuleUpdated = false;
    for (const ruleFile of [...GARDA_OWNED_RULE_FILES, ...MIXED_RULE_FILES]) {
        const templatePath = path.join(sourceRoot, 'docs/agent-rules', ruleFile);
        const livePath = path.join(bundleRoot, 'live/docs/agent-rules', ruleFile);
        const template = fs.readFileSync(templatePath, 'utf8');
        const existing = pathExists(livePath) ? fs.readFileSync(livePath, 'utf8') : null;
        const refreshed = existing !== null && MIXED_RULE_FILES.includes(ruleFile)
            ? refreshMixedRule(fs.readFileSync(livePath), template, ruleFile) : { content: template, warning: null };
        const content = applyAssistantDefaults(refreshed.content, ruleFile, language, brevity);
        const entry = writeRefreshedRule({ targetRoot, bundleRoot, livePath, ruleFile,
            content, refreshId, dryRun: false, warning: refreshed.warning });
        if ('notice' in refreshed && typeof refreshed.notice === 'string') entry.warning = refreshed.notice;
        ruleRefresh.push(entry);
        if (ruleFile === '00-core.md') coreRuleUpdated = existing !== content;
    }
    writeRuleRefreshReport(targetRoot, bundleRoot, refreshId, ruleRefresh);
    return { ruleRefresh, coreRuleUpdated };
}

function refreshProjectMemory(bundleRoot: string, sourceRoot: string) {
    const liveRoot = path.join(bundleRoot, 'live');
    const timestampIso = new Date().toISOString();
    const seed = seedProjectMemoryFromTemplate({
        templateRoot: sourceRoot,
        liveRoot
    });
    const summaryPath = path.join(liveRoot, 'docs', 'agent-rules', '15-project-memory.md');
    ensureDirectory(path.dirname(summaryPath));
    fs.writeFileSync(
        summaryPath,
        generateProjectMemorySummary(seed.projectMemoryDir, timestampIso),
        'utf8'
    );
    const validation = validateSeededProjectMemory(seed, { mode: 'check' });
    const bootstrapReport = writeProjectMemoryBootstrapReport({
        bundleRoot,
        timestampIso,
        seedResult: seed,
        validation,
        summaryPath
    });
    return { seed, validation, bootstrapReport };
}

function describeProjectMemoryChanges(
    seed: Pick<ReturnType<typeof seedProjectMemoryFromTemplate>, 'copiedFiles' | 'templateUpdateNotices'>
): ReinitChange[] {
    return [
        ...seed.copiedFiles.map((fileName) => ({
            key: `ProjectMemory.${fileName}`,
            action: 'seeded_missing',
            value: fileName,
            source: 'template_project_memory',
            note: 'Missing project-memory seed file added without overwriting existing files.'
        })),
        ...seed.templateUpdateNotices.map((notice) => ({
            key: `ProjectMemory.${notice.fileName}`,
            action: 'preserved_user_owned',
            value: notice.livePath,
            source: 'template_project_memory',
            note: notice.action
        }))
    ];
}

function readDeployedBundleVersion(bundleRoot: string): string {
    const bundleVersionPath = path.join(bundleRoot, 'VERSION');
    if (!pathExists(bundleVersionPath)) {
        throw new Error(`Bundle version file not found: ${bundleVersionPath}`);
    }
    return readTextFile(bundleVersionPath).trim();
}

/** Recollects the init answers, checks them and saves them before anything else is refreshed. */
function refreshInitAnswers(
    targetRoot: string, bundleRoot: string, resolvedInitPath: string, overrides: Record<string, unknown>
) {
    const changes: ReinitChange[] = [];
    const initAnswers = recollectInitAnswers({
        existingAnswers: readOptionalJsonObject(resolvedInitPath),
        liveVersion: readOptionalJsonObject(path.join(bundleRoot, 'live', 'version.json')),
        tokenEconomyConfig: readOptionalJsonObject(path.join(bundleRoot, 'live', 'config', 'token-economy.json')),
        overrides,
        changes
    });
    const answers = validateInitAnswers(initAnswers);
    const activeAgentFiles = answers.ActiveAgentFiles || [];
    const serializedAnswers = serializeInitAnswers({
        ...initAnswers,
        ActiveAgentFiles: activeAgentFiles
    });

    if (answers.EnforceNoAutoCommit) {
        const gitDir = path.join(targetRoot, '.git');
        if (!pathExists(gitDir)) {
            throw new Error(
                `EnforceNoAutoCommit=true but .git directory is missing at '${gitDir}'. Initialize git or rerun reinit with EnforceNoAutoCommit=false.`
            );
        }
    }

    ensureDirectory(path.dirname(resolvedInitPath));
    writeJsonFile(resolvedInitPath, serializedAnswers);
    return { answers: { ...answers, ActiveAgentFiles: activeAgentFiles }, changes };
}

function refreshAgentInitState(
    normalizedTarget: string,
    previousState: AgentInitState | null,
    answers: { AssistantLanguage: string; SourceOfTruth: string; ActiveAgentFiles: string[] },
    orchestratorVersion: string
): void {
    const preserveExistingCheckpoints = doesAgentInitStateMatchAnswers(previousState, answers);
    const state = buildRefreshAgentInitState({
        previousState,
        preserveExistingCheckpoints,
        assistantLanguage: answers.AssistantLanguage,
        sourceOfTruth: answers.SourceOfTruth,
        orchestratorVersion,
        activeAgentFiles: answers.ActiveAgentFiles
    });
    if (preserveExistingCheckpoints && previousState) {
        state.AssistantLanguageConfirmed = previousState.AssistantLanguageConfirmed;
    }
    writeAgentInitState(normalizedTarget, state);
}

function reinitWhileLocked(
    options: ReinitOptions, sourceRoot: string, normalizedTarget: string, expectedInvariantPaths: string[]
) {
    const {
        targetRoot,
        bundleRoot,
        initAnswersPath = resolveBundleName() + '/runtime/init-answers.json',
        overrides = {},
        skipVerify = false,
        skipManifestValidation = false
    } = options;
    const resolvedInitPath = path.isAbsolute(initAnswersPath)
        ? initAnswersPath
        : path.resolve(targetRoot, initAnswersPath);

    const bundleVersion = readDeployedBundleVersion(bundleRoot);
    const previousAgentInitState = readAgentInitStateSafe(normalizedTarget).state;

    const { answers, changes } = refreshInitAnswers(targetRoot, bundleRoot, resolvedInitPath, overrides);
    const { ruleRefresh, coreRuleUpdated } = refreshManagedRules(
        normalizedTarget, bundleRoot, sourceRoot, answers.AssistantLanguage, answers.AssistantBrevity);
    syncAssistantDefaults(bundleRoot, answers.AssistantLanguage, answers.AssistantBrevity);
    const tokenEconomyUpdated = updateTokenEconomyConfig(bundleRoot, sourceRoot, answers.TokenEconomyEnabled);

    runInstall({
        targetRoot,
        bundleRoot,
        preserveExisting: true,
        alignExisting: true,
        runInit: false,
        answerDependentOnly: true,
        skipBackups: true,
        assistantLanguage: answers.AssistantLanguage,
        assistantBrevity: answers.AssistantBrevity,
        sourceOfTruth: answers.SourceOfTruth,
        initAnswersPath: resolvedInitPath
    });

    const projectMemory = refreshProjectMemory(bundleRoot, sourceRoot);
    refreshAgentInitState(normalizedTarget, previousAgentInitState, answers, bundleVersion);

    // Best-effort stale task-event lock cleanup so reinit recovers provider state without reinstall.
    try {
        cleanupStaleTaskEventLocks(path.join(normalizedTarget, resolveBundleName()), { dryRun: false });
    } catch {
        // Ignore lock cleanup failures here; reinit still updates the workspace state and bundle surface.
    }

    const invariantResult = validateBundleInvariants(path.join(normalizedTarget, resolveBundleName()), expectedInvariantPaths);
    if (!invariantResult.isValid) {
        throw new Error(`Bundle invariant violation after reinit: ${invariantResult.violations.join('; ')}`);
    }
    writeProtectedControlPlaneManifest(normalizedTarget);

    return {
        targetRoot: normalizedTarget,
        initAnswersPath: resolvedInitPath,
        interactivePrompting: false,
        changes: [...changes, ...describeProjectMemoryChanges(projectMemory.seed)],
        assistantLanguage: answers.AssistantLanguage,
        assistantBrevity: answers.AssistantBrevity,
        sourceOfTruth: answers.SourceOfTruth,
        canonicalEntrypoint: getCanonicalEntrypointFile(answers.SourceOfTruth),
        activeAgentFiles: convertActiveAgentEntrypointFilesToString(answers.ActiveAgentFiles) || 'n/a',
        enforceNoAutoCommit: answers.EnforceNoAutoCommit,
        claudeOrchestratorFullAccess: answers.ClaudeOrchestratorFullAccess,
        tokenEconomyEnabled: answers.TokenEconomyEnabled,
        providerMinimalism: answers.ProviderMinimalism,
        coreRuleUpdated,
        ruleRefresh,
        tokenEconomyConfigUpdated: tokenEconomyUpdated.updated,
        tokenEconomyConfigPath: tokenEconomyUpdated.path,
        projectMemoryBootstrapReportPath: projectMemory.bootstrapReport.path,
        projectMemoryBootstrapReport: projectMemory.bootstrapReport.report,
        projectMemoryValidation: projectMemory.validation,
        verifyStatus: skipVerify ? 'SKIPPED' : 'NOT_RUN',
        manifestValidationStatus: skipManifestValidation ? 'SKIPPED' : 'NOT_RUN'
    };
}

export function runReinit(options: ReinitOptions) {
    const { targetRoot, bundleRoot } = options;
    const sourceRoot = path.join(bundleRoot, 'template');
    const expectedInvariantPaths = getExpectedBundleInvariantPaths(bundleRoot);
    if (!pathExists(sourceRoot)) {
        throw new Error(`Template directory not found: ${sourceRoot}`);
    }
    const normalizedTarget = validateTargetRoot(targetRoot, bundleRoot);

    return withLifecycleOperationLock(normalizedTarget, 'reinit', () => (
        reinitWhileLocked(options, sourceRoot, normalizedTarget, expectedInvariantPaths)
    ));
}

/** The first non-empty value that the live files hold for an answer. */
function inferInitAnswer(
    inferFrom: InitAnswerInference[],
    sources: Record<InitAnswerInference['source'], Record<string, unknown> | null | undefined>
): { value: string; inference: InitAnswerInference } | null {
    for (const inference of inferFrom) {
        const value = getOptionalValue(sources[inference.source], inference.property);
        if (value) return { value, inference };
    }
    return null;
}

export function recollectInitAnswers(opts: RecollectInitAnswersOptions): RecollectedInitAnswers {
    const { existingAnswers, liveVersion, tokenEconomyConfig, overrides = {}, changes = [] } = opts;

    const schema = getInitAnswerSchema();
    const result: Record<string, string> = {};

    for (const def of schema) {
        const key = def.key;

        if (overrides[key] !== undefined && overrides[key] !== null && String(overrides[key]).trim()) {
            result[key] = String(overrides[key]).trim();
            changes.push({ key, action: 'overridden', value: result[key], source: 'cli_parameter', note: '' });
            continue;
        }

        const existingVal = getOptionalValue(existingAnswers, key);
        if (existingVal) {
            result[key] = existingVal;
            changes.push({ key, action: 'preserved', value: result[key], source: 'existing_answers', note: '' });
            continue;
        }

        const inferred = def.inferFrom && inferInitAnswer(def.inferFrom, {
            'version.json': liveVersion,
            'token-economy.json': tokenEconomyConfig
        });
        if (inferred) {
            result[key] = inferred.value;
            changes.push({ key, action: 'inferred', value: result[key], source: inferred.inference.source, note: `from ${inferred.inference.property}` });
            continue;
        }

        result[key] = def.defaultValue;
        changes.push({ key, action: 'recommended_default', value: result[key], source: 'schema_default', note: '' });
    }

    if (!result.CollectedVia) {
        result.CollectedVia = 'CLI_NONINTERACTIVE';
    }

    return result as RecollectedInitAnswers;
}

function getInitAnswerSchema(): InitAnswerSchemaEntry[] {
    return [
        {
            key: 'AssistantLanguage',
            defaultValue: 'English',
            inferFrom: [{ source: 'version.json', property: 'AssistantLanguage' }]
        },
        {
            key: 'AssistantBrevity',
            defaultValue: 'concise',
            inferFrom: [{ source: 'version.json', property: 'AssistantBrevity' }]
        },
        {
            key: 'SourceOfTruth',
            defaultValue: 'Claude',
            inferFrom: [{ source: 'version.json', property: 'SourceOfTruth' }]
        },
        {
            key: 'EnforceNoAutoCommit',
            defaultValue: 'true',
            inferFrom: [{ source: 'version.json', property: 'EnforceNoAutoCommit' }]
        },
        {
            key: 'ClaudeOrchestratorFullAccess',
            defaultValue: 'false',
            inferFrom: [{ source: 'version.json', property: 'ClaudeOrchestratorFullAccess' }]
        },
        {
            key: 'TokenEconomyEnabled',
            defaultValue: 'true',
            inferFrom: [
                { source: 'version.json', property: 'TokenEconomyEnabled' },
                { source: 'token-economy.json', property: 'enabled' }
            ]
        },
        {
            key: 'ProviderMinimalism',
            defaultValue: 'true',
            inferFrom: [{ source: 'version.json', property: 'ProviderMinimalism' }]
        },
        {
            key: 'ActiveAgentFiles',
            defaultValue: '',
            inferFrom: [{ source: 'version.json', property: 'ActiveAgentFiles' }]
        },
        {
            key: 'CollectedVia',
            defaultValue: 'CLI_NONINTERACTIVE',
            inferFrom: null
        }
    ];
}

export function getOptionalValue(obj: Record<string, unknown> | null | undefined, key: string): string | null {
    if (!obj || typeof obj !== 'object') return null;
    // Case-insensitive lookup
    const normalizedKey = key.toLowerCase().replace(/[_-]/g, '');
    for (const prop of Object.keys(obj)) {
        if (prop.toLowerCase().replace(/[_-]/g, '') === normalizedKey) {
            const val = obj[prop];
            if (val === null || val === undefined) return null;
            const str = String(val).trim();
            return str || null;
        }
    }
    return null;
}

export function updateTokenEconomyConfig(
    bundleRoot: string,
    sourceRoot: string,
    enabled: boolean
): { updated: boolean; path: string } {
    const templatePath = path.join(sourceRoot, 'config/token-economy.json');
    const destPath = path.join(bundleRoot, 'live/config/token-economy.json');

    if (!pathExists(templatePath)) {
        throw new Error(`Token economy template config not found: ${templatePath}`);
    }

    const templateConfig = asObjectRecord(readJsonFile(templatePath));
    if (!templateConfig) {
        throw new Error(`Token economy template config must be a JSON object: ${templatePath}`);
    }
    const existingConfig = readOptionalJsonObject(destPath);

    // Merge (simple for token economy)
    const merged: Record<string, unknown> = existingConfig
        ? JSON.parse(JSON.stringify(existingConfig)) as Record<string, unknown>
        : JSON.parse(JSON.stringify(templateConfig)) as Record<string, unknown>;
    merged.enabled = enabled;

    const json = JSON.stringify(merged, null, 2);
    let existingJson = null;
    if (pathExists(destPath)) {
        existingJson = readTextFile(destPath);
    }

    const updated = existingJson !== json;
    if (updated) {
        ensureDirectory(path.dirname(destPath));
        fs.writeFileSync(destPath, json, 'utf8');
    }

    return { updated, path: destPath };
}
