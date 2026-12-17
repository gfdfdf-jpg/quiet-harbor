import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCommitCommandSuggestion } from '../../../../src/gates/task-audit/task-audit-summary-renderers';

function metadataWithTitle(title: string) {
    return {
        id: 'T-100',
        status: 'IN_PROGRESS',
        priority: 'P3',
        area: 'python',
        title,
        assignee: 'unassigned',
        updated: '2026-12-12',
        profile: 'balanced',
        notes: 'fixture'
    };
}

describe('commit suggestion subject casing', () => {
    it('keeps an all-capitals acronym at the start of the title', () => {
        const isbn = buildCommitCommandSuggestion(
            ['python/isbn.py'],
            metadataWithTitle('ISBN validation must accept ASCII digits only'),
            false
        );
        assert.equal(isbn.suggestion, 'git commit -m "fix(python): ISBN validation must accept ASCII digits only"');

        const vat = buildCommitCommandSuggestion(
            ['python/vat.py'],
            metadataWithTitle('VAT rounding must use half-even mode'),
            false
        );
        assert.equal(vat.suggestion, 'git commit -m "fix(python): VAT rounding must use half even mode"');
    });

    it('still lowercases an ordinary capitalized first word and a single capital letter', () => {
        const ordinary = buildCommitCommandSuggestion(
            ['python/report.py'],
            metadataWithTitle('Report totals must match the ledger'),
            false
        );
        assert.equal(ordinary.suggestion, 'git commit -m "fix(python): report totals must match the ledger"');

        const article = buildCommitCommandSuggestion(
            ['python/report.py'],
            metadataWithTitle('A missing total must fail'),
            false
        );
        assert.equal(article.suggestion, 'git commit -m "fix(python): a missing total must fail"');
    });
});
