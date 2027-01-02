import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyChange } from '../../../../src/gates/preflight/classify-change';
import { defaultCapabilities, makeConfig } from './classify-change-test-support';

describe('gates/classify-change title words', () => {
    const reviews = (taskIntent: string) => {
        const { api, performance, refactor } = classifyChange({
            normalizedFiles: ['src/main/java/app/Board.java'], taskIntent, changedLinesTotal: 20, additionsTotal: 18,
            deletionsTotal: 2, renameCount: 0, detectionSource: 'explicit_changed_files',
            classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities
        }).required_reviews;
        return { api, performance, refactor };
    };
    const none = { api: false, performance: false, refactor: false };

    it('selects no review from everyday words', () => {
        for (const title of [
            'Clamp the segment to its nearest endpoint', 'Share one naming contract between forms', 'Route alerts to the right screen',
            'Save a contact request', 'Share response helpers', 'Sort the queue view', 'Validate the batch header',
            'Print the worker checklist', 'Show the cleanup report', 'Reload the list after a rename'
        ]) {
            assert.deepEqual(reviews(title), none, title);
        }
    });

    it('distinguishes a page token from a session lifetime or a credential', () => {
        const requiresSecurity = (taskIntent: string) => classifyChange({
            normalizedFiles: ['src/main.ts'], taskIntent, classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities
        }).required_reviews.security;
        assert.equal(requiresSecurity('Store the next page token'), false);
        assert.equal(requiresSecurity('Adjust session lifetime'), true);
        assert.equal(requiresSecurity('Do not mix the page token with the access token'), true);
    });

    it('keeps explicit HTTP and REST contract changes in neutral files', () => {
        for (const title of [
            'Add a public HTTP endpoint', 'Change HTTP response contract', 'Add a REST endpoint', 'Add HTTP route',
            'Version the public endpoints', 'Change the request schema', 'Remove the GET /items route'
        ]) {
            assert.deepEqual(reviews(title), { ...none, api: true }, title);
        }
    });

    it('keeps words that name the subject of a review', () => {
        assert.deepEqual(reviews('Version the public API'), { ...none, api: true });
        assert.deepEqual(reviews('Accept a payment webhook'), { ...none, api: true });
        assert.deepEqual(reviews('Reduce board latency'), { ...none, performance: true });
        assert.deepEqual(reviews('Refactor the board'), { ...none, refactor: true });
    });
});
