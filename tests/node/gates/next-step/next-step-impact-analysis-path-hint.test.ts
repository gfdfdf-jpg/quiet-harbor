import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    resolveReviewRemediationImpactAnalysis
} from '../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-impact-analysis';
import {
    buildPassedReviewRemediationRecovery,
    IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT,
    IMPACT_ANALYSIS_NONE_FORMAT
} from '../../../../src/gates/next-step/next-step-scope-change-after-review';

const AFFECTED = 'src/reports/summary-report.ts';
const JUSTIFIED_NONE = 'Possible side effects: none, because only a printed label changes and no caller parses it.';

function analysisLines(fileReference: string, sideEffects = JUSTIFIED_NONE): string[] {
    return [
        `Reviewer finding: the code review found a stale label in ${fileReference}.`,
        `Intended fix: correct the label text in ${fileReference} without changing its inputs.`,
        `Affected files and contracts: ${fileReference} is the only affected file and its exported contract is unchanged.`,
        'API/runtime/artifact/test impact: no API, runtime or artifact change; one focused test covers the label.',
        sideEffects,
        'Required targeted checks: run the focused report unit test and the report integration test.',
        'Scope or review-type changes: none, because the fix stays inside the reviewed file and lane.',
        'Related blocker or follow-up decision: none, because the finding is fixed inside this task.'
    ];
}

function analysis(fileReference: string): string {
    return analysisLines(fileReference).join(' ');
}

/** Clauses separated as the guidance template separates them, so each topic is checked on its own clause. */
function separatedAnalysis(sideEffects: string): string {
    return analysisLines(AFFECTED, sideEffects).join('; ');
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

    it('shows the explained none format and a repository-relative path example in the first hint', () => {
        assert.equal(IMPACT_ANALYSIS_NONE_FORMAT, 'none, because <task-specific explanation>');
        assert.ok(IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT.includes(`write ${IMPACT_ANALYSIS_NONE_FORMAT}, not a bare none`));
        assert.match(IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT, /such as src\/module\/file\.ts/u);
    });

    it('rejects an empty analysis with the same guidance as the first hint', () => {
        assert.throws(() => resolveReviewRemediationImpactAnalysis('.', { impactAnalysis: '' }, [AFFECTED]),
            (error: unknown) => {
                const message = String(error);
                assert.ok(message.includes(`(${IMPACT_ANALYSIS_LENGTH_AND_PATH_HINT})`), message);
                assert.match(message, /analysis must be at least 120 characters/u);
                assert.match(message, /analysis is missing topic: possible side effects/u);
                assert.match(message, /affected file by its repository-relative path.*src\/reports\/summary-report\.ts/u);
                return true;
            });
    });

    it('rejects a bare none and names the explained none format', () => {
        assert.throws(() => resolveReviewRemediationImpactAnalysis('.',
            { impactAnalysis: separatedAnalysis('Possible side effects: none.') }, [AFFECTED]),
        /analysis topic 'possible side effects' needs task-specific detail\. If it does not apply, write "none, because <task-specific explanation>"/u);
    });

    it('rejects the none format copied with its unreplaced placeholder', () => {
        assert.throws(() => resolveReviewRemediationImpactAnalysis('.',
            { impactAnalysis: separatedAnalysis(`Possible side effects: ${IMPACT_ANALYSIS_NONE_FORMAT}.`) }, [AFFECTED]),
        /analysis must replace help\/command placeholders with task-specific text/u);
    });

    it('accepts an explained none beside the affected repository-relative path', () => {
        const result = resolveReviewRemediationImpactAnalysis('.', { impactAnalysis: separatedAnalysis(JUSTIFIED_NONE) }, [AFFECTED]);
        assert.equal(result.status, 'RECORDED');
        assert.deepEqual(result.affected_files, [AFFECTED]);
    });
});
