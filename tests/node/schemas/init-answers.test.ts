import test from 'node:test';
import assert from 'node:assert/strict';

import {
    getCanonicalEntrypointForSource,
    persistedInitAnswers,
    serializeInitAnswers,
    validateInitAnswers
} from '../../../src/schemas/init-answers';

import {
    SOURCE_OF_TRUTH_VALUES
} from '../../../src/core/constants';

test('validateInitAnswers normalizes booleans and canonical entrypoint selections', () => {
    const normalized = validateInitAnswers({
        AssistantLanguage: 'English',
        AssistantBrevity: 'concise',
        SourceOfTruth: 'qwen',
        EnforceNoAutoCommit: 'да',
        ClaudeOrchestratorFullAccess: 'no',
        TokenEconomyEnabled: 1,
        CollectedVia: 'cli_noninteractive',
        ActiveAgentFiles: 'QWEN.md, AGENTS.md'
    });

    assert.equal(normalized.EnforceNoAutoCommit, true);
    assert.equal(normalized.ClaudeOrchestratorFullAccess, false);
    assert.equal(normalized.TokenEconomyEnabled, true);
    assert.deepEqual(normalized.ActiveAgentFiles, ['QWEN.md', 'AGENTS.md']);
    assert.equal(getCanonicalEntrypointForSource(normalized.SourceOfTruth), 'QWEN.md');
});

test('validateInitAnswers normalizes provider aliases before persistence', () => {
    const normalized = validateInitAnswers({
        AssistantLanguage: 'English',
        AssistantBrevity: 'concise',
        SourceOfTruth: 'GitHub Copilot Agent',
        EnforceNoAutoCommit: true,
        ClaudeOrchestratorFullAccess: false,
        TokenEconomyEnabled: true,
        CollectedVia: 'CLI_NONINTERACTIVE',
        ActiveAgentFiles: 'copilot-cli, AGENTS.md'
    });

    assert.equal(normalized.SourceOfTruth, 'GitHubCopilot');
    assert.deepEqual(normalized.ActiveAgentFiles, ['.github/copilot-instructions.md', 'AGENTS.md']);
    assert.equal(getCanonicalEntrypointForSource('github-copilot-coding-agent'), '.github/copilot-instructions.md');
});

test('serializeInitAnswers returns the persisted string-backed contract shape', () => {
    const serialized = serializeInitAnswers({
        AssistantLanguage: 'English',
        AssistantBrevity: 'concise',
        SourceOfTruth: 'Codex',
        EnforceNoAutoCommit: true,
        ClaudeOrchestratorFullAccess: false,
        TokenEconomyEnabled: true,
        CollectedVia: 'AGENT_INIT_PROMPT.md',
        ActiveAgentFiles: 'AGENTS.md, CLAUDE.md'
    });

    assert.equal(serialized.EnforceNoAutoCommit, 'true');
    assert.equal(serialized.ClaudeOrchestratorFullAccess, 'false');
    assert.equal(serialized.TokenEconomyEnabled, 'true');
    assert.equal(serialized.ActiveAgentFiles, 'AGENTS.md, CLAUDE.md');
});

test('validateInitAnswers rejects unsupported source-of-truth values', () => {
    assert.throws(
        () => validateInitAnswers({
            AssistantLanguage: 'English',
            AssistantBrevity: 'concise',
            SourceOfTruth: 'Other',
            EnforceNoAutoCommit: true,
            ClaudeOrchestratorFullAccess: false,
            TokenEconomyEnabled: true
        }),
        /SourceOfTruth/
    );
});

test('persisted init answers validate again and keep the same meaning', () => {
    const answers = {
        AssistantLanguage: 'English',
        AssistantBrevity: 'concise',
        SourceOfTruth: 'Codex',
        EnforceNoAutoCommit: true,
        ClaudeOrchestratorFullAccess: false,
        TokenEconomyEnabled: true,
        CollectedVia: 'AGENT_INIT_PROMPT.md',
        ActiveAgentFiles: 'AGENTS.md, CLAUDE.md'
    };
    const serialized = serializeInitAnswers(answers);
    assert.deepEqual(serializeInitAnswers(serialized), serialized);

    const shared = persistedInitAnswers({ ...serialized, ActiveAgentFiles: 'AGENTS.md' });
    assert.equal('SourceOfTruth' in shared, false);
    assert.equal(validateInitAnswers(shared).ClaudeOrchestratorFullAccess, false);

    const withoutFiles = serializeInitAnswers({ ...answers, ActiveAgentFiles: undefined });
    assert.equal('ActiveAgentFiles' in withoutFiles, false);
    assert.deepEqual(serializeInitAnswers(withoutFiles), withoutFiles);
});

test('validateInitAnswers accepts every SourceOfTruth value and rejects invalid fields', () => {
    const answers = {
        AssistantLanguage: 'English',
        AssistantBrevity: 'concise',
        SourceOfTruth: 'Claude',
        EnforceNoAutoCommit: 'true',
        ClaudeOrchestratorFullAccess: 'false',
        TokenEconomyEnabled: 'true',
        CollectedVia: 'AGENT_INIT_PROMPT.md'
    };
    for (const source of SOURCE_OF_TRUTH_VALUES) {
        assert.equal(validateInitAnswers({ ...answers, SourceOfTruth: source }).SourceOfTruth, source);
    }
    for (const [field, value] of [
        ['AssistantLanguage', ''],
        ['AssistantLanguage', undefined],
        ['AssistantBrevity', 'verbose'],
        ['AssistantBrevity', undefined],
        ['EnforceNoAutoCommit', 'maybe'],
        ['EnforceNoAutoCommit', undefined],
        ['ClaudeOrchestratorFullAccess', 'maybe'],
        ['TokenEconomyEnabled', 'maybe'],
        ['CollectedVia', 'UNKNOWN'],
        ['ActiveAgentFiles', 42]
    ] as const) {
        assert.throws(() => validateInitAnswers({ ...answers, [field]: value }), new RegExp(field, 'u'), field);
    }
});
