import test from 'node:test';
import assert from 'node:assert/strict';
import { handleGate } from '../../../../src/cli/commands/gate-command';
import { buildReviewerTerminalContractLines, REVIEWER_RETURNED_OUTPUT_SAVE_NOTE } from '../../../../src/gates/review/reviewer-execution-contract';

test('input recovery follows the same gate twice without granting permission or replaying writes', async () => {
    const invalid = ['--task-id', 'T-1', '--unknown-option'];
    let flags: string[] = [];
    for (const attempt of [1, 2]) {
        await assert.rejects(handleGate(['compile-gate', ...flags, ...invalid]), (error: Error) => {
            assert.match(error.message, /unknown-option/u);
            const retry = error.message.match(/--gate-retry=([12]):[a-f0-9]+/u);
            assert.ok(retry);
            assert.equal(Number(retry[1]), attempt);
            flags = [retry[0]];
            return true;
        });
        await assert.rejects(handleGate(['classify-change', ...flags, ...invalid]), /Invalid retry/u);
        await assert.rejects(handleGate(['compile-gate', ...flags, '--task-id', 'T-2']), /Invalid retry/u);
    }
    await assert.rejects(handleGate(['compile-gate', ...flags, ...invalid]), /Retry limit reached/u);
    await assert.rejects(handleGate(['compile-gate', flags[0].replace('=2:', '=3:'), ...invalid]), /Invalid retry/u);
});

test('invalid navigator input shows its supported syntax without a gate retry', async () => {
    await assert.rejects(handleGate(['next-step', 'T-1', '--json']), (error: Error) => {
        assert.match(error.message, /Usage: next-step .*--as-json/u);
        assert.doesNotMatch(error.message, /--gate-retry/u);
        return true;
    });
});

test('a corrected gate runs normally and a real validation failure gets no retry hint', async () => {
    let flag = '';
    await assert.rejects(handleGate(['validate-config', '--bundel-root']), (error: Error) => {
        flag = error.message.match(/--gate-retry=1:[a-f0-9]+/u)?.[0] ?? '';
        return Boolean(flag);
    });
    await assert.rejects(handleGate(['validate-config', flag, '--bundle-root', 'missing-config-root', '--compact']),
        (error: Error) => error.message === 'Config validation failed.');
});

test('a missing log can be requested once before a final report with the same reviewer', () => {
    assert.match(buildReviewerTerminalContractLines().join('\n'), /once with EVIDENCE_REQUEST.*keep all findings/u);
    assert.match(REVIEWER_RETURNED_OUTPUT_SAVE_NOTE, /EVIDENCE_REQUEST is not a report.*same reviewer/u);
});
