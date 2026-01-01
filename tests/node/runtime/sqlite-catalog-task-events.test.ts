import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { appendTaskEvent } from '../../../src/gate-runtime/task-events';
import { buildCanonicalCatalogProjection } from '../../../src/runtime/sqlite-catalog';

const TASK_ID = 'T-2000-1';

test('review events without a declared attempt id open, continue and number attempts per review type', () => {
    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gao-catalog-attempts-'));
    const append = (eventType: string, reviewType: string, attemptId?: string): void => {
        appendTaskEvent(workspaceRoot, TASK_ID, eventType, 'PASS', `${eventType}.`, {
            review_type: reviewType,
            ...(attemptId ? { reviewer_launch_attempt_id: attemptId } : {})
        }, { passThru: true, lowNoiseRuntimeWrites: true });
    };
    try {
        fs.writeFileSync(path.join(workspaceRoot, 'MANIFEST.md'), '# Test bundle\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, 'VERSION'), '1.2.0-test\n', 'utf8');
        fs.writeFileSync(path.join(workspaceRoot, 'TASK.md'), [
            '# Tasks',
            '',
            '## Active Queue',
            '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
            '|---|---|---|---|---|---|---|---|---|',
            `| ${TASK_ID} | 🟨 IN_PROGRESS | P1 | runtime/catalog | Attempts | agent | 2026-08-03 | balanced | - |`,
            ''
        ].join('\n'), 'utf8');
        fs.mkdirSync(path.join(workspaceRoot, 'runtime', 'task-events'), { recursive: true });

        append('REVIEWER_DELEGATION_STARTED', 'code');
        append('REVIEWER_LAUNCH_PREPARED', 'code');
        append('REVIEWER_DELEGATION_STARTED', 'code');
        append('REVIEW_RECORDED', 'code');
        append('REVIEWER_LAUNCH_PREPARED', 'code');
        append('REVIEWER_DELEGATION_STARTED', 'code', 'attempt-never-opened');
        append('REVIEW_RECORDED', 'security');
        append('REVIEWER_LAUNCH_PREPARED', 'code', `${TASK_ID}:code:1`);
        append('REVIEWER_LAUNCH_COMPLETED', 'code');

        const { projection } = buildCanonicalCatalogProjection(workspaceRoot);
        assert.deepEqual(
            projection.reviewAttempts.map((attempt) => [
                attempt.attemptId, attempt.attemptNumber, attempt.status, attempt.verdict,
                attempt.provenance.sourceSequence
            ]),
            [
                [`${TASK_ID}:code:1`, 1, 'launched', 'PASS', 9],
                [`${TASK_ID}:code:2`, 2, 'prepared', null, 5],
                [`${TASK_ID}:security:1`, 1, 'completed', 'PASS', 7]
            ]
        );
        assert.deepEqual(
            projection.reviewReceipts
                .map((receipt) => [receipt.attemptId, receipt.provenance.sourceSequence])
                .sort((left, right) => Number(left[1]) - Number(right[1])),
            [[`${TASK_ID}:code:1`, 4], [`${TASK_ID}:security:1`, 7]]
        );
    } finally {
        fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
});
