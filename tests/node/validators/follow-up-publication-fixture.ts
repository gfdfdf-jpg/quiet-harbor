// The synthetic walk requires its observer to load before any navigator modules.
import '../synthetic/engine/walk-route-observer';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { readTaskQueueEntries } from '../../../src/core/task-queue-read';
import { readGroupedPublications } from '../../../src/gates/review/review-follow-up-lineage';
import { createWalkTemplate, walkTask, WALK_TASK_ID } from '../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../synthetic/engine/walk-checkpoint';
import { COVERAGE_WALK_SCENARIOS } from '../synthetic/engine/walk-coverage-scenarios';

/** Run the existing native grouped-publication scenario, then inspect its still-live disposable workspace. */
export async function withPublishedFollowUp(
    parentId: string,
    inspect: (root: string, child: { id: string; notes: string; report: string }) => void
): Promise<void> {
    const base = COVERAGE_WALK_SCENARIOS.find(scenario => scenario.id === 'coverage-review-follow-ups');
    assert.ok(base);
    const template = await createWalkTemplate(process.cwd(), base.fixture);
    try {
        const queue = path.join(template, 'TASK.md');
        const original = fs.readFileSync(queue, 'utf8');
        assert.ok(original.includes('| ' + WALK_TASK_ID + ' |'));
        fs.writeFileSync(queue, original.replace('| ' + WALK_TASK_ID + ' |', '| ' + parentId + ' |'));
        const result = await walkTask(template, {
            ...base, inspectTask: () => parentId,
            inspectResult(root, run) {
                assert.equal(run.outcome, 'done', run.detail);
                assert.ok(run.steps.some(s => s.gate === 'materialize-review-follow-up-tasks' && s.exitCode === 0));
                assert.equal(run.events.filter(e => e.type === 'REVIEW_FOLLOW_UP_CHILD_PUBLISHED').length, 1);
                const id = parentId + '-F1';
                const publication = readGroupedPublications(root, parentId)?.get(id);
                const lane = publication?.lanes.find(entry => entry.review_type === 'code');
                const entry = readTaskQueueEntries(root).get(id);
                assert.ok(lane && entry?.notes, 'The native publisher must provide both the code report and the child row.');
                inspect(root, { id, notes: entry.notes, report: path.join(root, lane.artifact_path) });
            }
        });
        assert.equal(result.outcome, 'done', result.detail);
    } finally { removeWalkDirectory(template); }
}
