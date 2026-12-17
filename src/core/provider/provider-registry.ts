import * as path from 'node:path';
import { normalizeExecutionProviderId } from './execution-provider';
export { EXECUTION_PROVIDER_NAME_MAX_LENGTH, normalizeExecutionProviderId } from './execution-provider';

/**
 * Canonical provider registry — the single source of truth for all provider
 * identities, entrypoints, aliases, bridge paths, and legacy installation metadata.
 *
 * Every runtime helper that needs provider metadata MUST derive it from this
 * module instead of maintaining separate hardcoded lists.
 */

export type ProviderBridgeProfileVariant = 'standard' | 'compact_router';
export type ProviderBridgeSelfReferenceRequirement = 'none' | 'bridge_path';

export interface ProviderEnvironmentDetection {
    /** Session markers: variables the provider sets in the shells its agent runs. Only these identify the runtime. */
    readonly markers: readonly string[];
    /**
     * Host markers: config-path or IDE variables that can be set globally or in any terminal (for example
     * `CODEX_HOME`). They never identify the runtime provider; they still mark a possible agent shell.
     */
    readonly hostMarkers?: readonly string[];
}

export interface ProviderEntry {
    /** Canonical provider id used across SOURCE_OF_TRUTH_VALUES, routing, and gate artifacts. */
    readonly id: string;
    /** Human-readable display label (may differ from id, e.g. 'GitHub Copilot' vs 'GitHubCopilot'). */
    readonly displayLabel: string;
    /** Optional provider label used in generated reviewer-launch instructions. */
    readonly reviewerLaunchLabel?: string;
    /** Native instruction file read by the provider. */
    readonly entrypointFile: string;
    /** Canonical rule file when the native entrypoint imports it. */
    readonly canonicalEntrypointFile?: string;
    readonly entrypointIgnoreDirectory?: string;
    /** Legacy model names can also declare a separate client. */
    readonly requiresHostClient?: boolean;
    /** Provider orchestrator bridge definition (null when the provider has no dedicated bridge). */
    readonly bridge: ProviderBridgeDefinition | null;
    readonly reviewSkillBridgeHost?: boolean;
    /** Optional environment-marker based runtime detection metadata. */
    readonly environmentDetection?: ProviderEnvironmentDetection;
    /** Known alias tokens for normalizeAgentEntrypointToken. */
    readonly aliases: readonly string[];
}

export interface ProviderBridgeDefinition {
    readonly orchestratorRelativePath: string;
    readonly managedDirectoryRelativePath: string;
    readonly gitignoreEntries: readonly string[];
    readonly entrypointCoveredByDirectoryIgnore: boolean;
    readonly profileVariant: ProviderBridgeProfileVariant;
    readonly selfReferenceRequirement: ProviderBridgeSelfReferenceRequirement;
}

function deepFreeze<T>(obj: T): T {
    Object.freeze(obj);
    for (const value of Object.values(obj as object)) {
        if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
            deepFreeze(value);
        }
    }
    return obj;
}

function normalizeRegistryPath(value: string): string {
    return String(value || '').trim().replace(/\\/g, '/');
}

function normalizeProviderLookupToken(value: unknown): string {
    return String(value || '')
        .trim()
        .replace(/^or\s+/i, '')
        .replace(/\\/g, '/')
        .toLowerCase()
        .replace(/[\s_-]+/g, '');
}

