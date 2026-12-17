/**
 * related checks: Regression tests proving that the canonical provider registry stays
 * in sync with derived helpers (constants, materialization profiles, reviewer routing).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    getDirectoryScopedProviderEntrypointFiles,
    getProviderBridgeDirectoryPaths,
    getProviderEntries,
    getProviderEntryByBridgePath,
    getProviderEntryById,
    getProviderIds,
    getProviderBridgeRelativePaths,
    getProviderEntrypointMap,
    getProviderEntrypointFiles,
    getProviderEntriesByEntrypointFile,
    getProviderAliasMap,
    getProviderBridgeEntries,
    getRequiredProviderEntryByBridgePath,
    getRequiredReviewSkillBridgeHostEntry,
    normalizeProviderId,
    normalizeExecutionProviderId,
    EXECUTION_PROVIDER_NAME_MAX_LENGTH,
    resolveProviderFromEnvironment,
    detectProviderFromEnvironment,
    getProviderEnvironmentDetectionMarkers,
    getReviewSkillBridgeHostEntry,
    formatProviderIdList,
    RETIRED_PROVIDER_ORCHESTRATOR_PROFILES
} from '../../../src/core/provider-registry';
import { redactSecretText } from '../../../src/core/redaction';
import {
    SOURCE_OF_TRUTH_VALUES,
    SOURCE_TO_ENTRYPOINT_MAP,
    ALL_AGENT_ENTRYPOINT_FILES
} from '../../../src/core/constants';
import {
    getCanonicalEntrypointFile,
    getLegacyManagedGitignoreEntries,
    getProviderOrchestratorProfileDefinitions
} from '../../../src/materialization/common';
import { INSTALL_BACKUP_CANDIDATE_PATHS } from '../../../src/materialization/content-builders';
import {
    resolveReviewerRoutingPolicy
} from '../../../src/gates/review/reviewer-routing';
import { getUpdateRollbackItems } from '../../../src/lifecycle/update';
import { PROVIDER_AGENT_FILES } from '../../../src/lifecycle/uninstall-helpers';

// ===========================================================================
// 1. Registry internal consistency
// ===========================================================================

describe('provider-registry: internal consistency', () => {
    it('has no duplicate provider ids', () => {
        const ids = getProviderIds();
        assert.strictEqual(ids.length, new Set(ids).size);
    });

    it('derived entrypoint file list stays deduplicated even when providers share one entrypoint', () => {
        const files = getProviderEntrypointFiles();
        assert.strictEqual(files.length, new Set(files).size);
    });

    it('shared AGENTS.md entrypoint is owned by registry providers without dedicated native files', () => {
        const entries = getProviderEntriesByEntrypointFile('AGENTS.md');
        assert.deepStrictEqual(entries.map((entry) => entry.id), ['Codex', 'Cursor', 'DeepSeek']);
    });

    it('every entry has at least one alias', () => {
        for (const entry of getProviderEntries()) {
            assert.ok(entry.aliases.length > 0, `${entry.id} has no aliases`);
        }
    });

    it('marks only the historical DeepSeek model-provider identity as requiring a concrete host', () => {
        assert.deepStrictEqual(getProviderEntries().filter((entry) => entry.requiresHostClient).map((entry) => entry.id), ['DeepSeek']);
        assert.strictEqual(normalizeProviderId('deepseek-reasoner'), 'DeepSeek');
        assert.strictEqual(getProviderEntrypointMap().DeepSeek, 'AGENTS.md');
    });

    it('does not prescribe client tools for a mandatory review', () => {
        for (const entry of getProviderEntries()) {
            assert.ok(!('delegatedReviewerLaunchInstruction' in entry));
            assert.ok(!('reviewOutputCorrectionCapabilities' in entry));
        }
    });

    it('registry entries are deeply frozen and immutable', () => {
        const entries = getProviderEntries();
        assert.ok(Object.isFrozen(entries), 'entries array must be frozen');
        for (const entry of entries) {
            assert.ok(Object.isFrozen(entry), `entry ${entry.id} must be frozen`);
            assert.ok(Object.isFrozen(entry.aliases), `aliases for ${entry.id} must be frozen`);
            if (entry.bridge) {
                assert.ok(Object.isFrozen(entry.bridge), `bridge for ${entry.id} must be frozen`);
                assert.ok(Object.isFrozen(entry.bridge.gitignoreEntries), `bridge.gitignoreEntries for ${entry.id} must be frozen`);
            }
        }
    });

    it('alias map values point to valid entrypoint files', () => {
        const validFiles = new Set(getProviderEntrypointFiles());
        for (const [alias, file] of Object.entries(getProviderAliasMap())) {
            assert.ok(validFiles.has(file), `Alias '${alias}' maps to unknown file '${file}'`);
        }
    });

    it('bridge entries all have non-null bridge field', () => {
        for (const entry of getProviderBridgeEntries()) {
            assert.ok(entry.bridge !== null, `${entry.id} returned from getProviderBridgeEntries but bridge is null`);
        }
    });

    it('bridge directory metadata stays self-consistent', () => {
        for (const entry of getProviderBridgeEntries()) {
            const bridge = entry.bridge!;
            assert.strictEqual(
                bridge.managedDirectoryRelativePath,
                path.posix.dirname(bridge.orchestratorRelativePath),
                `${entry.id} managedDirectoryRelativePath drifted from orchestratorRelativePath`
            );

            const directoryIgnoreEntries = bridge.gitignoreEntries.filter((gitignoreEntry) => gitignoreEntry.endsWith('/'));
            const entrypointCoveredByDirectoryIgnore = directoryIgnoreEntries.some((gitignoreEntry) => (
                entry.entrypointFile.startsWith(gitignoreEntry)
            ));
            assert.strictEqual(
                bridge.entrypointCoveredByDirectoryIgnore,
                entrypointCoveredByDirectoryIgnore,
                `${entry.id} entrypointCoveredByDirectoryIgnore drifted from gitignoreEntries`
            );

            if (bridge.profileVariant === 'compact_router') {
                assert.strictEqual(
                    bridge.selfReferenceRequirement,
                    'bridge_path',
                    `${entry.id} compact_router bridge must require bridge_path self-reference`
                );
            }
        }
    });

    it('getProviderEntryById resolves providers case-insensitively', () => {
        assert.strictEqual(getProviderEntryById('githubcopilot')?.entrypointFile, '.github/copilot-instructions.md');
        assert.strictEqual(getProviderEntryById('UnknownProvider'), null);
    });

    it('normalizeProviderId accepts explicit tool aliases without changing canonical ids', () => {
        assert.strictEqual(normalizeProviderId('github-copilot-cli'), 'GitHubCopilot');
        assert.strictEqual(normalizeProviderId('GitHub Copilot CLI'), 'GitHubCopilot');
        assert.strictEqual(normalizeProviderId('copilot-cli'), 'GitHubCopilot');
        assert.strictEqual(normalizeProviderId('GitHub Copilot Agent'), 'GitHubCopilot');
        assert.strictEqual(normalizeProviderId('github-copilot-coding-agent'), 'GitHubCopilot');
        assert.strictEqual(normalizeProviderId('OtherProvider'), null);
    });

    it('preserves the declared runtime name independently of setup aliases', () => {
        for (const entry of getProviderEntries()) {
            assert.strictEqual(normalizeExecutionProviderId(entry.id), entry.id);
        }
        assert.strictEqual(normalizeExecutionProviderId('  claude '), 'claude');
        assert.strictEqual(normalizeExecutionProviderId('Dot'), 'Dot');
        assert.strictEqual(normalizeExecutionProviderId('  Muse  '), 'Muse');
        assert.strictEqual(normalizeExecutionProviderId('qwen-opencode.local_2'), 'qwen-opencode.local_2');
        assert.strictEqual(normalizeExecutionProviderId('A'.repeat(EXECUTION_PROVIDER_NAME_MAX_LENGTH)), 'A'.repeat(EXECUTION_PROVIDER_NAME_MAX_LENGTH));
        // SourceOfTruth normalization stays registry-only.
        assert.strictEqual(normalizeProviderId('Dot'), null);
    });

    it('normalizeExecutionProviderId rejects empty and unsafe names', () => {
        for (const value of [
            undefined, null, 42, {}, '', '   ', '1Dot', '-Dot', '.Dot', 'Dot Agent', 'Dot;rm', 'Dot"', "Dot'", 'Dot/x',
            'Dot\\x', '$(Dot)', 'Dot`x', 'Dot\nx', 'Dôt', 'A'.repeat(EXECUTION_PROVIDER_NAME_MAX_LENGTH + 1)
        ]) {
            assert.strictEqual(normalizeExecutionProviderId(value), null, JSON.stringify(value));
        }
    });

    it('normalizeExecutionProviderId rejects a safe-looking name that secret redaction would change', () => {
        const tokenLikeName = `npm_${'A'.repeat(20)}`;
        assert.notStrictEqual(redactSecretText(tokenLikeName), tokenLikeName);
        assert.strictEqual(normalizeExecutionProviderId(tokenLikeName), null);
        assert.strictEqual(redactSecretText('qwen-opencode.local_2'), 'qwen-opencode.local_2');
    });

    it('records an unregistered GARDA_EXECUTION_PROVIDER as the explicit runtime provider', () => {
        assert.deepStrictEqual(detectProviderFromEnvironment({ GARDA_EXECUTION_PROVIDER: 'Dot', CLAUDECODE: '1' }), {
            provider: 'Dot', source: 'explicit', candidates: ['Dot']
        });
        assert.strictEqual(resolveProviderFromEnvironment({ GARDA_EXECUTION_PROVIDER: 'Dot Agent', CLAUDECODE: '1' }), 'Claude');
    });

    it('resolves runtime provider from registry-owned environment markers', () => {
        assert.strictEqual(resolveProviderFromEnvironment({ GARDA_EXECUTION_PROVIDER: 'codex' }), 'Codex');
        assert.strictEqual(
            resolveProviderFromEnvironment({ GITHUB_COPILOT_CLI: '1', CLAUDE_CODE_SSE_PORT: '1' }),
            'GitHubCopilot'
        );
        assert.strictEqual(
            resolveProviderFromEnvironment({ QWEN_CODE: '1', CODEX_HOME: '/tmp/codex' }),
            'Qwen'
        );
        assert.strictEqual(resolveProviderFromEnvironment({ CURSOR_AGENT: '1' }), 'Cursor');
        assert.strictEqual(resolveProviderFromEnvironment({}), null);
    });

    it('ignores config-path host markers such as a global CODEX_HOME when detecting the runtime provider', () => {
        const globalCodexHome = 'C:\Users\operator\.codex';
        assert.strictEqual(resolveProviderFromEnvironment({ CLAUDECODE: '1', CODEX_HOME: globalCodexHome }), 'Claude');
        assert.strictEqual(resolveProviderFromEnvironment({ CODEX_HOME: globalCodexHome }), null);
        assert.strictEqual(resolveProviderFromEnvironment({ CLAUDE_CODE_SSE_PORT: '1' }), null);
        assert.strictEqual(resolveProviderFromEnvironment({ CODEX_THREAD_ID: 't-1', CLAUDE_CODE_SSE_PORT: '1' }), 'Codex');
        // Agent-shell guards keep host markers: they still mark a possible agent shell.
        for (const marker of ['CODEX_HOME', 'CLAUDE_CODE_SSE_PORT', 'CODEX_THREAD_ID', 'CLAUDECODE']) {
            assert.ok(getProviderEnvironmentDetectionMarkers().includes(marker), marker);
        }
    });

    it('does not guess when session markers of several providers are present', () => {
        assert.deepStrictEqual(detectProviderFromEnvironment({ CLAUDECODE: '1', CODEX_THREAD_ID: 't-1' }), {
            provider: null, source: 'ambiguous', candidates: ['Claude', 'Codex']
        });
        assert.strictEqual(resolveProviderFromEnvironment({ GITHUB_COPILOT_CLI: '1', QWEN_CODE: '1' }), null);
        assert.deepStrictEqual(detectProviderFromEnvironment({}), { provider: null, source: 'none', candidates: [] });
        assert.deepStrictEqual(
            detectProviderFromEnvironment({ GARDA_EXECUTION_PROVIDER: 'claude', CODEX_THREAD_ID: 't-1', QWEN_CODE: '1' }),
            { provider: 'Claude', source: 'explicit', candidates: ['Claude'] }
        );
    });

    it('formats provider id lists from the registry', () => {
        assert.strictEqual(formatProviderIdList('|'), getProviderIds().join('|'));
        assert.strictEqual(formatProviderIdList(), getProviderIds().join(', '));
    });

    it('getProviderEntryByBridgePath resolves providers case-insensitively', () => {
        assert.strictEqual(getProviderEntryByBridgePath('.GITHUB/agents/orchestrator.md')?.id, 'GitHubCopilot');
        assert.strictEqual(getProviderEntryByBridgePath('missing/bridge.md'), null);
    });

    it('required bridge lookup fails fast for unknown bridge paths', () => {
        assert.strictEqual(
            getRequiredProviderEntryByBridgePath('.github/agents/orchestrator.md').id,
            'GitHubCopilot'
        );
        assert.throws(
            () => getRequiredProviderEntryByBridgePath('missing/bridge.md'),
            /does not define bridge path/i
        );
    });

    it('review-skill bridge host stays anchored in the registry', () => {
        const hostEntry = getReviewSkillBridgeHostEntry();
        assert.ok(hostEntry, 'expected a review-skill bridge host');
        assert.strictEqual(hostEntry.id, 'GitHubCopilot');
        assert.strictEqual(hostEntry.reviewSkillBridgeHost, true);
        assert.strictEqual(hostEntry.bridge, null);
    });

    it('required review-skill bridge host lookup enforces uniqueness at access time', () => {
        const hostEntry = getRequiredReviewSkillBridgeHostEntry();
        assert.strictEqual(hostEntry.id, 'GitHubCopilot');
        assert.strictEqual(hostEntry.reviewSkillBridgeHost, true);
    });
});

// ===========================================================================
// 2. Derived constants stay in sync with registry
// ===========================================================================

describe('provider-registry: derived constants sync', () => {
    it('SOURCE_OF_TRUTH_VALUES matches registry provider ids', () => {
        assert.deepStrictEqual([...SOURCE_OF_TRUTH_VALUES], [...getProviderIds()]);
    });

    it('SOURCE_TO_ENTRYPOINT_MAP matches registry entrypoint map', () => {
        const registryMap = getProviderEntrypointMap();
        for (const [key, value] of Object.entries(SOURCE_TO_ENTRYPOINT_MAP)) {
            assert.strictEqual(registryMap[key], value, `Mismatch for provider '${key}'`);
        }
        for (const [key, value] of Object.entries(registryMap)) {
            assert.strictEqual((SOURCE_TO_ENTRYPOINT_MAP as Record<string, string>)[key], value, `Missing key '${key}' in SOURCE_TO_ENTRYPOINT_MAP`);
        }
    });

    it('ALL_AGENT_ENTRYPOINT_FILES matches registry entrypoint files', () => {
        assert.deepStrictEqual([...ALL_AGENT_ENTRYPOINT_FILES], [...getProviderEntrypointFiles()]);
    });
});

// ===========================================================================
// 3. Materialization profiles stay in sync
// ===========================================================================

describe('provider-registry: materialization profiles sync', () => {
    it('orchestrator profiles cover all providers with bridges', () => {
        const bridgeEntries = getProviderBridgeEntries();
        const profiles = getProviderOrchestratorProfileDefinitions();
        assert.strictEqual(profiles.length, bridgeEntries.length);

        const profilePaths = new Set(profiles.map((p) => p.orchestratorRelativePath));
        for (const entry of bridgeEntries) {
            assert.ok(
                profilePaths.has(entry.bridge!.orchestratorRelativePath),
                `Missing profile for bridge path '${entry.bridge!.orchestratorRelativePath}'`
            );
        }
    });

    it('orchestrator profiles preserve bridge metadata flags from the registry', () => {
        const antigravityProfile = getProviderOrchestratorProfileDefinitions().find(
            (profile) => profile.orchestratorRelativePath === '.antigravity/agents/orchestrator.md'
        );
        assert.ok(antigravityProfile);
        assert.strictEqual(antigravityProfile.managedDirectoryRelativePath, '.antigravity/agents');
        assert.strictEqual(antigravityProfile.entrypointCoveredByDirectoryIgnore, true);
        assert.strictEqual(antigravityProfile.profileVariant, 'compact_router');
        assert.strictEqual(antigravityProfile.selfReferenceRequirement, 'bridge_path');
        assert.ok(!getProviderBridgeRelativePaths().includes('.github/agents/orchestrator.md'));
        assert.ok(!getProviderBridgeRelativePaths().includes('.junie/agents/orchestrator.md'));
    });

    it('getCanonicalEntrypointFile resolves all registered providers', () => {
        for (const id of getProviderIds()) {
            const file = getCanonicalEntrypointFile(id);
            const expected = getProviderEntrypointMap()[id];
            assert.strictEqual(file, expected, `getCanonicalEntrypointFile mismatch for '${id}'`);
        }
    });

    it('directory-scoped entrypoints stay in sync with common gitignore helper', () => {
        assert.deepStrictEqual(
            [...getLegacyManagedGitignoreEntries()].sort(),
            [...getDirectoryScopedProviderEntrypointFiles()]
        );
    });

    it('install backup candidates include all registry entrypoints and provider bridges', () => {
        for (const entrypointFile of getProviderEntrypointFiles()) {
            assert.ok(
                INSTALL_BACKUP_CANDIDATE_PATHS.includes(entrypointFile),
                `Entrypoint '${entrypointFile}' missing from INSTALL_BACKUP_CANDIDATE_PATHS`
            );
        }
        for (const bridgePath of getProviderBridgeRelativePaths()) {
            assert.ok(
                INSTALL_BACKUP_CANDIDATE_PATHS.includes(bridgePath),
                `Bridge '${bridgePath}' missing from INSTALL_BACKUP_CANDIDATE_PATHS`
            );
        }
    });

    it('provider agent uninstall paths match registry bridge paths exactly', () => {
        assert.deepStrictEqual([...PROVIDER_AGENT_FILES], [...getProviderBridgeRelativePaths()]);
    });

    it('update rollback items include all registry entrypoints and provider bridge directories', () => {
        const tempDir = fs.mkdtempSync(path.join(process.cwd(), 'tmp-provider-registry-'));
        const answersPath = path.join(tempDir, 'answers.json');
        fs.writeFileSync(answersPath, '{}', 'utf8');
        try {
            const rollbackItems = getUpdateRollbackItems(tempDir, answersPath);
            for (const entrypointFile of getProviderEntrypointFiles()) {
                assert.ok(
                    rollbackItems.includes(entrypointFile),
                    `Rollback items missing entrypoint '${entrypointFile}'`
                );
            }
            for (const bridgeDirectory of getProviderBridgeDirectoryPaths()) {
                assert.ok(
                    rollbackItems.includes(bridgeDirectory),
                    `Rollback items missing bridge directory '${bridgeDirectory}'`
                );
            }
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});

// ===========================================================================
// 4. Reviewer routing stays in sync with capability tiers
// ===========================================================================

describe('provider-registry: reviewer routing sync', () => {
    it('requires the same independent review for registered and self-declared clients', () => {
        for (const id of [...getProviderEntries().map(entry => entry.id), 'Grok', 'NewClient']) {
            const policy = resolveReviewerRoutingPolicy(normalizeExecutionProviderId(id));
            assert.strictEqual(policy.capability_level, 'delegation_required');
            assert.strictEqual(policy.delegation_required, true);
            assert.strictEqual(policy.fallback_allowed, false);
            assert.strictEqual(policy.fallback_reason_required, false);
            assert.strictEqual(policy.expected_execution_mode, 'delegated_subagent');
        }
    });
});

describe('provider-registry: retired orchestrator profiles', () => {
    it('shipped Copilot instructions no longer point to a retired orchestrator profile', () => {
        const text = fs.readFileSync(
            path.resolve(__dirname, '../../../../template/.github/copilot-instructions.md'), 'utf8'
        );
        for (const retired of Object.keys(RETIRED_PROVIDER_ORCHESTRATOR_PROFILES)) {
            assert.ok(!text.includes(retired), retired);
        }
        assert.ok(text.includes('`AGENTS.md`'));
    });
});
