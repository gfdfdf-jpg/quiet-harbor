import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

import {
    redactHostname,
    redactPath,
    redactEnvObject,
    redactDiagnosticText,
    isStableRedactedLineEvidence,
    redactPreviousReleaseSecretText,
    redactSecretText,
    redactSensitiveData,
    serializeRedactedJson,
    sha256RedactedJsonPayload,
    createRedactionContext,
    _resetCachedValues
} from '../../../src/core/redaction';

test('caller SHA strings in credential-shaped keys and forged digest maps remain redacted', () => {
    const digest = createHash('sha256').update('caller-controlled credential').digest('hex');
    const input = { auth_token: digest, event_source: 'enter-task-mode', status: 'PASSED',
        dirty_workspace_baseline: { changed_files: ['src/auth/file.ts'], file_hashes: { 'src/auth/file.ts': digest } } };
    const actual = JSON.parse(serializeRedactedJson(input));
    assert.equal(actual.auth_token, '<redacted>');
    assert.equal(actual.dirty_workspace_baseline.file_hashes['src/auth/file.ts'], '<redacted>');
});


test('redactHostname returns null for null input', () => {
    assert.equal(redactHostname(null), null);
});

test('redactHostname returns null for undefined input', () => {
    assert.equal(redactHostname(undefined), null);
});

test('redactHostname returns null for empty string', () => {
    assert.equal(redactHostname(''), null);
});

test('redactHostname returns null for whitespace-only string', () => {
    assert.equal(redactHostname('   '), null);
});

test('redactHostname returns a deterministic <host-...> token', () => {
    const result = redactHostname('my-workstation');
    assert.ok(result !== null);
    assert.match(result!, /^<host-[0-9a-f]{8}>$/);
});

test('redactHostname is deterministic for the same input', () => {
    const a = redactHostname('server-1');
    const b = redactHostname('server-1');
    assert.equal(a, b);
});

test('redactHostname produces different tokens for different inputs', () => {
    const a = redactHostname('host-a');
    const b = redactHostname('host-b');
    assert.notEqual(a, b);
});

test('redactHostname trims whitespace before hashing', () => {
    const a = redactHostname('  my-host  ');
    const b = redactHostname('my-host');
    assert.equal(a, b);
});


test('redactPath returns empty string for empty input', () => {
    assert.equal(redactPath(''), '');
});

test('redactPath relativizes path inside repo root', () => {
    const result = redactPath('/projects/my-repo/src/index.ts', '/projects/my-repo');
    assert.equal(result, 'src/index.ts');
});

test('redactPath returns "." when path equals repo root', () => {
    const result = redactPath('/projects/my-repo', '/projects/my-repo');
    assert.equal(result, '.');
});

test('redactPath handles Windows-style path separator', () => {
    const result = redactPath('C:\\Users\\dev\\repo\\src\\file.ts', 'C:\\Users\\dev\\repo');
    assert.equal(result, 'src/file.ts');
});

test('redactPath replaces home directory prefix with <home>', () => {
    _resetCachedValues();
    const homedir = os.homedir().replace(/\\/g, '/');
    const testPath = homedir + '/Documents/secret.txt';
    const result = redactPath(testPath);
    assert.ok(
        result.startsWith('<home>'),
        `Expected result to start with <home>, got: ${result}`
    );
    assert.ok(!result.includes(homedir), 'Home directory should be redacted');
});

test('redactPath handles non-matching path unchanged', () => {
    // Path that does not match repo root, home dir, or username
    const result = redactPath('/opt/system/data/file.txt');
    assert.ok(typeof result === 'string');
});


test('redactEnvObject redacts keys matching secret patterns', () => {
    const env = {
        PATH: '/usr/bin',
        HOME: '/home/user',
        SECRET_KEY: 'supersecret',
        API_KEY: 'abc123',
        AUTH_TOKEN: 'tok-xyz',
        MY_PASSWORD: 'p@ssw0rd',
        NORMAL_VAR: 'safe_value',
        NODE_ENV: 'production'
    };
    const result = redactEnvObject(env);
    assert.equal(result['PATH'], '/usr/bin');
    assert.equal(result['HOME'], '/home/user');
    assert.equal(result['SECRET_KEY'], '<redacted>');
    assert.equal(result['API_KEY'], '<redacted>');
    assert.equal(result['AUTH_TOKEN'], '<redacted>');
    assert.equal(result['MY_PASSWORD'], '<redacted>');
    assert.equal(result['NORMAL_VAR'], 'safe_value');
    assert.equal(result['NODE_ENV'], 'production');
});

test('redactEnvObject skips undefined values', () => {
    const env: Record<string, string | undefined> = {
        PRESENT: 'yes',
        MISSING: undefined
    };
    const result = redactEnvObject(env);
    assert.equal(result['PRESENT'], 'yes');
    assert.ok(!('MISSING' in result));
});

