import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import test from 'node:test';

import { redactSecretText, serializeRedactedJson, sha256RedactedJsonPayload } from '../../../../src/core/redaction';
import {
    buildBoundedLineEvidence,
    buildReviewRemediationDeltaBase,
    getReviewRemediationDeltaBaseViolations,
    matchesPreviousRedactionReviewRemediationSnapshot,
    REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE,
    REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES,
    REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES,
    REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES
} from '../../../../src/gates/review-remediation/review-remediation-delta-contract';

const SECRET_NAMED_LITERAL_FILE = [
    '        mvc.perform(get("/not-found?token=" + SECRET))',
    '            .andExpect(status().isNotFound())',
    '            .andExpect(jsonPath("$.title").value("Not Found"));',
    ''
].join('\n');

test('line evidence keeps one redacted line per source line for a quoted secret-named literal', () => {
    const result = buildBoundedLineEvidence(Buffer.from(SECRET_NAMED_LITERAL_FILE, 'utf8'));
    assert.equal(result.failure, null);
    assert.equal(result.evidence?.lineHashes.length, 3);
    assert.equal(result.evidence?.redactedLines.length, 3);
    // The quote after `token=` ends the string that holds the key, so the value is empty and no line changes.
    assert.equal(result.evidence?.redactionApplied, false);
    assert.equal(result.evidence?.redactedLines.join(''), SECRET_NAMED_LITERAL_FILE);
    // The same quote opening a value that does not close on its line hides each line up to the closing quote.
    const opened = SECRET_NAMED_LITERAL_FILE.replace('token=" + SECRET', 'token = " + SECRET');
    assert.deepEqual(redactSecretText(opened.replace('get("/not-found?', 'get(/not-found?'), { preserveLineCount: true }).split('\n'),
        ['[REDACTED LINE]', '[REDACTED LINE]', '[REDACTED LINE]', '']);
    assert.equal(
        redactSecretText(SECRET_NAMED_LITERAL_FILE, { preserveLineCount: true }).split('\n').length,
        SECRET_NAMED_LITERAL_FILE.split('\n').length
    );
});

test('line evidence is kept with the lines of a secret that spans lines hidden', () => {
    const files: Record<string, string> = {
        'src/basic-split.txt': 'Authorization: Basic\nsecret-credential-value\nnext\n',
        'src/bearer-split.txt': 'Authorization: Bearer   \n  secret-credential-value\nnext\n',
        'src/tab-split.txt': 'Authorization:\tBearer\n\nsecret-credential-value\nnext\n',
        'src/bearer-eof.txt': 'Authorization: Bearer\nsecret-credential-value',
        'src/bearer-eof-crlf.txt': 'Authorization: Bearer\r\nsecret-credential-value',
        'src/header-after-text.txt': 'first\nAuthorization: Bearer\nsecret-credential-value',
        'src/private-key-eof.txt': '-----BEGIN PRIVATE KEY-----\nsecret-credential-value\n-----END PRIVATE KEY-----',
        'src/json-eof.txt': 'header\n"token": "secret-credential-value\nsecret-credential-value"',
        'src/assignment-eof.txt': 'API_KEY = "secret-credential-value\nsecret-credential-value"',
        'src/assignment-eof-crlf.ts': 'const API_KEY = "secret-credential-value\r\nsecret-credential-value"'
    };
    for (const content of Object.values(files)) {
        const result = buildBoundedLineEvidence(Buffer.from(content, 'utf8'));
        assert.equal(result.failure, null, JSON.stringify(content));
        assert.equal(result.evidence?.redactedLines.length, result.evidence?.lineHashes.length, JSON.stringify(content));
        assert.match(result.evidence?.redactedLines.join('') ?? '', /\[REDACTED LINE\]/u, JSON.stringify(content));
    }
    assertSerializedBaseHidesSecret(files, 'secret-credential-value', ['available']);
});

