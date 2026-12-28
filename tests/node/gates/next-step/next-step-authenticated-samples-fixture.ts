import { getReviewsRoot } from '../../cli/commands/gates/review-cycle/gates-review-cycle-fixtures';
import { isPlainRecord } from '../../../../src/core/records';
import { fileSha256 } from '../../../../src/core/file-hashing';
import { readTaskTimelineEvents } from '../../cli/commands/gates/review-cycle/gates-review-cycle-fixtures';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { buildTaskAuditSummary } from '../../../../src/gates/task-audit/task-audit-summary';
import { createAuthenticatedNextStepHistoryFixture, completeAuthenticatedHistoryFixture,
    type AuthenticatedHistoryFixture } from './next-step-authenticated-history-fixture';
import { measureHistoryRoute, type HistoryRouteMeasurement } from './next-step-authenticated-budget-fixture';
import { resolveDefaultQualityChecklistArtifactPath, resolveDefaultQualityChecklistAnswersTemplatePath } from '../../../../src/gates/quality-checklist';
import { readQualityChecklistReadiness } from '../../../../src/gates/next-step/next-step-quality-checklist-readiness';
import { createNextStepEffectPlanner, createNextStepEffectExecutor } from '../../../../src/gates/next-step/next-step-effects';

export interface HistorySample {
    cycles: number;
    lanes: number;
    mode: 'navigation';
    routes: HistoryRouteMeasurement[];
    materializedBytes: Record<string, number>;
}

function assertNoReportHistory(route: HistoryRouteMeasurement): void {
    for (const name of ['closeout', 'review-attempts', 'review-findings', 'review-timing', 'change-metrics'])
        assert.equal(route.counters['report_projection:' + name] || 0, 0, route.route + ':' + name);
    assert.equal(route.counters['visit:audit_review_attempt_event'] || 0, 0, route.route + ':attempt-history');
}

function measureCurrentQualityRepair(state: AuthenticatedHistoryFixture): HistoryRouteMeasurement {
    const artifactPath = resolveDefaultQualityChecklistArtifactPath(state.repoRoot, state.taskId);
    const answersPath = resolveDefaultQualityChecklistAnswersTemplatePath(state.repoRoot, state.taskId);
    const originalArtifact = fs.readFileSync(artifactPath);
    const originalAnswers = fs.existsSync(answersPath) ? fs.readFileSync(answersPath) : null;
    try {
        fs.mkdirSync(path.dirname(answersPath), { recursive: true });
        fs.writeFileSync(answersPath, '{unsafe canonical answers', 'utf8');
        // Invalid current evidence forces the real checklist route even when optional cadence would skip a missing artifact.
        fs.writeFileSync(artifactPath, '{invalid current quality artifact', 'utf8');
        const options = { repoRoot: state.repoRoot, taskId: state.taskId, reviewsRoot: getReviewsRoot(state.repoRoot),
            preflightPath: state.preflightPath, preflightSha256: fileSha256(state.preflightPath),
            preflight: JSON.parse(fs.readFileSync(state.preflightPath, 'utf8')) as Record<string, unknown>,
            workflowConfig: JSON.parse(fs.readFileSync(path.join(state.repoRoot,
                'garda-agent-orchestrator/live/config/workflow-config.json'), 'utf8')) as Record<string, unknown> };
        // Execute the real owner plan to publish the repair template/binding and questions;
        // no synthetic binding event or inline success replaces native production.
        const planner = createNextStepEffectPlanner();
        readQualityChecklistReadiness({ ...options, effects: planner });
        const plan = planner.pendingPlan();
        if (plan) readQualityChecklistReadiness({ ...options, effects: createNextStepEffectExecutor(plan) });
        const preview = readQualityChecklistReadiness({ ...options, effects: createNextStepEffectPlanner() });
        const repairPrefix = answersPath.replace(/\\/gu, '/') + '.repair.json';
        const selectedPath = preview.answersTemplatePath?.replace(/\\/gu, '/') || '';
        assert.ok(selectedPath.startsWith(repairPrefix), JSON.stringify({ reason: preview.reason,
            status: preview.status, effect: preview.effect, selectedPath, repairPrefix }));
        const suffix = selectedPath.slice(repairPrefix.length);
        assert.ok(suffix === '' || suffix === '.recovery.json' || /^\.recovery\.(?:[2-9]|[1-9]\d+)\.json$/u.test(suffix));
        const measured = measureHistoryRoute(state, 'current-quality-repair');
        assert.equal(measured.nextGate, 'quality-checklist', measured.reason);
        assert.ok(measured.counters.verified_quality_binding_lookup > 0);
        assert.ok(measured.counters.verified_quality_repair_lookup > 0);
        assertNoReportHistory(measured);
        return measured;
    } finally {
        fs.writeFileSync(artifactPath, originalArtifact);
        if (originalAnswers) fs.writeFileSync(answersPath, originalAnswers);
        else if (fs.existsSync(answersPath)) fs.unlinkSync(answersPath);
    }
}

