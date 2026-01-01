import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { readVerifyInitAnswers } from '../../../src/validators/verify';

function createRoot(t: { after(callback: () => void): void }): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-init-answers-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    return root;
}

test('an unusable init answers artifact reports one violation and the default answers', (t) => {
    const root = createRoot(t);
    const file = path.join(root, 'answers.json');
    const outside = path.resolve(root, '../answers.json');
    const cases: Array<[prepare: () => void, answersPath: string, violation: string]> = [
        [() => undefined, '../answers.json', `InitAnswersPath must resolve inside TargetRoot '${root}'. Resolved path: ${outside}`],
        [() => undefined, 'answers.json', `Init answers artifact missing: ${file}`],
        [() => fs.mkdirSync(path.join(root, 'folder')), 'folder', `Cannot read init answers artifact: ${path.join(root, 'folder')}`],
        [() => fs.writeFileSync(file, ' \n'), 'answers.json', `Init answers artifact is empty: ${file}`],
        [() => fs.writeFileSync(file, '{'), 'answers.json', `Init answers artifact is not valid JSON: ${file}`]
    ];
    for (const [prepare, answersPath, violation] of cases) {
        prepare();
        assert.deepEqual(readVerifyInitAnswers(root, answersPath, 'Claude'), {
            violations: [violation],
            assistantLanguage: null,
            assistantBrevity: null,
            enforceNoAutoCommit: false,
            claudeOrchestratorFullAccess: false,
            tokenEconomyEnabled: true,
            providerMinimalism: true,
            activeAgentFiles: []
        });
    }
});

test('active agent files come from the answers or fall back to the canonical entrypoint', (t) => {
    const root = createRoot(t);
    const file = path.join(root, 'answers.json');
    const read = (answers: unknown) => {
        fs.writeFileSync(file, JSON.stringify(answers), 'utf8');
        return readVerifyInitAnswers(root, file, 'Claude');
    };
    const valid = { AssistantLanguage: ' English ', AssistantBrevity: 'Concise', SourceOfTruth: 'claude', TokenEconomyEnabled: 'no' };

    const listed = read({ ...valid, ActiveAgentFiles: 'AGENTS.md; CLAUDE.md,' });
    assert.deepEqual(listed.violations, []);
    assert.deepEqual(listed.activeAgentFiles, ['AGENTS.md', 'CLAUDE.md']);
    assert.deepEqual([listed.assistantLanguage, listed.assistantBrevity, listed.tokenEconomyEnabled], ['English', 'concise', false]);
    assert.deepEqual(read({ ...valid, ActiveAgentFiles: ' ; ' }).activeAgentFiles, ['AGENTS.md']);

    const withoutSource = read({ ...valid, SourceOfTruth: undefined, ActiveAgentFiles: 'AGENTS.md' });
    assert.deepEqual(withoutSource.violations, [`Init answers artifact missing SourceOfTruth: ${file}`]);

    const notAnObject = read([]);
    assert.deepEqual(notAnObject.violations, [
        `Init answers artifact missing AssistantLanguage: ${file}`,
        `Init answers artifact missing AssistantBrevity: ${file}`,
        "Init answers SourceOfTruth 'Codex' does not match verification SourceOfTruth 'Claude'."
    ]);
    assert.deepEqual(notAnObject.activeAgentFiles, ['AGENTS.md']);
});
