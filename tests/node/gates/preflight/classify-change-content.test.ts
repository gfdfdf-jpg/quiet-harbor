import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { runClassifyChangeCommand } from '../../../../src/cli/commands/gates';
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

    for (const [file, contents] of [
        ['billing/InvoiceFormatter.py', 'return verifyToken(invoice)'],
        ['billing/InvoiceFormatter.py', 'return check_permission(invoice)'],
        ['billing/InvoiceFormatter.py', 'return authorize(invoice)'],
        ['billing/InvoiceFormatter.mdx', 'export const accept = (invoice) => authenticate(invoice)'],
        ['src/renderer.py', 'return validatePassword(value)']
    ]) {
        it(`requires security review for ${contents} in ${file}`, () => {
            const repoRoot = prepareRepo({ [file]: 'return invoice' });
            fs.writeFileSync(path.join(repoRoot, file), `${contents}\n`);

            assert.equal(classify(repoRoot).required_reviews.security, true);
        });
    }
});