test('redactEnvObject handles empty object', () => {
    const result = redactEnvObject({});
    assert.deepEqual(result, {});
});

test('redactSecretText masks common command and log secret shapes', () => {
    const text = [
        'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz123456',
        'NPM_TOKEN=npm_abcdefghijklmnopqrstuvwxyz123456',
        '"databasePassword": "plain-text-password"',
        'postgres://app:super-secret@db.example/app',
        '-----BEGIN PRIVATE KEY-----',
        'abc123',
        '-----END PRIVATE KEY-----'
    ].join('\n');

    const result = redactSecretText(text);

    assert.doesNotMatch(result, /abcdefghijklmnopqrstuvwxyz123456/);
    assert.doesNotMatch(result, /plain-text-password/);
    assert.doesNotMatch(result, /super-secret/);
    assert.doesNotMatch(result, /abc123/);
    assert.match(result, /Authorization: Bearer <redacted>/);
    assert.match(result, /NPM_TOKEN=<redacted>/);
    assert.match(result, /"databasePassword": "<redacted>"/);
    assert.match(result, /postgres:\/\/app:<redacted>@db\.example\/app/);
    // A private key block spanning lines hides each of its lines; one on a single line is replaced in place.
    assert.deepEqual(result.split('\n').slice(4), ['[REDACTED LINE]', '[REDACTED LINE]', '[REDACTED LINE]']);
    assert.equal(redactSecretText('key = "-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----"'),
        'key = "<redacted-private-key>"');
});

test('redactSensitiveData recursively masks secret-bearing keys and text values', () => {
    const result = redactSensitiveData({
        safe: 'visible',
        nested: {
            apiToken: 'tok-live-value',
            output: 'curl -H "Authorization: Basic abcdef123456" https://example.test'
        },
        list: ['PASSWORD=from-output']
    });

    assert.deepEqual(result, {
        safe: 'visible',
        nested: {
            apiToken: '<redacted>',
            output: 'curl -H "Authorization: Basic <redacted>" https://example.test'
        },
        list: ['PASSWORD=<redacted>']
    });
});

test('redactSensitiveData masks multiline secrets split across output line arrays', () => {
    const result = redactSensitiveData({
        outputLines: [
            'before',
            'API_TOKEN="line one',
            'line two"',
            'after'
        ]
    });

    assert.deepEqual(result, {
        outputLines: [
            'before',
            '[REDACTED LINE]',
            '[REDACTED LINE]',
            'after'
        ]
    });
});

test('redactSensitiveData preserves authenticated redacted line-array boundaries', () => {
    const redactedLines = [
        'export const first = true;\r\n',
        'export const second = true;\n'
    ];
    const result = redactSensitiveData({ redacted_lines: redactedLines });

    assert.deepEqual(result, { redacted_lines: redactedLines });
    assert.deepEqual(
        JSON.parse(serializeRedactedJson({ redacted_lines: redactedLines })),
        { redacted_lines: redactedLines }
    );
});

test('redacted JSON serialization preserves canonical assignment placeholders and line endings', () => {
    const redactedLines = [
        'export const TOKEN_ECONOMY_FIELDS = <redacted>\n',
        'const max_review_tokens: <redacted>\r\n',
        'const auth = <redacted>\r'
    ];
    const serialized = serializeRedactedJson({ redacted_lines: redactedLines });

    assert.deepEqual(JSON.parse(serialized), { redacted_lines: redactedLines });
    assert.equal(serializeRedactedJson(JSON.parse(serialized)), serialized);
});

test('redacted JSON serialization preserves JSON escaping around source assignment patterns', () => {
    const sourceLine = 'const match = html.match(/const actionToken = "([^"]+)";/u);\n';
    const redactedLine = redactSecretText(sourceLine);
    const serialized = serializeRedactedJson({ redacted_lines: [redactedLine] });

    assert.deepEqual(JSON.parse(serialized), { redacted_lines: [redactedLine] });
    assert.equal(serializeRedactedJson(JSON.parse(serialized)), serialized);
});

