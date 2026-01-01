import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { isCompletionFinalizationInterrupted } from '../../../../src/gates/next-step/next-step-preflight-recovery';

const TASK = 'T-INTERRUPTED';

test('only a DONE status recorded last by the gate counts as an interrupted completion', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-interrupted-completion-'));
    try {
        const eventsRoot = path.join(root, 'runtime', 'task-events');
        const interrupted = () => isCompletionFinalizationInterrupted(eventsRoot, TASK);
        const record = (type: string, details: Record<string, unknown> = {}) =>
            appendTaskEvent(root, TASK, type, 'PASS', type, details, { actor: 'gate', eventsRoot });

        assert.equal(interrupted(), false, 'No history.');
        record('DOC_IMPACT_ASSESSED');
        assert.equal(interrupted(), false, 'A row marked DONE by hand leaves no status event.');
        record('STATUS_CHANGED', { previous_status: 'IN_REVIEW', new_status: 'DONE' });
        assert.equal(interrupted(), true);
        record('COMPLETION_GATE_FAILED');
        assert.equal(interrupted(), false, 'The gate went on after the status event.');
        record('STATUS_CHANGED', { previous_status: 'DECOMPOSED', new_status: 'DONE' });
        assert.equal(interrupted(), false, 'A parent closed through its children has its own acceptance.');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