function validateProviderEntries(entries: readonly ProviderEntry[]): void {
    const reviewSkillBridgeHosts = entries.filter((entry) => entry.reviewSkillBridgeHost);
    if (reviewSkillBridgeHosts.length !== 1) {
        throw new Error(
            `Provider registry must define exactly one review-skill bridge host; found ${reviewSkillBridgeHosts.length}.`
        );
    }

    const aliasOwners = new Map<string, string>();
    const environmentMarkerOwners = new Map<string, string>();

    for (const entry of entries) {
        const aliasCandidates = [entry.id, entry.displayLabel, ...entry.aliases];
        for (const alias of aliasCandidates) {
            const normalizedAlias = normalizeProviderLookupToken(alias);
            if (!normalizedAlias) {
                continue;
            }
            const existingOwner = aliasOwners.get(normalizedAlias);
            if (existingOwner && existingOwner !== entry.id) {
                throw new Error(
                    `Provider alias '${alias}' is shared by '${existingOwner}' and '${entry.id}'.`
                );
            }
            aliasOwners.set(normalizedAlias, entry.id);
        }

        for (const marker of [
            ...entry.environmentDetection?.markers || [],
            ...entry.environmentDetection?.hostMarkers || []
        ]) {
            const normalizedMarker = String(marker || '').trim().toUpperCase();
            if (!normalizedMarker) {
                throw new Error(`Provider '${entry.id}' has an empty environment detection marker.`);
            }
            const existingOwner = environmentMarkerOwners.get(normalizedMarker);
            if (existingOwner && existingOwner !== entry.id) {
                throw new Error(
                    `Provider environment marker '${normalizedMarker}' is shared by '${existingOwner}' and '${entry.id}'.`
                );
            }
            environmentMarkerOwners.set(normalizedMarker, entry.id);
        }

        if (!entry.bridge) {
            continue;
        }

        const normalizedBridgePath = normalizeRegistryPath(entry.bridge.orchestratorRelativePath);
        const normalizedManagedDirectory = normalizeRegistryPath(entry.bridge.managedDirectoryRelativePath);
        const expectedManagedDirectory = path.posix.dirname(normalizedBridgePath);
        if (normalizedManagedDirectory !== expectedManagedDirectory) {
            throw new Error(
                `Provider '${entry.id}' bridge directory '${entry.bridge.managedDirectoryRelativePath}' does not match bridge path '${entry.bridge.orchestratorRelativePath}'.`
            );
        }
        if (entry.bridge.profileVariant === 'compact_router' && entry.bridge.selfReferenceRequirement !== 'bridge_path') {
            throw new Error(
                `Provider '${entry.id}' compact_router bridge must require selfReferenceRequirement='bridge_path'.`
            );
        }
        if (entry.bridge.selfReferenceRequirement === 'bridge_path' && entry.bridge.profileVariant !== 'compact_router') {
            throw new Error(
                `Provider '${entry.id}' bridge_path self-reference requirement requires profileVariant='compact_router'.`
            );
        }

        const normalizedEntrypoint = normalizeRegistryPath(entry.entrypointFile);
        const directoryIgnoreEntries = entry.bridge.gitignoreEntries
            .map((gitignoreEntry) => normalizeRegistryPath(gitignoreEntry))
            .filter((gitignoreEntry) => gitignoreEntry.endsWith('/'));
        const entrypointCoveredByDirectoryIgnore = directoryIgnoreEntries.some((gitignoreEntry) => (
            normalizedEntrypoint.startsWith(gitignoreEntry)
        ));
        if (entrypointCoveredByDirectoryIgnore !== entry.bridge.entrypointCoveredByDirectoryIgnore) {
            throw new Error(
                `Provider '${entry.id}' entrypointCoveredByDirectoryIgnore does not match gitignoreEntries coverage.`
            );
        }

    }
}

export const COPILOT_PROVIDER_ENV_KEYS = Object.freeze([
    'GITHUB_COPILOT_CLI',
    'GITHUB_COPILOT_AGENT',
    'GITHUB_COPILOT_CODING_AGENT',
    'COPILOT_CLI',
    'COPILOT_AGENT',
    'COPILOT_AGENT_ID'
]);