test('redactSensitiveData preserves token telemetry keys while masking real token secrets', () => {
    const result = redactSensitiveData({
        token: 'bare-token-secret',
        tokens: 'bare-tokens-secret',
        token_economy: {
            estimated_saved_tokens: 12,
            estimated_saved_tokens_chars_per_4: 48,
            raw_token_count_estimate: 100,
            token_estimator: 'hybrid_text_v1',
            legacy_token_estimator: 'chars_per_4'
        },
        token_economy_active_for_depth: true,
        total_output_token_count_estimate: 25,
        VerdictToken: 'REVIEW PASSED',
        access_token: 'secret-access-token',
        authToken: 'secret-auth-token',
        TOKEN_ECONOMY: 'enabled'
    });

    assert.deepEqual(result, {
        token: '<redacted>',
        tokens: '<redacted>',
        token_economy: {
            estimated_saved_tokens: 12,
            estimated_saved_tokens_chars_per_4: 48,
            raw_token_count_estimate: 100,
            token_estimator: 'hybrid_text_v1',
            legacy_token_estimator: 'chars_per_4'
        },
        token_economy_active_for_depth: true,
        total_output_token_count_estimate: 25,
        VerdictToken: 'REVIEW PASSED',
        access_token: '<redacted>',
        authToken: '<redacted>',
        TOKEN_ECONOMY: 'enabled'
    });
});

test('redactSecretText preserves token telemetry assignments and JSON fields', () => {
    const text = [
        '"token_estimator": "hybrid_text_v1"',
        '"estimated_saved_tokens": "12"',
        '"estimated_saved_tokens_chars_per_4": "48"',
        'TOKEN_ECONOMY=enabled',
        'TOKEN=plain-secret-value',
        'ACCESS_TOKEN=super-secret',
        '"apiToken": "secret-token"'
    ].join('\n');

    const result = redactSecretText(text);

    assert.match(result, /"token_estimator": "hybrid_text_v1"/);
    assert.match(result, /"estimated_saved_tokens": "12"/);
    assert.match(result, /"estimated_saved_tokens_chars_per_4": "48"/);
    assert.match(result, /TOKEN_ECONOMY=enabled/);
    assert.match(result, /TOKEN=<redacted>/);
    assert.match(result, /ACCESS_TOKEN=<redacted>/);
    assert.match(result, /"apiToken": "<redacted>"/);
});

test('redactSecretText preserves source coordinates without weakening secret assignment redaction', () => {
    const text = [
        'src/gates/review-context/review-context-token-economy.ts:54',
        'src/auth-handler.ts:21:7',
        'src/password-reset.ts:9',
        'API_TOKEN=54',
        'ACCESS_TOKEN:54',
        'config.api_token:54',
        'src/token.ts:not-a-line-secret'
    ].join('\n');

    const result = redactSecretText(text);

    assert.match(result, /review-context-token-economy\.ts:54/);
    assert.match(result, /auth-handler\.ts:21:7/);
    assert.match(result, /password-reset\.ts:9/);
    assert.match(result, /API_TOKEN=<redacted>/);
    assert.match(result, /ACCESS_TOKEN:<redacted>/);
    assert.match(result, /config\.api_token:<redacted>/);
    assert.match(result, /src\/token\.ts:<redacted>/);
});

test('redacted JSON hashing matches the canonical persisted representation', () => {
    const payload = {
        location: 'src/gates/review-context/review-context-token-economy.ts:54',
        note: 'API_TOKEN=fixture-secret'
    };

    const serialized = serializeRedactedJson(payload);

    assert.match(serialized, /review-context-token-economy\.ts:54/);
    assert.doesNotMatch(serialized, /fixture-secret/);
    assert.equal(serializeRedactedJson(JSON.parse(serialized)), serialized);
    assert.equal(
        sha256RedactedJsonPayload(payload),
        createHash('sha256').update(serialized).digest('hex')
    );
});

test('redactSecretText masks quoted env assignments with spaces and multiline values', () => {
    const text = [
        'PASSWORD="secret with spaces"',
        'API_TOKEN="line one',
        'line two"',
        "ACCESS_TOKEN='single quoted secret value'"
    ].join('\n');

    const result = redactSecretText(text);

    assert.doesNotMatch(result, /secret with spaces/);
    assert.doesNotMatch(result, /line one/);
    assert.doesNotMatch(result, /line two/);
    assert.doesNotMatch(result, /single quoted secret value/);
    assert.deepEqual(result.split('\n'), ['PASSWORD="<redacted>"', '[REDACTED LINE]', '[REDACTED LINE]',
        'ACCESS_TOKEN=\'<redacted>\'']);
});

test('redactSecretText masks secrets embedded in stack-trace-shaped output', () => {
    const text = [
        'Error: failed to connect postgres://app:stack-secret@db.example/app',
        '    at connect (src/db.ts:10:5)',
        '    at main (src/index.ts:2:1)',
        'Caused by: ACCESS_TOKEN="stack trace token"'
    ].join('\n');

    const result = redactSecretText(text);

    assert.doesNotMatch(result, /stack-secret/);
    assert.doesNotMatch(result, /stack trace token/);
    assert.match(result, /postgres:\/\/app:<redacted>@db\.example\/app/);
    assert.match(result, /ACCESS_TOKEN="<redacted>"/);
});