const PATTERN_FRAGMENTS = [
    'xauth =', 'auth =example', 'Authorization: Bearer', 'Authorization: Basic   ', 'Authorization:\tBearer abc', 'sample',
    'API_KEY = "first', 'second"', '"token": "x', 'y"', '\'secret\': \'p', 'q\'', 'password=hunter2', 'token =', 'AUTH_TOKEN: "',
    '"', 'url = https://user:pw@host/x', '-----BEGIN PRIVATE KEY-----', 'abc', '-----END PRIVATE KEY-----',
    `ghp_${'A'.repeat(24)}`, 'plain text', '', '<redacted>', 'const PRIVATE_KEY = \'v', 'w\';'
];

/** Each persisted entry is either evidence that reloads byte-identically or a capture-time redaction_line_mismatch. */
function assertPersistedLineEvidenceRoundTrips(files: Record<string, string>): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-line-evidence-mix-'));
    try {
        for (const [file, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), content, 'utf8');
        }
        const base = buildReviewRemediationDeltaBase({ repoRoot: root, taskId: 'T-mix', reviewType: 'code',
            reviewTreeStateSha256: 'b'.repeat(64), changedFiles: Object.keys(files) });
        for (const entry of base.entries) {
            assert.ok(['available', 'redaction_line_mismatch'].includes(entry.line_analysis),
                `${entry.path}: ${entry.line_analysis} for ${JSON.stringify(files[entry.path])}`);
        }
        const reloaded = JSON.parse(serializeRedactedJson(base)) as typeof base;
        assert.deepEqual(getReviewRemediationDeltaBaseViolations(reloaded), []);
        for (const [index, entry] of reloaded.entries.entries()) {
            assert.deepEqual(entry.redacted_lines, base.entries[index].redacted_lines, JSON.stringify(files[entry.path]));
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('persisted line evidence round-trips when whole-file and per-line redaction disagree', () => {
    const input = 'xauth =\nauth =example\nAuthorization: Bearer\nsample';
    assertPersistedLineEvidenceRoundTrips({ 'src/sol.txt': input, 'src/sol-crlf.txt': input.replace(/\n/gu, '\r\n') });
});

test('persisted line evidence round-trips for a generated mix of secret patterns, line endings and file ends', () => {
    let seed = 0x2d7fa3cc;
    const next = (bound: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % bound;
    };
    const files: Record<string, string> = {};
    for (let index = 0; index < 300; index += 1) {
        const fragments = Array.from({ length: 2 + next(5) }, () => PATTERN_FRAGMENTS[next(PATTERN_FRAGMENTS.length)]);
        const lineEnding = next(3) === 0 ? '\r\n' : '\n';
        files[`src/mix-${index}.txt`] = fragments.join(lineEnding) + (next(2) === 0 ? lineEnding : '');
    }
    assertPersistedLineEvidenceRoundTrips(files);
});

test('line evidence names a redaction alignment failure instead of a line limit failure', () => {
    const merging = (text: string): string => text.replace(/\n/gu, '');
    const result = buildBoundedLineEvidence(Buffer.from(SECRET_NAMED_LITERAL_FILE, 'utf8'), merging);
    assert.equal(result.evidence, null);
    assert.equal(result.failure, 'redaction_line_mismatch');
});

test('line evidence splits redacted text on the same line feeds as the line hashes', () => {
    const identity = (text: string): string => text;
    const variants = [
        'first second\nthird\n',
        'first second\r\nthird\r',
        'first\r\nsecond\r\nthird'
    ];
    for (const variant of variants) {
        const result = buildBoundedLineEvidence(Buffer.from(variant, 'utf8'), identity);
        assert.equal(result.failure, null);
        assert.equal(result.evidence?.redactedLines.length, result.evidence?.lineHashes.length);
        assert.equal(result.evidence?.redactedLines.join(''), variant);
    }
});

test('line evidence reports the line limit only above the per-file line budget', () => {
    const within = Buffer.from('x\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE), 'utf8');
    const beyond = Buffer.from('x\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE + 1), 'utf8');
    assert.equal(buildBoundedLineEvidence(within).failure, null);
    assert.equal(buildBoundedLineEvidence(beyond).failure, 'line_count_limit_exceeded');
});

test('capture records the snapshot line budget instead of evidence whose redacted bytes exceed the validated cap', () => {
    const body = `${'a'.repeat(511)}\n`.repeat(2047) + `${'b'.repeat(498)}\n`;
    // Redaction grows this one-line value ('"x"' becomes '"<redacted>"') without changing the line structure.
    const tail = 'K_TOKEN = "x"';
    const content = body + tail;
    assert.equal(Buffer.byteLength(content, 'utf8'), REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-line-evidence-cap-'));
    try {
        const files = ['src/a.txt', 'src/b.txt', 'src/c.txt', 'src/d.txt'];
        fs.mkdirSync(path.join(root, 'src'), { recursive: true });
        for (const file of files) fs.writeFileSync(path.join(root, file), content, 'utf8');
        const base = buildReviewRemediationDeltaBase({ repoRoot: root, taskId: 'T-cap', reviewType: 'code',
            reviewTreeStateSha256: 'c'.repeat(64), changedFiles: files });
        const redactedBytes = base.entries.reduce((total, entry) =>
            total + Buffer.byteLength((entry.redacted_lines ?? []).join(''), 'utf8'), 0);
        assert.ok(redactedBytes <= REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_BYTES, `${redactedBytes} redacted bytes`);
        assert.ok(base.entries.some(entry => entry.line_analysis === 'snapshot_line_budget_exceeded'),
            base.entries.map(entry => entry.line_analysis).join(', '));
        assert.deepEqual(getReviewRemediationDeltaBaseViolations(base), []);
        assert.deepEqual(getReviewRemediationDeltaBaseViolations(JSON.parse(serializeRedactedJson(base)) as typeof base), []);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('a line with a lone CR, U+2028 or U+2029 is hidden, the file keeps line evidence and persists nothing unredacted', () => {
    const files: Record<string, string> = {
        'src/sol-cr.env': 'OAUTH=\rAUTH_TOKEN=example\r',
        'src/mixed-crlf.env': 'NAME=value\r\nOAUTH=\rAUTH_TOKEN=example\r\nOTHER=1\r\n',
        'src/line-separator.env': 'OAUTH=\u2028AUTH_TOKEN=example\n',
        'src/paragraph-separator.env': 'OAUTH=\u2029AUTH_TOKEN=example\n'
    };
    const expected: Record<string, string[]> = {
        'src/sol-cr.env': ['[REDACTED LINE]\r'],
        'src/mixed-crlf.env': ['NAME=value\r\n', '[REDACTED LINE]\r\n', 'OTHER=1\r\n'],
        'src/line-separator.env': ['[REDACTED LINE]\n'],
        'src/paragraph-separator.env': ['[REDACTED LINE]\n']
    };
    for (const [file, content] of Object.entries(files)) {
        const result = buildBoundedLineEvidence(Buffer.from(content, 'utf8'));
        assert.equal(result.failure, null, JSON.stringify(content));
        assert.deepEqual(result.evidence?.redactedLines, expected[file], JSON.stringify(content));
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-line-evidence-cr-'));
    try {
        for (const [file, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), content, 'utf8');
        }
        const base = buildReviewRemediationDeltaBase({ repoRoot: root, taskId: 'T-cr', reviewType: 'code',
            reviewTreeStateSha256: 'd'.repeat(64), changedFiles: Object.keys(files) });
        for (const entry of base.entries) {
            assert.equal(entry.line_analysis, 'available', entry.path);
            assert.deepEqual(entry.redacted_lines, expected[entry.path], entry.path);
        }
        const persisted = serializeRedactedJson(base);
        assert.doesNotMatch(persisted, /example/u);
        assert.deepEqual(getReviewRemediationDeltaBaseViolations(JSON.parse(persisted) as typeof base), []);
        // Evidence forged or written with such a line is refused on reload and rewritten by the serializer.
        const forge = (lines: string[]): typeof base => {
            const forged = structuredClone(base);
            Object.assign(forged.entries[0], { line_hashes: lines.map(() => 'e'.repeat(64)), redacted_lines: lines, line_count: lines.length,
                redacted_lines_sha256: createHash('sha256').update(lines.join(''), 'utf8').digest('hex'), line_analysis: 'available' });
            return forged;
        };
        const lines = ['OAUTH=\rAUTH_TOKEN=example\r'];
        // The key after the lone CR is a line of its own to the redaction, so the secret is found first.
        assert.ok(getReviewRemediationDeltaBaseViolations(forge(lines)).some((violation) => /unredacted secret-like text/u.test(violation)));
        assert.ok(getReviewRemediationDeltaBaseViolations(forge(['plain\rtext\n']))
            .some((violation) => /control or line separator/u.test(violation)));
        assert.doesNotMatch(serializeRedactedJson({ redacted_lines: lines }), /example/u);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('an ordinary CRLF file, and one ending in a bare CR, keep their line evidence', () => {
    const cases: Array<[string, string[]]> = [
        ['first\r\nsecond\r\n', ['first\r\n', 'second\r\n']],
        ['first\r\nsecond\r', ['first\r\n', 'second\r']]
    ];
    for (const [content, expected] of cases) {
        const result = buildBoundedLineEvidence(Buffer.from(content, 'utf8'));
        assert.equal(result.failure, null, JSON.stringify(content));
        assert.deepEqual(result.evidence?.redactedLines, expected);
    }
    assertPersistedLineEvidenceRoundTrips({ 'src/crlf.txt': 'API_KEY = "a"\r\nplain\r\n' });
});

/** Every code point line evidence refuses: C0 controls but TAB and LF, a lone CR, DEL, C1 controls, U+2028, U+2029. */
function lineEvidenceDisallowedCodePoints(): number[] {
    const codePoints: number[] = [];
    for (let codePoint = 0; codePoint <= 0x9f; codePoint += 1) {
        if (codePoint <= 0x1f && codePoint !== 0x09 && codePoint !== 0x0a) codePoints.push(codePoint);
        if (codePoint >= 0x7f) codePoints.push(codePoint);
    }
    return [...codePoints, 0x2028, 0x2029];
}

/** The persisted base of these files never holds the secret, and each file's line analysis is one of `analyses`. */
function assertSerializedBaseHidesSecret(files: Record<string, string>, secret: string,
    analyses: readonly string[] = ['available', 'not_text']): void {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-line-evidence-secret-'));
    try {
        for (const [file, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), content, 'utf8');
        }
        const base = buildReviewRemediationDeltaBase({ repoRoot: root, taskId: 'T-secret', reviewType: 'code',
            reviewTreeStateSha256: 'f'.repeat(64), changedFiles: Object.keys(files) });
        const persisted = serializeRedactedJson(base);
        assert.equal(persisted.includes(secret), false, JSON.stringify(files));
        assert.deepEqual(getReviewRemediationDeltaBaseViolations(JSON.parse(persisted) as typeof base), []);
        for (const entry of base.entries) {
            // A NUL byte makes the file binary ('not_text'): it carries no line evidence.
            assert.ok(analyses.includes(entry.line_analysis), `${entry.path}: ${entry.line_analysis} for ${JSON.stringify(files[entry.path])}`);
            assert.equal(entry.redacted_lines === null, entry.line_analysis !== 'available', entry.path);
            assert.equal(entry.line_count, entry.line_analysis === 'available'
                ? (files[entry.path].match(/[^\n]*\n|[^\n]+/gu) ?? []).length : null, entry.path);
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('no control or separator character after an empty assignment lets a secret into line evidence', () => {
    const authorization = 'Authorization: Bearer\nabc\n';
    for (const codePoint of lineEvidenceDisallowedCodePoints()) {
        const separator = String.fromCharCode(codePoint);
        const line = `OAUTH=${separator}AUTH_TOKEN=example\n`;
        const result = buildBoundedLineEvidence(Buffer.from(line, 'utf8'));
        assert.equal(result.failure, null, `U+${codePoint.toString(16).padStart(4, '0')}`);
        assert.deepEqual(result.evidence?.redactedLines, ['[REDACTED LINE]\n'], `U+${codePoint.toString(16).padStart(4, '0')}`);
        assertSerializedBaseHidesSecret({ 'src/plain.env': line, 'src/with-header.env': authorization + line }, 'example');
    }
});

/** Every separator the line evidence allowlist accepts between an empty assignment and the next key. */
const ALLOWED_SEPARATORS = [' ', '\t', '\n', '\r\n',
    ...[0xa0, 0x1680, 0x2000, 0x2005, 0x200a, 0x202f, 0x205f, 0x3000, 0xfeff].map((codePoint) => String.fromCharCode(codePoint))];

const SECRET = 'synthetic-secret';
/**
 * Units of consecutive lines. SECRET appears only where it is (part of) a secret value: as the value of a secret
 * key, inside a quoted secret or template literal, in a private key block, or on the line after a secret key or an
 * Authorization scheme with no value. Plain units never contain it, so it must never reach persisted evidence.
 */
const SECRET_UNITS: string[][] = [
    ['Authorization: Bearer', SECRET], ['Authorization: Basic   ', `  ${SECRET}`], ['Authorization:\tBearer', '', SECRET],
    [`AUTH_TOKEN="one \\" ${SECRET}"`], ['const header = `Authorization: Bearer', `${SECRET}\`;`],
    [`const t = \`AUTH_TOKEN=${'${'}value}`, `${SECRET}\`;`], ['API_KEY = "first', `${SECRET}"`], ['"token": "x', `${SECRET}"`],
    ['\'secret\': \'p', `${SECRET}'`], ['password = """', SECRET, '"""'], ['-----BEGIN PRIVATE KEY-----', SECRET, '-----END PRIVATE KEY-----'],
    ['  password: |', `    ${SECRET}`, '', `    ${SECRET}`], ['TOKEN=', SECRET], ['const password =', `    "${SECRET}";`],
    ['token:', `  - ${SECRET}`], [`PASSWD=${SECRET}`], [`url = https://user:${SECRET}@host/x`], [`"apiKey": "${SECRET}"`],
    [`OAUTH= AUTH_TOKEN=${SECRET}`], ['{', '  "password":', `    "${SECRET}"`, '}'], ['{ \'api_key\':', `  '${SECRET}' }`],
    ['{"token":', `"${SECRET}"}`], ['"Authorization":', ` "Bearer ${SECRET}"`],
    ...ALLOWED_SEPARATORS.map((separator) => [`OAUTH=${separator}AUTH_TOKEN=${SECRET}`]),
    ...lineEvidenceDisallowedCodePoints().filter((codePoint) => codePoint !== 0)
        .map((codePoint) => [`OAUTH=${String.fromCharCode(codePoint)}AUTH_TOKEN=${SECRET}`])
];
const PLAIN_UNITS: string[][] = [['plain text'], [''], ['  indented: value'], ['KEY='], ['<redacted>'], ['const a = `b`;'],
    ['name: app'], ['token.ts:12']];

function unitText(units: string[][], lineEnding: string, finalEnding: boolean): string {
    return units.map((unit) => unit.join(lineEnding)).join(lineEnding) + (finalEnding ? lineEnding : '');
}

function generatedUnitFiles(seed: number, count: number): Record<string, string> {
    const next = (bound: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % bound;
    };
    const files: Record<string, string> = {};
    SECRET_UNITS.forEach((unit, index) => {
        files[`src/single-${index}.txt`] = unitText([unit], '\n', false);
        files[`src/single-crlf-${index}.txt`] = unitText([unit], '\r\n', true);
    });
    for (let index = 0; index < count; index += 1) {
        const units = Array.from({ length: 2 + next(5) }, () => (next(2) === 0
            ? SECRET_UNITS[next(SECRET_UNITS.length)] : PLAIN_UNITS[next(PLAIN_UNITS.length)]));
        files[`src/mix-${index}.txt`] = unitText(units, ['\n', '\r\n', '\r'][next(3)], next(2) === 0);
    }
    return files;
}

/** Capture, persist and reload a base of these files; returns it after asserting nothing persisted holds SECRET. */
function assertPersistedBaseHidesSecret(files: Record<string, string>): ReturnType<typeof buildReviewRemediationDeltaBase>[] {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-line-evidence-invariant-'));
    try {
        for (const [file, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
            fs.writeFileSync(path.join(root, file), content, 'utf8');
        }
        const paths = Object.keys(files);
        const bases: ReturnType<typeof buildReviewRemediationDeltaBase>[] = [];
        for (let offset = 0; offset < paths.length; offset += 256) {
            const base = buildReviewRemediationDeltaBase({ repoRoot: root, taskId: 'T-invariant', reviewType: 'code',
                reviewTreeStateSha256: '1'.repeat(64), changedFiles: paths.slice(offset, offset + 256) });
            const serialized = serializeRedactedJson(base);
            assert.equal(serialized.includes(SECRET), false);
            const persisted = JSON.parse(serialized) as typeof base;
            assert.deepEqual(getReviewRemediationDeltaBaseViolations(persisted), []);
            assert.deepEqual(persisted.entries.map((entry) => entry.redacted_lines), base.entries.map((entry) => entry.redacted_lines));
            bases.push(base);
        }
        return bases;
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
}

test('every text file keeps line evidence and no secret value reaches it', () => {
    const files = generatedUnitFiles(0x489, 600);
    for (const [file, content] of Object.entries(files)) {
        const result = buildBoundedLineEvidence(Buffer.from(content, 'utf8'));
        assert.equal(result.failure, null, `${file}: ${JSON.stringify(content)}`);
        assert.equal(result.evidence?.redactedLines.join('').includes(SECRET), false, `${file}: ${JSON.stringify(content)}`);
    }
    for (const base of assertPersistedBaseHidesSecret(files)) {
        for (const entry of base.entries) {
            assert.equal(entry.line_analysis, 'available', `${entry.path}: ${JSON.stringify(files[entry.path])}`);
        }
    }
});

test('line evidence capture stays linear on a 1 MiB adversarial assignment file', () => {
    const line = `${'OAUTH= '.repeat(36)}xyz\n`;
    const content = line.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE);
    assert.equal(Buffer.byteLength(content, 'utf8'), REVIEW_REMEDIATION_DELTA_MAX_TEXT_BYTES);
    const started = process.hrtime.bigint();
    buildBoundedLineEvidence(Buffer.from(content, 'utf8'));
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 1000, `capture took ${elapsedMs} ms`);
});

test('a line longer than the scan bound is kept when plain and hidden whole when it holds a secret key', () => {
    const plain = `${'x'.repeat(20 * 1024)}\n`;
    const secret = `${'x '.repeat(10 * 1024)}TOKEN=${SECRET}\n`;
    const opener = `${'x '.repeat(10 * 1024)}API_KEY = "first\n${SECRET}"\nnext\n`;
    assert.deepEqual(buildBoundedLineEvidence(Buffer.from(plain + secret + opener, 'utf8')).evidence?.redactedLines,
        [plain, '[REDACTED LINE]\n', '[REDACTED LINE]\n', '[REDACTED LINE]\n', 'next\n']);
});

function filesExhaustingLineBudget(): Record<string, string> {
    const escape = String.fromCharCode(0x1b);
    const fullFile = 'x\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE);
    return {
        'src/a.txt': `${escape}[0m\n${'x\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE - 1)}`,
        'src/b.txt': fullFile,
        'src/c.txt': fullFile,
        'src/d.txt': fullFile,
        'src/e.env': `OAUTH= AUTH_TOKEN=${SECRET}\n`
    };
}

test('a file whose lines are hidden spends its line count of the snapshot line budget, so no later file gains evidence', () => {
    const files = filesExhaustingLineBudget();
    assert.equal(REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES, 4 * REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE);
    const [base] = assertPersistedBaseHidesSecret(files);
    const byPath = new Map(base.entries.map((entry) => [entry.path, entry]));
    assert.equal(byPath.get('src/a.txt')?.redacted_lines?.[0], '[REDACTED LINE]\n');
    const late = byPath.get('src/e.env')!;
    assert.equal(late.line_analysis, 'snapshot_line_budget_exceeded');
    assert.equal(late.status, 'text');
    assert.equal(late.content_sha256, createHash('sha256').update(files['src/e.env']).digest('hex'));
    assert.equal(late.line_hashes, null);
    assert.equal(late.redacted_lines, null);
});

test('replay recognizes a per-line snapshot from before late digests and rejects earlier file drift', (t) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-budget-replay-'));
    t.after(() => fs.rmSync(repoRoot, { recursive: true, force: true }));
    const files = filesExhaustingLineBudget();
    fs.mkdirSync(path.join(repoRoot, 'src'));
    for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(repoRoot, file), text);
    const options = { repoRoot, taskId: 'T-562', reviewType: 'test',
        reviewTreeStateSha256: '1'.repeat(64), changedFiles: Object.keys(files) };
    const { snapshot_sha256, ...base } = buildReviewRemediationDeltaBase(options);
    assert.equal(base.entries[0].redacted_lines?.[0], '[REDACTED LINE]\n');
    const entries = base.entries.map(entry => entry.path === 'src/e.env'
        ? { ...entry, status: 'unreviewable', content_sha256: null } : entry);
    const recorded = sha256RedactedJsonPayload({ ...base, entries, entries_sha256: sha256RedactedJsonPayload(entries) });
    assert.notEqual(recorded, snapshot_sha256);
    assert.ok(matchesPreviousRedactionReviewRemediationSnapshot(options, recorded));
    fs.writeFileSync(path.join(repoRoot, 'src/b.txt'), 'changed\n');
    assert.equal(matchesPreviousRedactionReviewRemediationSnapshot(options, recorded), false);
});

test('every generated multi-file snapshot keeps line evidence within the line budget and stores no secret', () => {
    let seed = 0x5a1;
    const next = (bound: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % bound;
    };
    for (let snapshot = 0; snapshot < 12; snapshot += 1) {
        const files: Record<string, string> = {};
        const count = 4 + next(6);
        for (let index = 0; index < count; index += 1) {
            const lines = next(3) === 0 ? 1 + next(40) : 1500 + next(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE - 1499);
            const head = unitText([SECRET_UNITS[next(SECRET_UNITS.length)]], '\n', true);
            const body = 'x\n'.repeat(Math.max(0, lines - 2));
            files[`src/s${snapshot}-${String.fromCharCode(97 + next(26))}${index}.txt`] = `${head}${body}OAUTH= AUTH_TOKEN=${SECRET}\n`;
        }
        const [base] = assertPersistedBaseHidesSecret(files);
        let charged = 0;
        for (const entry of base.entries) {
            if (entry.line_analysis === 'available') {
                charged += entry.line_count ?? 0;
                assert.equal(entry.line_count, (files[entry.path].match(/[^\n]*\n|[^\n]+/gu) ?? []).length, entry.path);
            } else {
                assert.equal(entry.line_analysis, 'snapshot_line_budget_exceeded', entry.path);
            }
        }
        assert.ok(charged <= REVIEW_REMEDIATION_DELTA_MAX_SNAPSHOT_LINES, `${charged} lines kept`);
    }
});
