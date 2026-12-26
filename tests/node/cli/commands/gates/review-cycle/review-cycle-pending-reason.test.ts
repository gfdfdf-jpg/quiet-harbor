import test from 'node:test';
import assert from 'node:assert/strict';
import { describePendingReason } from '../../../../../../src/cli/commands/gate-flows/recovery/review-cycle-dependency-block';

const BLOCK = "Review context cannot be built because required trust-boundary analysis is 'invalid'. ";
const STALE_CHECKLIST = 'Latest quality-checklist timeline binding is stale for the current preflight hash. '
    + 'Quality-checklist artifact is missing or stale for the current preflight hash. '
    + 'Quality-checklist validation phases are missing, changed or stale for the current canonical obligations. '
    + 'Declared validation phases require bound structure and genuine current execution before review.';

test('a checklist that still describes the files before the repair is reported as the ordinary next step', () => {
    const reason = describePendingReason(`${BLOCK}${STALE_CHECKLIST}`);
    assert.match(reason ?? '', /quality checklist is recorded for them next/u);
    assert.doesNotMatch(reason ?? '', /invalid|cannot be built/u);
});

test('every other pending reason stays as it was recorded', () => {
    for (const reason of [`${BLOCK}Applicable trust-boundary analysis has no quality-checklist artifact. `
        + 'Latest quality-checklist timeline binding is stale for the current preflight hash.',
        `${BLOCK}${STALE_CHECKLIST} Cannot bind source`,
        `${BLOCK}Approved executable identity changed ${STALE_CHECKLIST}`, `${BLOCK}`,
        "ReviewType 'test' is blocked until upstream reviews pass for the current cycle: code", null]) {
        assert.equal(describePendingReason(reason), reason);
    }
});
