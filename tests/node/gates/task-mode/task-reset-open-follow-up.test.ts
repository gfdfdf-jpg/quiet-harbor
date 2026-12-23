import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { runTaskResetCommand } from '../../../../src/cli/commands/gate-flows/task/task-reset-flow';
import { enableTaskResetForTest } from './task-reset-enabled-fixture';

const PARENT = 'T-301';
const FINGERPRINT = 'a'.repeat(64);

function buildRepo(followUpStatus: string | null): { repoRoot: string; eventsRoot: string; reviewsRoot: string; paths: Record<string, string> } {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-reset-open-follow-up-'));
    const eventsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events');
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    fs.mkdirSync(eventsRoot, { recursive: true });
    fs.mkdirSync(reviewsRoot, { recursive: true });
    enableTaskResetForTest(repoRoot);
    const rows = [
        '## Active Queue',
        '',
        '| ID | Status | Priority | Area | Title | Owner | Updated | Profile | Notes |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        `| ${PARENT} | IN_REVIEW | P1 | workflow | Parent | local | 2026-08-20 | balanced | Parent note.${followUpStatus
            ? ` Review follow-up tasks materialized: \`${PARENT}-F1\`; artifact \`runtime/reviews/${PARENT}-code-findings-follow-ups.json\`.` : ''} |`
    ];
    if (followUpStatus) {
        rows.push(`| ${PARENT}-F1 | ${followUpStatus} | P2 | workflow | Deferred findings | local | 2026-08-20 | balanced | Child of \`${PARENT}\`. review_follow_up_group_fingerprint=${FINGERPRINT}. |`);
    }
    rows.push('| T-999 | TODO | P3 | other | Unrelated | local | 2026-08-20 | balanced | Keep. |', '');
    fs.writeFileSync(path.join(repoRoot, 'TASK.md'), rows.join('\n'), 'utf8');
    const paths = {
        timeline: path.join(eventsRoot, `${PARENT}.jsonl`),
        aggregate: path.join(eventsRoot, 'all-tasks.jsonl'),
        preflight: path.join(reviewsRoot, `${PARENT}-preflight.json`),
        followUps: path.join(reviewsRoot, `${PARENT}-code-findings-follow-ups.json`),
        scratch: path.join(repoRoot, '.review-temp', PARENT)
    };
    fs.writeFileSync(paths.timeline, `{"task_id":"${PARENT}","event_type":"COMPILE_GATE_PASSED","outcome":"PASS"}\n`, 'utf8');
    fs.writeFileSync(paths.aggregate, [
        `{"task_id":"${PARENT}","event_type":"COMPILE_GATE_PASSED","outcome":"PASS"}`,
        '{"task_id":"T-999","event_type":"PLAN_CREATED","outcome":"INFO"}', ''
    ].join('\n'), 'utf8');
    fs.writeFileSync(paths.preflight, JSON.stringify({ task_id: PARENT }) + '\n', 'utf8');
    fs.writeFileSync(paths.followUps, JSON.stringify({ task_id: PARENT, review_type: 'code' }) + '\n', 'utf8');
    fs.mkdirSync(paths.scratch, { recursive: true });
    fs.writeFileSync(path.join(paths.scratch, 'context.md'), '# scratch\n', 'utf8');
    return { repoRoot, eventsRoot, reviewsRoot, paths };
}

function discard(fixture: ReturnType<typeof buildRepo>, extra: { dryRun?: boolean; confirm?: boolean } = { confirm: true }) {
    const { repoRoot, eventsRoot, reviewsRoot } = fixture;
    return runTaskResetCommand({ taskId: PARENT, repoRoot, eventsRoot, reviewsRoot, discard: true, ...extra });
}