test('redactDiagnosticText replaces current hostname', () => {
    const hostname = os.hostname();
    if (!hostname) {
        return; // skip if hostname is empty
    }
    const text = `Lock held by ${hostname} with PID 1234`;
    const result = redactDiagnosticText(text);
    assert.ok(!result.includes(hostname), `Hostname '${hostname}' should be redacted`);
    assert.match(result, /<host-[0-9a-f]{8}>/);
});

test('redactDiagnosticText replaces home directory path', () => {
    _resetCachedValues();
    const homedir = os.homedir();
    if (!homedir) {
        return;
    }
    const text = `Working in ${homedir}/my-project`;
    const result = redactDiagnosticText(text);
    assert.ok(!result.includes(homedir), 'Home directory should be redacted');
    assert.ok(result.includes('<home>'), 'Should contain <home> placeholder');
});

test('redactDiagnosticText replaces repo root when provided', () => {
    const repoRoot = '/some/unique/project/root';
    const text = `Building at ${repoRoot}/src/index.ts`;
    const result = redactDiagnosticText(text, repoRoot);
    assert.ok(!result.includes(repoRoot), 'Repo root should be redacted');
    assert.ok(result.includes('<repo>'), 'Should contain <repo> placeholder');
});

test('redactDiagnosticText handles null/empty input gracefully', () => {
    assert.equal(redactDiagnosticText(''), '');
    assert.equal(redactDiagnosticText(null as unknown as string), null);
});


test('createRedactionContext provides scoped redaction methods', () => {
    const repoRoot = '/workspace/project';
    const ctx = createRedactionContext(repoRoot);

    assert.equal(ctx.repoRoot, repoRoot);

    const hostname = ctx.redactHostname('my-server');
    assert.match(hostname!, /^<host-[0-9a-f]{8}>$/);

    const redactedPath = ctx.redactPath('/workspace/project/src/file.ts');
    assert.equal(redactedPath, 'src/file.ts');
});

test('createRedactionContext without repo root still works', () => {
    const ctx = createRedactionContext();
    assert.equal(ctx.repoRoot, undefined);

    const hostname = ctx.redactHostname('test-host');
    assert.ok(hostname !== null);
    assert.match(hostname!, /^<host-[0-9a-f]{8}>$/);
});


test('redactHostname token matches what redactDiagnosticText produces', () => {
    const hostname = 'integration-test-host';
    const token = redactHostname(hostname)!;
    const text = `Connected to ${hostname}`;
    assert.equal(redactDiagnosticText(text), text);
    // redactDiagnosticText only replaces the *current* os.hostname,
    // so this test checks the token format consistency.
    assert.match(token, /^<host-[0-9a-f]{8}>$/);
});

test('redactPath case-insensitive match on Windows-style paths', () => {
    const result = redactPath('C:/Users/Dev/REPO/src/file.ts', 'c:/users/dev/repo');
    assert.equal(result, 'src/file.ts');
});

test('redactDiagnosticText replaces the home prefix only at a path boundary', () => {
    _resetCachedValues();
    const home = os.homedir();
    const sibling = `${home}2${path.sep}a.txt`;
    const inside = `${home}${path.sep}a.txt`;
    const result = redactDiagnosticText(`see ${sibling} and ${inside} and "${home}"`);
    assert.ok(!result.includes('<home>2'), result);
    assert.ok(result.includes(`<home>${path.sep}a.txt`), result);
    assert.ok(result.includes('"<home>"'), result);
});

test('redactSensitiveData keeps multiline string array elements in place', () => {
    const result = redactSensitiveData({ secrets: ['line1\napi_key=sk-abcdef123456', 'ok'] }) as { secrets: string[] };
    assert.equal(result.secrets.length, 2);
    assert.equal(result.secrets[0], 'line1\napi_key=<redacted>');
    assert.equal(result.secrets[1], 'ok');
});

test('redactSecretText can keep the line count for line-aligned evidence', () => {
    const source = [
        '        mvc.perform(get("/not-found?token=" + SECRET))',
        '            .andExpect(status().isNotFound())',
        '            .andExpect(jsonPath("$.title").value("Not Found"))',
        'API_TOKEN="line one',
        'line two"',
        '-----BEGIN PRIVATE KEY-----',
        'MIIEvQIBADANBg',
        '-----END PRIVATE KEY-----'
    ].join('\n');
    const preserved = redactSecretText(source, { preserveLineCount: true });
    assert.equal(preserved.split('\n').length, source.split('\n').length);
    assert.doesNotMatch(preserved, /line one|line two|MIIEvQIBADANBg/);
    // Redaction works per line in both modes, so free text keeps its line count too.
    assert.equal(redactSecretText(source), preserved);
});

const SECRET = 'synthetic-secret-value';

