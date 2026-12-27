import test from 'node:test';
import assert from 'node:assert/strict';
import {
    alignReviewCategoryNames, buildReviewCoverageContract, getPreparedReviewCoverageContractViolations
} from '../../../../src/gates/review/review-coverage-contract';
import { validateReviewCoverageLedger } from '../../../../src/gates/review/review-coverage-ledger';
import { buildReviewerFindingsPromptContractMarkdown } from '../../../../src/gates/review/reviewer-findings-prompt-contract';

const FILE = 'src/widget.ts';
const contract = buildReviewCoverageContract({ reviewType: 'code', changedFiles: [FILE] });
const SECURITY = 'CATEGORY-INPUT-VALIDATION';

test('a report that leaves a mandatory category out is invalid and gets the question of every missing category', () => {
    const report = (change: (id: string) => object | null) => validateReviewCoverageLedger(JSON.stringify({
        findings: { critical: [], high: [], medium: [], low: [] },
        coverage_ledger: { coverage_contract_sha256: contract.contract_sha256, entries: contract.obligations.flatMap(({ id }) => {
            const changed = change(id);
            return changed ? [{ obligation_id: id, evidence: [{ location: `${FILE}:1`,
                observation: `The exported widget factory keeps its argument order for ${id}.` }], finding_ids: [], ...changed }] : [];
        }) }
    }), contract);
    assert.equal(report(() => ({})).status, 'PASS');
    const incomplete = report(id => id === SECURITY ? null : id === 'CATEGORY-TEST-ADEQUACY' ? { evidence: [] } : {});
    assert.equal(incomplete.status, 'FAIL');
    assert.deepEqual(incomplete.violations, [
        `Coverage obligation '${SECURITY}' is omitted. Read the changed code and its tests and answer it with path:line evidence: does the changed `
            + 'code check the type, range, format and size of the values it receives, and what does it do with wrong ones?',
        "Coverage obligation 'CATEGORY-TEST-ADEQUACY' has no concrete evidence. Read the changed code and its tests and answer it with path:line "
            + 'evidence: what do they show about test adequacy?'
    ]);
});

test('finished reviews keep the category names they were recorded with; the obligations stay the same', () => {
    const lane = (reviewType: string) => buildReviewCoverageContract({ reviewType, changedFiles: [FILE], acceptanceCriteria: [
        { text: 'Keep the factory.', source: 'TASK.md', section_sha256: 'c'.repeat(64) }] });
    const names = { code: ['security-input-validation', 'input-validation'], security: ['adversarial-paths', 'wrong-input-handling'] };
    for (const [reviewType, [earlierName, currentName]] of Object.entries(names)) {
        const current = lane(reviewType);
        const recorded = alignReviewCategoryNames({ obligations: [{ kind: 'category', target: earlierName }] }, current);
        assert.equal(recorded.obligation_count, current.obligation_count);
        assert.notEqual(recorded.contract_sha256, current.contract_sha256);
        assert.ok(recorded.obligations.some(item => item.target === earlierName) && !recorded.obligations.some(item => item.target === currentName));
        assert.deepEqual(getPreparedReviewCoverageContractViolations(recorded, current), []);
        assert.deepEqual(alignReviewCategoryNames(current, current), current);
        const reduced = { ...recorded, obligations: recorded.obligations.slice(0, -1) };
        assert.notDeepEqual(getPreparedReviewCoverageContractViolations(reduced, current), [], 'Earlier names never excuse a missing obligation');
    }
    // The hash a release with the earlier names really recorded for this scope.
    assert.equal(alignReviewCategoryNames({ obligations: [{ kind: 'category', target: 'adversarial-paths' }] },
        buildReviewCoverageContract({ reviewType: 'security', changedFiles: [FILE] })).contract_sha256, '4030fe0126862516d0c5cd7e2422903a38f42eaff764e1f09ec8ffb7d5624110');
});

test('every category whose name does not say what to read is explained to its reviewer', () => {
    const explained = (reviewType: string) => {
        const lane = buildReviewCoverageContract({ reviewType, changedFiles: [FILE] });
        const prompt = buildReviewerFindingsPromptContractMarkdown({ taskId: 'T-1', reviewType,
            reviewContextSha256: 'a'.repeat(64), treeStateSha256: 'b'.repeat(64), coverageContract: lane });
        const ids = [...prompt.matchAll(/^(CATEGORY-[A-Z-]+) means: /gmu)].map(match => match[1]);
        assert.equal(prompt.includes('Answer these categories by reading the changed code and its tests.'), ids.length > 0, reviewType);
        for (const id of ids) {
            assert.deepEqual(lane.obligations.find(item => item.id === id),
                { id, kind: 'category', target: id.slice('CATEGORY-'.length).toLowerCase() }, 'The explanation is prompt text only');
        }
        return ids.sort();
    };
    assert.deepEqual(explained('code'), [SECURITY]);
    assert.deepEqual(explained('security'), ['CATEGORY-AUTHORIZATION', 'CATEGORY-EXTERNAL-DATA-CHECKS', 'CATEGORY-INPUT-VALIDATION',
        'CATEGORY-SECRETS-DATA-EXPOSURE', 'CATEGORY-WRONG-INPUT-HANDLING']);
    assert.deepEqual(explained('api'), ['CATEGORY-VALIDATION']);
    assert.deepEqual(explained('dependency'), ['CATEGORY-SECURITY-ADVISORIES']);
    for (const reviewType of ['refactor', 'test', 'db', 'performance', 'infra']) assert.deepEqual(explained(reviewType), [], reviewType);
});
