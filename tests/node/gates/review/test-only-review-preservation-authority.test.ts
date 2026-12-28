import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { withNextStepMeasurement, type NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { redactPreviousReleaseSecretText, redactSecretText, sha256RedactedJsonPayload } from '../../../../src/core/redaction';
import { REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE } from '../../../../src/gates/review-remediation/review-remediation-delta-contract';
import { appendFixtureEvent, createPreservationFixture, HELPER, SOURCE, TEST, writeJson } from './test-only-review-preservation-fixtures';

describe('authenticated test-only review preservation', () => {
    it('projects original case claims after an existing private test is corrected', (t) => {
        const fixture = createPreservationFixture(t, { addedCase: true });
        const authority = fixture.read();
        assert.ok(authority, 'current native test-only restart must preserve historical non-test claims');
        assert.equal(authority.review_type, 'code');
        assert.deepEqual(authority.original_validation_obligations.map(item => item.id), ['original-case']);
        assert.ok(authority.restart_sequence > authority.entry_sequence);
    });

    it('authenticates historical code claims when a capped private test repeats required security and refactor', (t) => {
        const fixture = createPreservationFixture(t, {
            lineLimitPolicy: 'enabled', refactorRequired: true, ordinaryDocument: true, apiDependsOnSecurity: true,
            testText: '// retained test line\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE + 1)
        });
        const decision = fixture.restartDetails.authoritative_review_decision;
        assert.deepEqual([...decision.invalidated_review_types].sort(), ['api', 'refactor', 'security', 'test']);
        assert.deepEqual(fixture.delta.file_deltas[0].line_limit_evidence, {
            baseline: 'line_count_limit_exceeded', current: 'line_count_limit_exceeded'
        });
        assert.equal(decision.lane_decisions.find(lane => lane.review_type === 'test')?.mode, 'FULL');
        assert.deepEqual(fixture.read()?.original_validation_obligations.map(item => item.id), ['original-case']);
        for (const reviewType of ['api', 'refactor', 'security']) {
            fixture.args.reviewType = reviewType;
            assert.equal(fixture.read(), null, `${reviewType} must run again`);
        }
        fixture.args.reviewType = 'code';
        fs.appendFileSync(path.join(fixture.root, TEST), 'assert.equal(value, 3);\n');
        assert.equal(fixture.read(), null);
    });

    it('rejects capped-test reuse when the frozen policy disables private test preservation', (t) => {
        const testText = '// retained test line\n'.repeat(REVIEW_REMEDIATION_DELTA_MAX_LINES_PER_FILE + 1);
        const disabled = createPreservationFixture(t, { lineLimitPolicy: 'disabled', testText });
        assert.equal(disabled.delta.category, 'ambiguous');
        assert.equal(disabled.delta.file_deltas[0].line_limit_evidence, undefined);
        assert.equal(disabled.read(), null);

        const inconsistent = createPreservationFixture(t, { lineLimitPolicy: 'inconsistent', testText });
        assert.ok(inconsistent.delta.file_deltas[0].line_limit_evidence);
        let measurement!: NextStepMeasurement;
        assert.equal(withNextStepMeasurement(() => inconsistent.read(), value => { measurement = value; }), null);
        assert.equal(measurement.work['preservation_rejected:line_limit_policy'], 1);
    });

    it('accepts a private helper under explicit frozen preservation policy', (t) => {
        const fixture = createPreservationFixture(t, { helper: true, preserveHelper: true });
        assert.ok(fixture.read());
    });

    it('preserves leaf-test claims under a nondefault frozen changed-line threshold', (t) => {
        const fixture = createPreservationFixture(t, { changedLinesThreshold: 37 });
        assert.ok(fixture.read(), 'fresh classification must use the frozen threshold, including its diagnostic reason');
    });

    it('preserves a pre-upgrade leaf-test DELTA with an unchanged multiline Authorization file and rejects drift', (t) => {
        const fixture = createPreservationFixture(t, { legacyLineEvidence: true });
        assert.equal(fixture.baseline.delta_base?.line_evidence_version, undefined);
        const source = fixture.baseline.delta_base?.entries.find(entry => entry.path === SOURCE);
        assert.deepEqual(source?.redacted_lines, ['Authorization: Bearer <redacted>\n', '\n']);
        const decision = fixture.restartDetails.authoritative_review_decision;
        assert.equal(decision.category, 'leaf_test');
        const testLane = decision.lane_decisions.find(lane => lane.review_type === 'test');
        assert.equal(testLane?.mode, 'DELTA', testLane?.reason);
        assert.ok(fixture.read(), 'the authenticated restart still preserves the non-test claims');
        fs.appendFileSync(path.join(fixture.root, SOURCE), 'export const drift = true;\n');
        assert.equal(fixture.read(), null);
    });

    it('preserves claims when the changed test file holds a multiline Authorization header', (t) => {
        const testText = '// Authorization: Bearer\n// synthetic-fixture-value\nassert.equal(value, 1);\n';
        const fixture = createPreservationFixture(t, { testText });
        const test = fixture.baseline.delta_base?.entries.find(entry => entry.path === TEST);
        assert.equal(test?.line_analysis, 'available');
        assert.deepEqual(test?.redacted_lines, ['// Authorization: Bearer\n', '[REDACTED LINE]\n', 'assert.equal(value, 1);\n']);
        const decision = fixture.restartDetails.authoritative_review_decision;
        assert.equal(decision.category, 'leaf_test');
        assert.ok(fixture.read(), 'a changed test with a hidden line keeps the passed non-test reviews');
    });

    it('preserves claims when an untouched source file holds a line separator', (t) => {
        const fixture = createPreservationFixture(t, { sourceText: 'export const value = 1;\nexport const text = \'a b\';\n' });
        const source = fixture.baseline.delta_base?.entries.find(entry => entry.path === SOURCE);
        assert.deepEqual(source?.redacted_lines, ['export const value = 1;\n', '[REDACTED LINE]\n']);
        assert.ok(fixture.read());
    });

    it('preserves a decision recorded with the previous redaction for unchanged content it redacted differently', (t) => {
        const sourceText = 'export const password =\n    \'synthetic-fixture-value\';\n';
        assert.notEqual(redactSecretText(sourceText, { preserveLineCount: true }),
            redactPreviousReleaseSecretText(sourceText, { preserveLineCount: true }));
        const fixture = createPreservationFixture(t, { previousRedaction: true, sourceText });
        const source = fixture.baseline.delta_base?.entries.find(entry => entry.path === SOURCE);
        assert.deepEqual(source?.redacted_lines, ['export const password =\n', '    \'<redacted>\';\n']);
        assert.equal(fixture.restartDetails.authoritative_review_decision.category, 'leaf_test');
        assert.ok(fixture.read(), 'the recorded snapshot is matched with the redaction it was recorded with');
        fs.appendFileSync(path.join(fixture.root, SOURCE), 'export const drift = true;\n');
        assert.equal(fixture.read(), null);
    });

    it('keeps unrelated code claims while the old shared-helper default repeats required refactor', (t) => {
        const fixture = createPreservationFixture(t, { helper: true, refactorRequired: true });
        const decision = fixture.restartDetails.authoritative_review_decision;
        // A helper changes refactor/test scope, not the already accepted code scope.
        assert.deepEqual(decision.invalidated_review_types, ['refactor', 'test']);
        assert.ok(decision.preserved_review_types.includes('code'));
        assert.ok(fixture.read());
    });

    it('rejects a test-like helper explicitly assigned a source role', (t) => {
        assert.equal(createPreservationFixture(t, { helper: true, preserveHelper: true, sourceRole: true }).read(), null);
    });

    it('rejects production drift after the recorded restart', (t) => {
        const fixture = createPreservationFixture(t);
        fs.appendFileSync(path.join(fixture.root, SOURCE), 'export const changed = true;\n');
        assert.equal(fixture.read(), null);
    });

    it('rejects further helper drift after classification', (t) => {
        const fixture = createPreservationFixture(t);
        fs.appendFileSync(path.join(fixture.root, HELPER), 'export const changed = true;\n');
        assert.equal(fixture.read(), null);
    });

    it('rejects missing and tampered immutable baseline evidence', (t) => {
        const fixture = createPreservationFixture(t);
        fs.appendFileSync(fixture.baseline.bindings.receipt.snapshot_path, 'tampered');
        assert.equal(fixture.read(), null);
        fs.rmSync(fixture.baselinePath);
        assert.equal(fixture.read(), null);
    });

    it('rejects altered classification bytes and never falls back to a prior restart', (t) => {
        const fixture = createPreservationFixture(t);
        fs.appendFileSync(fixture.classificationReference.artifact_path, 'tampered');
        assert.equal(fixture.read(), null);
    });

    it('rejects altered current preflight scope', (t) => {
        const fixture = createPreservationFixture(t);
        const preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        preflight.changed_files.push('src/foreign.ts');
        writeJson(fixture.preflightPath, preflight);
        assert.equal(fixture.read(), null);
    });

    it('rejects changed frozen policy bytes', (t) => {
        const fixture = createPreservationFixture(t);
        const preflight = JSON.parse(fs.readFileSync(fixture.preflightPath, 'utf8'));
        preflight.profile_policy_snapshot.review_remediation_rerun_policy.rules.leaf_test = {
            strategy: 'affected_dependent_reviews', ordered_rerun_lanes: 'all_required'
        };
        writeJson(fixture.preflightPath, preflight);
        assert.equal(fixture.read(), null);
    });

    it('rejects a self-consistent decision hash that contradicts frozen invalidation', (t) => {
        const fixture = createPreservationFixture(t);
        const decision = { ...fixture.restartDetails.authoritative_review_decision, invalidated_review_types: [] };
        decision.decision_sha256 = sha256RedactedJsonPayload(Object.fromEntries(
            Object.entries(decision).filter(([key]) => key !== 'decision_sha256')));
        appendFixtureEvent(fixture.root, 'REVIEW_CYCLE_RESTARTED', {
            ...fixture.restartDetails, authoritative_review_decision: decision
        });
        assert.equal(fixture.read(), null);
    });

    it('does not fall back when a newer restart is unusable', (t) => {
        const fixture = createPreservationFixture(t);
        appendFixtureEvent(fixture.root, 'REVIEW_CYCLE_RESTARTED', { ...fixture.restartDetails, status: 'BLOCKED' });
        assert.equal(fixture.read(), null);
    });

    it('keeps separate callers from mutating retained historical claims', (t) => {
        const fixture = createPreservationFixture(t);
        withInvocationReadObservation(() => {
            const first = fixture.read();
            assert.ok(first);
            first.original_validation_obligations[0].id = 'caller-mutated';
            const second = fixture.read();
            assert.ok(second);
            assert.equal(second.original_validation_obligations[0].id, 'original-case');
        });
    });

    it('shares private preservation facts without cloning their full policy on each lane read', (t) => {
        const fixture = createPreservationFixture(t);
        withInvocationReadObservation(() => {
            const first = fixture.read();
            assert.ok(first);
            let measurement!: NextStepMeasurement;
            const second = withNextStepMeasurement(() => fixture.read(), value => { measurement = value; });
            assert.deepEqual(second, first);
            assert.notEqual(second, first, 'public bindings remain independently mutable copies');
            assert.equal(measurement.work['derive:test-only-review-preservation'] || 0, 0);
            assert.equal(measurement.work['visit:derivation_json_cloned_object'] || 0, 0,
                'an already authenticated private preservation domain must not be copied for each consumer');
        });
    });

    it('rejects source mutation before the shared read observation closes', (t) => {
        const fixture = createPreservationFixture(t);
        assert.throws(() => withInvocationReadObservation(() => {
            assert.ok(fixture.read());
            fs.appendFileSync(path.join(fixture.root, SOURCE), 'export const raced = true;\n');
        }));
    });

    it('rejects a restart replayed after a newer task entry', (t) => {
        const fixture = createPreservationFixture(t);
        appendFixtureEvent(fixture.root, 'TASK_MODE_ENTERED', {});
        assert.equal(fixture.read(), null);
    });

    it('rejects foreign task, current test lane and noncanonical preflight requests', (t) => {
        const fixture = createPreservationFixture(t);
        for (const change of [{ taskId: 'T-foreign' }, { reviewType: 'test' },
            { preflightPath: path.join(fixture.reviewsRoot, 'foreign.json') }]) {
            const original = { ...fixture.args };
            Object.assign(fixture.args, change);
            assert.equal(fixture.read(), null);
            Object.assign(fixture.args, original);
        }
    });
});
