import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { initGitRepo, runGitFixtureCommand } from '../git-fixtures';
import { resolveNextStep } from './next-step-test-support';
import {
    TASK_ID, ALL_REVIEW_FLAGS, makeTempRepo, seedStartedTask, writeGitAutoPreflight, seedGitAutoCompilePass,
    seedReviewGatePass, seedDocImpactPass, seedCompletionPass, materializeFinalCloseout
} from './next-step-completion-fixtures';

/*
 * A DONE task closes out against its authenticated classification: neither later files nor an edited
 * preflight copy with a wider scope changes the published result.
 */
it('a DONE task stays DONE beside later files and with a replaced wider preflight copy', () => {
    const repoRoot = makeTempRepo();
    try {
        initGitRepo(repoRoot);
        fs.appendFileSync(path.join(repoRoot, 'src', 'app.ts'), 'export const completedValue = 2;\n', 'utf8');
        seedStartedTask(repoRoot, TASK_ID);
        const preflightPath = writeGitAutoPreflight(repoRoot, TASK_ID, { ...ALL_REVIEW_FLAGS }, { retainClassifiedSnapshot: true });
        seedGitAutoCompilePass(repoRoot, TASK_ID);
        seedReviewGatePass(repoRoot, TASK_ID);
        seedDocImpactPass(repoRoot, TASK_ID);
        seedCompletionPass(repoRoot, TASK_ID);
        materializeFinalCloseout(repoRoot, TASK_ID);
        fs.writeFileSync(path.join(repoRoot, 'src', 'later-work.ts'), 'export const later = true;\n', 'utf8');

        runGitFixtureCommand(repoRoot, ['add', 'src/later-work.ts']);
        const authentic = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(authentic.status, 'DONE', authentic.reason);
        assert.ok(authentic.final_report);

        // Same review graph, wider scope: only the bytes differ from the authenticated output_sha256.
        const replaced = JSON.parse(fs.readFileSync(preflightPath, 'utf8')) as Record<string, unknown>;
        replaced.changed_files = [...(replaced.changed_files as string[]), 'src/later-work.ts'];
        replaced.authorized_files = replaced.changed_files;
        fs.writeFileSync(preflightPath, `${JSON.stringify(replaced, null, 2)}\n`);

        const result = resolveNextStep({ taskId: TASK_ID, repoRoot });
        assert.equal(result.status, 'DONE', result.reason);
        assert.equal(result.final_report?.final_user_report_sha256, authentic.final_report.final_user_report_sha256, 'the published report stays');
    } finally { fs.rmSync(repoRoot, { recursive: true, force: true }); }
});
