import {
    loadImportedUiLanguagePacks,
    type ImportedUiLanguagePack,
    type LocalUiLocalizedText,
    type UiLanguagePackDescriptor
} from './ui-language-pack-loader';
import { ENGLISH_LOCAL_UI_TEXT, type LocalUiTextKey } from './ui-english-text';
import type { LocalUiTranslationPacks } from './ui-i18n-loader-factory';
import { buildBackupsTabTextCatalog } from './backups-tab-text/catalog';
import { loadBackupsTabTextTranslations } from './backups-tab-text/load-translations';
import { buildCleanupSettingTextCatalog } from './cleanup-setting-text/catalog';
import { loadCleanupSettingTextTranslations } from './cleanup-setting-text/load-translations';
import { buildInitSettingTextCatalog } from './init-setting-text/catalog';
import { loadInitSettingTextTranslations } from './init-setting-text/load-translations';
import { buildProjectMemoryStatusTextCatalog } from './project-memory-status-text/catalog';
import { loadProjectMemoryStatusTextTranslations } from './project-memory-status-text/load-translations';
import { buildWorkflowSettingTextCatalog } from './workflow-setting-text/catalog';
import { loadWorkflowSettingTextTranslations } from './workflow-setting-text/load-translations';

export type { LocalUiLocalizedText, LocalUiTextKey };

export const DEFAULT_LOCAL_UI_LANGUAGE = 'en';

const CORE_LOCAL_UI_LANGUAGES = Object.freeze([
    { id: 'en', label: 'English', nativeLabel: 'English' }
] as const satisfies readonly UiLanguagePackDescriptor[]);

export type LocalUiLanguage = typeof CORE_LOCAL_UI_LANGUAGES[number]['id'] | string;

export interface LocalUiTextValidationIssue {
    languageId: string;
    key: string;
    reason: string;
}

const LOCAL_UI_TEXT_ENGLISH_MATCH_EXEMPT_KEYS = new Set<LocalUiTextKey>([
    'appTitle',
    'idColumn'
]);

function shouldAllowEnglishMatchForLocalUiText(key: LocalUiTextKey): boolean {
    return LOCAL_UI_TEXT_ENGLISH_MATCH_EXEMPT_KEYS.has(key);
}

const IMPORTED_UI_LANGUAGE_PACKS: readonly ImportedUiLanguagePack[] = loadImportedUiLanguagePacks(
    Object.keys(ENGLISH_LOCAL_UI_TEXT)
);

export const LOCAL_UI_LANGUAGES: readonly UiLanguagePackDescriptor[] = Object.freeze([
    ...CORE_LOCAL_UI_LANGUAGES,
    ...IMPORTED_UI_LANGUAGE_PACKS.map((pack) => pack.language)
]);

function buildImportedLanguageMap<T>(
    core: Readonly<Record<string, T>>,
    selector: (pack: ImportedUiLanguagePack) => T
): Readonly<Record<string, T>> {
    const merged: Record<string, T> = { ...core };
    for (const pack of IMPORTED_UI_LANGUAGE_PACKS) {
        merged[pack.language.id] = selector(pack);
    }
    return Object.freeze(merged);
}

const EMPTY_LOCALIZED_TEXT_MAP = Object.freeze({});

/** English catalog and translated packs of one text group; texts carried by an imported language pack win over both. */
function buildLocalizedTextMap(
    catalog: Readonly<Record<string, LocalUiLocalizedText>>,
    translations: LocalUiTranslationPacks,
    selectImported: (pack: ImportedUiLanguagePack) => Readonly<Record<string, LocalUiLocalizedText>> = () => EMPTY_LOCALIZED_TEXT_MAP
): LocalUiTranslationPacks {
    const merged: Record<string, Readonly<Record<string, LocalUiLocalizedText>>> = { en: catalog, ...translations };
    for (const pack of IMPORTED_UI_LANGUAGE_PACKS) {
        const imported = selectImported(pack);
        if (Object.keys(imported).length === 0) {
            continue;
        }
        merged[pack.language.id] = {
            ...(merged[pack.language.id] || {}),
            ...imported
        };
    }
    return Object.freeze(
        Object.fromEntries(
            Object.entries(merged).map(([languageId, entries]) => [languageId, Object.freeze(entries)])
        )
    );
}

