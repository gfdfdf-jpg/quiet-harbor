import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WalkScenario } from './navigator-walk';
import { readWalkCloseout } from './walk-closeout';

const edits = [{ path: 'src/app.ts', append: '// Product change.\n' }, { path: 'tests/app.test.ts', append: '// Regression.\n' }];
const example = 'guide/README.md';

export const relatedFindingWalk: WalkScenario = {
    id: 'cross-lane-recheck', edits,
    failures: { code: 1, test: 1 }, findingSeverityByLane: { code: 'low', test: 'high' },
    fix: [{ path: 'tests/app.test.ts', append: '// Cover the missing case.\n' }],
    expectedReviews: { code: 1, test: 2 }, expectedModes: ['code:FULL', 'test:FULL', 'test:DELTA'],
    reviewEvidence(report, contextPath) {
        if (report.review_type !== 'test' || report.review_execution?.mode !== 'DELTA') return;
        const context = JSON.parse(readFileSync(contextPath, 'utf8'));
        const prompt = readFileSync(context.rule_context.artifact_path, 'utf8');
        const source = /code:F-001:[a-f0-9]{64}/u.exec(prompt)?.[0];
        const location = report.coverage_ledger.entries.find(e => e.obligation_id.startsWith('FILE-'))?.evidence[0].location;
        assert.ok(source && location, 'Expected a receipt-bound related finding and independent evidence');
        report.resolved_related_findings = [{ source, location }];
    },
    inspectResult(root, result) {
        assert.ok(!result.steps.some(step => step.gate === 'materialize-review-follow-up-tasks'));
        const prefix = join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-');
        const audit = JSON.parse(readFileSync(prefix + 'final-closeout.json', 'utf8')).review_findings_audit;
        assert.equal(audit.disposition_counts.create_follow_up, 0);
        assert.equal(audit.finding_count, 0);
        assert.doesNotMatch(readFileSync(prefix + 'final-user-report.md', 'utf8'), /^code.*: failed/mu);
    }
};

export const plannedDocumentWalk: WalkScenario = {
    id: 'planned-document-after-review', edits,
    async prepare(_root, steps, run) {
        if (!steps.length) await run(['enter-task-mode', '--task-id', 'T-WALK', '--repo-root', '.', '--provider', 'Codex',
            '--entry-mode', 'EXPLICIT_TASK_EXECUTION', '--requested-depth', '2', '--task-summary', 'Add a sample after review',
            ...[...edits.map(edit => edit.path), example].flatMap(file => ['--planned-changed-file', file])]);
    },
    disturbances: [{ kind: 'late-edit', gate: 'project-memory-impact', edit: { path: example, append: 'New example.\n' } }],
    expectedModes: ['code:FULL', 'test:FULL'], expectedReviews: { code: 1, test: 1 },
    inspectResult(root, result) {
        assert.equal(result.steps.filter(step => step.gate === 'compile-gate' && step.exitCode === 0).length, 1);
        assert.ok(!result.steps.some(step => step.gate?.startsWith('restart-')));
        assert.deepEqual(readWalkCloseout(root, 'T-WALK'), [example, ...edits.map(edit => edit.path)]);
    }
};

export const relatedDocumentWalk: WalkScenario = {
    ...relatedFindingWalk, id: 'cross-lane-recheck-with-document',
    prepare: plannedDocumentWalk.prepare, disturbances: plannedDocumentWalk.disturbances,
    async inspectResult(root, result) {
        await relatedFindingWalk.inspectResult!(root, result);
        assert.deepEqual(readWalkCloseout(root, 'T-WALK'), [example, ...edits.map(edit => edit.path)]);
    }
};

export const partialRecheckWalk: WalkScenario = {
    ...relatedFindingWalk, id: 'cross-lane-partial-recheck', findingShapes: { code: { 1: 'medium-and-low' } },
    inspectResult(root, result) {
        assert.equal(result.steps.filter(step => step.gate === 'materialize-review-follow-up-tasks' && step.exitCode === 0).length, 1);
        const path = join(root, 'garda-agent-orchestrator/runtime/reviews/T-WALK-final-closeout.json');
        const audit = JSON.parse(readFileSync(path, 'utf8')).review_findings_audit;
        assert.equal(audit.disposition_counts.create_follow_up, 1);
        assert.equal(audit.finding_count, 1);
        const lane = audit.lanes.find((item: { review_type: string }) => item.review_type === 'code');
        assert.equal(lane.findings[0].id, 'F-002');
        assert.equal(lane.findings[0].follow_up_task_id, 'T-WALK-F1');
    }
};