describe('task-reset --discard with an open generated review follow-up', () => {
    it('keeps the evidence the open follow-up reads and names that follow-up', () => {
        const fixture = buildRepo('TODO');
        try {
            const preview = discard(fixture, { dryRun: true });
            assert.equal(preview.aggregateLinesRemoved, 0);
            assert.ok(!preview.outputLines.some(line => line.startsWith('AggregateLogLinesRemoved:')));
            assert.ok(preview.outputLines.some((line) => line.startsWith(`OpenFollowUpEvidenceKept: ${PARENT}-F1 `)), preview.outputLines.join('\n'));
            const unconfirmed = discard(fixture, {});
            assert.ok(unconfirmed.outputLines.some((line) => line.startsWith(`OpenFollowUpEvidenceKept: ${PARENT}-F1 `)), unconfirmed.outputLines.join('\n'));

            const result = discard(fixture);
            assert.equal(result.outcome, 'RESET_COMPLETE', result.outputLines.join('\n'));
            assert.ok(result.outputLines.some((line) => line.startsWith(`OpenFollowUpEvidenceKept: ${PARENT}-F1 `)), result.outputLines.join('\n'));
            assert.equal(result.aggregateLinesRemoved, 0);
            for (const kept of [fixture.paths.timeline, fixture.paths.preflight, fixture.paths.followUps]) {
                assert.ok(fs.existsSync(kept), `discard must keep ${path.basename(kept)}`);
            }
            assert.match(fs.readFileSync(fixture.paths.aggregate, 'utf8'), new RegExp(`"task_id":"${PARENT}"`, 'u'));
            assert.equal(fs.existsSync(fixture.paths.scratch), false, 'review scratch is still removed');

            const taskMd = fs.readFileSync(path.join(fixture.repoRoot, 'TASK.md'), 'utf8');
            assert.match(taskMd, new RegExp(`\\| ${PARENT} \\| [^|]*DONE`, 'u'));
            assert.match(taskMd, new RegExp(`\\| ${PARENT}-F1 \\| (?:🟦 )?TODO \\|`, 'u'));
            assert.match(taskMd, /Review follow-up tasks materialized:/u);

            const report = JSON.parse(fs.readFileSync(String(result.resetReportPath), 'utf8')) as Record<string, unknown>;
            assert.deepEqual(report.open_follow_up_task_ids_reading_kept_evidence, [`${PARENT}-F1`]);
            assert.ok((report.kept_artifacts as string[]).some((entry) => entry.endsWith(`${PARENT}-code-findings-follow-ups.json`)));
            assert.ok((report.removed_artifacts as string[]).every((entry) => !entry.endsWith('.json') && !entry.endsWith('.jsonl')));
            assert.equal(report.aggregate_lines_removed, 0);
        } finally {
            fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
        }
    });

    it('keeps the evidence for a started follow-up too', () => {
        const fixture = buildRepo('IN_PROGRESS');
        try {
            const result = discard(fixture);
            assert.equal(result.outcome, 'RESET_COMPLETE');
            assert.ok(fs.existsSync(fixture.paths.timeline));
            assert.ok(fs.existsSync(fixture.paths.followUps));
        } finally {
            fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
        }
    });

    it('removes everything as before once the follow-up is done, and for a parent without follow-ups', () => {
        for (const followUpStatus of ['DONE', null]) {
            const fixture = buildRepo(followUpStatus);
            try {
                const result = discard(fixture);
                assert.equal(result.outcome, 'RESET_COMPLETE', result.outputLines.join('\n'));
                assert.ok(!result.outputLines.some((line) => line.startsWith('OpenFollowUpEvidenceKept:')));
                assert.equal(result.aggregateLinesRemoved, 1);
                for (const removed of [fixture.paths.timeline, fixture.paths.preflight, fixture.paths.followUps, fixture.paths.scratch]) {
                    assert.equal(fs.existsSync(removed), false, `discard must remove ${path.basename(removed)}`);
                }
                const report = JSON.parse(fs.readFileSync(String(result.resetReportPath), 'utf8')) as Record<string, unknown>;
                assert.equal('kept_artifacts' in report, false);
            } finally {
                fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
            }
        }
    });

    it('leaves reopen unchanged: the pending follow-up row is rolled back and the evidence removed', () => {
        const fixture = buildRepo('TODO');
        try {
            const { repoRoot, eventsRoot, reviewsRoot } = fixture;
            const result = runTaskResetCommand({ taskId: PARENT, repoRoot, eventsRoot, reviewsRoot, reopen: true, confirm: true });
            assert.equal(result.outcome, 'RESET_COMPLETE', result.outputLines.join('\n'));
            assert.ok(result.outputLines.includes(`PendingFollowUpTasksRemoved: ${PARENT}-F1`));
            assert.ok(!result.outputLines.some((line) => line.startsWith('OpenFollowUpEvidenceKept:')));
            assert.equal(fs.existsSync(fixture.paths.followUps), false);
            assert.equal(fs.existsSync(fixture.paths.timeline), false);
        } finally {
            fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
        }
    });
});
