import '../../../../src/bin/garda/derivation-source-receipts';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { withInvocationReadObservation } from '../../../../src/core/invocation-read-observation';
import { formatFinalCloseoutMarkdown, formatFinalUserReport } from '../../../../src/gates/task-audit/task-audit-summary-renderers';
import { synchronizeFinalCloseoutArtifacts } from '../../../../src/gates/task-audit/task-audit-summary-closeout-sync';
import { resolveNextStep, type NextStepResult } from '../../../../src/gates/next-step';
import { withNextStepMeasurement, type NextStepMeasurement } from '../../../../src/core/next-step-measurement';
import { createAuthenticatedNextStepHistoryFixture, completeAuthenticatedHistoryFixture,
    type AuthenticatedHistoryFixture } from './next-step-authenticated-history-fixture';
import { getReviewsRoot } from '../../cli/commands/gates/review-cycle/gates-review-cycle-fixtures';
import { readMaterializedTerminalProjection, publishMaterializedTerminalProjection } from '../../../../src/gates/task-audit/task-audit-materialized-terminal';
import { buildNavigationTaskAuditSummary, buildTaskAuditSummary } from '../../../../src/gates/task-audit/task-audit-summary';

const terminalModule = require('../../../../src/gates/task-audit/task-audit-materialized-terminal') as {
    publishMaterializedTerminalProjection: typeof publishMaterializedTerminalProjection;
};
const auditModule = require('../../../../src/gates/task-audit/task-audit-summary') as {
    buildNavigationTaskAuditSummary: typeof buildNavigationTaskAuditSummary;
};
function fullAuditNextStep(fixture: AuthenticatedHistoryFixture): NextStepResult {
    const original = auditModule.buildNavigationTaskAuditSummary;
    auditModule.buildNavigationTaskAuditSummary = buildTaskAuditSummary;
    try { return resolveNextStep(fixture); } finally { auditModule.buildNavigationTaskAuditSummary = original; }
}
const stable = (result: NextStepResult) => ({ ...result, generated_utc: '<generated>' });
function measured(fixture: AuthenticatedHistoryFixture) {
    let measurement: NextStepMeasurement | undefined;
    const result = withNextStepMeasurement(() => resolveNextStep(fixture), value => { measurement = value; });
    assert.ok(measurement);
    return { result, work: measurement.work };
}
function assertEquivalent(fixture: AuthenticatedHistoryFixture) {
    let nativeMeasurement: NextStepMeasurement | undefined;
    const expected = withNextStepMeasurement(() => fullAuditNextStep(fixture), value => { nativeMeasurement = value; });
    const actual = measured(fixture);
    assert.ok(nativeMeasurement);
    assert.deepEqual(stable(actual.result), stable(expected));
    return { ...actual, nativeWork: nativeMeasurement.work };
}
const historicalReportBuilders = ['closeout', 'review-attempts', 'review-findings', 'review-timing', 'change-metrics'];
function assertNoReportHistory(work: Record<string, number>) {
    for (const name of historicalReportBuilders) assert.equal(work['report_projection:' + name] || 0, 0, name);
    assert.equal(work['visit:audit_review_attempt_event'] || 0, 0);
}
function paths(fixture: AuthenticatedHistoryFixture) {
    const root = getReviewsRoot(fixture.repoRoot), prefix = path.join(root, fixture.taskId);
    return { json: prefix + '-final-closeout.json', markdown: prefix + '-final-closeout.md', report: prefix + '-final-user-report.md',
        projection: prefix + '-final-navigation.json', ledger: path.join(path.dirname(root), 'task-ledger', fixture.taskId + '.json') };
}

