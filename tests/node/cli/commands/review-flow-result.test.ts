import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    publishFailedReviewGate,
    publishPassedReviewGate,
    type ReviewGateDecision,
    type ReviewGateRun
} from '../../../../src/cli/commands/gate-flows/review/review-flow-result';

/** A run whose timeline cannot be written, because its orchestrator root is a file. */
function createRunWithBrokenTimeline(t: TestContext) {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-flow-result-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const orchestratorRoot = path.join(repoRoot, 'orchestrator-file');
    fs.writeFileSync(orchestratorRoot, 'not a directory', 'utf8');
    const run: ReviewGateRun = {
        repoRoot,
        orchestratorRoot,
        taskId: 'T-result',
        preflightPath: 'T-result-preflight.json',
        mode: 'FULL_PATH',
        metricsPath: path.join(repoRoot, 'metrics.jsonl'),
        outputFiltersPath: path.join(repoRoot, 'missing-filters.json'),
        budgetTokens: null,
        emitMetrics: true
    };
    const decision = {
        evidencePath: path.join(repoRoot, 'T-result-review-gate.json'),
        compileGateEvidence: { status: 'PASS' },
        evidence: {
            required_reviews: { code: true },
            artifact_evidence: { compaction_warning_count: 0 },
            review_authorship_attestation: {}
        }
    } as unknown as ReviewGateDecision & { evidencePath: string };
    // Storage health metrics are appended to the same file.
    const readGateStatuses = () => fs.readFileSync(run.metricsPath, 'utf8').trim().split('\n')
        .map((line) => JSON.parse(line) as { event_type: string; status: string })
        .filter((event) => event.event_type === 'review_gate_check')
        .map((event) => event.status);
    return { run, decision, readGateStatuses };
}

test('a failed review gate leaves no evidence artifact when its timeline event cannot be appended', (t) => {
    const { run, decision, readGateStatuses } = createRunWithBrokenTimeline(t);
    assert.throws(
        () => publishFailedReviewGate(run, decision, [], ['A violation.']),
        /^Error: required-reviews-check failed because mandatory lifecycle event 'REVIEW_GATE_FAILED' could not be appended\. /u
    );
    assert.deepEqual(readGateStatuses(), ['FAILED']);
    assert.equal(fs.existsSync(decision.evidencePath), false);
});

test('a passed review gate leaves no evidence artifact when its timeline event cannot be appended', (t) => {
    const { run, decision, readGateStatuses } = createRunWithBrokenTimeline(t);
    assert.throws(
        () => publishPassedReviewGate(run, decision, []),
        /^Error: required-reviews-check failed because mandatory lifecycle event 'REVIEW_GATE_PASSED' could not be appended\. /u
    );
    assert.deepEqual(readGateStatuses(), ['PASSED']);
    assert.equal(fs.existsSync(decision.evidencePath), false);
});
