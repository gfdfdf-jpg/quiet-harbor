import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { DEFAULT_BUNDLE_NAME } from '../../../src/core/constants';
import { rebuildTaskIndex } from '../../../src/gate-runtime/reviews-index';
import { readImmutableTaskTimelineEventWindow } from '../../../src/gates/next-step/next-step-review-timeline-evidence';
import { appendEvent } from '../gates/next-step/next-step-full-suite-fixtures';

const ids = ['T-008-1', 'T-008-1-1', 'T-008-1-F1', 'T-008-1-ui'];

test('review contexts and follow-up artifacts stay with the exact task across nested IDs', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-owners-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const suffixes = ['code-review-context.json', 'test-findings-follow-ups.json', 'api.md'];
    for (const id of ids) {
        for (const suffix of suffixes) fs.writeFileSync(path.join(root, `${id}-${suffix}`), JSON.stringify({ task_id: id }));
    }
    for (const id of ids) {
        const index = rebuildTaskIndex(root, id);
        assert.deepEqual(index.entries.map(entry => entry.fileName).sort(), suffixes.map(suffix => `${id}-${suffix}`).sort());
    }
});

test('a descendant receipt cannot replace an absent parent receipt', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-receipt-owners-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    for (const id of ids.slice(1)) {
        fs.writeFileSync(path.join(root, `${id}-code-receipt.json`), JSON.stringify({ task_id: id }));
    }
    assert.deepEqual(rebuildTaskIndex(root, ids[0]).entries, []);
    for (const id of ids.slice(1)) {
        assert.deepEqual(rebuildTaskIndex(root, id).entries.map(entry => entry.fileName), [`${id}-code-receipt.json`]);
    }
});

test('task event windows isolate parent and descendant review events in both directions', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-event-owners-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const eventsRoot = path.join(root, DEFAULT_BUNDLE_NAME, 'runtime', 'task-events');
    fs.mkdirSync(eventsRoot, { recursive: true });
    for (const id of ids) appendEvent(root, id, 'REVIEW_RECORDED', 'PASS', { task_id: id, review_type: 'code' });
    for (const id of ids) {
        const window = readImmutableTaskTimelineEventWindow(eventsRoot, id);
        assert.equal(window.invalidJson, false);
        assert.deepEqual(window.events.map(event => event.details), [{ task_id: id, review_type: 'code' }]);
    }
});
