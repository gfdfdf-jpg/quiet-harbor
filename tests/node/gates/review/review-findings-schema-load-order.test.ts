import test from 'node:test';
import assert from 'node:assert/strict';
// Load order matters: native-case-semantics first reaches review-findings-schema through an import cycle.
import { nativeCaseResolutionJsonSchema } from '../../../../src/gates/review/native-case-semantics';
import { reviewFindingsReportJsonSchema } from '../../../../src/gates/review/review-findings-schema';
import { buildReviewerFindingsOutputTemplateJson } from '../../../../src/gates/review/reviewer-findings-prompt-contract';

test('the findings schema exposes case_resolution when native-case-semantics loads first', () => {
    assert.ok(nativeCaseResolutionJsonSchema);
    assert.equal(reviewFindingsReportJsonSchema.definitions.case_resolution, nativeCaseResolutionJsonSchema);
    assert.ok(JSON.parse(JSON.stringify(reviewFindingsReportJsonSchema)).definitions.case_resolution);
    assert.equal(typeof buildReviewerFindingsOutputTemplateJson, 'function');
});