// Serial because the native-vs-navigation comparison replaces one module export temporarily.
test('navigation gives the same answer as the full audit on active, required-review and DONE routes', { concurrency: false }, async t => {
    const fixture = await createAuthenticatedNextStepHistoryFixture(2, 3, active => {
        const sample = assertEquivalent(active);
        assert.equal(sample.result.next_gate, 'record-review-result');
        assert.ok((sample.nativeWork['visit:audit_review_attempt_event'] || 0) > 0, 'the real eager path rebuilds history');
        assertNoReportHistory(sample.work);
        assert.equal(sample.work['report_projection:task-cycle-status'] || 0, 0, 'active status does not consume report commit presentation');
    });
    t.after(() => fs.rmSync(fixture.repoRoot, { recursive: true, force: true }));
    const required = assertEquivalent(fixture);
    assert.equal(required.result.next_gate, 'required-reviews-check');
    assert.ok((required.nativeWork['visit:audit_review_attempt_event'] || 0) > 0, 'the real eager path rebuilds history');
    assertNoReportHistory(required.work);
    const navigation = buildNavigationTaskAuditSummary(fixture), full = buildTaskAuditSummary(fixture);
    assert.equal(navigation.status, full.status); assert.deepEqual(navigation.blockers, full.blockers);
    assert.deepEqual(navigation.gates, full.gates); assert.deepEqual(navigation.review_coverage_summary, full.review_coverage_summary);
    await t.test('report fields are built once and only when they are read', () => {
        let measured: NextStepMeasurement | undefined;
        withNextStepMeasurement(() => withInvocationReadObservation(() => {
            const lazy = buildNavigationTaskAuditSummary(fixture);
            assert.equal(lazy.status, full.status);
            assert.deepEqual(lazy.blockers, full.blockers);
            const attempts = lazy.review_attempt_summary;
            assert.strictEqual(lazy.review_attempt_summary, attempts);
        }), value => { measured = value; });
        assert.equal(measured?.work['report_projection:review-attempts'], 1);
        for (const name of ['closeout', 'review-findings', 'change-metrics', 'task-cycle-status'])
            assert.equal(measured?.work['report_projection:' + name] || 0, 0, name);
        // Public standalone snapshots remain mutable data, with no delayed filesystem reads.
        assert.equal(Object.getOwnPropertyDescriptor(navigation, 'final_closeout')?.get, undefined);
        assert.equal(Object.getOwnPropertyDescriptor(full, 'final_closeout')?.get, undefined);
        const original = navigation.changed_lines_total;
        navigation.changed_lines_total = original + 1;
        assert.equal(navigation.changed_lines_total, original + 1);
        navigation.changed_lines_total = original;
        const escaped = withInvocationReadObservation(() => buildNavigationTaskAuditSummary(fixture));
        assert.throws(() => escaped.review_attempt_summary, /escaped its invocation/);
    });
    await completeAuthenticatedHistoryFixture(fixture);
    assert.ok(fs.existsSync(paths(fixture).projection), 'real completion must publish the optional final projection');
    const done = assertEquivalent(fixture); assert.equal(done.result.status, 'DONE'); assertNoReportHistory(done.work);
    assert.ok(done.work.terminal_materialized_bytes_hashed > 0, 'all retained materialized bytes remain authenticated');
    assert.equal(done.work.terminal_materialized_projection_selected, 1, 'native published projection is selected');
    const retained = Object.values(paths(fixture)).concat(path.join(fixture.repoRoot, fixture.files[0]))
        .map(file => ({ file, bytes: fs.readFileSync(file) }));
    const restore = () => {
        for (const { file, bytes } of retained) {
            if (!fs.existsSync(file) || !fs.readFileSync(file).equals(bytes)) fs.writeFileSync(file, bytes);
        }
    };
    fs.appendFileSync(path.join(fixture.repoRoot, fixture.files[0]), 'export const laterWork = true;\n');
    const later = assertEquivalent(fixture); assert.equal(later.result.status, 'DONE'); assertNoReportHistory(later.work);
    assert.deepEqual(later.result.final_report, done.result.final_report, 'later work leaves the published report');
    restore();
    await t.test('a new process gives the same answer with or without the stored final projection', () => {
        try {
            for (const projectionPresent of [true, false]) {
                for (const changedLater of [false, true]) {
                    restore();
                    if (!projectionPresent) fs.rmSync(paths(fixture).projection);
                    if (changedLater) fs.appendFileSync(path.join(fixture.repoRoot, fixture.files[0]), 'export const coldLaterWork = true;\n');
                    const expected = resolveNextStep(fixture);
                    assert.equal(expected.status, 'DONE', expected.reason);
                    const script = [
                        'const {resolveNextStep}=require(' + JSON.stringify(require.resolve('../../../../src/gates/next-step')) + ');',
                        'const {withNextStepMeasurement}=require(' + JSON.stringify(require.resolve('../../../../src/core/next-step-measurement')) + ');',
                        'let work;const result=withNextStepMeasurement(()=>resolveNextStep(' + JSON.stringify({ repoRoot: fixture.repoRoot, taskId: fixture.taskId }) + '),value=>work=value.work);',
                        'process.stdout.write(JSON.stringify({result,selected:work.terminal_materialized_projection_selected||0}));'
                    ].join('\n');
                    const child = spawnSync(process.execPath, ['-r', require.resolve('../../../../src/bin/garda/derivation-source-receipts'), '-e', script],
                        { encoding: 'utf8', timeout: 60_000, windowsHide: true });
                    assert.equal(child.status, 0, child.stdout + child.stderr);
                    const actual = JSON.parse(child.stdout) as { result: NextStepResult; selected: number };
                    assert.deepEqual(stable(actual.result), stable(expected));
                    assert.equal(actual.selected, projectionPresent ? 1 : 0, 'fresh process selects the native projection when present');
                }
            }
        } finally { restore(); }
    });
    await t.test('a DONE task with a ledger but no stored projection is checked without rebuilding the history', () => {
        try {
            fs.rmSync(paths(fixture).projection, { force: true });
            const done = assertEquivalent(fixture);
            assert.equal(done.result.status, 'DONE'); assertNoReportHistory(done.work);
            assert.equal(done.work.terminal_legacy_without_materialized_result || 0, 0, 'a missing projection is not a task without stored closeout files');
            assert.ok(Object.entries(done.work).some(([key, value]) => key.includes('task-audit-summary-renderers') && value > 0),
                'existing materialized Markdown comparison still runs');
        } finally { restore(); }
    });
    await t.test('a stored final report without a ledger is accepted unchanged and after a later change of the files, but not when edited', () => {
        try {
            const file = paths(fixture);
            fs.rmSync(file.projection, { force: true }); fs.rmSync(file.ledger);
            const done = assertEquivalent(fixture);
            assert.equal(done.result.status, 'DONE', 'formerly accepted valid materialized report stays accepted without ledger');
            assert.ok((done.work['report_projection:closeout'] || 0) > 0, 'exact-match fallback is preserved, not silently waived');
            assert.equal(done.work.terminal_legacy_without_materialized_result || 0, 0);
            const edited = retained.find(entry => entry.file === path.join(fixture.repoRoot, fixture.files[0]))!;
            fs.appendFileSync(edited.file, '\nexport const legacyReportDrift = true;\n');
            const later = assertEquivalent(fixture);
            assert.equal(later.result.status, 'DONE', later.result.reason);
            assert.deepEqual(later.result.final_report, done.result.final_report);
            assert.deepEqual(buildTaskAuditSummary(fixture).final_closeout, JSON.parse(fs.readFileSync(file.json, 'utf8')),
                'the audit keeps the closeout published for the accepted content');
            fs.writeFileSync(edited.file, edited.bytes);
            const originalCloseout = fs.readFileSync(file.json, 'utf8');
            const tamperedCloseout = { ...JSON.parse(originalCloseout), q7_tampered_report: true };
            fs.writeFileSync(file.json, JSON.stringify(tamperedCloseout, null, 2) + '\n');
            // Only the current-summary check can reject the added field when both the ledger and the signed proof are absent.
            assert.equal(fs.readFileSync(file.markdown, 'utf8'), formatFinalCloseoutMarkdown(tamperedCloseout) + '\n');
            assert.equal(fs.readFileSync(file.report, 'utf8'), formatFinalUserReport(tamperedCloseout) + '\n');
            const changedCloseout = assertEquivalent(fixture);
            assert.notEqual(changedCloseout.result.status, 'DONE'); assert.equal(changedCloseout.result.final_report, null);
            assert.ok((changedCloseout.work['report_projection:closeout'] || 0) > 0, 'old exact-current-summary comparison rejects altered materialized JSON');
            fs.writeFileSync(file.json, originalCloseout);
            fs.appendFileSync(file.report, '\nchanged report\n');
            const rejected = assertEquivalent(fixture);
            assert.notEqual(rejected.result.status, 'DONE'); assert.equal(rejected.result.final_report, null);
        } finally { restore(); }
    });
    await t.test('a DONE task without stored closeout files uses the full audit', () => {
        try {
            for (const file of Object.values(paths(fixture))) fs.rmSync(file, { force: true });
            const legacy = assertEquivalent(fixture);
            assert.equal(legacy.work.terminal_legacy_without_materialized_result, 1);
            assert.ok((legacy.work['report_projection:closeout'] || 0) > 0);
            assert.notEqual(legacy.result.status, 'DONE');
        } finally { restore(); }
    });
    await t.test('a changed time zone invalidates the stored projection', context => {
        const previous = process.env.TZ;
        const originalZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
        try {
            process.env.TZ = originalZone === 'Pacific/Honolulu' ? 'UTC' : 'Pacific/Honolulu';
            if (new Intl.DateTimeFormat().resolvedOptions().timeZone === originalZone) {
                context.skip('This runtime does not apply TZ changes during the process.'); return;
            }
            const file = paths(fixture);
            assert.equal(readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId), null);
            assertEquivalent(fixture); // Native rendering remains authoritative after a context change.
        } finally {
            // Node on Windows keeps the last timezone when an absent TZ is only deleted.
            process.env.TZ = previous ?? originalZone;
            if (previous === undefined) delete process.env.TZ;
            assert.equal(new Intl.DateTimeFormat().resolvedOptions().timeZone, originalZone);
        }
    });
    await t.test('closeout files changed during the call are refused, and callers cannot change the shared projection', () => {
        try {
            const file = paths(fixture);
            withInvocationReadObservation(() => {
                const first = readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId);
                assert.ok(first);
                first.projection.implementation_summary.q7_caller_mutation = true;
                const second = readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId);
                assert.ok(second);
                assert.equal(Object.hasOwn(second.projection.implementation_summary, 'q7_caller_mutation'), false);
            });
            assert.throws(() => withInvocationReadObservation(() => {
                assert.ok(readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId));
                fs.appendFileSync(file.report, 'changed during invocation');
                assert.ok(readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId),
                    'same invocation retains the original observation until final validation');
            }), /changed|unavailable/iu);
        } finally { restore(); }
    });
    await t.test('a failed write of the optional projection keeps the final closeout files', () => {
        const failure = mock.method(terminalModule, 'publishMaterializedTerminalProjection', () => {
            throw new Error('Q7 optional publication unavailable');
        });
        try {
            const summary = buildTaskAuditSummary(fixture);
            const actual = synchronizeFinalCloseoutArtifacts(summary, { deferTerminalCleanup: true });
            assert.strictEqual(actual, summary);
            assert.equal(actual.final_closeout.artifact_state, 'MATERIALIZED');
            const file = paths(fixture);
            for (const target of [file.json, file.markdown, file.report, file.ledger]) assert.ok(fs.existsSync(target));
            assert.equal(assertEquivalent(fixture).result.status, 'DONE');
        } finally { failure.mock.restore(); restore(); }
    });
    await t.test('a change of the stored JSON, Markdown, report or ledger disables the stored projection', () => {
        try {
            const file = paths(fixture);
            for (const target of [file.json, file.markdown, file.report, file.ledger]) {
                const before = fs.readFileSync(target);
                try {
                    fs.appendFileSync(target, ' ');
                    assert.equal(readMaterializedTerminalProjection(fixture.repoRoot, file.json, fixture.taskId), null, target);
                    // Native fallback may still accept a merely reformatted ledger; exact output must match.
                    assertEquivalent(fixture);
                } finally { fs.writeFileSync(target, before); }
            }
        } finally { restore(); }
    });
});
