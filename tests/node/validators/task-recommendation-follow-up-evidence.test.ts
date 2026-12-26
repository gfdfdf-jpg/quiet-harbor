import { withPublishedFollowUp } from './follow-up-publication-fixture';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildAgentInitNextStep } from '../../../src/cli/commands/agent-init';
import { readGroupedFollowUpEntryRefusal } from '../../../src/gates/review/review-follow-up-lineage';
import { sha256JsonPayload } from '../../../src/gates/review/review-follow-up-queue';
import { buildRecommendedNextCommand } from '../../../src/validators/status/status-recommendations';
import { resolveExecutableTaskIdFromQueue } from '../../../src/validators/task-command';

const PARENT = 'T-010';
const FOLLOW_UP = PARENT + '-F1';
const ARTIFACT = 'runtime/reviews/T-010-code-findings-follow-ups.json';
const ORDINARY_ROW = '| T-011 | TODO | P2 | workflow | Ordinary task | local | 2026-01-01 | balanced | No review provenance. |';

function setupWorkspace(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-task-recommendations-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const queuePath = path.join(root, 'TASK.md');
    const snapshotHash = 'a'.repeat(64);
    const cycleId = 'b'.repeat(64);
    const group = sha256JsonPayload({
        schema_version: 1,
        parent_task_id: PARENT,
        snapshot_hash: snapshotHash,
        cycle_id: cycleId,
        materialization_mode: 'grouped_by_parent'
    });
    const pathRef = String.fromCharCode(96) + ARTIFACT + String.fromCharCode(96);
    function writeQueueWithParent(parentNotes: string, ...rows: string[]) {
        fs.writeFileSync(queuePath, [
            '# TASK.md', '', '## Active Queue',
            '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
            '|---|---|---|---|---|---|---|---|---|',
            '| T-010 | DONE | P1 | workflow | Parent | local | 2026-01-01 | balanced | ' + parentNotes + ' |',
            ...rows, ''
        ].join('\n'), 'utf8');
    }
    return {
        root,
        queuePath,
        writeQueueWithParent,
        writeQueue(...rows: string[]) { writeQueueWithParent('Parent task completed.', ...rows); },
        followUpRow: [
            '| ' + FOLLOW_UP + ' | TODO | P1 | workflow | Deferred finding | local | 2026-01-01 | balanced |',
            'review_follow_up_group_fingerprint=' + group + '.',
            'review_follow_up_snapshot_sha256=' + snapshotHash + '.',
            'review_follow_up_cycle=' + cycleId + '.',
            'review_follow_up_lane_binding=code:1:' + 'c'.repeat(64) + ':' + 'd'.repeat(64) + '.',
            'review_follow_up_lane_artifact=code:' + pathRef + '. |'
        ].join(' ')
    };
}

function statusRecommendation(root: string): string {
    return buildRecommendedNextCommand({
        readyForTasks: true, resolvedTargetRoot: root, bundlePath: root,
        parityResult: { isStale: false } as Parameters<typeof buildRecommendedNextCommand>[0]['parityResult'],
        protectedManifestAssessment: null, primaryInitializationComplete: true,
        agentInitializationPendingReason: null, bundlePresent: true, initAnswersPresent: true,
        initAnswersError: null, initAnswersPath: undefined
    });
}

function initRecommendation(root: string): string {
    return buildAgentInitNextStep({
        readyForTasks: true, targetRoot: root, bundleRoot: root
    } as Parameters<typeof buildAgentInitNextStep>[0]);
}