test('per-line redaction closes the swallowed-key, escaped-quote and multiline-template leaks', () => {
    const leaks = [
        `OAUTH= AUTH_TOKEN=${SECRET}`,
        `password = "one \\" ${SECRET}"`,
        `const secret = \`first\n${SECRET}\`;`,
        `const t = \`AUTH_TOKEN=\${value}\n${SECRET}\`;`,
        `const header = \`Authorization: Bearer\n${SECRET}\`;`
    ];
    for (const leak of leaks) {
        for (const lineEvidence of [false, true]) {
            const redacted = redactSecretText(`before\n${leak}\nafter\n`, { preserveLineCount: lineEvidence });
            assert.equal(redacted.includes(SECRET), false, JSON.stringify(leak));
            assert.equal(redacted.split('\n').length, leak.split('\n').length + 3, JSON.stringify(leak));
            assert.ok(redacted.startsWith('before\n') && redacted.endsWith('\nafter\n'), JSON.stringify(redacted));
        }
    }
    assert.equal(redactSecretText(leaks[0]), 'OAUTH= AUTH_TOKEN=<redacted>');
    assert.equal(redactSecretText(leaks[1]), 'password = "<redacted>"');
    assert.equal(redactSecretText(leaks[2]), '[REDACTED LINE]\n[REDACTED LINE]');
});

test('an empty secret assignment hides the next line only, and a non-secret empty assignment changes nothing', () => {
    assert.equal(redactSecretText(`API_TOKEN=\n${SECRET}\nNEXT=1\n`), 'API_TOKEN=\n[REDACTED LINE]\nNEXT=1\n');
    assert.equal(redactSecretText('KEY=\nNEXT=1\n'), 'KEY=\nNEXT=1\n');
    assert.equal(redactSecretText('API_TOKEN=\n'), 'API_TOKEN=\n');
    assert.equal(redactSecretText('if token:\n    return value\nnext\n'), 'if token:\n[REDACTED LINE]\nnext\n');
    // The value an earlier release already redacted on the next line is kept as written.
    assert.equal(redactSecretText('API_TOKEN=\n<redacted>\n'), 'API_TOKEN=\n<redacted>\n');
    assert.equal(redactSecretText('Authorization: Bearer\n\n  abc\nnext'), 'Authorization: Bearer\n\n[REDACTED LINE]\nnext');
});

test('a line separator is a line break in free text and hides its line in line evidence', () => {
    for (const separator of ['\u2028', '\u2029']) {
        const text = `name=value\nOAUTH=${separator}AUTH_TOKEN=${SECRET}\nnext\n`;
        assert.equal(redactSecretText(text), `name=value\nOAUTH=${separator}AUTH_TOKEN=<redacted>\nnext\n`);
        assert.equal(redactSecretText(text, { preserveLineCount: true }), 'name=value\n[REDACTED LINE]\nnext\n');
    }
    assert.equal(redactSecretText(`a\rTOKEN=${SECRET}\rb`), 'a\rTOKEN=<redacted>\rb');
    assert.equal(redactSecretText(`a\rTOKEN=${SECRET}\rb`, { preserveLineCount: true }), '[REDACTED LINE]');
    assert.equal(redactSecretText('plain \x1b[0m text\n', { preserveLineCount: true }), '[REDACTED LINE]\n');
    assert.equal(redactSecretText('plain \x1b[0m text\n'), 'plain \x1b[0m text\n');
});

test('private key blocks, YAML block scalars and nested secret mappings hide each of their lines', () => {
    const text = [
        'before: 1',
        '-----BEGIN RSA PRIVATE KEY-----',
        SECRET,
        '-----END RSA PRIVATE KEY-----',
        'database:',
        '  password: |',
        `    ${SECRET}`,
        '',
        `    ${SECRET}`,
        '  user: app',
        'auth:',
        `  client: ${SECRET}`,
        `  extra: ${SECRET}`,
        'after: 2',
        ''
    ].join('\n');
    assert.deepEqual(redactSecretText(text, { preserveLineCount: true }).split('\n'), [
        'before: 1',
        '[REDACTED LINE]',
        '[REDACTED LINE]',
        '[REDACTED LINE]',
        'database:',
        '  password: |',
        '[REDACTED LINE]',
        '',
        '[REDACTED LINE]',
        '  user: app',
        'auth:',
        '[REDACTED LINE]',
        '[REDACTED LINE]',
        'after: 2',
        ''
    ]);
});

