import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import test from 'node:test';
import { DEFAULT_OPTIONAL_QUALITY_CHECK_RULES, MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES } from '../../../src/core/optional-quality-check-rules';
import {
    assessTrustBoundaryMatrix, TRUST_BOUNDARY_MATRIX_EXAMPLE, TRUST_BOUNDARY_NEGATIVE_PATH_KINDS
} from '../../../src/core/trust-boundary-analysis';
import {
    LATER_CHECKS_NOTE, TRUST_BOUNDARY_CITED_CASE_RUN_NOTE, TRUST_BOUNDARY_EXAMPLE_NOTE
} from '../../../src/gates/next-step/next-step-quality-checklist-question-reference';
import { buildTrustBoundaryAnalysisMarkdown } from '../../../src/gates/review-context/review-context-trust-boundary-analysis';
import { buildReviewCoverageContract, describeMissingCategory } from '../../../src/gates/review/review-coverage-contract';
import {
    buildReviewerFindingsOutputTemplateJson, buildReviewerFindingsPromptContractMarkdown
} from '../../../src/gates/review/reviewer-findings-prompt-contract';
import { REVIEW_CONTRACTS } from '../../../src/gates/required-reviews/required-reviews-check';

// These words make a reviewer or a main agent take ordinary reading of the change for a request to break into something.
const REMOVED_WORDS = /\b(?:adversar\w*|forg(?:e|ed|ing|ery)|tamper\w*|attack\w*|exploit\w*|probing)\b/iu;
const root = path.resolve(__dirname, '../../../..').replace(/[\\/]\.node-build$/u, '');

function assertPlainWords(label: string, text: string): void {
    assert.equal(REMOVED_WORDS.exec(text)?.[0], undefined, `${label} must say what to read in the change instead of using this word`);
}

function listMarkdown(directory: string): string[] {
    return fs.readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const target = path.join(directory, entry.name);
        return entry.isDirectory() ? listMarkdown(target) : entry.name.endsWith('.md') ? [target] : [];
    });
}

test('generated reviewer prompts, output templates and corrections of every lane use plain words', () => {
    assert.ok(REVIEW_CONTRACTS.length >= 9);
    for (const [reviewType] of REVIEW_CONTRACTS) {
        const coverageContract = buildReviewCoverageContract({ reviewType, changedFiles: ['src/widget.ts', 'package-lock.json', 'tests/widget.test.ts'] });
        const options = { taskId: 'T-1', reviewType, reviewContextSha256: 'a'.repeat(64), treeStateSha256: 'b'.repeat(64), coverageContract };
        assertPlainWords(`${reviewType} prompt`, buildReviewerFindingsPromptContractMarkdown(options));
        assertPlainWords(`${reviewType} output template`, buildReviewerFindingsOutputTemplateJson(options));
        assertPlainWords(`${reviewType} correction`,
            coverageContract.obligations.map(item => describeMissingCategory(item.id)).join('\n'));
    }
});

test('checklist questions, answer refusals and the reviewer handoff of the answer use plain words', () => {
    const configured = JSON.parse(fs.readFileSync(path.join(root, 'template/config/workflow-config.json'), 'utf8')).optional_quality_checks.rules;
    for (const rule of [...DEFAULT_OPTIONAL_QUALITY_CHECK_RULES, ...configured, ...MOVED_GARDA_OPTIONAL_QUALITY_CHECK_CUSTOM_RULES.map(entry => entry.customRule)]) {
        assertPlainWords(`rule ${rule.id}`, [rule.id, rule.title, rule.prompt].join('\n'));
    }
    assertPlainWords('answer notes', [LATER_CHECKS_NOTE, TRUST_BOUNDARY_EXAMPLE_NOTE, TRUST_BOUNDARY_CITED_CASE_RUN_NOTE, ...TRUST_BOUNDARY_NEGATIVE_PATH_KINDS].join('\n'));
    assert.deepEqual(assessTrustBoundaryMatrix(TRUST_BOUNDARY_MATRIX_EXAMPLE).violations, [], 'the shown example is a valid answer');
    for (const matrix of [[], [{}], [{ negative_paths: [{}] }], [{ negative_paths: [{ kind: 'other', scenario: 'x', expected_behavior: 'y', evidence_files: ['tests/a.test.ts#z'] },
        { kind: 'missing', scenario: 'x', expected_behavior: 'y', evidence_files: ['tests/a.test.ts#x'] }] }]]) {
        assertPlainWords('matrix refusal', assessTrustBoundaryMatrix(matrix).violations.join('\n'));
    }
    const analysis: Parameters<typeof buildTrustBoundaryAnalysisMarkdown>[0] = { required: true, status: 'current', applicability_reasons: [],
        rule_id: 'wrong_input_handling', artifact_path: null, artifact_sha256: null, recorded_artifact_sha256: null, binding_event_sha256: null,
        matrix_sha256: null, matrix: [], violations: [] };
    assertPlainWords('matrix handoff', buildTrustBoundaryAnalysisMarkdown(analysis).join('\n'));
});

test('shipped rules and skills use plain words', () => {
    const files = ['template/docs', 'template/skills', 'template/skill-packs'].flatMap(directory => listMarkdown(path.join(root, directory)));
    assert.ok(files.length > 50);
    for (const file of files) assertPlainWords(path.relative(root, file), fs.readFileSync(file, 'utf8'));
});
