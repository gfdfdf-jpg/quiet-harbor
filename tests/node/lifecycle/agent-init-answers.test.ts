import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildAgentInitNextStep, buildAgentInitOutput } from '../../../src/cli/commands/agent-init';
import { buildDefaultWorkflowConfig } from '../../../src/core/workflow-config';
import { runAgentInit } from '../../../src/lifecycle/agent-init';
import { detectCoreRuleViolations } from '../../../src/validators/verify';

const CORE_RULE = [
    '# Core Rules', '',
    'Respond in rus for explanations and assistance.',
    'Default response brevity: concise.', '',
    '1. Respond in rus.',
    '2. Keep responses concise unless the user explicitly asks for more or less detail.',
    '3. A project rule that mentions rus, concise and {{ASSISTANT_RESPONSE_LANGUAGE}} stays.', ''
].join('\n');
const USAGE = [
    '# Usage Instructions', '',
    'Path: `garda-agent-orchestrator/live/USAGE.md`', '',
    'Language: rus',
    'Default response brevity: concise', '',
    '## Project notes',
    'Language: Python', 'Default response brevity: a project line stays', ''
].join('\r\n');

function withWorkspace(run: (workspace: {
    root: string; corePath: string; usagePath: string; memoryPath: string;
    agentInit: (verify?: ReturnType<NonNullable<Parameters<typeof runAgentInit>[0]['verifyRunner']>>) => ReturnType<typeof runAgentInit>;
}) => void): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-agent-init-answers-'));
    const bundle = path.join(root, 'garda-agent-orchestrator');
    const write = (relativePath: string, content: string): string => {
        const filePath = path.join(bundle, relativePath);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, content);
        return filePath;
    };
    try {
        write('runtime/init-answers.json', JSON.stringify({
            AssistantLanguage: 'Russian', AssistantBrevity: 'detailed', SourceOfTruth: 'Codex',
            EnforceNoAutoCommit: 'false', ClaudeOrchestratorFullAccess: 'false', TokenEconomyEnabled: 'true',
            CollectedVia: 'AGENT_INIT_PROMPT.md', ActiveAgentFiles: 'AGENTS.md'
        }));
        write('MANIFEST.md', '# Manifest\n');
        write('live/config/workflow-config.json', JSON.stringify(buildDefaultWorkflowConfig()));
        run({
            root,
            corePath: write('live/docs/agent-rules/00-core.md', CORE_RULE),
            usagePath: write('live/USAGE.md', USAGE),
            memoryPath: write('live/docs/project-memory/context.md', '# Context\nRespond in rus.\n'),
            agentInit: (verify = { passed: true }) => runAgentInit({
                targetRoot: root, activeAgentFiles: 'AGENTS.md', projectRulesUpdated: 'no', skillsPrompted: 'no',
                installRunner: () => {}, verifyRunner: () => verify, manifestRunner: () => ({ passed: true })
            })
        });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('agent-init carries the corrected language and brevity into the live files and leaves every other line alone', () => {
    withWorkspace(({ root, corePath, usagePath, memoryPath, agentInit }) => {
        assert.notDeepEqual(detectCoreRuleViolations(root, 'Russian', 'detailed'), []);
        const memory = fs.readFileSync(memoryPath, 'utf8');
        agentInit();
        assert.deepEqual(detectCoreRuleViolations(root, 'Russian', 'detailed'), []);
        assert.equal(fs.readFileSync(corePath, 'utf8'), CORE_RULE
            .replaceAll('Respond in rus', 'Respond in Russian')
            .replace('brevity: concise', 'brevity: detailed')
            .replace('responses concise', 'responses detailed'));
        assert.equal(fs.readFileSync(usagePath, 'utf8'), USAGE
            .replace('Language: rus', 'Language: Russian')
            .replace('brevity: concise', 'brevity: detailed'));
        assert.equal(fs.readFileSync(memoryPath, 'utf8'), memory);

        const before = fs.statSync(corePath).mtimeMs;
        agentInit();
        assert.equal(fs.statSync(corePath).mtimeMs, before, 'an unchanged file is not written again');
    });
});

test('agent-init leaves a USAGE.md without the shipped header alone and takes the language literally', () => {
    withWorkspace(({ root, corePath, usagePath, agentInit }) => {
        const answersPath = path.join(root, 'garda-agent-orchestrator', 'runtime', 'init-answers.json');
        const answers = JSON.parse(fs.readFileSync(answersPath, 'utf8'));
        fs.writeFileSync(answersPath, JSON.stringify({ ...answers, AssistantLanguage: 'English $&' }));
        const edited = USAGE.replace('Language: rus', 'Language: rus\r\n');
        fs.writeFileSync(usagePath, edited);
        agentInit();
        assert.equal(fs.readFileSync(usagePath, 'utf8'), edited);
        assert.match(fs.readFileSync(corePath, 'utf8'), /^1\. Respond in English \$&\.$/m);
    });
});

test('agent-init creates neither 00-core.md nor USAGE.md when they are missing', () => {
    withWorkspace(({ corePath, usagePath, agentInit }) => {
        fs.rmSync(corePath);
        fs.rmSync(usagePath);
        agentInit();
        assert.equal(fs.existsSync(corePath), false);
        assert.equal(fs.existsSync(usagePath), false);
    });
});

test('agent-init lists the violations that verify found', () => {
    withWorkspace(({ agentInit }) => {
        const failed = agentInit({ passed: false, violations: {
            missingPaths: [], coreRuleContractViolations: ['00-core.md language must match init answers.'],
            gitignoreMissing: ['garda-agent-orchestrator/']
        } });
        assert.ok(buildAgentInitOutput(failed).includes([
            'Verify: FAIL',
            'coreRuleContractViolations:', ' - 00-core.md language must match init answers.',
            'gitignoreMissing:', ' - garda-agent-orchestrator/',
            'ManifestValidation: PASS'
        ].join('\n')));
        const passed = buildAgentInitOutput(agentInit());
        assert.ok(passed.includes('Verify: PASS\nManifestValidation: PASS'));
        assert.ok(passed.includes("Task tests: enabled (only this task's tests, full suite not required)"));
        assert.doesNotMatch(passed, /Mandatory full-suite/);
    });
});

test('the next step of a failed agent-init points to the listed violations', () => {
    withWorkspace(({ root, agentInit }) => {
        const result = { ...agentInit({ passed: false, violations: {} }), projectMemoryInitialized: true, projectMemoryValidated: true };
        assert.equal(result.targetRoot, root);
        assert.match(buildAgentInitNextStep(result), /verify failed; fix the violations listed under Verify/);
    });
});