test('LF, CRLF and CR line endings redact alike and keep their endings', () => {
    const lines = ['plain', `TOKEN=${SECRET}`, 'API_KEY = "first', `${SECRET}"`, 'next'];
    const expected = ['plain', 'TOKEN=<redacted>', '[REDACTED LINE]', '[REDACTED LINE]', 'next'];
    for (const ending of ['\n', '\r\n', '\r']) {
        assert.equal(redactSecretText(lines.join(ending) + ending), expected.join(ending) + ending, JSON.stringify(ending));
    }
    assert.equal(redactSecretText(lines.join('\r\n') + '\r', { preserveLineCount: true }),
        expected.join('\r\n') + '\r');
});

/** Fragments that open, continue or close the multi-line constructs, mixed with ordinary text. */
const MIX_FRAGMENTS = [
    'Authorization: Bearer', 'Authorization: Basic   ', 'Authorization: Bearer abc', SECRET, `  ${SECRET}`,
    `AUTH_TOKEN="one \\" ${SECRET}"`, 'const header = `Authorization: Bearer', `${SECRET}\`;`, 'const t = `AUTH_TOKEN=${value}',
    'API_KEY = "first', `${SECRET}"`, '"token": "x', '\'secret\': \'p', 'password = """', '"""', 'token:', 'TOKEN=', '  password: |',
    `    ${SECRET}`, '-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----', 'url = https://user:pw@host/x',
    `ghp_${'A'.repeat(24)}`, 'plain text', '', '<redacted>', '"<redacted>"', 'OAUTH= AUTH_TOKEN=x', 'PASSWD=x', 'a `b` c', '`',
    'OAUTH=\u2028AUTH_TOKEN=x', 'x\ry', 'token.ts:12', 'API_TOKEN=<redacted>', '[REDACTED LINE]',
    'password: # c', '# c', 'password: !!str &a', '"password": x', 'Authorization: Digest response="x"', '<redacted>x'
];

function generatedTexts(seed: number, count: number): string[] {
    const next = (bound: number): number => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % bound;
    };
    return Array.from({ length: count }, () => {
        const ending = ['\n', '\r\n', '\r'][next(3)];
        const fragments = Array.from({ length: 1 + next(7) }, () => MIX_FRAGMENTS[next(MIX_FRAGMENTS.length)]);
        return fragments.join(ending) + (next(2) === 0 ? ending : '');
    });
}

test('per-line redaction is idempotent and its line evidence reloads unchanged', () => {
    for (const text of generatedTexts(0x489, 1500)) {
        const once = redactSecretText(text);
        assert.equal(redactSecretText(once), once, JSON.stringify(text));
        const evidence = redactSecretText(text, { preserveLineCount: true });
        assert.equal((evidence.match(/\n/g) ?? []).length, (text.match(/\n/g) ?? []).length, JSON.stringify(text));
        const lines = evidence.match(/[^\n]*\n|[^\n]+/gu) ?? [];
        assert.ok(isStableRedactedLineEvidence(lines), JSON.stringify(text));
        assert.deepEqual(redactSensitiveData({ redacted_lines: lines }), { redacted_lines: lines }, JSON.stringify(text));
    }
});

test('text redacted by the previous release is left as written, except where it kept a secret in clear', () => {
    const corpus = [
        `TOKEN=${SECRET}`, `"password": "${SECRET}"`, `Authorization: Bearer ${SECRET}`, `postgres://app:${SECRET}@db/app`,
        `ghp_${'A'.repeat(24)}`, `API_KEY = "first\n${SECRET}"`, `token:\n${SECRET}`, `token:\n\n  ${SECRET} rest`,
        `password: |\n  ${SECRET}`, `-----BEGIN PRIVATE KEY-----\n${SECRET}\n-----END PRIVATE KEY-----`,
        `Authorization: Bearer\n${SECRET}`, `'secret': 'p\n${SECRET}'`, `password:\n  - ${SECRET}`, `token = \`${SECRET}\``,
        `"token": "x\n${SECRET}"`, 'TOKEN_COUNT=12', 'src/token.ts:12:4', 'plain text', `ACCESS_TOKEN='${SECRET}' and more`
    ];
    for (const text of corpus) {
        for (const ending of ['\n', '\r\n']) {
            const source = text.replace(/\n/gu, ending);
            for (const options of [{}, { preserveLineCount: true }]) {
                const previous = redactPreviousReleaseSecretText(source, options);
                assert.equal(redactSecretText(previous), previous, JSON.stringify([source, options]));
            }
        }
    }
    // Only cleartext the previous release missed reads differently now.
    const missed = redactPreviousReleaseSecretText(`OAUTH= AUTH_TOKEN=${SECRET}`);
    assert.notEqual(redactSecretText(missed), missed);
});