export const LOCAL_UI_SETTING_TEXT = buildLocalizedTextMap(
    buildWorkflowSettingTextCatalog(),
    loadWorkflowSettingTextTranslations(),
    (pack) => pack.LOCAL_UI_SETTING_TEXT
);

export const LOCAL_UI_INIT_SETTING_TEXT = buildLocalizedTextMap(
    buildInitSettingTextCatalog(),
    loadInitSettingTextTranslations(),
    (pack) => pack.LOCAL_UI_INIT_SETTING_TEXT
);

export const LOCAL_UI_PROJECT_MEMORY_STATUS_TEXT = buildLocalizedTextMap(
    buildProjectMemoryStatusTextCatalog(),
    loadProjectMemoryStatusTextTranslations()
);

export const LOCAL_UI_CLEANUP_SETTING_TEXT = buildLocalizedTextMap(
    buildCleanupSettingTextCatalog(),
    loadCleanupSettingTextTranslations()
);

export const LOCAL_UI_BACKUPS_TAB_TEXT = buildLocalizedTextMap(
    buildBackupsTabTextCatalog(),
    loadBackupsTabTextTranslations()
);

const CORE_LOCAL_UI_PROJECT_MEMORY_TEXT: Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>> = Object.freeze({
    en: {
        'garda-agent-orchestrator/live/docs/project-memory/README.md': { label: 'README.md', description: 'Memory index, ownership rules, and reading order.' },
        'garda-agent-orchestrator/live/docs/project-memory/compact.md': { label: 'compact.md', description: 'Short project map and routing hints for task start.' },
        'garda-agent-orchestrator/live/docs/project-memory/context.md': { label: 'context.md', description: 'Domain, project goals, and overall scope.' },
        'garda-agent-orchestrator/live/docs/project-memory/stack.md': { label: 'stack.md', description: 'Languages, frameworks, infrastructure, dependencies, and fallbacks for custom stacks.' },
        'garda-agent-orchestrator/live/docs/project-memory/architecture.md': { label: 'architecture.md', description: 'Architecture, component boundaries, and integration points.' },
        'garda-agent-orchestrator/live/docs/project-memory/module-map.md': { label: 'module-map.md', description: 'Repository areas, path ownership, and where to look for typical changes.' },
        'garda-agent-orchestrator/live/docs/project-memory/commands.md': { label: 'commands.md', description: 'Build, test, dev, release, and verification commands.' },
        'garda-agent-orchestrator/live/docs/project-memory/conventions.md': { label: 'conventions.md', description: 'Coding standards, naming rules, and workflow conventions outside agent-rules.' },
        'garda-agent-orchestrator/live/docs/project-memory/decisions.md': { label: 'decisions.md', description: 'Architectural and process decisions with rationale.' },
        'garda-agent-orchestrator/live/docs/project-memory/risks.md': { label: 'risks.md', description: 'Known risks, fragile paths, security notes, and compatibility constraints.' }
    }
});

export const LOCAL_UI_PROJECT_MEMORY_TEXT: Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>> = buildImportedLanguageMap(
    CORE_LOCAL_UI_PROJECT_MEMORY_TEXT,
    (pack) => pack.LOCAL_UI_PROJECT_MEMORY_TEXT
);

const CORE_LOCAL_UI_ACTION_TEXT: Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>> = Object.freeze({
    en: {
        status: {
            label: 'Status',
            description: 'Run the read-only Garda status command for this workspace.'
        },
        doctor: {
            label: 'Doctor',
            description: 'Run read-only Garda diagnostics for init answers, manifests, generated files, locks, and package state.'
        },
        'status-why-blocked': {
            label: 'Why blocked',
            description: 'Explain why visible tasks are blocked without changing files.'
        },
        'repair-inspect': {
            label: 'Inspect runtime state',
            description: 'Inspect canonical and derived runtime state without rebuilding or deleting files.'
        },
        'repair-rebuild-indexes': {
            label: 'Rebuild indexes',
            description: 'Rebuild derived task timeline and review indexes from canonical runtime evidence.'
        },
        'repair-protected-manifest': {
            label: 'Update manifest',
            description: 'Refresh the trusted protected control-plane manifest from the current workspace snapshot.'
        },
        'repair-locks-cleanup-stale': {
            label: 'Clean up stale locks',
            description: 'Remove only task-event and review-artifact locks that Garda classifies as stale.'
        },
        'backup-create-manual': {
            label: 'Create manual backup',
            description: 'Create a manual rollback backup snapshot.'
        }
    }
});

