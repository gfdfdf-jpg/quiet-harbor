import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it } from 'node:test';

import {
    resolveReviewRemediationImpactAnalysis
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-impact-analysis';
import {
    getReviewRemediationSemanticSignals,
    groupReviewRemediationFiles
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-semantics';
import {
    classifyReviewRemediationFix
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-classification';
import {
    resolveReviewRemediationClassifyChangedFiles
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-remediation-artifacts';
import {
    excludeUnchangedDirtyWorkspaceBaselineFiles
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-shared';
import { fileSha256 } from '../../../../../../src/gates/shared/helpers';
import { DEFAULT_REVIEW_TRIGGER_POLICY } from '../../../../../../src/policy/review-trigger-policy';
import type {
    ReviewRemediationImpactAnalysis,
    ReviewRemediationScopeBoundary
} from '../../../../../../src/cli/commands/gate-flows/recovery/recovery-flow-types';

const TEST_FILE = 'tests/recovery/remediation.test.ts';

function buildImpactAnalysis(summary: string): ReviewRemediationImpactAnalysis {
    return {
        status: 'RECORDED',
        source: 'inline',
        summary,
        required_topics: [],
        affected_files: [TEST_FILE]
    };
}

describe('cli/commands/gate-flows/recovery remediation units', () => {
    it('reopens only the test review for large fixture edits while shared test code reopens refactor', () => {
        for (const [file, expected] of [
            ['tests/fixtures/orders.json', ['test']],
            ['tests/expected/x.json', ['test']],
            ['tests/test_data/x.csv', ['test']],
            ['tests/fixtures/load-orders.py', ['refactor', 'test']],
            ['tests/fixtures/jest.config.json', ['refactor', 'test']],
            ['tests/e2e/cypress.json', ['refactor', 'test']],
            ['tests/fixtures/shared/orders.json', ['refactor', 'test']]
        ] as const) {
            const result = classifyReviewRemediationFix({
                status: 'OK', previousChangedFiles: [file], currentChangedFiles: [file],
                expandedFiles: [], expandedNonTestFiles: [], allowedTestOnlyExpansionFiles: []
            }, ['code', 'refactor', 'test'], { ...buildImpactAnalysis(`Fix the test coverage in ${file}.`), affected_files: [file] },
            ['(^|/)tests?/'], undefined, { changedFileStats: { [file]: { changed_lines: 200 } },
                testRefactorStructuralPathRegexes: [...DEFAULT_REVIEW_TRIGGER_POLICY.test_refactor_structural_path_regexes,
                    '(^|/)fixtures/shared/'] });
            assert.deepEqual(result.invalidated_review_types, expected, file);
        }
    });

    it('keeps refactor for data a project refactor pattern names and for renames into data', () => {
        const classify = (file: string, options: { refactor?: string[]; renamed?: boolean; lines?: number } = {}) => classifyReviewRemediationFix({
            status: 'OK', previousChangedFiles: [file], currentChangedFiles: [file],
            expandedFiles: [], expandedNonTestFiles: [], allowedTestOnlyExpansionFiles: []
        }, ['code', 'refactor', 'test'], { ...buildImpactAnalysis(`Fix the test coverage in ${file}.`), affected_files: [file] },
        ['(^|/)tests?/'], options.renamed
            ? { git_change_classification: { file_classifications: [{ path: file, change_kind: 'renamed' }] } } : undefined,
        { changedFileStats: { [file]: { changed_lines: options.lines ?? 200 } },
            refactorPathRegexes: options.refactor ?? [...DEFAULT_REVIEW_TRIGGER_POLICY.refactor_path_regexes] }).invalidated_review_types;
        // A project's own refactor pattern wins over the test data exemption; the default patterns do not.
        for (const [file, pattern] of [['tests/fixtures/contracts/order.json', '(^|/)tests/fixtures/contracts/'],
            ['tests/samples/orders.tsv', '(^|/)samples/']] as const) {
            assert.deepEqual(classify(file), ['test'], file);
            assert.deepEqual(classify(file, { refactor: [...DEFAULT_REVIEW_TRIGGER_POLICY.refactor_path_regexes, pattern] }),
                ['refactor', 'test'], file);
            // Below the line threshold the project pattern still reopens the refactor review.
            assert.deepEqual(classify(file, { lines: 3 }), ['test'], file);
            assert.deepEqual(classify(file, { lines: 3, refactor: [...DEFAULT_REVIEW_TRIGGER_POLICY.refactor_path_regexes, pattern] }),
                ['refactor', 'test'], file);
        }
        // Test code keeps the line threshold: a project refactor pattern alone does not reopen a passed refactor review.
        const projectRefactor = [...DEFAULT_REVIEW_TRIGGER_POLICY.refactor_path_regexes, '.*'];
        assert.deepEqual(classify('tests/samples/orders.test.ts', { lines: 3, refactor: projectRefactor }), ['test']);
        assert.deepEqual(classify('tests/samples/orders.test.ts', { refactor: projectRefactor }), ['refactor', 'test']);
        // Changed files list only the new side of a rename: code renamed into a data path keeps the review.
        assert.deepEqual(classify('tests/fixtures/orders.txt'), ['test']);
        assert.deepEqual(classify('tests/fixtures/orders.txt', { renamed: true }), ['refactor', 'test']);
        // Data renamed into code is judged by its code side.
        assert.deepEqual(classify('tests/helpers/orders.py', { renamed: true }), ['refactor', 'test']);
    });

    it('reopens refactor for structural test operations above the frozen threshold', () => {
        for (const operation of ['deleted', 'type_changed']) {
            const boundary: ReviewRemediationScopeBoundary = {
                status: 'OK', previousChangedFiles: [TEST_FILE], currentChangedFiles: [TEST_FILE],
                expandedFiles: [], expandedNonTestFiles: [], allowedTestOnlyExpansionFiles: []
            };
            const result = classifyReviewRemediationFix(boundary, ['code', 'refactor', 'test'],
                buildImpactAnalysis(`Reviewer finding and intended fix affect only ${TEST_FILE}; test impact is isolated and runtime behavior is unchanged.`),
                ['(^|/)tests?/'], { git_change_classification: {
                    file_classifications: [{ path: TEST_FILE, change_kind: operation }]
                } }, {
                    testRefactorChangedLinesThreshold: 20,
                    changedFileStats: { [TEST_FILE]: { changed_lines: 32 } }
                });
            assert.deepEqual(result.invalidated_review_types, ['refactor', 'test'], operation);
            assert.deepEqual(result.preserved_review_types, ['code'], operation);
            assert.equal(result.evidence.test_refactor_trigger_reason, 'structural_test_file_operation');
            assert.equal(result.evidence.test_refactor_changed_lines_threshold, 20);
            assert.equal(result.evidence.test_refactor_changed_lines_total, 32);
        }
    });
    it('blocks reuse when remediation expands non-test scope beyond the failed review', () => {
        const scopeBoundary: ReviewRemediationScopeBoundary = {
            status: 'BLOCKED',
            previousChangedFiles: [TEST_FILE],
            currentChangedFiles: [TEST_FILE, 'src/outside.ts'],
            expandedFiles: ['src/outside.ts'],
            expandedNonTestFiles: ['src/outside.ts'],
            allowedTestOnlyExpansionFiles: []
        };

        const classification = classifyReviewRemediationFix(scopeBoundary, ['code', 'test']);

        assert.equal(classification.scope_category, 'expanded_non_test_blocked');
        assert.equal(classification.blocked_before_reuse, true);
        assert.deepEqual(classification.invalidated_review_types, ['code', 'test']);
        assert.deepEqual(classification.preserved_review_types, []);
    });

    it('invalidates all required lanes when evidence-only remediation names an unknown lane', () => {
        const scopeBoundary: ReviewRemediationScopeBoundary = {
            status: 'OK',
            previousChangedFiles: [TEST_FILE],
            currentChangedFiles: [],
            expandedFiles: [],
            expandedNonTestFiles: [],
            allowedTestOnlyExpansionFiles: []
        };

        const classification = classifyReviewRemediationFix(
            scopeBoundary,
            ['code', 'test'],
            undefined,
            [],
            undefined,
            { reviewEvidenceOnly: true, remediationReviewType: 'db' }
        );

        assert.equal(classification.category, 'review_evidence_only');
        assert.match(classification.rationale, /review type is missing or not required/u);
        assert.equal(classification.non_test_review_reuse_candidate, false);
        assert.deepEqual(classification.invalidated_review_types, ['code', 'test']);
        assert.deepEqual(classification.preserved_review_types, []);
    });

    it('normalizes and validates inline remediation impact analysis', () => {
        const summary = [
            `Reviewer finding: the failed test review identified missing recovery coverage in ${TEST_FILE}.`,
            `Intended fix: add assertions only in ${TEST_FILE} for the failed recovery branch.`,
            `Affected files and contracts: ${TEST_FILE} is the only affected file and production contracts are unchanged.`,
            'API/runtime/artifact/test impact: test impact is limited to recovery assertions; API, runtime, and artifacts stay unchanged.',
            'Possible side effects: an incorrect scope classification could relaunch unrelated review lanes.',
            'Required targeted checks: run the focused remediation unit target and the recovery integration target.',
            'Scope or review-type changes: the remediation remains in test scope and only the failed test lane must rerun.',
            'Related blocker or follow-up decision: no separate follow-up is needed because the finding is fixed in scope.'
        ].join(' ');

        const result = resolveReviewRemediationImpactAnalysis(
            '.',
            { impactAnalysis: summary },
            [TEST_FILE]
        );

        assert.equal(result.source, 'inline');
        assert.deepEqual(result.affected_files, [TEST_FILE]);
        assert.match(result.summary, /only affected file/u);
    });

    it('rejects remediation impact-analysis files outside the repository root', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-remediation-repo-'));
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-remediation-outside-'));
        const outsidePath = path.join(outsideRoot, 'impact-analysis.json');
        fs.writeFileSync(outsidePath, '{}\n', 'utf8');

        try {
            assert.throws(
                () => resolveReviewRemediationImpactAnalysis(
                    repoRoot,
                    { impactAnalysisPath: outsidePath },
                    []
                ),
                /must stay inside the repository root/u
            );
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
            fs.rmSync(outsideRoot, { recursive: true, force: true });
        }
    });

    it('separates remediation file groups and ignores negated source mentions', () => {
        const scopeBoundary: ReviewRemediationScopeBoundary = {
            status: 'OK',
            previousChangedFiles: ['src/app.ts', TEST_FILE],
            currentChangedFiles: ['src/app.ts', TEST_FILE],
            expandedFiles: [],
            expandedNonTestFiles: [],
            allowedTestOnlyExpansionFiles: []
        };
        const impactAnalysis = buildImpactAnalysis(
            `Reviewer finding and intended fix affect ${TEST_FILE}; no changes to src/app.ts; ` +
            'test impact is isolated, runtime behavior stays unchanged, and focused validation covers the scope.'
        );

        assert.deepEqual(
            groupReviewRemediationFiles(
                ['src/app.ts', TEST_FILE, 'docs/recovery.md', 'runtime/reviews/result.json'],
                ['(^|/)tests?/']
            ),
            {
                source: ['src/app.ts'],
                test: [TEST_FILE],
                docs: ['docs/recovery.md'],
                runtime_artifact: ['runtime/reviews/result.json']
            }
        );
        assert.deepEqual(
            getReviewRemediationSemanticSignals(
                scopeBoundary,
                impactAnalysis,
                ['(^|/)tests?/']
            ),
            {
                category: 'test_coverage_only',
                matchedSignals: ['test-only impact analysis files'],
                rationale: 'remediation impact analysis names only classifier-recognized test files inside the previous failed-review scope',
                changedFiles: [TEST_FILE],
                scopeSource: 'impact_analysis_files'
            }
        );
    });

    it('reopens refactor above threshold when fallback has no source proof despite test-only prose', () => {
        const scopeBoundary: ReviewRemediationScopeBoundary = {
            status: 'OK',
            previousChangedFiles: [TEST_FILE],
            currentChangedFiles: [TEST_FILE],
            expandedFiles: [],
            expandedNonTestFiles: [],
            allowedTestOnlyExpansionFiles: []
        };
        const classification = classifyReviewRemediationFix(
            scopeBoundary,
            ['code', 'refactor', 'test'],
            buildImpactAnalysis(
                `Reviewer finding and intended fix affect only ${TEST_FILE}; test impact is isolated and runtime behavior stays unchanged.`
            ),
            ['(^|/)tests?/'],
            undefined,
            {
                testRefactorChangedLinesThreshold: 20,
                testRefactorStructuralPathRegexes: [],
                changedFileStats: { [TEST_FILE]: { changed_lines: 21 } }
            }
        );

        assert.equal(classification.category, 'test_coverage_only');
        assert.deepEqual(classification.invalidated_review_types, ['refactor', 'test']);
        assert.deepEqual(classification.preserved_review_types, ['code']);
        assert.equal(classification.evidence.test_refactor_trigger_reason, 'test_changed_lines_threshold_without_source_proof');
        assert.equal(classification.evidence.test_refactor_changed_lines_total, 21);
    });

    it('invalidates only the failed lane for review-evidence-only remediation', () => {
        const scopeBoundary: ReviewRemediationScopeBoundary = {
            status: 'OK',
            previousChangedFiles: ['src/app.ts', TEST_FILE],
            currentChangedFiles: [],
            expandedFiles: [],
            expandedNonTestFiles: [],
            allowedTestOnlyExpansionFiles: []
        };
        const classification = classifyReviewRemediationFix(
            scopeBoundary,
            ['api', 'code', 'performance', 'refactor', 'security', 'test'],
            buildImpactAnalysis(
                'Reviewer finding: delegated API review evidence cited a line outside the current file. ' +
                'Intended fix: replace only that reviewer output; source, runtime, API, and test behavior remain unchanged.'
            ),
            ['(^|/)tests?/'],
            undefined,
            {
                reviewEvidenceOnly: true,
                remediationReviewType: 'api'
            }
        );

        assert.equal(classification.category, 'review_evidence_only');
        assert.deepEqual(classification.invalidated_review_types, ['api']);
        assert.deepEqual(classification.preserved_review_types, [
            'code',
            'performance',
            'refactor',
            'security',
            'test'
        ]);
        assert.equal(classification.non_test_review_reuse_candidate, true);
        assert.equal(classification.test_review_reuse_candidate, true);
    });

    it('excludes only unchanged dirty-workspace baseline files from evidence-only live scope', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-remediation-baseline-'));
        const taskFile = 'src/app.ts';
        const baselineFile = 'tests/user-change.test.ts';
        const absoluteBaselinePath = path.join(repoRoot, ...baselineFile.split('/'));
        fs.mkdirSync(path.dirname(absoluteBaselinePath), { recursive: true });
        fs.writeFileSync(absoluteBaselinePath, 'user-owned baseline\n', 'utf8');
        const baseline = {
            schema_version: 1,
            captured_at_utc: '2026-08-14T00:00:00.000Z',
            changed_files: [baselineFile],
            file_hashes: {
                [baselineFile]: fileSha256(absoluteBaselinePath)
            }
        };

        try {
            assert.deepEqual(
                excludeUnchangedDirtyWorkspaceBaselineFiles(
                    repoRoot,
                    [taskFile, baselineFile],
                    baseline
                ),
                [taskFile]
            );

            fs.writeFileSync(absoluteBaselinePath, 'later mutation\n', 'utf8');
            assert.deepEqual(
                excludeUnchangedDirtyWorkspaceBaselineFiles(
                    repoRoot,
                    [taskFile, baselineFile],
                    baseline
                ),
                [taskFile, baselineFile]
            );
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('builds refresh classification scope from prior, replay, expansion, and explicit files', () => {
        const changedFiles = resolveReviewRemediationClassifyChangedFiles(
            {
                plannedChangedFiles: ['src/app.ts'],
                changedFiles: ['tests\\recovery\\existing.test.ts'],
                detectionSource: 'explicit_changed_files'
            },
            {
                status: 'OK',
                previousChangedFiles: ['src/app.ts'],
                currentChangedFiles: ['src/app.ts', TEST_FILE],
                expandedFiles: [TEST_FILE],
                expandedNonTestFiles: [],
                allowedTestOnlyExpansionFiles: [TEST_FILE]
            },
            ['docs/recovery.md']
        );

        assert.deepEqual(changedFiles, [
            'docs/recovery.md',
            'src/app.ts',
            'tests/recovery/existing.test.ts',
            TEST_FILE
        ]);
    });
});
