import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { resolveTaskResetScope } from '../../../../src/cli/commands/gate-flows/task/task-reset-scope';
import type * as reviewArtifacts from '../../../../src/gate-runtime/review/review-artifacts';
import { parseReviewArtifactFileName } from '../../../../src/gate-runtime/reviews-index';
import { appendMandatoryTaskEvent } from '../../../../src/gate-runtime/task-events';
import type * as taskEventIo from '../../../../src/gate-runtime/timeline/task-events-io';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { getTaskModeEvidence, getTaskModeEvidenceViolations } from '../../../../src/gates/task-mode';
import { readRestorableTaskMode, restoreTaskMode } from '../../../../src/gates/task-mode/task-mode-copy';
import { applyStoragePolicy, loadStoragePolicy } from '../../../../src/lifecycle/cleanup/cleanup-storage-policy';
import {
    createTempRepo, dropRecordedTaskModeDigest, initializeGitRepo, runEnterTaskMode, seedInitAnswers, writeBalancedProfilesConfig
} from '../../cli/commands/gate-test-helpers';

const TASK_ID = 'T-900-copy';

function enteredRepo(enterNow = true) {
    const repoRoot = createTempRepo();
    fs.writeFileSync(path.join(repoRoot, '.gitignore'), 'TASK.md\ngarda-agent-orchestrator/runtime/\n', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), [
        '| ID | Status | Priority | Area | Title | Assignee | Updated | Profile | Notes |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        `| ${TASK_ID} | TODO | P1 | app | Keep the entry artifact | unassigned | 2026-07-21 | default | |`
    ].join('\n'), 'utf8');
    seedInitAnswers(repoRoot);
    writeBalancedProfilesConfig(repoRoot);
    initializeGitRepo(repoRoot);
    const runtime = path.join(repoRoot, 'garda-agent-orchestrator/runtime');
    const reviews = path.join(runtime, 'reviews'), artifact = path.join(reviews, TASK_ID + '-task-mode.json');
    const enter = (options: Record<string, unknown> = {}) => runEnterTaskMode({
        repoRoot, taskId: TASK_ID, taskSummary: 'Keep the exact entry artifact', plannedChangedFiles: ['src/app.ts'], ...options });
    if (enterNow) enter();
    const timeline = path.join(runtime, 'task-events', TASK_ID + '.jsonl');
    const lastEntry = () => fs.readFileSync(timeline, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
        .filter(event => event.event_type === 'TASK_MODE_ENTERED').at(-1);
    const copies = () => (fs.existsSync(reviews) ? fs.readdirSync(reviews) : []).filter(name => /-task-mode-[a-f0-9]{64}\.json$/u.test(name)).sort();
    return { repoRoot, runtime, reviews, artifact, timeline, enter, lastEntry, copies,
        remove: () => fs.rmSync(repoRoot, { recursive: true, force: true }) };
}
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

test('an older copy of the artifact is replaced by the bytes of the latest signed entry', { concurrency: false }, () => {
    const repo = enteredRepo();
    try {
        const older = fs.readFileSync(repo.artifact);
        assert.equal(repo.lastEntry().details.artifact_sha256, sha256(older));
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null, 'an intact artifact needs no restore');
        repo.enter({ upgradeExistingTaskMode: true, plannedChangedFiles: ['src/app.ts', 'src/extra.ts'] });
        const latest = fs.readFileSync(repo.artifact);
        assert.equal(repo.lastEntry().details.artifact_sha256, sha256(latest));
        assert.deepEqual(repo.copies(), [older, latest].map(bytes => `${TASK_ID}-task-mode-${sha256(bytes)}.json`).sort());

        fs.writeFileSync(repo.artifact, older);
        const evidence = getTaskModeEvidence(repo.repoRoot, TASK_ID);
        assert.equal(evidence.evidence_status, 'EVIDENCE_PLANNED_SCOPE_MISMATCH');
        assert.match(getTaskModeEvidenceViolations(evidence).join(' '), /Run next-step: it restores the exact task-mode entry/u);
        const lost = readRestorableTaskMode(repo.repoRoot, TASK_ID);
        assert.ok(lost);
        assert.equal(lost.sha256, sha256(latest));
        assert.equal(restoreTaskMode(repo.repoRoot, TASK_ID, { sha256: lost.sha256, damagedSha256: null }), false,
            'a file that changed since the inspection is not replaced');
        assert.deepEqual(fs.readFileSync(repo.artifact), older);
        assert.equal(restoreTaskMode(repo.repoRoot, TASK_ID, lost), true);
        assert.deepEqual(fs.readFileSync(repo.artifact), latest);
        assert.equal(getTaskModeEvidence(repo.repoRoot, TASK_ID).evidence_status, 'PASS');
    } finally { repo.remove(); }
});

