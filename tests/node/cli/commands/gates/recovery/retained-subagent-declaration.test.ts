import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { readRetainedSubagentDeclaration } from '../../../../../../src/cli/commands/gate-flows/recovery/review-cycle-restart-startup';
import { emitHandshakeDiagnosticsEvent } from '../../../../../../src/gate-runtime/timeline/lifecycle-event-diagnostics';

const TASK = 'T-RETAINED';

test('a restart reuses the reviewer answer of the last recorded handshake only when that handshake passed', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-retained-declaration-'));
    try {
        const bundle = path.join(root, 'garda-agent-orchestrator');
        const reviews = path.join(bundle, 'runtime', 'reviews');
        fs.mkdirSync(reviews, { recursive: true });
        const timeline = path.join(bundle, 'runtime', 'task-events', `${TASK}.jsonl`);
        const read = () => readRetainedSubagentDeclaration(root, TASK, timeline);
        const handshake = (passed: boolean) => emitHandshakeDiagnosticsEvent(bundle, TASK, 'Codex', 'bundle', 'garda', passed);

        assert.equal(read(), undefined, 'Nothing was ever answered.');
        handshake(true);
        assert.equal(read(), 'yes', 'The report is lost, its passed event is not.');
        const report = path.join(reviews, `${TASK}-handshake.json`);
        fs.writeFileSync(report, '{');
        assert.equal(read(), 'yes', 'A damaged report counts as lost.');
        fs.writeFileSync(report, JSON.stringify({ task_id: 'T-OTHER' }));
        assert.equal(read(), undefined, 'A readable report that does not fit is not replaced by the event.');
        fs.unlinkSync(report);
        handshake(false);
        assert.equal(read(), undefined, 'The later answer "no" wins.');
        handshake(true);
        fs.appendFileSync(timeline, '{broken\n');
        assert.equal(read(), undefined, 'A damaged timeline proves nothing.');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
