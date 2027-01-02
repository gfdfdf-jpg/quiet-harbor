import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { runClassifyChangeCommand } from '../../../../src/cli/commands/gates';
import { resolveInitialReviewCoverageChangedFiles } from '../../../../src/gates/review-context/review-coverage-scope';
import { buildScopedDiff } from '../../../../src/gates/preflight/build-scoped-diff';
import type { ClassifyChangeResult } from '../../../../src/gates/preflight/classify-change';
import { createTempRepo, initializeGitRepo } from '../../cli/commands/gates/preflight/gates-preflight-fixtures';

function prepareRepo(files: Record<string, string> = {}): string {
    const repoRoot = createTempRepo();
    for (const [file, contents] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(repoRoot, file)), { recursive: true });
        fs.writeFileSync(path.join(repoRoot, file), `${contents}\n`);
    }
    initializeGitRepo(repoRoot);
    return repoRoot;
}

function classify(repoRoot: string, useStaged = false): ClassifyChangeResult {
    const result = runClassifyChangeCommand({ repoRoot, useStaged, emitMetrics: false });
    return JSON.parse(result.outputText) as ClassifyChangeResult;
}

describe('classify-change diff content', () => {
    for (const [file, contents] of [
        ['src/Reader.java', 'String query = "sElEcT id FrOm items";'],
        ['src/reader.py', 'query = "INSERT INTO items (id) VALUES (?)"'],
        ['src/reader.unknown', 'query = "ALTER TABLE items ADD COLUMN label TEXT"']
    ]) {
        it(`requires db review for embedded SQL in ${file}`, () => {
            const repoRoot = prepareRepo({ [file]: '' });
            fs.writeFileSync(path.join(repoRoot, file), `${contents}\n`);

            const result = classify(repoRoot);
            assert.equal(result.required_reviews.db, true);
            assert.deepEqual(result.triggers.db_strong_changed_files, [file]);
        });
    }

    it('ignores SQL vocabulary in prose, identifiers, removed lines and context', () => {
        const file = 'src/reader.py';
        const retainedQuery = 'original = "DELETE FROM items WHERE id = ?"\n';
        const repoRoot = prepareRepo({ [file]: `${retainedQuery}old = "CREATE TABLE items (id INT)"` });
        fs.writeFileSync(path.join(repoRoot, file), [
            retainedQuery.trimEnd(),
            'selectFrom = "Select an item from the menu"',
            '# Update the metric and set its label.',
            '# UI caption: "Delete from inventory"',
            ''
        ].join('\n'));

        const result = classify(repoRoot);
        assert.equal(result.triggers.db, false);
        assert.equal(result.required_reviews.db, false);
    });

    it('reads the staged query even when the worktree has different content', () => {
        const file = 'src/reader.py';
        const repoRoot = prepareRepo({ [file]: '' });
        fs.writeFileSync(path.join(repoRoot, file), 'query = "UPDATE items SET label = ?"\n');
        execFileSync('git', ['add', '--', file], { cwd: repoRoot });
        fs.writeFileSync(path.join(repoRoot, file), 'label = "A heading"\n');

        assert.equal(classify(repoRoot, true).required_reviews.db, true);
        assert.equal(classify(repoRoot).required_reviews.db, false);
    });

    it('requires db review for embedded SQL in a new untracked source file', () => {
        const repoRoot = prepareRepo();
        fs.writeFileSync(path.join(repoRoot, 'src/reader.py'), 'query = "CREATE TABLE items (id INT)"\n');

        assert.equal(classify(repoRoot).required_reviews.db, true);
    });

    it('includes route registrations from neutral files alongside named API files in the scoped diff', () => {
        const source = 'src/main.ts';
        const routes = 'src/routes/items.ts';
        const repoRoot = prepareRepo({ [source]: '', [routes]: '' });
        fs.writeFileSync(path.join(repoRoot, source), 'app.get("/status", status);\n');
        fs.writeFileSync(path.join(repoRoot, routes), 'export const limit = 5;\n');
        const preflightPath = path.join(repoRoot, 'preflight.json');
        const pathsConfigPath = path.join(repoRoot, 'paths.json');
        const outputPath = path.join(repoRoot, 'api.diff');
        const result = classify(repoRoot);
        assert.deepEqual(result.triggers.api_content_changed_files, [source]);
        fs.writeFileSync(preflightPath, JSON.stringify(result));
        fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { api: ['^src/routes/'] } }));
        const diff = buildScopedDiff({ repoRoot, reviewType: 'api', preflightPath, pathsConfigPath,
            outputPath, metadataPath: path.join(repoRoot, 'api.json'), hunkLevel: true });
        assert.deepEqual(diff.matched_files, [source, routes]);
        assert.match(fs.readFileSync(outputPath, 'utf8'), /app\.get/u);
    });

    it('keeps embedded SQL in the db scoped diff alongside a migration', () => {
        const source = 'src/reader.py';
        const migration = 'db/001.sql';
        const repoRoot = prepareRepo({ [source]: '', [migration]: '' });
        fs.writeFileSync(path.join(repoRoot, source), 'query = "DELETE FROM items WHERE id = ?"\n');
        fs.writeFileSync(path.join(repoRoot, migration), 'ALTER TABLE items ADD COLUMN label TEXT;\n');
        const preflightPath = path.join(repoRoot, 'preflight.json');
        const pathsConfigPath = path.join(repoRoot, 'paths.json');
        const outputPath = path.join(repoRoot, 'db-scoped.diff');
        fs.writeFileSync(preflightPath, JSON.stringify(classify(repoRoot)));
        fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { db: ['^db/'] } }));

        const result = buildScopedDiff({ repoRoot, reviewType: 'db', preflightPath, pathsConfigPath,
            outputPath, metadataPath: path.join(repoRoot, 'db-scoped.json'), hunkLevel: true });

        assert.deepEqual(result.matched_files, [migration, source]);
        assert.match(fs.readFileSync(outputPath, 'utf8'), /DELETE FROM items WHERE/);
    });

    it('does not require security review for a billing rename or a formatting change', () => {
        const file = 'billing/InvoiceFormatter.py';
        const repoRoot = prepareRepo({ [file]: 'total = subtotal + tax' });
        fs.writeFileSync(path.join(repoRoot, file), 'total = subtotal+tax\n');
        assert.equal(classify(repoRoot).required_reviews.security, false);

        fs.writeFileSync(path.join(repoRoot, file), 'total = subtotal + tax\n');
        execFileSync('git', ['mv', '--', file, 'billing/InvoiceDisplay.py'], { cwd: repoRoot });
        assert.equal(classify(repoRoot, true).required_reviews.security, false);
    });

    it('does not require security review for security words inside a changed test file', () => {
        const file = 'tests/digest.test.ts';
        const repoRoot = prepareRepo({ [file]: "import assert from 'node:assert';" });
        fs.writeFileSync(path.join(repoRoot, file), "import { createHash } from 'node:crypto';\nconst token = 'fixture';\n");

        const result = classify(repoRoot);
        assert.equal(result.required_reviews.security, false);
        assert.equal(result.triggers.security_changed_files, undefined);
    });

    it('ignores pagination, parser and editor identifiers without masking session or credential changes', () => {
        const file = 'src/worker.ts';
        const repoRoot = prepareRepo({ [file]: '' });
        const requiresSecurity = (line: string) => {
            fs.writeFileSync(path.join(repoRoot, file), `${line}\n`);
            return classify(repoRoot).required_reviews.security;
        };
        for (const line of [
            'const pageToken = nextId();', 'editorSessions.delete(key);', '"node_modules/js-tokens": {}', 'case SyntaxKind.BarBarToken:',
            'const next_page_token = readCursor();', 'const parserTokens = scan();'
        ]) {
            assert.equal(requiresSecurity(line), false, line);
        }
        for (const line of [
            'headers.authorization = token;', 'const csrfToken = read();', 'login(session);', 'hash(password);',
            'session.expiresAt = nextExpiry;', 'session.cookie.maxAge = maxAge;', 'const accessToken = refreshToken();',
            'const token = issueSession(userId);', 'verify_token(value);', 'revokeSession(id);', 'return pageToken || accessToken;'
        ]) {
            assert.equal(requiresSecurity(line), true, line);
        }
    });

    it('keeps token and session file names under security review', () => {
        for (const file of ['src/TokenStore.ts', 'src/session-store.ts']) {
            const repoRoot = prepareRepo({ [file]: 'export const size = 1;' });
            fs.writeFileSync(path.join(repoRoot, file), 'export const size = 2;\n');
            assert.equal(classify(repoRoot).required_reviews.security, true, file);
        }
    });

    it('does not require db review for embedded SQL inside a changed test file', () => {
        const testFile = 'tests/reader.test.ts';
        const source = 'src/reader.py';
        const repoRoot = prepareRepo({ [testFile]: "import assert from 'node:assert';", [source]: '' });
        fs.writeFileSync(path.join(repoRoot, testFile), 'const query = "SELECT id FROM items WHERE id = ?";\n');

        const testOnly = classify(repoRoot);
        assert.equal(testOnly.required_reviews.db, false);
        assert.deepEqual(testOnly.triggers.db_strong_changed_files, []);

        fs.writeFileSync(path.join(repoRoot, source), 'query = "SELECT id FROM items WHERE id = ?"\n');
        const withSource = classify(repoRoot);
        assert.equal(withSource.required_reviews.db, true);
        assert.deepEqual(withSource.triggers.db_strong_changed_files, [source]);
    });

    it('keeps strong security paths authoritative in a content-aware classification', () => {
        const file = 'billing/PermissionFormatter.py';
        const repoRoot = prepareRepo({ [file]: 'total = subtotal + tax' });
        fs.writeFileSync(path.join(repoRoot, file), 'total = subtotal+tax\n');

        assert.equal(classify(repoRoot).required_reviews.security, true);
    });

    it('keeps a removed controller in review when Git renames it to a guide but ignores a guide rename', () => {
        for (const source of ['src/OrderController.ts', 'guide.md']) {
            const repoRoot = prepareRepo({ [source]: 'export const v = 1;' });
            const destination = 'usage.md', code = 'src/serial.ts';
            execFileSync('git', ['mv', '--', source, destination], { cwd: repoRoot });
            fs.writeFileSync(path.join(repoRoot, code), 'export const next = 2;\n');
            execFileSync('git', ['add', '--', code], { cwd: repoRoot });
            const result = classify(repoRoot, true);
            assert.equal(result.required_reviews.api, source.endsWith('.ts'), source);
            assert.ok(result.changed_files.includes(destination));
            const files = resolveInitialReviewCoverageChangedFiles({ repoRoot, reviewType: 'api', preflight: { ...result } });
            assert.deepEqual(files, source.endsWith('.ts') ? [code, destination] : [code]);
        }
    });

    it('requires security review when a rename moves a strong security path into billing', () => {
        const source = 'src/auth/formatter.py';
        const destination = 'billing/InvoiceFormatter.py';
        const repoRoot = prepareRepo({ [source]: 'return invoice' });
        fs.mkdirSync(path.join(repoRoot, 'billing'));
        execFileSync('git', ['mv', '--', source, destination], { cwd: repoRoot });

        const result = classify(repoRoot, true);
        assert.deepEqual(result.triggers.security_changed_files, [destination]);
        assert.equal(result.required_reviews.security, true);
    });

    it('keeps the billing path trigger when the project customizes its security tokens', () => {
        const file = 'billing/InvoiceFormatter.py';
        const repoRoot = prepareRepo({
            [file]: 'return invoice',
            'garda-agent-orchestrator/live/config/paths.json': JSON.stringify({ trigger_name_tokens: { security: [] } })
        });
        fs.writeFileSync(path.join(repoRoot, file), 'return verifyToken(invoice)\n');

        assert.equal(classify(repoRoot).required_reviews.security, true);
    });

    it('keeps content-triggered files in the security diff when another path already matches', () => {
        const neutral = 'src/renderer.py';
        const strong = 'src/auth/formatter.py';
        const repoRoot = prepareRepo({ [neutral]: 'return invoice', [strong]: 'name = "old"' });
        fs.writeFileSync(path.join(repoRoot, neutral), 'return authenticate(invoice)\n');
        fs.writeFileSync(path.join(repoRoot, strong), 'name = "new"\n');
        const preflightPath = path.join(repoRoot, 'preflight.json');
        const pathsConfigPath = path.join(repoRoot, 'paths.json');
        const outputPath = path.join(repoRoot, 'security-scoped.diff');
        fs.writeFileSync(preflightPath, JSON.stringify(classify(repoRoot)));
        fs.writeFileSync(pathsConfigPath, JSON.stringify({ triggers: { security: ['(^|/)auth/'] } }));

        const result = buildScopedDiff({ repoRoot, reviewType: 'security', preflightPath, pathsConfigPath,
            outputPath, metadataPath: path.join(repoRoot, 'security-scoped.json'), hunkLevel: true });

        assert.deepEqual(result.matched_files, [strong, neutral]);
        assert.match(fs.readFileSync(outputPath, 'utf8'), /authenticate\(invoice\)/u);
    });

    it('only demotes a proven root description edit in the selected package snapshot', () => {
        const file = 'package.json';
        const pkg = (name: string, command: string) => JSON.stringify({
            name: 'sample', description: name, scripts: { description: command }
        }, null, 2) + '\n';
        const repoRoot = prepareRepo({ [file]: pkg('old', 'run').trimEnd() });
        fs.writeFileSync(path.join(repoRoot, file), pkg('updated', 'run'));
        execFileSync('git', ['add', '--', file], { cwd: repoRoot });
        fs.writeFileSync(path.join(repoRoot, file), pkg('old', 'changed').replace('    "description"', '  "description"'));
        const staged = classify(repoRoot, true);
        assert.equal(staged.required_reviews.dependency, false);
        assert.ok(staged.triggers.review_suggestions?.some(hint => hint.lane === 'dependency'));
        assert.equal(classify(repoRoot).required_reviews.dependency, true);
    });

    it('suggests review for MDX without forcing it', () => {
        const file = 'billing/InvoiceFormatter.mdx';
        const repoRoot = prepareRepo({ [file]: 'return invoice' });
        fs.writeFileSync(path.join(repoRoot, file), 'export const accept = (invoice) => authenticate(invoice)\n');
        const result = classify(repoRoot);
        assert.equal(result.required_reviews.security, false);
        assert.equal(result.required_reviews.code, false);
        const lanes = result.triggers.review_suggestions?.map(item => item.lane);
        assert.ok(lanes?.includes('security') && lanes.includes('code'));
    });

    for (const [file, contents] of [
        ['billing/InvoiceFormatter.py', 'return verifyToken(invoice)'],
        ['billing/InvoiceFormatter.py', 'return check_permission(invoice)'],
        ['billing/InvoiceFormatter.py', 'return authorize(invoice)'],
        ['src/renderer.py', 'return validatePassword(value)']
    ]) {
        it(`requires security review for ${contents} in ${file}`, () => {
            const repoRoot = prepareRepo({ [file]: 'return invoice' });
            fs.writeFileSync(path.join(repoRoot, file), `${contents}\n`);

            assert.equal(classify(repoRoot).required_reviews.security, true);
        });
    }
});