test('only a copy proven by the signed history restores a lost artifact', { concurrency: false }, () => {
    const repo = enteredRepo();
    try {
        const bytes = fs.readFileSync(repo.artifact), copy = path.join(repo.reviews, repo.copies()[0]);
        const history = fs.readFileSync(repo.timeline, 'utf8');
        fs.unlinkSync(repo.artifact);
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID)?.damagedSha256, null);

        fs.appendFileSync(copy, '\n');
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null, 'changed copy');
        const forged = Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString('utf8')), effective_depth: 1 }));
        fs.writeFileSync(path.join(repo.reviews, `${TASK_ID}-task-mode-${sha256(forged)}.json`), forged);
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null, 'a self-consistent copy the history does not name');

        fs.writeFileSync(copy, bytes);
        fs.writeFileSync(repo.timeline, history.replaceAll(sha256(bytes), sha256(forged)));
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null, 'edited history');
        fs.writeFileSync(repo.timeline, history);
        assert.deepEqual(readRestorableTaskMode(repo.repoRoot, TASK_ID)?.bytes, bytes);
        fs.unlinkSync(copy);
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null, 'lost copy');
    } finally { repo.remove(); }
});

test('reset removes the copy with the artifact and retention keeps both', { concurrency: false }, () => {
    const repo = enteredRepo();
    try {
        const [copy] = repo.copies(), artifact = path.basename(repo.artifact);
        for (const name of [copy, copy + '.gz']) {
            assert.deepEqual(parseReviewArtifactFileName(name), { taskId: TASK_ID, artifactType: name.slice(TASK_ID.length + 1) });
        }
        const scope = resolveTaskResetScope({ taskId: TASK_ID, repoRoot: repo.repoRoot, reviewsRoot: repo.reviews,
            eventsRoot: path.join(repo.runtime, 'task-events') });
        assert.ok(scope.reviewArtifactNames.includes(artifact) && scope.reviewArtifactNames.includes(copy), scope.reviewArtifactNames.join(', '));
        const policy = loadStoragePolicy(path.dirname(repo.runtime));
        for (const retentionMode of ['summary', 'full'] as const) {
            const result = applyStoragePolicy(repo.reviews, { ...policy, retentionMode }, new Set());
            assert.ok(result.preserved.includes(artifact) && result.preserved.includes(copy), retentionMode);
        }
    } finally { repo.remove(); }
});

test('a later publication failure ends the entry, a refused attempt does not', { concurrency: false }, () => {
    const repo = enteredRepo();
    try {
        const fail = (details: Record<string, unknown>) => appendMandatoryTaskEvent(
            path.dirname(repo.runtime), TASK_ID, 'TASK_MODE_ENTRY_FAILED', 'FAIL', 'Entry failed.', details);
        fs.unlinkSync(repo.artifact);
        fail({ attempt_id: '00000000-0000-4000-8000-000000000000', reason: 'the attempt was refused before it wrote anything' });
        assert.ok(readRestorableTaskMode(repo.repoRoot, TASK_ID), 'the earlier entry still stands');
        fail({ reason: 'protected authority was not published' });
        assert.equal(repo.copies().length, 1, 'the copy survived the failed entry');
        assert.equal(readRestorableTaskMode(repo.repoRoot, TASK_ID), null);
        const step = resolveNextStep({ taskId: TASK_ID, repoRoot: repo.repoRoot });
        assert.equal(step.next_gate, 'task-reset', step.reason);
        assert.match(step.reason, /protected authority was not published/u);
        assert.equal(fs.existsSync(repo.artifact), false);
    } finally { repo.remove(); }
});

