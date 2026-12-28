import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { cleanupTerminalReviewTempOutputs, isTaskOwnedReviewTempPath } from '../../../../../../src/cli/gate-cli/gates-artifacts';

describe('cli/gate-cli/gates-artifacts', () => {
    it('releases stale sibling review scratch after the operator closes its queue row', (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-terminal-sibling-'));
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const runtime = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime');
        const scratch = path.join(runtime, 'tmp', 'reviews', 'T-265-sibling', 'code', 'reviewer-launch.json');
        fs.mkdirSync(path.dirname(scratch), { recursive: true });
        fs.writeFileSync(scratch, '{}\n');
        const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
        fs.utimesSync(scratch, old, old);
        const events = path.join(runtime, 'task-events');
        fs.mkdirSync(events);
        fs.writeFileSync(path.join(events, 'T-265-sibling.jsonl'),
            '{"event_type":"STATUS_CHANGED","details":{"new_status":"IN_PROGRESS"}}\n');
        const queuePath = path.join(repoRoot, 'TASK.md');
        const queue = '# TASK.md\n\n## Active Queue\n'
            + '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |\n'
            + '|---|---|---|---|---|---|---|---|---|\n'
            + '| T-265-sibling | IN_PROGRESS | P2 | review | Sibling | test | 2026-11-25 | balanced | note |\n';
        fs.writeFileSync(queuePath, queue);
        cleanupTerminalReviewTempOutputs(repoRoot, 'T-265-current');
        assert.ok(fs.existsSync(scratch));

        fs.writeFileSync(queuePath, queue.replace('IN_PROGRESS', 'DONE'));
        const result = cleanupTerminalReviewTempOutputs(repoRoot, 'T-265-current');
        assert.equal(result.stale_deleted_paths.length, 1);
        assert.ok(!fs.existsSync(scratch));
        assert.ok(fs.existsSync(path.join(events, 'T-265-sibling.jsonl')));
    });

    it('deletes only the scratch files that certainly belong to the closed task', (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-neighbours-'));
        t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
        const scratchRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'tmp', 'reviews');
        fs.mkdirSync(path.join(scratchRoot, '..', '..', 'task-events'), { recursive: true });
        const row = (taskId: string) => `| ${taskId} | IN_PROGRESS | P2 | review | Title | test | 2026-11-25 | balanced | note |\n`;
        fs.writeFileSync(path.join(repoRoot, 'TASK.md'), '# TASK.md\n\n## Active Queue\n'
            + '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |\n'
            + '|---|---|---|---|---|---|---|---|---|\n'
            + row('T-954') + row('T-954-3') + row('T-954-backend') + row('T-954-security'));
        const remainingAfterClosing = (taskId: string, names: string[], ageHours = 0): string[] => {
            for (const name of names) {
                const filePath = path.join(scratchRoot, name);
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                fs.writeFileSync(filePath, 'draft\n');
                const written = new Date(Date.now() - ageHours * 60 * 60 * 1000);
                fs.utimesSync(filePath, written, written);
            }
            const result = cleanupTerminalReviewTempOutputs(repoRoot, taskId);
            assert.deepEqual(result.errors, []);
            const remaining = names.filter((name) => fs.existsSync(path.join(scratchRoot, name)));
            assert.equal(result.retained_paths?.length, remaining.length);
            fs.rmSync(scratchRoot, { recursive: true, force: true });
            return remaining;
        };

        const ownOfParent = ['T-954/code/review-output.md', 'T-954/notes/T-954-3-draft.md', 'T-954-code-output.md',
            'T-954-draft.md', 'shared/T-954-notes.md'];
        const foreignToParent = ['T-954-3/code/T-954-3-draft.md', 'T-954-3-code-output.md', 'T-954-3-draft.md', 'T-954-3.md',
            'T-954-4-draft.md', 'T-954-F1-draft.md', 'T-954-backend-draft.md', 'T-954-backend.md'];
        assert.deepEqual(remainingAfterClosing('T-954', [...ownOfParent, ...foreignToParent]), foreignToParent);
        assert.deepEqual(remainingAfterClosing('T-954-3', ['T-954-3/code/review-output.md', 'T-954-3-draft.md',
            'T-954-3-code-output.md', 'T-954-draft.md']), ['T-954-draft.md']);
        // With T-954 active the name also fits its custom review type `backend-code`, so only the directory is certain.
        assert.deepEqual(remainingAfterClosing('T-954-backend', ['T-954-backend/code/review-output.md',
            'T-954-backend-code-output.md']), ['T-954-backend-code-output.md']);
        assert.deepEqual(remainingAfterClosing('T-954-Backend', ['T-954-backend-code-output.md']), ['T-954-backend-code-output.md']);
        // The removal of files older than a day keeps the same names of active tasks.
        assert.deepEqual(remainingAfterClosing('T-954', ['T-954-security.md', 'T-954-3.md', 'T-999-code-output.md'], 25),
            ['T-954-security.md', 'T-954-3.md']);
    });

    it('accepts regular task-owned runtime reviewer scratch paths', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-owned-'));
        try {
            const candidatePath = path.join(
                repoRoot,
                'garda-agent-orchestrator',
                'runtime',
                'tmp',
                'reviews',
                'T-265-safe',
                'code',
                'reviewer-launch.json'
            );
            fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
            fs.writeFileSync(candidatePath, '{}\n', 'utf8');

            assert.equal(isTaskOwnedReviewTempPath(repoRoot, 'T-265-safe', candidatePath), true);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('rejects explicit legacy task-owned review temp paths', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-legacy-'));
        try {
            const candidatePath = path.join(repoRoot, '.review-temp', 'T-265-legacy', 'code', 'reviewer-launch.json');
            fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
            fs.writeFileSync(candidatePath, '{}\n', 'utf8');

            assert.equal(isTaskOwnedReviewTempPath(repoRoot, 'T-265-legacy', candidatePath), false);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('rejects task-owned reviewer scratch paths that escape through symlinked directories', (t) => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-link-'));
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-temp-outside-'));
        try {
            const taskRoot = path.join(
                repoRoot,
                'garda-agent-orchestrator',
                'runtime',
                'tmp',
                'reviews',
                'T-265-link'
            );
            fs.mkdirSync(taskRoot, { recursive: true });
            fs.writeFileSync(path.join(outsideRoot, 'reviewer-launch.json'), '{}\n', 'utf8');
            const linkedDirPath = path.join(taskRoot, 'code');
            try {
                fs.symlinkSync(outsideRoot, linkedDirPath, process.platform === 'win32' ? 'junction' : 'dir');
            } catch (error) {
                t.skip(`directory symlink creation unavailable in this environment: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }

            const candidatePath = path.join(linkedDirPath, 'reviewer-launch.json');

            assert.equal(isTaskOwnedReviewTempPath(repoRoot, 'T-265-link', candidatePath), false);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
            fs.rmSync(outsideRoot, { recursive: true, force: true });
        }
    });
});
