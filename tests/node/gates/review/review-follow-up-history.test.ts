import assert from 'node:assert/strict';
import * as path from 'node:path';
import test from 'node:test';

import * as queue from '../../../../src/gates/review/review-follow-up-queue';
import * as history from '../../../../src/gates/review/review-follow-up-history';
import * as artifactIdentity from '../../../../src/gates/review/review-follow-up-artifact-identity';
import * as obligations from '../../../../src/gates/review/review-follow-up-obligations';
import * as readers from '../../../../src/gates/next-step/next-step-review-artifact-readers';

const REPO_ROOT = path.resolve('absent-follow-up-history-workspace');
const RETAINED_REVIEW = { receipt_sha256: 'a'.repeat(64), cycle_id: 'b'.repeat(64) };

function resolveRetained(artifact: Record<string, unknown>) {
    return history.resolveRetainedGroupedObligations({
        repoRoot: REPO_ROOT,
        taskId: 'T-100',
        reviewType: 'code',
        followUpArtifactPath: path.join(REPO_ROOT, 'reviews', 'T-100-code-findings-follow-ups.json'),
        artifact
    });
}

test('keeps the extracted follow-up helpers available from their previous modules', () => {
    assert.equal(readers.resolveFollowUpArtifactPath, history.resolveFollowUpArtifactPath);
    assert.equal(readers.readHistoricalGroupedObligations, history.readHistoricalGroupedObligations);
    assert.equal(readers.resolveRetainedGroupedObligations, history.resolveRetainedGroupedObligations);
    assert.equal(readers.extractParentFollowUpArtifactPaths, artifactIdentity.extractParentFollowUpArtifactPaths);
    assert.equal(readers.retainedItemMatches, obligations.retainedItemMatches);
    assert.equal(queue.normalizeSha256, obligations.normalizeSha256);
});

test('returns no retained obligations for an ungrouped artifact without retained reviews', () => {
    assert.deepEqual(resolveRetained({}), { references: [], obligations: new Map() });
    assert.deepEqual(
        resolveRetained({ materialization_policy: { mode: 'per_finding' } }),
        { references: [], obligations: new Map() }
    );
});

test('rejects retained reviews outside the grouped materialization policy', () => {
    const perFindingPolicy = {
        mode: 'per_finding',
        compile_gate_timestamp: '2026-01-01T00:00:00.000Z',
        snapshot_hash: 'c'.repeat(64)
    };

    assert.equal(resolveRetained({ retained_reviews: [RETAINED_REVIEW] }), null);
    assert.equal(resolveRetained({ retained_reviews: [RETAINED_REVIEW], materialization_policy: perFindingPolicy }), null);
    assert.equal(resolveRetained({ retained_reviews: [], materialization_policy: perFindingPolicy }), null);
});
