

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { invocationFileExists, readInvocationTextFile } from '../../../src/core/invocation-file-observation';
import { withInvocationReadObservation } from '../../../src/core/invocation-read-observation';
import { appendTaskEvent, readTaskTimelineFileSnapshot, withTaskTimelineReadSnapshot } from '../../../src/gate-runtime/task-events';
import { readReviewArtifactJsonSnapshot, withReviewArtifactReadSnapshot } from '../../../src/gate-runtime/review-artifacts';
import { readJsonFile } from '../../../src/core/json';
import { withNextStepMeasurement } from '../../../src/core/next-step-measurement';

function fixture(t: TestContext) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-invocation-snapshots-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const eventsRoot = path.join(root, 'runtime', 'task-events');
    const reviewsRoot = path.join(root, 'runtime', 'reviews');
    fs.mkdirSync(eventsRoot, { recursive: true, mode: 0o700 });
    fs.mkdirSync(reviewsRoot, { recursive: true });
    return { root, eventsRoot, reviewsRoot };
}

test('file checks reuse the current observation and reject a changed result on exit', t => {
    const { reviewsRoot } = fixture(t);
    const file = path.join(reviewsRoot, 'review.json');
    assert.throws(() => withInvocationReadObservation(() => {
        assert.equal(invocationFileExists(file), false);
        fs.writeFileSync(file, '{}');
        assert.equal(invocationFileExists(file), false);
    }), /observation changed/iu);
    assert.throws(() => withInvocationReadObservation(() => {
        assert.equal(invocationFileExists(file), true);
        fs.unlinkSync(file);
        assert.equal(invocationFileExists(file), true);
    }), /observation changed/iu);
    assert.equal(withInvocationReadObservation(() => invocationFileExists(file)), false);
    assert.equal(invocationFileExists(reviewsRoot), false);
});

test('a same-size replacement after the observed read is rejected even with the original mtime', t => {
    const { reviewsRoot } = fixture(t);
    const file = path.join(reviewsRoot, 'record.json');
    fs.writeFileSync(file, '123');
    const before = fs.statSync(file);
    assert.throws(() => withInvocationReadObservation(() => {
        assert.equal(readInvocationTextFile(file), '123');
        const replacement = file + '.new';
        fs.writeFileSync(replacement, '456');
        fs.utimesSync(replacement, before.atime, before.mtime);
        fs.renameSync(replacement, file);
    }), /observation changed/iu);
    assert.equal(withInvocationReadObservation(() => readInvocationTextFile(file)), '456');
});

test('a directory replacement is rejected even when its child is a hard link to the original file', t => {
    const { reviewsRoot } = fixture(t);
    const file = path.join(reviewsRoot, 'record.json');
    fs.writeFileSync(file, '{}');
    const other = reviewsRoot + '.other';
    fs.mkdirSync(other);
    fs.linkSync(file, path.join(other, 'record.json'));
    assert.throws(() => withInvocationReadObservation(() => {
        assert.equal(readInvocationTextFile(file), '{}');
        fs.renameSync(reviewsRoot, reviewsRoot + '.old');
        fs.renameSync(other, reviewsRoot);
    }), /observation changed/iu);
});

function timeline(root: string, taskId: string): string {
    const event = appendTaskEvent(root, taskId, 'TEST_EVENT', 'PASS', 'Observed event', {}, { passThru: true, lowNoiseRuntimeWrites: true });
    assert.equal(event?.commit_status, 'committed');
    return path.join(root, 'runtime', 'task-events', taskId + '.jsonl');
}

test('replacing a timeline file after its snapshot was released is still detected', t => {
    const { root, eventsRoot } = fixture(t), taskId = 'T-A1-TIMELINE';
    const file = timeline(root, taskId);
    assert.throws(() => withInvocationReadObservation(() => {
        withTaskTimelineReadSnapshot(eventsRoot, taskId, () => assert.equal(readTaskTimelineFileSnapshot(file).valid, true));
        const replacement = file + '.replacement';
        fs.writeFileSync(replacement, fs.readFileSync(file), { mode: 0o600 });
        fs.renameSync(replacement, file);
    }), /(?:Task timeline snapshot (?:is unavailable|changed)|Invocation Windows ACL observation changed)/);
});

test('creating a timeline that the command had read as missing is still detected', t => {
    const { eventsRoot } = fixture(t), taskId = 'T-A1-MISSING';
    const file = path.join(eventsRoot, taskId + '.jsonl');
    assert.throws(() => withInvocationReadObservation(() => {
        withTaskTimelineReadSnapshot(eventsRoot, taskId, () => assert.equal(readTaskTimelineFileSnapshot(file).exists, false));
        fs.writeFileSync(file, '{}\n', { mode: 0o600 });
    }), /(?:Task timeline snapshot (?:is unavailable|changed)|Invocation Windows ACL observation changed)/);
});

