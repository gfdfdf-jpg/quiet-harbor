import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
    compactGreenSummary,
    compactRedFailureChunks} from '../../../../src/gates/full-suite/full-suite-validation';





describe('gates/full-suite-validation', () => {
    describe('compactGreenSummary', () => {
        it('returns pass message for empty output', () => {
            const result = compactGreenSummary([], 5);
            assert.equal(result.length, 1);
            assert.ok(result[0].includes('passed'));
        });

        it('keeps browser and unit totals separate without guessing missing counts', () => {
            const lines = ['Tests  5 passed (5)', 'Duration  226ms', '  \x1b[32m2 passed\x1b[0m (4.1s)'];
            assert.deepEqual(compactGreenSummary(lines, 2), ['Tests  5 passed (5)', '2 passed (4.1s)']);
            assert.deepEqual(compactGreenSummary(['runner finished'], 2), ['runner finished']);
            assert.deepEqual(compactGreenSummary(['2 passed (4.1s)'], 2), ['2 passed (4.1s)']);
        });

        it('keeps the node spec runner counts beside the duration', () => {
            const lines = ['ℹ tests 6', '\x1b[32mℹ pass 6\x1b[0m', 'ℹ fail 0', 'ℹ duration_ms 99'];
            assert.deepEqual(compactGreenSummary(lines, 3), ['ℹ pass 6', 'ℹ fail 0', 'ℹ duration_ms 99']);
        });

        it('extracts node:test tail summary', () => {
            const lines = [
                '# tests 15',
                '# suites 3',
                '# pass 15',
                '# fail 0',
                '# duration_ms 1234'
            ];
            const result = compactGreenSummary(lines, 5);
            assert.ok(result.some((line) => line.includes('# pass 15')));
            assert.ok(result.some((line) => line.includes('# duration_ms 1234')));
        });
    });

    describe('compactRedFailureChunks', () => {
        it('extracts failure chunks with context', () => {
            const lines = [
                'ok 1 - a',
                'not ok 2 - b',
                'error at src/unrelated.ts:5',
                'detail line',
                'ok 3 - c'
            ];
            const result = compactRedFailureChunks(lines, 10);
            assert.ok(result.length >= 1);
            assert.ok(result.flat().some((line) => line.includes('not ok 2 - b')));
        });
    });
});