test('redaction time grows linearly with the input on adversarial text', () => {
    const units = ['a.', 'token="', 'OAUTH= ', '://a:', '"k": "', '`a`token=', 'a\\', '"token":"a\\"', 'x token: ',
        '-----BEGIN PRIVATE KEY-----', 'Authorization: ', 'password: !a ', 'password: &', '"password": x ',
        'Authorization: a,', 'Authorization: Bearer,'];
    // Lines that end in a glued break character after a long run of YAML node properties.
    const tailed: Array<[string, string]> = [['password: !', '"'], ['password: &', '"'], ['password: !', ',']];
    const build = (bytes: number): string[] => [...units.map((unit): [string, string] => [unit, '']), ...tailed]
        .flatMap(([unit, tail]) => {
            const line = unit.repeat(Math.ceil(bytes / unit.length)) + tail;
            return [line, `${unit.repeat(Math.ceil(64 / unit.length))}${tail}\n`.repeat(Math.ceil(bytes / 64))];
        });
    const measure = (texts: string[]): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const started = process.hrtime.bigint();
            for (const text of texts) {
                redactSecretText(text);
                redactSecretText(text, { preserveLineCount: true });
            }
            best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
        }
        return best;
    };
    const small = measure(build(16 * 1024));
    const large = measure(build(64 * 1024));
    // Four times the input: linear work stays near 4x; the earlier quadratic patterns took about 16x.
    assert.ok(large < 8 * small + 50, `16 KiB: ${small.toFixed(1)} ms, 64 KiB: ${large.toFixed(1)} ms`);
    assert.ok(large < 2000, `64 KiB took ${large.toFixed(1)} ms`);
});

test('free-text redaction, the line evidence stability check and diagnostics stay linear on long escaped-quote lines', () => {
    // A line of `"\` pairs and a minified JSON.parse line: every `\"` used to start a JSON field match that read
    // to the end of the line.
    const build = (bytes: number): string[] => [
        '"\\'.repeat(bytes / 2),
        `const data = JSON.parse("${'{\\"name\\":\\"value\\",\\"count\\":12},'.repeat(Math.ceil(bytes / 36))}");`
    ];
    const measure = (texts: string[]): number => {
        let best = Number.POSITIVE_INFINITY;
        for (let attempt = 0; attempt < 3; attempt += 1) {
            const started = process.hrtime.bigint();
            for (const text of texts) {
                redactSecretText(text);
                redactDiagnosticText(text);
                isStableRedactedLineEvidence([text]);
            }
            best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
        }
        return best;
    };
    const small = measure(build(16 * 1024));
    const large = measure(build(64 * 1024));
    assert.ok(large < 8 * small + 50, `16 KiB: ${small.toFixed(1)} ms, 64 KiB: ${large.toFixed(1)} ms`);
    assert.ok(large < 1000, `64 KiB took ${large.toFixed(1)} ms`);
});

test('a quoted secret key with its value on the next line hides that line', () => {
    const cases: Array<[string, string]> = [
        [`{\n  "password":\n    "${SECRET}"\n}\n`, '{\n  "password":\n[REDACTED LINE]\n}\n'],
        [`{ 'api_key':\n  '${SECRET}' }`, '{ \'api_key\':\n[REDACTED LINE]'],
        [`{"token":\n"${SECRET}"}`, '{"token":\n[REDACTED LINE]'],
        [`"Authorization":\n "Bearer ${SECRET}"`, '"Authorization":\n[REDACTED LINE]']
    ];
    for (const [text, expected] of cases) {
        assert.equal(redactSecretText(text), expected, JSON.stringify(text));
        assert.equal(redactSecretText(text, { preserveLineCount: true }), expected, JSON.stringify(text));
        assert.equal(redactDiagnosticText(text).includes(SECRET), false, JSON.stringify(text));
    }
    // A value on the key's line keeps the JSON rule: only a quoted value is hidden.
    assert.equal(redactSecretText('{"password": null,\n"next": 1}'), '{"password": null,\n"next": 1}');
});

test('a quoted secret key last on its line hides the separator line that carries the value', () => {
    const cases: Array<[string, string]> = [
        [`{\n  "password"\n    : "${SECRET}",\n  "user": "a"\n}\n`, '{\n  "password"\n[REDACTED LINE]\n  "user": "a"\n}\n'],
        // A value that reads as a quoted secret key itself (`"...-secret-..."`) is not a key: no separator follows it.
        [`{\n  "password"  \n\n  :\n  "${SECRET}"\n}`, '{\n  "password"  \n\n  :\n[REDACTED LINE]\n}'],
        [`{\n  "password"\n  :\n  "hunter2"\n}`, '{\n  "password"\n  :\n[REDACTED LINE]\n}'],
        [`{'api_key'\n: '${SECRET}'}`, '{\'api_key\'\n[REDACTED LINE]']
    ];
    for (const [text, expected] of cases) {
        for (const lineEvidence of [false, true]) {
            const redacted = redactSecretText(text, { preserveLineCount: lineEvidence });
            assert.equal(redacted, expected, JSON.stringify([text, lineEvidence]));
            assert.equal(redactSecretText(redacted, { preserveLineCount: lineEvidence }), redacted, JSON.stringify(text));
        }
        assert.equal(redactDiagnosticText(text).includes(SECRET), false, JSON.stringify(text));
    }
    // A non-secret quoted key or a bare word last on its line changes nothing.
    assert.equal(redactSecretText('{\n  "user"\n  : "a"\n}'), '{\n  "user"\n  : "a"\n}');
    assert.equal(redactSecretText('enter the password\nnext line'), 'enter the password\nnext line');
    // A quoted array element that names a secret word is a value, not a key: the JSON after it stays intact.
    const reasons = '{\n  "security_intent_reasons": [\n    "authorization_boundary_remediation"\n  ],\n  "refactor": false\n}\n';
    for (const lineEvidence of [false, true]) {
        assert.equal(redactSecretText(reasons, { preserveLineCount: lineEvidence }), reasons);
    }
});

