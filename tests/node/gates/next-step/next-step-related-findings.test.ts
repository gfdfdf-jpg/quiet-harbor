import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { createWalkTemplate, walkTask } from '../../synthetic/engine/navigator-walk';
import { removeWalkDirectory } from '../../synthetic/engine/walk-checkpoint';

it('a fresh delta reviewer can verify a reused finding before grouped closeout', { timeout: 1_800_000 }, async () => {
    const template = await createWalkTemplate(process.cwd());
    let confirmed = false;
    try {
        const result = await walkTask(template, {
            id: 'cross-lane-recheck',
            edits: [{ path: 'src/app.ts', append: '// Product change.\n' }, { path: 'tests/app.test.ts', append: '// Regression.\n' }],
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
                confirmed = true;
            }
        });
        assert.equal(result.outcome, 'done', result.detail);
        assert.ok(confirmed);
        assert.deepEqual(result.reviewsByLane, { code: 1, test: 2 });
        assert.ok(!result.steps.some(step => step.gate === 'materialize-review-follow-up-tasks'));
    } finally { removeWalkDirectory(template); }
});