for (const custom of [false, true]) {
    test(`a changed but valid ${custom ? 'custom-path ' : ''}artifact is noticed by its recorded digest`, { concurrency: false }, () => {
        const repo = enteredRepo(false);
        const artifact = custom ? path.join(repo.reviews, TASK_ID + '-custom-entry.json') : repo.artifact;
        const evidence = () => getTaskModeEvidence(repo.repoRoot, TASK_ID, artifact);
        const next = () => resolveNextStep({ taskId: TASK_ID, repoRoot: repo.repoRoot });
        try {
            repo.enter({ requestedDepth: 3, effectiveDepth: 3, ...(custom ? { artifactPath: artifact } : {}) });
            assert.equal(evidence().evidence_status, 'PASS');
            const entry = JSON.parse(fs.readFileSync(artifact, 'utf8'));
            assert.equal(entry.effective_depth, 3);
            fs.writeFileSync(artifact, JSON.stringify({ ...entry, effective_depth: 1 }) + '\n');
            assert.equal(evidence().evidence_status, 'EVIDENCE_ARTIFACT_DIGEST_MISMATCH');
            assert.match(getTaskModeEvidenceViolations(evidence()).join(' '), /is not the artifact its TASK_MODE_ENTERED event recorded.*Run next-step/u);

            if (!custom) {
                const restore = next();
                assert.equal(restore.next_gate, 'next-step-effect', restore.reason);
                assert.match(restore.reason, /Restore the exact task-mode entry/u);
            }
            for (const name of repo.copies()) fs.unlinkSync(path.join(repo.reviews, name));
            const stop = next();
            assert.equal(stop.next_gate, 'task-reset', stop.reason);
            assert.match(stop.reason, /No kept copy matches the entry recorded in the task history\./u);
            assert.match(stop.reason, /Ask the operator to preserve the task evidence/u);
            assert.doesNotMatch(stop.reason, /Run next-step/u);

            dropRecordedTaskModeDigest(repo.repoRoot, TASK_ID);
            assert.equal(evidence().evidence_status, 'PASS', 'an entry of an earlier version behaves as before');
            assert.notEqual(next().next_gate, 'task-reset');
        } finally { repo.remove(); }
    });
}

test('a failed entry leaves no copy, and a copy that cannot be written only costs a warning', { concurrency: false }, t => {
    const artifacts = require('../../../../src/gate-runtime/review/review-artifacts') as typeof reviewArtifacts;
    const events = require('../../../../src/gate-runtime/timeline/task-events-io') as typeof taskEventIo;
    const write = artifacts.writeReviewArtifactJson, append = events.appendMandatoryTaskEvent;
    const failWrite = (matches: (file: string) => boolean) => t.mock.method(artifacts, 'writeReviewArtifactJson',
        (...args: Parameters<typeof write>) => {
            if (matches(args[0])) throw new Error('fixture: the disk refused the write');
            return write(...args);
        });
    const isCopy = (file: string) => /-task-mode-[a-f0-9]{64}\.json$/u.test(file);
    const repo = enteredRepo(false);
    try {
        const canonical = failWrite(file => file === repo.artifact);
        assert.throws(() => repo.enter(), /the disk refused the write/u);
        canonical.mock.restore();
        assert.deepEqual([fs.existsSync(repo.artifact), repo.copies()], [false, []], 'canonical write failed');

        const event = t.mock.method(events, 'appendMandatoryTaskEvent', (...args: Parameters<typeof append>) => {
            if (args[2] === 'TASK_MODE_ENTERED') throw new Error('fixture: no event');
            return append(...args);
        });
        assert.throws(() => repo.enter(), /'TASK_MODE_ENTERED' could not be appended/u);
        event.mock.restore();
        assert.deepEqual([fs.existsSync(repo.artifact), repo.copies()], [false, []], 'event append failed');

        const warn = t.mock.method(console, 'warn', () => undefined);
        const copy = failWrite(isCopy);
        assert.equal(repo.enter().exitCode, 0);
        copy.mock.restore();
        const warnings = warn.mock.calls.map(call => String(call.arguments[0])).join('\n');
        warn.mock.restore();
        assert.match(warnings, /Warning: no copy of the task-mode artifact could be kept\. .*the disk refused the write/u);
        assert.deepEqual(repo.copies(), []);
        assert.equal(getTaskModeEvidence(repo.repoRoot, TASK_ID).evidence_status, 'PASS');
    } finally { repo.remove(); }
});
