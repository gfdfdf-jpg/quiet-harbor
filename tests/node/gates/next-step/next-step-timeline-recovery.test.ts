import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createNextStepEffectPlanner } from '../../../../src/gates/next-step/next-step-effects';
import type { NextStepResolutionContext } from '../../../../src/gates/next-step/next-step-resolution-context';
import { resolveLostTimelineRoute } from '../../../../src/gates/next-step/next-step-timeline-recovery';

test('the reset of a lost history names the events and reviews roots that were inspected', t => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-lost-history-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const eventsRoot = path.join(repoRoot, 'custom', 'task-events');
    const route = resolveLostTimelineRoute({
        repoRoot, eventsRoot, reviewsRoot: path.join(repoRoot, 'custom', 'reviews'), taskId: 'T-1', cliPrefix: 'garda',
        taskEventsPath: path.join(eventsRoot, 'T-1.jsonl'), preflight: { effective_review_snapshot: {} }
    } as unknown as NextStepResolutionContext, createNextStepEffectPlanner(), 'IN_PROGRESS');
    assert.ok(route);
    const roots = /--events-root "custom\/task-events" --reviews-root "custom\/reviews" --repo-root "\."/u;
    assert.match(route.reason, roots);
    assert.match(route.reason, /repair rebuild-indexes --confirm --target-root "\."/u);
    assert.match(route.commands[0].command, roots);
});
