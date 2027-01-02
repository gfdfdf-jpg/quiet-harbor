import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { classifyChange } from '../../../../src/gates/preflight/classify-change';
import { DEFAULT_REFACTOR_PATH_REGEXES, DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES } from '../../../../src/policy/default-path-regexes';
import { defaultCapabilities, makeConfig } from './classify-change-test-support';

describe('gates/classify-change refactor triggers', () => {
    it('keeps project rules for non-document inputs and never forces review for prose', () => {
        const doc = 'docs/contracts/orders.md';
        const paths = (normalizedFiles: string[], extra: string[] = [], file_roles = {}) => classifyChange({
            normalizedFiles, taskIntent: 'Describe orders', changedLinesTotal: 2, additionsTotal: 2,
            deletionsTotal: 0, renameCount: 0, detectionSource: 'git_auto',
            classificationConfig: makeConfig({ file_roles, refactor_trigger_regexes: [...DEFAULT_REFACTOR_PATH_REGEXES, ...extra] }),
            reviewCapabilities: defaultCapabilities
        }).triggers.refactor_path_changed_files;
        assert.deepEqual(paths([doc]), []);
        assert.deepEqual(paths(['docs/contracts/orders.rst', 'docs/contracts/orders.adoc']), []);
        assert.deepEqual(paths(['docs/contracts/orders.mdx']), []);
        assert.deepEqual(paths(['src/contracts/orders.mdx']), []);
        const source = 'src/contracts/prompt.md';
        assert.deepEqual(paths([source], ['prompt[.]md$'], { [source]: 'source' }), [source]);
        assert.deepEqual(paths([doc, 'src/contracts/orders.ts'], ['orders[.]ts$']), ['src/contracts/orders.ts']);
        assert.deepEqual(paths([doc], ['orders[.]md$']), []);
        assert.deepEqual(paths(['docs/contracts/api.yaml'], ['api[.]yaml$']), ['docs/contracts/api.yaml']);
    });
    it('requires no refactor review for a documentation-only change in a contracts directory', () => {
        for (const file of ['docs/contracts/order-guide.md', 'docs/contracts/order-guide.mdx']) {
            const result = classifyChange({
                normalizedFiles: [file], taskIntent: 'Describe the order contract', changedLinesTotal: 12,
                additionsTotal: 12, deletionsTotal: 0, renameCount: 0, detectionSource: 'git_auto',
                classificationConfig: makeConfig({ refactor_trigger_regexes: [...DEFAULT_REFACTOR_PATH_REGEXES] }),
                reviewCapabilities: defaultCapabilities
            });
            assert.equal(result.triggers.runtime_code_changed, false, file);
            assert.equal(result.triggers.refactor_path, false, file);
            assert.equal(result.required_reviews.refactor, false, file);
        }
    });

    it('triggers refactor review from task intent', () => {
        const result = classifyChange({
            normalizedFiles: ['src/utils.ts'],
            taskIntent: 'Refactor utility functions',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });
        assert.equal(result.triggers.refactor_intent, true);
        assert.equal(result.triggers.refactor, true);
        assert.equal(result.required_reviews.refactor, true);
    });

    it('merges the configured refactor path trigger and reports the exact matched files', () => {
        const result = classifyChange({
            normalizedFiles: ['src/special.ts'],
            taskIntent: 'Update special runtime behavior',
            changedLinesTotal: 5,
            additionsTotal: 5,
            deletionsTotal: 0,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig({
                refactor_trigger_regexes: ['(^|/)src/special\\.ts$']
            }),
            reviewCapabilities: defaultCapabilities
        });

        assert.equal(result.triggers.refactor_path, true);
        assert.deepEqual(result.triggers.refactor_path_changed_files, ['src/special.ts']);
        assert.equal(result.required_reviews.refactor, true);
    });

    it('treats default names as advisory for new and existing files', () => {
        const classify = (normalizedFiles: string[], newFiles: string[], taskIntent = 'Limit run length', extra: string[] = []) => classifyChange({
            normalizedFiles, newFiles: new Set(newFiles), taskIntent, changedLinesTotal: 40,
            additionsTotal: 40, deletionsTotal: 0, renameCount: 0, detectionSource: 'git_auto',
            classificationConfig: makeConfig({ refactor_trigger_regexes: [...DEFAULT_REFACTOR_PATH_REGEXES, ...extra] }),
            reviewCapabilities: defaultCapabilities
        });
        for (const file of ['src/AppConfig.ts', 'src/build-contract.ps1', 'config/config.exs', 'web/tsconfig.json']) {
            const existing = classify([file], []);
            assert.equal(existing.required_reviews.refactor, false, file);
            assert.ok(existing.triggers.review_suggestions?.some(item => item.lane === 'refactor'), file);
            const added = classify([file], [file]);
            assert.deepEqual(added.triggers.refactor_path_changed_files, [], file);
            assert.equal(added.required_reviews.refactor, false, file);
        }
        // The task title and the project's own patterns still ask for the review of a new file.
        const added = 'src/AppConfig.ts';
        assert.equal(classify([added], [added], 'Refactor run limits').required_reviews.refactor, true);
        assert.equal(classify([added], [added], 'Limit run length', ['AppConfig[.]ts$']).required_reviews.refactor, true);
        // Mixed old and new files still provide advice.
        const mixed = classify(['src/AppConfig.ts', 'src/LimitSettings.ts'], ['src/LimitSettings.ts']);
        assert.deepEqual(mixed.triggers.refactor_path_changed_files, []);
        assert.equal(mixed.required_reviews.refactor, false);
    });

    it('rejects refactor intent for docs-only scope', () => {
        const result = classifyChange({
            normalizedFiles: ['docs/refactor-plan.md'],
            taskIntent: 'Refactor utility functions later',
            changedLinesTotal: 5,
            additionsTotal: 5,
            deletionsTotal: 0,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig({ refactor_trigger_regexes: [] }),
            reviewCapabilities: defaultCapabilities
        });

        assert.equal(result.triggers.refactor_intent, false);
        assert.equal(result.required_reviews.refactor, false);
    });

    it('keeps explicit refactor intent review-eligible for test-only scope', () => {
        const result = classifyChange({
            normalizedFiles: ['tests/node/fixtures/refactor-harness.test.ts'],
            taskIntent: 'Refactor the test harness without changing runtime behavior',
            changedLinesTotal: 12,
            additionsTotal: 8,
            deletionsTotal: 4,
            renameCount: 0,
            detectionSource: 'explicit_changed_files',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });

        assert.equal(result.scope_category, 'test-only');
        assert.equal(result.triggers.runtime_code_changed, false);
        assert.equal(result.triggers.refactor_intent, true);
        assert.equal(result.required_reviews.refactor, true);
        assert.equal(result.required_reviews.test, true);
    });

    it('triggers refactor review for decomposition and split task intents', () => {
        const decomposeResult = classifyChange({
            normalizedFiles: ['src/ui-dashboard-html.ts'],
            taskIntent: 'Decompose ui-dashboard-html into focused modules',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });
        const splitResult = classifyChange({
            normalizedFiles: ['src/ui-dashboard-html.ts'],
            taskIntent: 'Split tab renderers out of ui-dashboard-html.ts',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });
        const splitIntoModulesResult = classifyChange({
            normalizedFiles: ['src/ui-dashboard-html.ts'],
            taskIntent: 'Split ui-dashboard-html into focused modules',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });
        const modularizeResult = classifyChange({
            normalizedFiles: ['src/ui-dashboard-html.ts'],
            taskIntent: 'Modularize dashboard rendering helpers',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });

        for (const result of [decomposeResult, splitResult, splitIntoModulesResult, modularizeResult]) {
            assert.equal(result.triggers.refactor_intent, true);
            assert.equal(result.triggers.refactor, true);
            assert.equal(result.required_reviews.refactor, true);
        }
    });

    it('does not trigger refactor review for unrelated split wording', () => {
        const result = classifyChange({
            normalizedFiles: ['tests/node/fixtures/split-data.test.ts'],
            taskIntent: 'Split test data fixtures across scenarios',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });

        assert.equal(result.triggers.refactor_intent, false);
        assert.equal(result.triggers.refactor, false);
        assert.equal(result.required_reviews.refactor, false);
    });

    it('requires refactor review for test refactors only when the change includes code', () => {
        const fixture = 'packages/orders/tests/fixtures/orders.csv';
        for (const [files, expected] of [
            [[fixture], false],
            [['tests/helpers/orders.ts'], true],
            [[fixture, 'tests/helpers/orders.ts'], true],
            [['packages/orders/tests/fixtures/orders.json', 'tests/helpers/orders.ts'], true],
            [[fixture, 'src/orders.ts'], true],
            // Runner XML is not data; declared test data is exempt anywhere in test scope.
            [['samples/orders.XML'], true],
            [['samples/orders.tsv'], false],
            [['tests/fixtures/orders.py'], true]
        ] as const) {
            const result = classifyChange({
                normalizedFiles: [...files],
                declaredTestPaths: ['samples/orders.tsv'],
                taskIntent: 'Refactor the order tests',
                classificationConfig: makeConfig({ file_roles: { 'samples/orders.XML': 'test' } }),
                reviewCapabilities: defaultCapabilities
            });
            assert.equal(result.required_reviews.refactor, expected, files.join(', '));
        }
        // Declared test files: plain fixtures are exempt, harness configuration keeps the refactor review.
        for (const [file, expected] of [
            ['tests/fixtures/order.json', false], ['tests/data/users.csv', false], ['src/test/resources/sample.yaml', false],
            ['tests/expected/x.json', false], ['tests/test_data/x.csv', false],
            ...['tests/test-config.json', 'tests/jestconfig.json', 'tests/myconfig.yaml', 'tests/karma.conf.json',
                'tests/wdio.conf.json', 'src/test/resources/test-config.yml', 'tests/testng.xml', 'tests/phpunit.xml',
                'tests/e2e/cypress.json', 'tests/fixtures/jest.config.json'].map(entry => [entry, true] as const)
        ] as const) {
            const result = classifyChange({ normalizedFiles: [file], declaredTestPaths: [file],
                taskIntent: 'Refactor the order tests', classificationConfig: makeConfig(),
                reviewCapabilities: defaultCapabilities });
            assert.equal(result.required_reviews.refactor, expected, file);
        }
    });

    it('keeps refactor review for fixture data matched by a project structural test pattern', () => {
        const file = 'tests/fixtures/shared/orders.json';
        const classify = (structural: string[]) => classifyChange({
            normalizedFiles: [file],
            declaredTestPaths: [file],
            taskIntent: 'Refactor the order tests',
            classificationConfig: makeConfig({ test_refactor_structural_trigger_regexes: structural }),
            reviewCapabilities: defaultCapabilities
        }).required_reviews.refactor;
        assert.equal(classify([...DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES]), false);
        assert.equal(classify([...DEFAULT_TEST_REFACTOR_STRUCTURAL_PATH_REGEXES, '(^|/)tests/fixtures/shared/']), true);
    });

    it('keeps refactor review for data a project refactor pattern names and for renames into data', () => {
        const classify = (file: string, options: { refactor?: string[]; renameCount?: number } = {}) => classifyChange({
            normalizedFiles: [file],
            declaredTestPaths: [file],
            taskIntent: 'Refactor the order tests',
            renameCount: options.renameCount,
            classificationConfig: makeConfig({ refactor_trigger_regexes: options.refactor ?? [...DEFAULT_REFACTOR_PATH_REGEXES] }),
            reviewCapabilities: defaultCapabilities
        }).required_reviews.refactor;
        // A project's own refactor pattern wins over the test data exemption; the default patterns do not.
        for (const [file, pattern] of [['tests/fixtures/contracts/order.json', '(^|/)tests/fixtures/contracts/'],
            ['samples/orders.tsv', '(^|/)samples/']] as const) {
            assert.equal(classify(file), false, file);
            assert.equal(classify(file, { refactor: [...DEFAULT_REFACTOR_PATH_REGEXES, pattern] }), true, file);
        }
        // Changed files list only the new side of a rename: code renamed into a data path keeps the review.
        assert.equal(classify('tests/fixtures/orders.txt'), false);
        assert.equal(classify('tests/fixtures/orders.txt', { renameCount: 1 }), true);
        // Data renamed into code is judged by its code side.
        assert.equal(classify('tests/helpers/orders.py', { renameCount: 1 }), true);
    });

    it('keeps script content reviewable under a fixture data extension', () => {
        const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-refactor-fixture-'));
        try {
            const file = 'tests/fixtures/example.txt';
            fs.mkdirSync(path.join(repoRoot, 'tests/fixtures'), { recursive: true });
            const classify = (content: string) => {
                fs.writeFileSync(path.join(repoRoot, file), content);
                return classifyChange({ repoRoot, normalizedFiles: [file], taskIntent: 'Refactor the order tests',
                    classificationConfig: makeConfig({ file_roles: { [file]: 'test' } }),
                    reviewCapabilities: defaultCapabilities }).required_reviews.refactor;
            };
            assert.equal(classify('example data\n'), false);
            assert.equal(classify('#!/bin/sh\nexit 0\n'), true);
        } finally {
            fs.rmSync(repoRoot, { recursive: true, force: true });
        }
    });

    it('does not trigger refactor review for split data into scenarios wording', () => {
        const result = classifyChange({
            normalizedFiles: ['tests/node/fixtures/split-data.test.ts'],
            taskIntent: 'Split test data into scenarios',
            changedLinesTotal: 30,
            additionsTotal: 20,
            deletionsTotal: 10,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });

        assert.equal(result.triggers.refactor_intent, false);
        assert.equal(result.triggers.refactor, false);
        assert.equal(result.required_reviews.refactor, false);
    });

    it('detects balanced structural churn as refactor heuristic', () => {
        const result = classifyChange({
            normalizedFiles: [
                'src/A.ts', 'src/B.ts', 'src/C.ts', 'src/D.ts'
            ],
            taskIntent: '',
            changedLinesTotal: 100,
            additionsTotal: 50,
            deletionsTotal: 50,
            renameCount: 0,
            detectionSource: 'git_auto',
            classificationConfig: makeConfig(),
            reviewCapabilities: defaultCapabilities
        });
        assert.equal(result.triggers.refactor_heuristic, true);
        assert.ok(result.triggers.refactor_heuristic_reasons.includes('balanced_structural_churn'));
    });

    it('does not trigger refactor heuristic for pure test-only churn under runtime roots', () => {
        const result = classifyChange({
            normalizedFiles: [
                'src/test/cart.test.ts',
                'src/test/order.test.ts',
                'packages/orders/tests/order-flow.test.ts'
            ],
            taskIntent: 'Update test fixtures',
            changedLinesTotal: 100,
            additionsTotal: 50,
            deletionsTotal: 50,
            renameCount: 0,
            detectionSource: 'explicit_changed_files',
            classificationConfig: makeConfig({
                runtime_roots: ['src/', 'packages/']
            }),
            reviewCapabilities: { ...defaultCapabilities, test: true }
        });

        assert.equal(result.scope_category, 'test-only');
        assert.equal(result.triggers.refactor, false);
        assert.equal(result.triggers.refactor_heuristic, false);
        assert.equal(result.required_reviews.refactor, false);
        assert.equal(result.required_reviews.test, true);
    });
});