const PROVIDER_ENTRIES: readonly ProviderEntry[] = deepFreeze([
    {
        id: 'Claude',
        displayLabel: 'Claude',
        reviewerLaunchLabel: 'Claude Code',
        entrypointFile: 'CLAUDE.md',
        canonicalEntrypointFile: 'AGENTS.md',
        bridge: null,
        environmentDetection: {
            // CLAUDECODE=1 is set in every Claude Code agent shell. The IDE extension exports the SSE port to
            // every integrated terminal, so it does not identify a Claude Code session.
            markers: ['CLAUDECODE'],
            hostMarkers: ['CLAUDE_CODE_SSE_PORT']
        },
        aliases: ['claude', 'claude.md']
    },
    {
        id: 'Codex',
        displayLabel: 'Codex',
        reviewerLaunchLabel: 'Codex',
        entrypointFile: 'AGENTS.md',
        bridge: null,
        environmentDetection: {
            // CODEX_HOME only points at the Codex config directory and is often a global user variable.
            markers: ['CODEX_THREAD_ID'],
            hostMarkers: ['CODEX_HOME']
        },
        aliases: ['codex', 'agents', 'agents.md']
    },
    {
        id: 'Cursor',
        displayLabel: 'Cursor',
        reviewerLaunchLabel: 'Cursor',
        entrypointFile: 'AGENTS.md',
        bridge: null,
        environmentDetection: {
            markers: ['CURSOR_TRACE_ID', 'CURSOR_AGENT']
        },
        aliases: ['cursor']
    },
    {
        id: 'DeepSeek',
        displayLabel: 'DeepSeek',
        requiresHostClient: true,
        reviewerLaunchLabel: 'DeepSeek',
        entrypointFile: 'AGENTS.md',
        bridge: null,
        aliases: [
            'deepseek',
            'deepseek coder',
            'deepseek-coder',
            'deepseek_coder',
            'deepseekchat',
            'deepseek chat',
            'deepseek-chat',
            'deepseekreasoner',
            'deepseek reasoner',
            'deepseek-reasoner'
        ]
    },
    {
        id: 'Gemini',
        displayLabel: 'Gemini',
        reviewerLaunchLabel: 'Gemini',
        entrypointFile: 'GEMINI.md',
        bridge: null,
        environmentDetection: {
            // Gemini CLI sets GEMINI_CLI=1 in the shells it runs.
            markers: ['GEMINI_CLI']
        },
        aliases: ['gemini', 'gemini.md']
    },
    {
        id: 'Qwen',
        displayLabel: 'Qwen',
        reviewerLaunchLabel: 'Qwen',
        entrypointFile: 'QWEN.md',
        bridge: null,
        environmentDetection: {
            markers: ['QWEN_CODE']
        },
        aliases: ['qwen', 'qwen.md']
    },
    {
        id: 'GitHubCopilot',
        displayLabel: 'GitHub Copilot',
        reviewerLaunchLabel: 'GitHub Copilot CLI',
        entrypointFile: '.github/copilot-instructions.md',
        bridge: null,
        reviewSkillBridgeHost: true,
        environmentDetection: {
            markers: COPILOT_PROVIDER_ENV_KEYS
        },
        aliases: [
            'githubcopilot',
            'github copilot',
            'github-copilot',
            'github_copilot',
            'githubcopilotcli',
            'github copilot cli',
            'github-copilot-cli',
            'github_copilot_cli',
            'githubcopilotagent',
            'github copilot agent',
            'github-copilot-agent',
            'github_copilot_agent',
            'githubcopilotcodingagent',
            'github copilot coding agent',
            'github-copilot-coding-agent',
            'github_copilot_coding_agent',
            'copilot',
            'copilot agent',
            'copilot-agent',
            'copilot_agent',
            'copilot cli',
            'copilot-cli',
            'copilot_cli',
            '.github/copilot-instructions.md'
        ]
    },
    {
        id: 'Windsurf',
        displayLabel: 'Windsurf',
        reviewerLaunchLabel: 'Windsurf',
        entrypointFile: '.windsurf/rules/rules.md',
        bridge: {
            orchestratorRelativePath: '.windsurf/agents/orchestrator.md',
            managedDirectoryRelativePath: '.windsurf/agents',
            gitignoreEntries: ['.windsurf/'],
            entrypointCoveredByDirectoryIgnore: true,
            profileVariant: 'standard',
            selfReferenceRequirement: 'none'
        },
        aliases: ['windsurf', '.windsurf/rules/rules.md']
    },
    {
        id: 'Junie',
        displayLabel: 'Junie',
        reviewerLaunchLabel: 'Junie',
        entrypointFile: '.junie/guidelines.md',
        entrypointIgnoreDirectory: '.junie/',
        bridge: null,
        aliases: ['junie', '.junie/guidelines.md']
    },
    {
        id: 'Antigravity',
        displayLabel: 'Antigravity',
        reviewerLaunchLabel: 'Antigravity',
        entrypointFile: '.antigravity/rules.md',
        bridge: {
            orchestratorRelativePath: '.antigravity/agents/orchestrator.md',
            managedDirectoryRelativePath: '.antigravity/agents',
            gitignoreEntries: ['.antigravity/'],
            entrypointCoveredByDirectoryIgnore: true,
            profileVariant: 'compact_router',
            selfReferenceRequirement: 'bridge_path'
        },
        aliases: ['antigravity', '.antigravity/rules.md']
    }
]);
validateProviderEntries(PROVIDER_ENTRIES);

/** Returns the full frozen registry. */
export function getProviderEntries(): readonly ProviderEntry[] {
    return PROVIDER_ENTRIES;
}

/** Returns one provider entry by canonical id (case-insensitive). */
export function getProviderEntryById(providerId: string): ProviderEntry | null {
    const normalizedProviderId = String(providerId || '').trim().toLowerCase();
    if (!normalizedProviderId) {
        return null;
    }
    return PROVIDER_ENTRIES.find((entry) => entry.id.toLowerCase() === normalizedProviderId) || null;
}