test('status and agent-init skip unavailable follow-up evidence and recommend an ordinary task', (t) => {
    const ws = setupWorkspace(t);
    ws.writeQueue(ws.followUpRow, ORDINARY_ROW);
    const queueBytes = fs.readFileSync(ws.queuePath);
    assert.equal(resolveExecutableTaskIdFromQueue(ws.root), 'T-011');
    const status = statusRecommendation(ws.root);
    const init = initRecommendation(ws.root);
    assert.equal(init, 'Next: ' + status);
    assert.match(status, /Execute task T-011 from TASK\.md/u);
    assert.doesNotMatch(status, /Execute task T-010-F1/u);
    assert.match(status, /T-010-F1.+code: runtime\/reviews\/T-010-code-findings-follow-ups\.json/isu);
    assert.match(status, /restore the original verified evidence/iu);
    assert.deepEqual(fs.readFileSync(ws.queuePath), queueBytes);
    assert.equal(fs.existsSync(path.join(ws.root, 'runtime')), false);

    const unboundRow = '| T-010-F1 | TODO | P1 | workflow | Deferred finding | local | 2026-01-01 | balanced | No lane binding. |';
    const tick = String.fromCharCode(96);
    const testReport = 'runtime/reviews/T-010-test-findings-follow-ups.json';
    const linked = 'Review follow-up tasks materialized: ' + tick + FOLLOW_UP + tick
        + '; artifact ' + tick + testReport + tick + '.';
    for (const [notes, target] of [
        [linked, 'Check test: ' + testReport + '.'],
        ['No lane links.', 'Check parent review evidence: runtime/reviews.']
    ]) {
        ws.writeQueueWithParent(notes, unboundRow);
        const before = fs.readFileSync(ws.queuePath);
        assert.equal(resolveExecutableTaskIdFromQueue(ws.root), null);
        for (const output of [statusRecommendation(ws.root), initRecommendation(ws.root)]) {
            assert.doesNotMatch(output, /Execute task|No executable tasks found/iu);
            assert.match(output, /Follow-up T-010-F1 not recommended/iu);
            assert.ok(output.includes(target), output);
            assert.match(output, /Restore the original verified evidence and retry/iu);
            if (notes !== linked) assert.doesNotMatch(output, /-findings-follow-ups\.json/iu);
        }
        assert.deepEqual(fs.readFileSync(ws.queuePath), before);
        assert.equal(fs.existsSync(path.join(ws.root, 'runtime')), false);
    }
});

test('a replaced follow-up artifact is not a recommendation or a no-work message', async () => {
    let checked = false;
    await withPublishedFollowUp(PARENT, (root, child) => {
        const queue = path.join(root, 'TASK.md');
        const queueBytes = fs.readFileSync(queue);
        const original = fs.readFileSync(child.report);
        assert.equal(readGroupedFollowUpEntryRefusal(root, child.id, child.notes), null);
        assert.equal(resolveExecutableTaskIdFromQueue(root), child.id);
        assert.match(statusRecommendation(root), /Execute task T-010-F1/u);

        const replacement = '{"test":"different report bytes"}\n';
        fs.writeFileSync(child.report, replacement);
        assert.ok(readGroupedFollowUpEntryRefusal(root, child.id, child.notes));
        assert.equal(resolveExecutableTaskIdFromQueue(root), null);
        const output = statusRecommendation(root);
        assert.doesNotMatch(output, /Execute task|No executable tasks found/u);
        assert.match(output, /T-010-F1.+code:.+runtime\/reviews\/T-010-code-findings-follow-ups\.json/isu);
        assert.equal(fs.readFileSync(child.report, 'utf8'), replacement);

        fs.unlinkSync(child.report);
        assert.ok(readGroupedFollowUpEntryRefusal(root, child.id, child.notes));
        assert.equal(resolveExecutableTaskIdFromQueue(root), null);
        const relativeReport = path.relative(root, child.report).split(path.sep).join('/');
        for (const missing of [statusRecommendation(root), initRecommendation(root)]) {
            assert.doesNotMatch(missing, /Execute task|No executable tasks found/iu);
            assert.match(missing, /Follow-up T-010-F1 not recommended/iu);
            assert.ok(missing.includes('code: missing (' + relativeReport + ')'), missing);
            assert.ok(missing.includes('Check code: ' + relativeReport + '.'), missing);
            assert.match(missing, /Restore the original reports from the same parent review cycle/iu);
        }
        assert.equal(fs.existsSync(child.report), false);
        assert.deepEqual(fs.readFileSync(queue), queueBytes);
        fs.writeFileSync(child.report, original);
        assert.equal(readGroupedFollowUpEntryRefusal(root, child.id, child.notes), null);
        assert.equal(resolveExecutableTaskIdFromQueue(root), child.id);
        assert.match(statusRecommendation(root), /Execute task T-010-F1/u);
        assert.match(initRecommendation(root), /Execute task T-010-F1/u);
        assert.deepEqual(fs.readFileSync(queue), queueBytes);
        checked = true;
    });
    assert.ok(checked, 'The fixture must exercise the live publication, loss, replacement and recovery checks.');
});

test('an ordinary task stays recommended without recovery guidance', (t) => {
    const ws = setupWorkspace(t);
    ws.writeQueue(ORDINARY_ROW);
    assert.equal(resolveExecutableTaskIdFromQueue(ws.root), 'T-011');
    const status = statusRecommendation(ws.root);
    assert.match(status, /^Execute task T-011 from TASK\.md/u);
    assert.doesNotMatch(status, /follow-up|restore/iu);
});
