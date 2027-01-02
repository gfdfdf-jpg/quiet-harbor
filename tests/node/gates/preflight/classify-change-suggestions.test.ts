import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyChange } from '../../../../src/gates/preflight/classify-change';
import { makeConfig, defaultCapabilities } from './classify-change-test-support';

function classify(file: string, line = '', taskIntent = 'Update existing behavior') {
    return classifyChange({ normalizedFiles: [file], taskIntent,
        changedLinesByFile: new Map([[file, [line]]]), changedLinesTotal: 1,
        classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities });
}

describe('review selection advice', () => {
    it('does not use word fragments as evidence', () => {
        for (const file of ['src/addToCart.ts', 'src/Research.ts']) {
            const result = classify(file);
            assert.equal(result.required_reviews.api, false);
            assert.equal(result.required_reviews.performance, false);
            assert.deepEqual(result.triggers.review_suggestions ?? [], []);
        }
        for (const name of ['OrderDTO', 'OrderDTOs', 'OrderDto2', 'OrdersControllerV2', 'BillingEndpoints']) {
            assert.equal(classify('src/' + name + '.java').required_reviews.api, true, name);
        }
        assert.equal(classify('src/Benchmark.ts').required_reviews.performance, true);
    });

    it('keeps weak hints optional and respects disabled capabilities', () => {
        for (const [file, lane] of [['node-ts/tsconfig.json', 'refactor'], ['src/ClickHandler.ts', 'api'],
            ['app/schemas.py', 'api'], ['src/OrderContracts.cs', 'api'], ['src/usercontroller.go', 'api'],
            ['src/Search.ts', 'performance'], ['schema/form.ts', 'db']]) {
            const result = classify(file);
            assert.equal(result.required_reviews[lane], false, file);
            assert.ok(result.triggers.review_suggestions?.some(hint => hint.lane === lane && hint.file === file), file);
        }
        const disabled = classifyChange({ normalizedFiles: ['src/ClickHandler.ts'],
            classificationConfig: makeConfig(), reviewCapabilities: { ...defaultCapabilities, api: false } });
        assert.ok(!disabled.triggers.review_suggestions?.some(hint => hint.lane === 'api'));
        assert.equal(classify('src/display.ts', '', 'Fix a UI callback').required_reviews.api, false);
        assert.equal(classify('src/display.ts', '', 'Fix the public API').required_reviews.api, true);
    });

    it('distinguishes infrastructure and actual route registration from ambiguous names', () => {
        for (const file of ['Containerfile', 'compose.override.yaml', '.github/actions/tool/action.yml']) {
            assert.equal(classify(file).required_reviews.infra, true, file);
        }
        for (const line of ['+app.MapGet("/v1", read)', '-mux.HandleFunc("GET /v1", read)',
            '+@PostMapping(path = "/v1")']) assert.equal(classify('src/server.cs', line).required_reviews.api, true, line);
    });

    it('ignores well-known non-credential terms while retaining independent security signals', () => {
        for (const [file, line] of [['src/CancellationToken.cs', '+CancellationToken cancel'],
            ['.github/workflows/build.yml', '+ uses: actions/checkout@v4'], ['src/TokenBucket.ts', '+b.tokens -= 1']]) {
            const intent = file.includes('Bucket') ? 'Update token bucket' : 'Update pipeline';
            assert.equal(classify(file, line, intent).required_reviews.security, false, file);
            assert.equal(classify(file, line + ' accessToken', intent).required_reviews.security, true, file);
        }
    });

    it('advises on document content and never turns prose into an automatic review', () => {
        for (const ext of ['md', 'MDX', 'markdown', 'rst', 'adoc', 'asciidoc', 'textile', 'pdf', 'doc', 'docx', 'odt', 'rtf']) {
            const result = classify('infra/schema/guide.' + ext, '+Endpoint API uses accessToken', 'Refactor API');
            assert.equal(result.scope_category, 'docs-only', ext);
            assert.ok(!Object.values(result.required_reviews).some(Boolean), ext);
            const hints = result.triggers.review_suggestions?.map(hint => hint.lane);
            for (const lane of ['security', 'infra', 'db', 'api']) assert.ok(hints?.includes(lane), lane + ' ' + ext);
        }
    });

    it('keeps the original source decision and total inventory with a large document', () => {
        const source = 'src/main.ts', doc = 'auth/contracts/guide.md';
        const options = { classificationConfig: makeConfig(), reviewCapabilities: defaultCapabilities,
            changedFileStats: { [source]: { additions: 1, deletions: 1, changed_lines: 2 },
                [doc]: { additions: 1000, deletions: 0, changed_lines: 1000 } } };
        const before = classifyChange({ ...options, normalizedFiles: [source], changedLinesTotal: 2 });
        const after = classifyChange({ ...options, normalizedFiles: [source, doc], changedLinesTotal: 1002 });
        assert.deepEqual(after.required_reviews, before.required_reviews);
        assert.equal(after.mode, before.mode);
        assert.equal(after.metrics.changed_lines_total, 1002);
    });

    it('keeps requirements mandatory while document triggers are advisory', () => {
        const result = classifyChange({
            normalizedFiles: [
                'requirements.txt',
                'docs/security.md',
                'docs/graphql.md',
                'database/README.md'
            ],
            taskIntent: 'Update dependency and reference notes',
            changedLinesTotal: 12,
            additionsTotal: 8,
            deletionsTotal: 4,
            renameCount: 0,
            detectionSource: 'explicit_changed_files',
            classificationConfig: makeConfig({
                ordinary_doc_paths: [
                    'requirements.txt',
                    'docs/security.md',
                    'docs/graphql.md',
                    'database/README.md'
                ]
            }),
            reviewCapabilities: {
                ...defaultCapabilities,
                db: true,
                security: true,
                api: true,
                dependency: true
            }
        });

        assert.equal(result.triggers.db, false);
        assert.equal(result.triggers.security, false);
        assert.equal(result.triggers.api, false);
        assert.equal(result.triggers.dependency, true);
        assert.equal(result.required_reviews.db, false);
        assert.equal(result.required_reviews.security, false);
        assert.equal(result.required_reviews.api, false);
        assert.equal(result.required_reviews.dependency, true);
        assert.deepEqual(result.triggers.ordinary_doc_path_matched_files, ['database/README.md', 'docs/graphql.md', 'docs/security.md']);
    });
});