/** Normalizes canonical ids, display labels, and explicit aliases to a canonical provider id. */
export function normalizeProviderId(value: unknown): string | null {
    const normalizedInput = normalizeProviderLookupToken(value);
    if (!normalizedInput) {
        return null;
    }

    for (const entry of PROVIDER_ENTRIES) {
        const candidates = [entry.id, entry.displayLabel, ...entry.aliases];
        if (candidates.some((candidate) => normalizeProviderLookupToken(candidate) === normalizedInput)) {
            return entry.id;
        }
    }

    return null;
}

/** Returns one provider entry by orchestrator bridge path (case-insensitive). */
export const RETIRED_PROVIDER_ORCHESTRATOR_PROFILES = {
    '.github/agents/orchestrator.md': 'GitHubCopilot',
    '.junie/agents/orchestrator.md': 'Junie'
} as const;

export function getProviderEntryByBridgePath(bridgeRelativePath: string): ProviderEntry | null {
    const normalizedBridgePath = String(bridgeRelativePath || '').trim().replace(/\\/g, '/').toLowerCase();
    if (!normalizedBridgePath) {
        return null;
    }
    const retiredProvider = Object.hasOwn(RETIRED_PROVIDER_ORCHESTRATOR_PROFILES, normalizedBridgePath)
        ? RETIRED_PROVIDER_ORCHESTRATOR_PROFILES[normalizedBridgePath as keyof typeof RETIRED_PROVIDER_ORCHESTRATOR_PROFILES]
        : null;
    return PROVIDER_ENTRIES.find((entry) => (
        entry.id === retiredProvider ||
        entry.bridge?.orchestratorRelativePath.replace(/\\/g, '/').toLowerCase() === normalizedBridgePath
    )) || null;
}

/** Returns one provider entry by bridge path or throws when the registry is inconsistent. */
export function getRequiredProviderEntryByBridgePath(bridgeRelativePath: string): ProviderEntry {
    const entry = getProviderEntryByBridgePath(bridgeRelativePath);
    if (!entry) {
        throw new Error(`Provider registry does not define bridge path '${bridgeRelativePath}'.`);
    }
    return entry;
}

/** Ordered canonical provider ids (used as SOURCE_OF_TRUTH_VALUES). */
export function getProviderIds(): readonly string[] {
    return PROVIDER_ENTRIES.map((entry) => entry.id);
}

export function formatProviderIdList(separator = ', '): string {
    return getProviderIds().join(separator);
}

/** Every provider environment marker, session and host markers alike (agent-shell guards use the full list). */
export function getProviderEnvironmentDetectionMarkers(): readonly string[] {
    const markers = new Set<string>();
    for (const entry of PROVIDER_ENTRIES) {
        for (const marker of [
            ...entry.environmentDetection?.markers || [],
            ...entry.environmentDetection?.hostMarkers || []
        ]) {
            markers.add(marker);
        }
    }
    return Object.freeze([...markers]);
}

export function getProviderRuntimeEnvironmentKeys(): readonly string[] {
    return Object.freeze(['GARDA_EXECUTION_PROVIDER', ...getProviderEnvironmentDetectionMarkers()]);
}

export type ProviderEnvironmentDetectionSource = 'explicit' | 'session_marker' | 'ambiguous' | 'none';

export interface ProviderEnvironmentDetectionResult {
    /** Detected provider id, or null when nothing or more than one provider was detected. */
    readonly provider: string | null;
    readonly source: ProviderEnvironmentDetectionSource;
    /** Providers whose session markers are present (several when ambiguous). */
    readonly candidates: readonly string[];
}

/**
 * Detects the runtime provider without guessing: `GARDA_EXECUTION_PROVIDER` is the explicit override;
 * otherwise exactly one provider's session markers must be present. Host markers never count, and markers
 * of several providers leave the provider undetected so the agent names its own provider at entry.
 */
export function detectProviderFromEnvironment(
    env: NodeJS.ProcessEnv = process.env
): ProviderEnvironmentDetectionResult {
    const explicitProvider = normalizeExecutionProviderId(env.GARDA_EXECUTION_PROVIDER);
    if (explicitProvider) {
        return Object.freeze({ provider: explicitProvider, source: 'explicit', candidates: Object.freeze([explicitProvider]) });
    }

    const candidates = Object.freeze(PROVIDER_ENTRIES
        .filter((entry) => entry.environmentDetection?.markers.some((key) => env[key]))
        .map((entry) => entry.id));
    if (candidates.length === 1) {
        return Object.freeze({ provider: candidates[0], source: 'session_marker', candidates });
    }
    return Object.freeze({ provider: null, source: candidates.length > 1 ? 'ambiguous' : 'none', candidates });
}

