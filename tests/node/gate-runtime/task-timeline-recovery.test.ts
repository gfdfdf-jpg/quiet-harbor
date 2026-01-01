import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runGit } from '../../../src/core/git-helpers';
import { resolveClosedReviewAuthentication } from '../../../src/gate-runtime/review/review-closed-cycle-auth';
import { appendMandatoryTaskEvent, appendTaskEvent } from '../../../src/gate-runtime/task-events';
import { assertTimelineNotLost, findUnfinishedTimelineAppend, isUnfinishedAppend, readLostTimelineCopy, restoreLostTimeline, setAsideUnfinishedTimelineAppend }
    from '../../../src/gate-runtime/timeline/task-timeline-recovery';

const TASK = 'T-RECOVER';

/** Appends are signed only when the workspace holds its key, as after the first review. */
function seed(t: TestContext, signed = false): { root: string; file: string; all: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-timeline-recovery-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    if (signed) {
        runGit(root, ['init', '-q']);
        resolveClosedReviewAuthentication(root, true);
    }
    for (const [task, type] of [[TASK, 'TASK_MODE_ENTERED'], ['T-OTHER', 'TASK_MODE_ENTERED'], [TASK, 'RULE_PACK_LOADED'], [TASK, 'PLAN_CREATED']]) {
        assert.equal(appendTaskEvent(root, task, type, 'PASS', 'Grüße', { n: 1 }, { passThru: true })?.commit_status, 'committed');
    }
    const events = path.join(root, 'runtime', 'task-events');
    return { root, file: path.join(events, `${TASK}.jsonl`), all: path.join(events, 'all-tasks.jsonl') };
}

test('only the start of one event is an unfinished append', t => {
    const line = fs.readFileSync(seed(t).file).subarray(0, -1);
    const event = line.subarray(line.lastIndexOf(0x0A) + 1);
    for (let size = 1; size < event.length; size += 1) assert.equal(isUnfinishedAppend(event.subarray(0, size)), true, `prefix of ${size} bytes`);
    assert.equal(isUnfinishedAppend(Buffer.concat([event.subarray(0, 40), Buffer.alloc(9)])), true, 'zero bytes after the cut');
    for (const other of ['', '{bad', '{"a":1}', '{"a":1}{"b"', 'text', '[1,']) assert.equal(isUnfinishedAppend(Buffer.from(other)), false, other);
    assert.equal(isUnfinishedAppend(event), false, 'a complete event');
});

test('an unfinished append is set aside with its bytes and the next event continues the chain', t => {
    const { root, file } = seed(t);
    const complete = fs.readFileSync(file);
    const tail = Buffer.from('{"schema_version":1,"task_id":"T-REC');
    fs.appendFileSync(file, tail);
    const unfinished = findUnfinishedTimelineAppend(file, TASK);
    assert.ok(unfinished);
    assert.equal(setAsideUnfinishedTimelineAppend(file, TASK, unfinished), true);
    assert.ok(fs.readFileSync(file).equals(complete));
    const kept = fs.readdirSync(path.dirname(file)).filter(name => name.startsWith(`${TASK}.jsonl.unfinished-`));
    assert.equal(kept.length, 1);
    assert.ok(fs.readFileSync(path.join(path.dirname(file), kept[0])).equals(tail));
    assert.equal(appendTaskEvent(root, TASK, 'STATUS_CHANGED', 'INFO', 'next', {}, { passThru: true })?.commit_status, 'committed');
});

test('a torn event the signed head covers returns from the shared copy and is never set aside', t => {
    const { file, all } = seed(t, true);
    const history = fs.readFileSync(file);
    const shared = fs.readFileSync(all);
    fs.writeFileSync(file, history.subarray(0, -30));
    const torn = findUnfinishedTimelineAppend(file, TASK);
    assert.ok(torn?.signedCopy);
    assert.ok(torn.signedCopy.equals(history));
    fs.writeFileSync(all, shared.subarray(0, shared.lastIndexOf(0x0A, -2) + 1));
    assert.equal(findUnfinishedTimelineAppend(file, TASK), null, 'signed, but the copy lacks it');
    assert.equal(setAsideUnfinishedTimelineAppend(file, TASK, torn), false);
    fs.writeFileSync(all, shared);
    const head = file.replace(/jsonl$/u, 'cadence-head.json'), certificate = fs.readFileSync(head);
    fs.rmSync(head);
    assert.equal(findUnfinishedTimelineAppend(file, TASK), null, 'the head is lost, but the shared log knows more');
    fs.writeFileSync(head, certificate);
    assert.equal(setAsideUnfinishedTimelineAppend(file, TASK, torn), true);
    assert.ok(fs.readFileSync(file).equals(history));
    fs.appendFileSync(file, '{"schema_version":1,');
    assert.equal(findUnfinishedTimelineAppend(file, TASK)?.signedCopy, null, 'an append the head does not cover');
});

test('damage before the last line keeps the stop', t => {
    const { file } = seed(t);
    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    for (const damaged of [
        [lines[0], '{bad', lines[1], lines[2]], [lines[0], lines[2]], [lines[1], lines[2]],
        [lines[0], lines[1].replace('"n":1', '"n":2'), lines[2]]
    ]) {
        fs.writeFileSync(file, damaged.join('\n') + '\n{"schema_version":1,');
        assert.equal(findUnfinishedTimelineAppend(file, TASK), null);
    }
});

test('a deleted timeline returns only from a complete copy, and no gate starts a second history before that', t => {
    const { root, file, all } = seed(t, true);
    const history = fs.readFileSync(file);
    const shared = fs.readFileSync(all, 'utf8');
    fs.rmSync(file);
    assert.throws(() => appendMandatoryTaskEvent(root, TASK, 'RULE_PACK_LOADED', 'PASS', 'late', {}), /Run next-step/u);
    assert.equal(fs.existsSync(file), false);
    const ledger = path.join(root, 'runtime', 'task-ledger', `${TASK}.json`);
    fs.mkdirSync(path.dirname(ledger));
    fs.writeFileSync(ledger, JSON.stringify({ schema_version: 1, event_source: 'task-history-ledger', task_id: TASK,
        audit_status: 'PASS', verification: { status: 'VERIFIED' } }));
    assert.doesNotThrow(() => assertTimelineNotLost(file, TASK), 'cleanup compacted this history on purpose');
    fs.rmSync(ledger);
    const copy = readLostTimelineCopy(file, TASK);
    assert.ok(copy?.equals(history));
    for (const drop of [0, 1]) {
        const own = shared.split('\n').filter(line => line.includes(`"task_id":"${TASK}"`));
        fs.writeFileSync(all, own.filter((_, index) => index !== drop).join('\n') + '\n');
        assert.equal(readLostTimelineCopy(file, TASK), null, `copy without event ${drop + 1}`);
    }
    fs.writeFileSync(all, shared);
    const head = file.replace(/jsonl$/u, 'cadence-head.json'), certificate = fs.readFileSync(head);
    fs.rmSync(head);
    assert.equal(readLostTimelineCopy(file, TASK), null, 'a copy without the signed head may be older than the lost history');
    fs.writeFileSync(head, certificate);
    assert.equal(restoreLostTimeline(file, TASK, '0'.repeat(64)), false);
    assert.equal(restoreLostTimeline(file, TASK, createHash('sha256').update(history).digest('hex')), true);
    assert.ok(fs.readFileSync(file).equals(history));
});