/** Native construction and route assertions prevent malformed evidence from satisfying the work budget. */
export async function collectAuthenticatedHistorySamples(cycles: number, lanes = 3, proveHistory = false, onCycle?: (completed: number) => void): Promise<HistorySample[]> {
    const routes: HistoryRouteMeasurement[] = [];
    const measure = (state: Parameters<typeof measureHistoryRoute>[0], route: string) => {
        const measured = measureHistoryRoute(state, route);
        routes.push(measured);
        return [measured];
    };
    const fixture = await createAuthenticatedNextStepHistoryFixture(cycles, lanes, active => {
        for (const measured of measure(active, 'active-review')) {
            assert.equal(measured.nextGate, 'record-review-result');
            assertNoReportHistory(measured);
        }
        routes.push(measureCurrentQualityRepair(active));
    }, onCycle);
    for (const required of measure(fixture, 'required-reviews-check')) {
    assert.equal(required.nextGate, 'required-reviews-check', required.reason);
    assertNoReportHistory(required);
    if (lanes === 3) {
        assert.ok(fixture.testBaselinePath);
        const relative = path.relative(fixture.repoRoot, fixture.testBaselinePath).replace(/\\/gu, '/');
        assert.ok(required.artifactsByPath['payload_read:' + relative] > 0,
            'Current DELTA review must consume its authenticated retained baseline.');
    }
    }
    if (proveHistory) {
        const audit = buildTaskAuditSummary(fixture);
        const corrections = audit.review_findings_audit?.correction_transports || [];
        assert.equal(corrections.length, cycles);
        assert.equal(fixture.correctionProofs.length, cycles);
        for (const [file, digest] of Object.entries(fixture.correctionPackages)) assert.equal(fileSha256(file), digest);
        assert.ok(corrections.every(item => fixture.correctionProofs.includes(item.event_sha256 || '')));
        assert.equal(corrections.at(-1)?.evidence_valid, true);
        const before = audit.review_attempt_summary!.review_types;
        const oldReceiptPath = fixture.historicalArtifacts[0], original = fs.readFileSync(oldReceiptPath);
        try {
            fs.appendFileSync(oldReceiptPath, ' ');
            const changed = buildTaskAuditSummary(fixture);
            const after = changed.review_attempt_summary!.review_types;
            const counts = (lanes: typeof before) => lanes.map(({ review_type, pass_count, fail_count, missing_or_invalid_count }) =>
                ({ review_type, pass_count, fail_count, missing_or_invalid_count }));
            assert.deepEqual(counts(after), counts(before), 'the earlier signed verdict remains counted');
            const lost = (lanes: typeof before) => lanes.reduce((sum, lane) => sum + (lane.evidence_lost_count ?? 0), 0);
            assert.equal(lost(after), lost(before) + 1, 'the replaced attempt must report the lost receipt');
            assert.ok(changed.final_closeout.known_non_blocking_signals?.some(signal => signal.source === 'review-history'
                && signal.summary.includes(path.basename(oldReceiptPath))));
        } finally { fs.writeFileSync(oldReceiptPath, original); }
    }
    await completeAuthenticatedHistoryFixture(fixture);
    if (proveHistory) {
        const corrections = buildTaskAuditSummary(fixture).review_findings_audit?.correction_transports || [];
        const compile = [...readTaskTimelineEvents(fixture.repoRoot, fixture.taskId)].reverse().find(event => event.event_type === 'COMPILE_GATE_PASSED');
        assert.ok(isPlainRecord(compile?.integrity));
        const compileSha256 = String(compile.integrity.event_sha256);
        assert.match(compileSha256 || '', /^[a-f0-9]{64}$/u);
        assert.ok(corrections.every(item => item.audit_scope === 'SUPERSEDED_CYCLE'
            && item.superseded_by_compile_event_sha256 === compileSha256), JSON.stringify(corrections));
    }
    const reviewsRoot = getReviewsRoot(fixture.repoRoot), prefix = path.join(reviewsRoot, fixture.taskId);
    const materializedFiles = {
        json: prefix + '-final-closeout.json', markdown: prefix + '-final-closeout.md',
        report: prefix + '-final-user-report.md', projection: prefix + '-final-navigation.json',
        ledger: path.join(path.dirname(reviewsRoot), 'task-ledger', fixture.taskId + '.json')
    };
    assert.ok(fs.existsSync(materializedFiles.projection), 'the real completion must publish the final navigation projection');
    const materializedBytes = Object.fromEntries(Object.entries(materializedFiles).map(([name, file]) => [name, fs.statSync(file).size]));
    const done = measure(fixture, 'DONE');
    for (const route of done) {
        assert.equal(route.status, 'DONE');
        assertNoReportHistory(route);
        assert.equal(route.counters.terminal_materialized_projection_selected, 1, 'DONE selects the native owner projection');
    }
    fs.appendFileSync(path.join(fixture.repoRoot, fixture.files[0]), 'export const laterWork = true;\n');
    const later = measure(fixture, 'DONE-after-later-work');
    for (const route of later) {
        assert.equal(route.status, 'DONE');
        assertNoReportHistory(route);
        assert.equal(route.counters.terminal_materialized_projection_selected, 1, 'later work keeps the native owner projection');
    }
    // Optional local diagnostic: keep the built fixture so that it can be reused without running every gate again.
    const retainedRoot = process.env.GARDA_HISTORY_BUDGET_RETAIN_FIXTURE_PATH;
    if (retainedRoot) {
        fs.mkdirSync(retainedRoot, { recursive: true });
        fs.writeFileSync(path.join(retainedRoot, `cycles-${cycles}-lanes-${lanes}.json`), JSON.stringify(fixture));
    }
    const mandatoryBytes = materializedBytes.json + materializedBytes.markdown + materializedBytes.report + materializedBytes.ledger;
    for (const route of [...done, ...later]) assert.equal(route.counters.terminal_materialized_bytes_hashed, mandatoryBytes,
        route.route + ': every current materialized byte remains authenticated');
    assert.equal(fs.existsSync(path.join(fixture.repoRoot, '.git/garda-private/derived-quality-v1')), false,
        'Native owners and navigation must not publish the removed derived-quality store');
    return [{ cycles, lanes, mode: 'navigation', routes, materializedBytes }];
}