export const LOCAL_UI_ACTION_TEXT: Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>> = buildImportedLanguageMap(
    CORE_LOCAL_UI_ACTION_TEXT,
    (pack) => pack.LOCAL_UI_ACTION_TEXT
);

const CORE_LOCAL_UI_ACTION_CATEGORY_TEXT = Object.freeze({
    en: {
        Inspection: 'Inspection',
        Repair: 'Repair'
    }
} satisfies Readonly<Record<string, Readonly<Record<string, string>>>>);

export const LOCAL_UI_ACTION_CATEGORY_TEXT: Readonly<Record<string, Readonly<Record<string, string>>>> = buildImportedLanguageMap(
    CORE_LOCAL_UI_ACTION_CATEGORY_TEXT,
    (pack) => pack.LOCAL_UI_ACTION_CATEGORY_TEXT
);

const CORE_LOCAL_UI_INSTRUCTION_TEXT = Object.freeze({
    en: EMPTY_LOCALIZED_TEXT_MAP
} satisfies Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>>);

export const LOCAL_UI_INSTRUCTION_TEXT: Readonly<Record<string, Readonly<Record<string, LocalUiLocalizedText>>>> = buildImportedLanguageMap(
    CORE_LOCAL_UI_INSTRUCTION_TEXT,
    (pack) => pack.LOCAL_UI_INSTRUCTION_TEXT
);

export const LOCAL_UI_TEXT: Readonly<Record<string, Readonly<Record<LocalUiTextKey, string>>>> = buildImportedLanguageMap(
    {
        en: ENGLISH_LOCAL_UI_TEXT
    },
    (pack) => pack.LOCAL_UI_TEXT as Readonly<Record<LocalUiTextKey, string>>
);

export const ENGLISH_LOCAL_UI_TASK_CLOSURE_POLICY_TEXT = Object.freeze({
    title: 'F-task closure policy',
    help: 'These task-level values are persisted in TASK.md. An active task cycle keeps its frozen effective values until the next task-mode entry.',
    skipLowFindings: 'Skip accepted low findings',
    forbidChildTasks: 'Forbid generated child tasks',
    inapplicable: 'Available only for review-generated follow-up tasks with valid provenance.',
    completed: 'Completed tasks cannot be changed retroactively.',
    invalid: 'Policy metadata is invalid and fails closed.',
    pendingNextCycle: 'Stored values differ from the frozen current-cycle policy and apply on the next task-mode entry.',
    previewRequired: 'Preview the selected values before applying them.',
    storedValues: 'Stored values',
    effectiveValues: 'Effective values'
} as const);

export type LocalUiTaskClosurePolicyTextKey = keyof typeof ENGLISH_LOCAL_UI_TASK_CLOSURE_POLICY_TEXT;

export const LOCAL_UI_TASK_CLOSURE_POLICY_TEXT: Readonly<
    Record<string, Readonly<Record<LocalUiTaskClosurePolicyTextKey, string>>>
> = buildImportedLanguageMap(
    { en: ENGLISH_LOCAL_UI_TASK_CLOSURE_POLICY_TEXT },
    (pack) => Object.freeze({
        ...ENGLISH_LOCAL_UI_TASK_CLOSURE_POLICY_TEXT,
        ...pack.LOCAL_UI_TASK_CLOSURE_POLICY_TEXT
    })
);

export function formatLocalUiLanguageCliChoices(): string {
    return LOCAL_UI_LANGUAGES.map((language) => language.id).join('|');
}

