import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { classifyChange } from '../../../../src/gates/preflight/classify-change';
import { defaultCapabilities, makeConfig } from './classify-change-test-support';

describe('gates/classify-change api triggers', () => {
    const classify = (normalizedFiles: string[], taskIntent = 'Replay stored replies') => classifyChange({
        normalizedFiles, taskIntent, changedLinesTotal: 200, additionsTotal: 180, deletionsTotal: 20, renameCount: 0,
        detectionSource: 'explicit_changed_files', classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities
    });

    it('recognizes a route registration even when the file and title are neutral', () => {
        const file = 'src/main.ts';
        const withLine = (line: string, name = file) => classifyChange({
            normalizedFiles: [name], taskIntent: 'Show status', changedLinesByFile: new Map([[name, [line]]]),
            classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities
        });
        for (const line of ['+app.get("/status", status);', "-router.post('/items', save);", '+@app.route("/search")']) {
            const result = withLine(line);
            assert.equal(result.required_reviews.api, true, line);
            assert.equal(result.scope_review_requirements?.api, true, line);
        }
        for (const line of ['+cache.get("/status");', '+app.get("port");', '+// app.get("/status", status);']) {
            assert.equal(withLine(line).required_reviews.api, false, line);
        }
        assert.equal(withLine('+app.get("/status", status);', 'tests/status.test.ts').required_reviews.api, false);
        assert.equal(withLine('+app.get("/status", status);', 'docs/guide.md').required_reviews.api, false);
    });

    it('ignores api names of test files that changed together with code', () => {
        const testFile = 'src/test/java/app/OrderHandlerTests.java';
        const result = classify(['src/main/java/app/ReplyQueue.java', testFile]);
        assert.deepEqual(result.triggers.api_path_changed_files, [testFile]);
        assert.deepEqual(result.triggers.api_test_only_suppressed_files, [testFile]);
        assert.equal(result.required_reviews.api, false);
        assert.equal(result.required_reviews.performance, false);
        assert.equal(result.required_reviews.code, true);
        assert.equal(result.required_reviews.test, true);
        assert.equal(classify(['src/main/java/app/OrderHandler.java', testFile]).required_reviews.api, false);
        assert.equal(classify(['src/main/java/app/ReplyQueue.java', testFile], 'Change the reply API').required_reviews.api, true);
        // A contract kept among the tests is still a contract.
        assert.equal(classify(['src/main/java/app/ReplyQueue.java', 'spec/fixtures/openapi.yaml']).required_reviews.api, true);
    });
});