test('an authenticated append during an open timeline snapshot is accepted and visible', t => {
    const { root, eventsRoot } = fixture(t), taskId = 'T-A1-APPEND';
    const file = timeline(root, taskId);
    assert.doesNotThrow(() => withInvocationReadObservation(() => withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
        const before = readTaskTimelineFileSnapshot(file);
        assert.equal(before.valid, true);
        timeline(root, taskId);
        const after = readTaskTimelineFileSnapshot(file);
        assert.equal(after.valid, true);
        assert.notEqual(after.sha256, before.sha256);
    })));
});

for (const first of ['ordinary', 'snapshot'] as const) {
    test(`review snapshots and ordinary readers share payloads with ${first} admission first`, t => {
        const { reviewsRoot } = fixture(t), file = path.join(reviewsRoot, 'T-A1-code-receipt.json');
        fs.writeFileSync(file, '{"accepted":true}');
        withNextStepMeasurement(() => withInvocationReadObservation(() => {
            const snapshot = () => withReviewArtifactReadSnapshot(reviewsRoot, () => {
                assert.equal(readReviewArtifactJsonSnapshot(file).valid, true);
            });
            if (first === 'ordinary') readJsonFile(file);
            else snapshot();
            for (let repeat = 0; repeat < 3; repeat++) {
                assert.deepEqual(readJsonFile(file), { accepted: true });
                snapshot();
            }
        }), measurement => assert.equal(measurement.work['payload_read:' + file], 1));
        assert.throws(() => withInvocationReadObservation(() => {
            readJsonFile(file);
            fs.writeFileSync(file, '{"accepted":false}');
            withReviewArtifactReadSnapshot(reviewsRoot, () => assert.equal(readReviewArtifactJsonSnapshot(file).valid, false));
        }), /observation changed|snapshot changed/iu);
    });
}

test('changing a review file after its snapshot was released is still detected', t => {
    const { reviewsRoot } = fixture(t), file = path.join(reviewsRoot, 'T-A1-code-receipt.json');
    fs.writeFileSync(file, '{"accepted":true}');
    assert.throws(() => withInvocationReadObservation(() => {
        withReviewArtifactReadSnapshot(reviewsRoot, () => assert.equal(readReviewArtifactJsonSnapshot(file).valid, true));
        fs.writeFileSync(file, '{"accepted":false}');
    }), /Review artifact read snapshot|Invocation file observation changed/);
});

test('creating a review file that the command had read as missing is still detected', t => {
    const { reviewsRoot } = fixture(t), file = path.join(reviewsRoot, 'T-A1-code-receipt.json');
    assert.throws(() => withInvocationReadObservation(() => {
        withReviewArtifactReadSnapshot(reviewsRoot, () => assert.equal(readReviewArtifactJsonSnapshot(file).valid, false));
        fs.writeFileSync(file, '{"accepted":true}');
    }), { message: 'Invocation native realpath changed: ' + file });
});

test('missing and invalid review files read as invalid without failing an unchanged command', t => {
    const { reviewsRoot } = fixture(t), file = path.join(reviewsRoot, 'invalid.json');
    fs.writeFileSync(file, 'invalid JSON');
    assert.doesNotThrow(() => withInvocationReadObservation(() => withReviewArtifactReadSnapshot(reviewsRoot, () => {
        assert.equal(readReviewArtifactJsonSnapshot(file).valid, false);
        assert.equal(readReviewArtifactJsonSnapshot(path.join(reviewsRoot, 'missing.json')).valid, false);
    })));
});






test('an authenticated append after a released timeline snapshot is accepted and visible in the next snapshot', t => {
    const { root, eventsRoot } = fixture(t), taskId = 'T-A1-RELEASED-APPEND';
    const file = timeline(root, taskId);
    assert.doesNotThrow(() => withInvocationReadObservation(() => {
        let before: string | null = null;
        withTaskTimelineReadSnapshot(eventsRoot, taskId, () => { before = readTaskTimelineFileSnapshot(file).sha256; });
        timeline(root, taskId);
        withTaskTimelineReadSnapshot(eventsRoot, taskId, () => {
            const after = readTaskTimelineFileSnapshot(file);
            assert.equal(after.valid, true);
            assert.notEqual(after.sha256, before);
        });
    }));
});




