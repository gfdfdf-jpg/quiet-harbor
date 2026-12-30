import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { categorizeFile } from '../../../../src/gates/review-remediation/review-remediation-file-category';
import { isAssertionOrCommentOnlyTestEdit } from '../../../../src/gates/review-remediation/review-remediation-test-edit';
import type { ReviewRemediationReadableDiffLine } from '../../../../src/gates/review-remediation/review-remediation-readable-diff';

function evidence(before: string, after: string): ReviewRemediationReadableDiffLine[] {
    const lines = (text: string) => text.split('\n');
    return [...lines(before).map((text, i) => ({ operation: 'deletion' as const, baseline_line: i + 1, current_line: null,
        segment_index: 1, segment_count: 1, text, source_line_sha256: createHash('sha256').update(text).digest('hex') })),
    ...lines(after).map((text, i) => ({ operation: 'addition' as const, baseline_line: null, current_line: i + 1,
        segment_index: 1, segment_count: 1, text, source_line_sha256: createHash('sha256').update(text).digest('hex') }))];
}

test('Rust assertion inside a test module preserves production review only with intact surrounding code', () => {
    const before = 'fn live() {\n    assert!(check());\n}\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn checks() {\n        assert!(ok());\n    }\n}';
    const after = before.replace('assert!(ok());', 'assert!(ok());\n        assert_eq!(add("a", "b"), Err(Error::Overflow(2)));');
    const file = 'src/lib.rs';
    const category = (text: string, previousPath?: string) => categorizeFile({
        filePath: file, fileRoles: { [file]: 'source' }, operation: 'modified', previousPath,
        baselineStatus: 'text', currentStatus: 'text', readableLines: evidence(before, text),
        changedLines: 1, lineDeltaUnavailableReason: null, testPathRegexes: [], structuralPatterns: [], structuralThreshold: 40
    }).category;
    assert.equal(category(after), 'leaf_test');
    assert.equal(category(after.replace('check()', 'changed()')), 'production');
    assert.equal(category(after, 'src/old.rs'), 'production');
    for (const [prefix, type] of [['r', '&str'], ['br', '&[u8]'], ['cr', '&core::ffi::CStr']]) {
        const constant = (text: string) => `pub const SAMPLE: ${type} = ${prefix}#""\n${text}\n// "#;`;
        assert.equal(isAssertionOrCommentOnlyTestEdit(file, evidence(constant(before), constant(after))), false, prefix);
    }
    for (const [open, close] of ['()', '[]', '{}']) {
        const macro = (text: string) => `pub const SAMPLE: &str = stringify!${open}\n${text}\n${close};`;
        assert.equal(isAssertionOrCommentOnlyTestEdit(file, evidence(macro(before), macro(after))), false, open);
    }
    assert.ok(isAssertionOrCommentOnlyTestEdit(file, evidence(before, after)));
    assert.ok(isAssertionOrCommentOnlyTestEdit(file, evidence(after, before)));
    for (const change of ['assert!(other());', 'assert!(ok());\n    compute();', 'assert!(ok());\n    } fn another() {']) {
        assert.equal(isAssertionOrCommentOnlyTestEdit(file, evidence(before, after.replace('assert!(check());', change))), false);
    }
    for (const remove of ['#[cfg(test)]', '#[test]']) {
        assert.equal(isAssertionOrCommentOnlyTestEdit(file, evidence(before.replace(remove, ''), after.replace(remove, ''))), false);
    }
    const incomplete = evidence(before, after);
    incomplete[0].text = 'changed';
    assert.equal(isAssertionOrCommentOnlyTestEdit(file, incomplete), false);
});

test('proves existing-test assertion and comment edits from complete source, including comment delimiters in strings', () => {
    for (const [file, before, after] of [
        ['tests/a.test.ts', 'test("a", () => {\nassert.equal(value, 1);\n});', 'test("a", () => {\nassert.equal(value, "// not a comment");\nassert.ok(value);\n});'],
        ['tests/A.java', 'class A {\nvoid test() { assertEquals(1, x); }\n}', 'class A {\n// fixed\nvoid test() { assertEquals(1, x); }\n}\n/* explanatory\ncomment */'],
        ['tests/test_a.py', 'def test_a():\n    assert x == 1', 'def test_a():\n    # fixed\n    assert x == 2\n    assert y == "# literal"']
    ]) assert.equal(isAssertionOrCommentOnlyTestEdit(file, evidence(before, after)), true, file);
});

test('rejects setup, case membership, control flow, assertion callbacks and code hidden by comment markers', () => {
    const before = 'test("a", () => {\nassert.equal(value, 1);\n});';
    for (const after of [
        before.replace('value, 1', 'value, 2') + '\nconst fixture = 2;',
        before.replace('test("a"', 'test("b"'),
        before.replace('assert.equal(value, 1);', 'if (value) assert.equal(value, 1);'),
        before.replace('assert.equal(value, 1);', 'assert.throws(() => { setup(); });'),
        before + '\nconst text = "//"; setup();',
        '/*\n' + before + '\n*/',
        before.replace('assert.equal(value, 1);', 'assert.equal(value = 2, 2);')
    ]) assert.equal(isAssertionOrCommentOnlyTestEdit('tests/a.test.ts', evidence(before, after)), false, after);
    assert.equal(isAssertionOrCommentOnlyTestEdit('tests/test_a.py', evidence('def test_a():\n    x = 1', 'def test_a():\nx = 1')), false);
});

test('missing, redacted, incomplete and malformed segmented source cannot prove preservation', () => {
    assert.equal(isAssertionOrCommentOnlyTestEdit('tests/a.test.ts'), false);
    const lines = evidence('assert.equal(x, 1);', 'assert.equal(x, 2);');
    lines[0].text = 'assert.equal(x, "<redacted>");';
    assert.equal(isAssertionOrCommentOnlyTestEdit('tests/a.test.ts', lines), false);
    const incomplete = evidence('const fixture = 1;\nassert.ok(x);', 'assert.ok(x);').slice(1);
    assert.equal(isAssertionOrCommentOnlyTestEdit('tests/a.test.ts', incomplete), false);
    const segmented = evidence('assert.ok(x);', 'assert.ok(y);');
    segmented[0].segment_count = 2;
    assert.equal(isAssertionOrCommentOnlyTestEdit('tests/a.test.ts', segmented), false);
});