const ENGLISH_LOCAL_UI_TASK_PROGRESS_TEXT = Object.freeze({
    title: 'Task progress',
    help: 'Recorded progress and the next required action. Remaining checks can still fail.',
    completedStages: 'Completed stages',
    currentStage: 'Current stage',
    remainingStages: 'Remaining stages',
    noCompletedStages: 'No confirmed completed stages.',
    noCurrentStage: 'No current stage reported.',
    noRemainingStages: 'No remaining stages reported.',
    nextAction: 'Next action',
    noNextAction: 'No next action reported.',
    command: 'Next command',
    copy: 'Copy command',
    copied: 'Command copied.',
    selectToCopy: 'Command selected. Copy it using your browser or keyboard.',
    finalReport: 'Final report',
    loadReport: 'Load existing report',
    rawReport: 'Original report file',
    storedReportHelp: 'The stored report keeps its original wording and language. The summary below uses recorded task data.',
    currentSummary: 'Current summary',
    recordedSummary: 'Recorded task summary',
    summaryTruncated: 'The summary is bounded; inspect the existing task and evidence details for the remaining entries.',
    legacy: 'Report without current completion evidence (legacy)',
    invalidReport: 'The report response does not match this task or its bounded read contract.',
    active: 'In progress',
    waiting: 'Waiting for the operator',
    blocked: 'Blocked',
    stale: 'Stale evidence',
    unknown: 'Unknown progress',
    incomplete: 'Incomplete evidence',
    completed: 'Completed',
    unavailable: 'Unavailable',
    available: 'Available',
    missing: 'Missing',
    pending: 'Pending',
    failed: 'Failed'
} as const);

export const LOCAL_UI_TASK_PROGRESS_TEXT = buildImportedLanguageMap(
    { en: ENGLISH_LOCAL_UI_TASK_PROGRESS_TEXT as Readonly<Record<string, string>> },
    (pack) => Object.freeze({ ...ENGLISH_LOCAL_UI_TASK_PROGRESS_TEXT, ...pack.LOCAL_UI_TASK_PROGRESS_TEXT })
);

export function isLocalUiLanguage(value: unknown): value is LocalUiLanguage {
    return typeof value === 'string'
        && LOCAL_UI_LANGUAGES.some((language) => language.id === value);
}

export function findLocalUiLanguage(value: unknown): LocalUiLanguage | null {
    if (typeof value !== 'string') {
        return null;
    }
    const normalized = value.trim();
    const match = LOCAL_UI_LANGUAGES.find((language) => language.id.toLowerCase() === normalized.toLowerCase());
    return match?.id ?? null;
}

export function normalizeLocalUiLanguage(value: unknown): LocalUiLanguage {
    return isLocalUiLanguage(value)
        ? value
        : DEFAULT_LOCAL_UI_LANGUAGE;
}

export function getLocalUiText(language: unknown): Readonly<Record<LocalUiTextKey, string>> {
    return LOCAL_UI_TEXT[normalizeLocalUiLanguage(language)] || LOCAL_UI_TEXT[DEFAULT_LOCAL_UI_LANGUAGE];
}

export function validateLocalUiTextLanguagePack(
    languageId: string,
    pack: Readonly<Record<string, string>>,
    englishPack: Readonly<Record<LocalUiTextKey, string>> = LOCAL_UI_TEXT.en
): LocalUiTextValidationIssue[] {
    const issues: LocalUiTextValidationIssue[] = [];
    const englishKeys = Object.keys(englishPack).sort() as LocalUiTextKey[];
    const keys = Object.keys(pack).sort();
    for (const key of englishKeys) {
        if (!keys.includes(key)) {
            issues.push({ languageId, key, reason: 'missing local UI text key' });
            continue;
        }
        const actual = pack[key];
        if (!actual?.trim()) {
            issues.push({ languageId, key, reason: 'empty local UI text value' });
            continue;
        }
        if (
            languageId !== DEFAULT_LOCAL_UI_LANGUAGE
            && actual === englishPack[key]
            && !shouldAllowEnglishMatchForLocalUiText(key)
        ) {
            issues.push({ languageId, key, reason: 'local UI text still matches English source' });
        }
    }
    for (const extraKey of keys) {
        if (!englishKeys.includes(extraKey as LocalUiTextKey)) {
            issues.push({ languageId, key: extraKey, reason: 'unexpected extra local UI text key' });
        }
    }
    return issues;
}

export function assertLocalUiLanguagePacksComplete(): void {
    for (const language of LOCAL_UI_LANGUAGES) {
        const issues = validateLocalUiTextLanguagePack(language.id, LOCAL_UI_TEXT[language.id]);
        if (issues.length > 0) {
            const summary = issues
                .slice(0, 12)
                .map((issue) => `${issue.key}: ${issue.reason}`)
                .join('; ');
            throw new Error(`Local UI language pack '${language.id}' is incomplete (${issues.length} issue(s)). ${summary}`);
        }
    }
}

assertLocalUiLanguagePacksComplete();