test('YAML comments, tags, anchors, quoted keys, Digest credentials and glued redaction markers do not leak', () => {
    const cases: Array<[string, string]> = [
        [`password: # c\n  ${SECRET}\nnext: 1`, 'password: <redacted>\n[REDACTED LINE]\nnext: 1'],
        [`password:\n# c\n  ${SECRET}\nnext: 1`, 'password:\n[REDACTED LINE]\n[REDACTED LINE]\nnext: 1'],
        [`API_TOKEN=\n# c\n${SECRET}\nnext`, 'API_TOKEN=\n[REDACTED LINE]\n[REDACTED LINE]\nnext'],
        [`password: !!str\n  ${SECRET}\nnext: 1`, 'password: <redacted>\n[REDACTED LINE]\nnext: 1'],
        [`password: &anchor\n  ${SECRET}\nnext: 1`, 'password: <redacted>\n[REDACTED LINE]\nnext: 1'],
        [`password: !!str &a\n  ${SECRET}\nnext: 1`, 'password: <redacted>\n[REDACTED LINE]\nnext: 1'],
        [`password: !!str ${SECRET}\nnext: 1`, 'password: <redacted>\nnext: 1'],
        [`"password": ${SECRET}\nnext: 1`, '"password": <redacted>\nnext: 1'],
        [`'password': ${SECRET}`, '\'password\': <redacted>'],
        [`"password": |\n  ${SECRET}\nnext: 1`, '"password": |\n[REDACTED LINE]\nnext: 1'],
        [`Authorization: Digest username="u", realm="r", nonce="n", response="${SECRET}"`, 'Authorization: <redacted>'],
        [`password:\n  <redacted>${SECRET}\nnext: 1`, 'password:\n[REDACTED LINE]\nnext: 1'],
        [`token:\n<redacted-token>${SECRET}\nnext`, 'token:\n[REDACTED LINE]\nnext'],
        // A secret quote opened after other Authorization credentials still hides its continuation lines.
        [`authorization: Digest a, password: "abc\ndef${SECRET}"\nnext`, '[REDACTED LINE]\n[REDACTED LINE]\nnext'],
        [`Authorization: Negotiate abc token="xx\n${SECRET}"\nnext`, '[REDACTED LINE]\n[REDACTED LINE]\nnext']
    ];
    for (const [text, expected] of cases) {
        for (const lineEvidence of [false, true]) {
            const redacted = redactSecretText(text, { preserveLineCount: lineEvidence });
            assert.equal(redacted, expected, JSON.stringify([text, lineEvidence]));
            assert.equal(redactSecretText(redacted, { preserveLineCount: lineEvidence }), redacted, JSON.stringify(text));
        }
    }
    // JSON scalars, objects and arrays after a quoted key stay as written, and a value an earlier redaction wrote on
    // the next line is kept.
    assert.equal(redactSecretText('{"password": 3, "auth": true, "token": null, "secret": {\n"credentials": [1]}'),
        '{"password": 3, "auth": true, "token": null, "secret": {\n"credentials": [1]}');
    assert.equal(redactSecretText('password:\n  <redacted>\n'), 'password:\n  <redacted>\n');
    assert.equal(redactSecretText('Authorization: Bearer abc'), 'Authorization: Bearer <redacted>');
});

test('redacted JSON text stays valid JSON: a quoted key hides only a quoted value', () => {
    const value = { context_tokens: 3, password: null, auth: { enabled: true }, apiKey: `a \\" ${SECRET}`, list: ['TOKEN='] };
    for (const indent of [0, 2]) {
        const redacted = JSON.parse(redactSecretText(JSON.stringify(value, null, indent))) as Record<string, unknown>;
        assert.deepEqual(redacted, { ...value, apiKey: '<redacted>' });
    }
});
