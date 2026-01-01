import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import { sha256CanonicalJson } from '../../../src/policy/effective-review-canonical-hash';

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

test('canonical hashes order keys by code unit at every depth, not by locale', () => {
    const expected = sha256('{"a-10":[{"z":1,"ä":2}],"a-2":null}');
    assert.equal(sha256CanonicalJson({ 'a-2': null, 'a-10': [{ 'ä': 2, z: 1 }] }), expected);
    assert.equal(sha256CanonicalJson({ 'a-10': [{ z: 1, 'ä': 2 }], 'a-2': null }), expected);
});

test('canonical hashes keep array order and leave out undefined fields', () => {
    assert.notEqual(sha256CanonicalJson([1, 2]), sha256CanonicalJson([2, 1]));
    assert.equal(sha256CanonicalJson({ kept: 1, missing: undefined }), sha256('{"kept":1}'));
});