export function resolveProviderFromEnvironment(
    env: NodeJS.ProcessEnv = process.env
): string | null {
    return detectProviderFromEnvironment(env).provider;
}

/** Map: provider id → entrypoint file. */
export function getProviderEntrypointMap(): Readonly<Record<string, string>> {
    const map: Record<string, string> = {};
    for (const entry of PROVIDER_ENTRIES) {
        map[entry.id] = entry.canonicalEntrypointFile ?? entry.entrypointFile;
    }
    return Object.freeze(map);
}

/** Ordered entrypoint file list. */
export function getProviderEntrypointFiles(): readonly string[] {
    const files = new Set<string>();
    for (const entry of PROVIDER_ENTRIES) {
        files.add(entry.entrypointFile);
    }
    return Object.freeze([...files]);
}

/** Returns the canonical entrypoint file for one provider id. */
export function getProviderEntrypointFileById(providerId: string): string | null {
    const entry = getProviderEntryById(providerId);
    return entry?.canonicalEntrypointFile ?? entry?.entrypointFile ?? null;
}

/** Returns every provider entry that shares one canonical entrypoint file. */
export function getProviderEntriesByEntrypointFile(entrypointFile: string): readonly ProviderEntry[] {
    const normalizedEntrypointFile = String(entrypointFile || '').trim().replace(/\\/g, '/').toLowerCase();
    if (!normalizedEntrypointFile) {
        return Object.freeze([]);
    }
    return Object.freeze(PROVIDER_ENTRIES.filter((entry) => (
        entry.entrypointFile.replace(/\\/g, '/').toLowerCase() === normalizedEntrypointFile
    )));
}

/** Alias map: normalized alias → canonical entrypoint file. */
export function getProviderAliasMap(): Readonly<Record<string, string>> {
    const map: Record<string, string> = {};
    for (const entry of PROVIDER_ENTRIES) {
        for (const alias of entry.aliases) {
            map[alias] = entry.entrypointFile;
        }
    }
    return Object.freeze(map);
}

/** Returns only providers that have orchestrator bridge definitions. */
export function getProviderBridgeEntries(): readonly ProviderEntry[] {
    return PROVIDER_ENTRIES.filter((entry) => entry.bridge !== null);
}

/** Returns the single provider that hosts GitHub review-skill bridge profiles. */
export function getReviewSkillBridgeHostEntry(): ProviderEntry | null {
    return PROVIDER_ENTRIES.find((entry) => entry.reviewSkillBridgeHost) || null;
}

/** Returns the unique review-skill bridge host entry or throws when the registry is inconsistent. */
export function getRequiredReviewSkillBridgeHostEntry(): ProviderEntry {
    const hostEntries = PROVIDER_ENTRIES.filter((entry) => entry.reviewSkillBridgeHost);
    if (hostEntries.length !== 1) {
        throw new Error(
            `Provider registry must define exactly one review-skill bridge host; found ${hostEntries.length}.`
        );
    }
    return hostEntries[0];
}

/** Ordered provider bridge file paths. */
export function getProviderBridgeRelativePaths(): readonly string[] {
    return getProviderBridgeEntries().map((entry) => entry.bridge!.orchestratorRelativePath);
}

/** Ordered provider bridge directory paths. */
export function getProviderBridgeDirectoryPaths(): readonly string[] {
    const directories = new Set<string>();
    for (const entry of getProviderBridgeEntries()) {
        directories.add(entry.bridge!.managedDirectoryRelativePath.replace(/\\/g, '/'));
    }
    return Object.freeze([...directories].sort());
}

/**
 * Entrypoints whose provider bridge already ignores the containing directory,
 * so adding the file path separately would duplicate provider metadata.
 */
export function getDirectoryScopedProviderEntrypointFiles(): readonly string[] {
    const scopedEntrypoints = new Set(PROVIDER_ENTRIES.filter(entry => entry.entrypointIgnoreDirectory).map(entry => entry.entrypointFile));
    for (const entry of getProviderBridgeEntries()) {
        if (entry.bridge!.entrypointCoveredByDirectoryIgnore) {
            scopedEntrypoints.add(entry.entrypointFile);
        }
    }
    return Object.freeze([...scopedEntrypoints].sort());
}
