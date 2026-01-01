import test from 'node:test';
import assert from 'node:assert/strict';

import {
    findManagedSpan,
    extractManagedContent,
    extractUserContent,
    classifyOwnership
} from '../../../src/core/managed-blocks';

const START_MARKER = '<!-- managed-start -->';
const END_MARKER = '<!-- managed-end -->';

test('findManagedSpan returns span indices for present markers', () => {
    const text = 'before\n<!-- managed-start -->\ncontent\n<!-- managed-end -->\nafter\n';
    const span = findManagedSpan(text, START_MARKER, END_MARKER, false);
    assert.ok(span, 'span should be defined');
    assert.equal(text.slice(span.start, span.end), '<!-- managed-start -->\ncontent\n<!-- managed-end -->');
});

test('findManagedSpan returns undefined when markers are absent', () => {
    const span = findManagedSpan('no markers here', START_MARKER, END_MARKER, false);
    assert.equal(span, undefined);
});

test('findManagedSpan with peripheral newlines extends span', () => {
    const text = 'before\n<!-- managed-start -->\ncontent\n<!-- managed-end -->\nafter\n';
    const span = findManagedSpan(text, START_MARKER, END_MARKER, true);
    assert.ok(span, 'span should be defined');
    assert.ok(span.start < text.indexOf(START_MARKER), 'span should extend before start marker');
    assert.ok(span.end > text.indexOf(END_MARKER) + END_MARKER.length, 'span should extend after end marker');
});


test('extractManagedContent returns managed block text', () => {
    const text = 'before\n<!-- managed-start -->\ncontent\n<!-- managed-end -->\nafter\n';
    const managed = extractManagedContent(text, START_MARKER, END_MARKER);
    assert.ok(managed, 'should extract managed content');
    assert.ok(managed.startsWith(START_MARKER));
    assert.ok(managed.endsWith(END_MARKER));
    assert.ok(managed.includes('content'));
});

test('extractManagedContent returns null when no markers', () => {
    const result = extractManagedContent('just user text', START_MARKER, END_MARKER);
    assert.equal(result, null);
});


test('extractUserContent returns text outside managed block', () => {
    const text = 'before\n<!-- managed-start -->\ncontent\n<!-- managed-end -->\nafter\n';
    const user = extractUserContent(text, START_MARKER, END_MARKER);
    assert.ok(user.includes('before'));
    assert.ok(user.includes('after'));
    assert.ok(!user.includes(START_MARKER));
    assert.ok(!user.includes(END_MARKER));
});

test('extractUserContent returns entire text when no markers', () => {
    const text = 'all user content';
    assert.equal(extractUserContent(text, START_MARKER, END_MARKER), text);
});


test('classifyOwnership returns single user region when no markers', () => {
    const regions = classifyOwnership('all user', START_MARKER, END_MARKER);
    assert.equal(regions.length, 1);
    assert.equal(regions[0].kind, 'user');
    assert.equal(regions[0].text, 'all user');
});

test('classifyOwnership returns user + managed + user for mixed content', () => {
    const text = 'before\n<!-- managed-start -->\ncontent\n<!-- managed-end -->\nafter';
    const regions = classifyOwnership(text, START_MARKER, END_MARKER);
    assert.equal(regions.length, 3);
    assert.equal(regions[0].kind, 'user');
    assert.equal(regions[1].kind, 'managed');
    assert.equal(regions[2].kind, 'user');
    assert.ok(regions[0].text.includes('before'));
    assert.ok(regions[1].text.includes(START_MARKER));
    assert.ok(regions[2].text.includes('after'));
});

test('classifyOwnership returns managed-only when entire content is managed', () => {
    const text = `${START_MARKER}\ncontent\n${END_MARKER}`;
    const regions = classifyOwnership(text, START_MARKER, END_MARKER);
    assert.equal(regions.length, 1);
    assert.equal(regions[0].kind, 'managed');
});

test('classifyOwnership returns empty array for empty text', () => {
    const regions = classifyOwnership('', START_MARKER, END_MARKER);
    assert.equal(regions.length, 0);
});

test('classifyOwnership regions cover full text without overlap', () => {
    const text = 'AAA\n<!-- managed-start -->\nBBB\n<!-- managed-end -->\nCCC';
    const regions = classifyOwnership(text, START_MARKER, END_MARKER);
    let reconstructed = '';
    for (const region of regions) {
        reconstructed += region.text;
    }
    assert.equal(reconstructed, text);
});
