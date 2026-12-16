import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    resolveReviewRemediationImpactAnalysis
} from '../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-impact-analysis';
import {
    buildPassedReviewRemediationRecovery,
    IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT
} from '../../../../src/gates/next-step/next-step-scope-change-after-review';

const AFFECTED = 'src/reports/summary-report.ts';

function analysis(fileReference: string): string {
    return [
        `Reviewer finding: the code review found a stale label in ${fileReference}.`,
        `Intended fix: correct the label text in ${fileReference} without changing its inputs.`,
        `Affected files and contracts: ${fileReference} is the only affected file and its exported contract is unchanged.`,
        'API/runtime/artifact/test impact: no API, runtime or artifact change; one focused test covers the label.',
        'Possible side effects: none, because only a printed label changes and no caller parses it.',
        'Required targeted checks: run the focused report unit test and the report integration test.',
        'Scope or review-type changes: none, because the fix stays inside the reviewed file and lane.',
        'Related blocker or follow-up decision: none, because the finding is fixed inside this task.'
    ].join(' ');
}

describe('restart-review-cycle impact analysis path guidance', () => {
    it('rejects a bare file name and says that a repository-relative path is required', () => {
        assert.throws(() => resolveReviewRemediationImpactAnalysis('.', { impactAnalysis: analysis('summary-report.ts') }, [AFFECTED]),
            /affected file by its repository-relative path \(a file name alone does not match\): src\/reports\/summary-report\.ts/u);
    });

    it('accepts the full repository-relative path', () => {
        const result = resolveReviewRemediationImpactAnalysis('.', { impactAnalysis: analysis(AFFECTED) }, [AFFECTED]);
        assert.equal(result.status, 'RECORDED');
        assert.deepEqual(result.affected_files, [AFFECTED]);
    });

    it('asks the navigator caller for the repository-relative path, not just a file', () => {
        assert.match(IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT, /at least 120 characters total/u);
        assert.match(IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT, /repository-relative path.*not only its file name/u);
        const recovery = buildPassedReviewRemediationRecovery({ originReviewType: 'code', passedReviewTypes: ['code'], command: 'restart' });
        assert.ok(recovery.label.includes(`(${IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT})`));
    });
});
