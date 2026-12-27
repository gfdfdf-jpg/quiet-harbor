import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    materializeReviewFindingsFollowUpTaskBatch, materializeReviewFindingsFollowUpTasks
} from '../../../../src/gates/review/review-findings-follow-up-tasks';
import {
    buildReviewFollowUpAttemptInputSha256, readMatchingReviewFollowUpBlockedAttempt, resolveGardaRuntimeVersion
} from '../../../../src/gates/review/review-follow-up-attempt-binding';
import { appendTaskEvent } from '../../../../src/gate-runtime/task-events';
import { buildReviewRemediationBaselineArtifact } from '../../../../src/gates/review-remediation/review-remediation-baseline';
import { buildReviewRemediationFindingScope } from '../../../../src/gates/review-remediation/review-remediation-finding-scope';
import { buildReviewRemediationFindingReconciliation } from '../../../../src/gates/review-remediation/review-remediation-review-contract';
import { buildReviewRemediationDeltaBase } from '../../../../src/gates/review-remediation/review-remediation-delta-contract';
import { getHiddenReviewTimingTrustRemediation } from '../../../../src/gates/next-step/next-step-review-evidence';
import { getCurrentReviewerLaunchArtifactEvidenceForInvocation } from '../../../../src/gates/next-step/next-step-reviewer-launch-evidence';
import {
    captureGroupedCompletionEvidence, groupedCompletionPaths, GROUPED_PUBLICATION_AUTHORIZED_EVENT
} from '../../../../src/gates/completion/grouped-completion-evidence';
import { collectOrderedTimelineEvents } from '../../../../src/gates/completion/completion-evidence';
import { collectRequiredReviewEvidence } from '../../../../src/gates/completion/completion-required-review-evidence';
import { buildReviewFindingsAuditSummary } from '../../../../src/gates/task-audit/task-audit-summary-review-findings';
import { buildReviewCoverageAuditSummary } from '../../../../src/gates/task-audit/task-audit-summary-review-coverage';
import { runMaterializeReviewFollowUpTasksCommand } from '../../../../src/cli/commands/gate-flows/review/review-follow-up-task-flow';
import {
    readPendingDeltaFollowUps, resolveAuthenticatedGroupedReviewFollowUpScope
} from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { readTaskTimelineEventWindow } from '../../../../src/gates/next-step/next-step-review-timeline-evidence';
import type { ReviewFindingsDispositionArtifact } from '../../../../src/gates/review/review-findings-disposition-artifact';
import type { ReviewFindingsValidationArtifact } from '../../../../src/gates/review/review-findings-validation-artifact';
import { appendEvent } from '../next-step/next-step-full-suite-fixtures';
import {
    TASK_ID, REVIEW_TYPE, tempRoots, normalizeForArtifact, fileSha256, writeJson, readJson, makeRepo,
    type SeededReviewArtifacts, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import {
    taskRows, rowFor, seedGroupedPreflight, persistFollowUpReceiptEvent, restartGroupedCycleWithAcceptedReuse,
    seedPendingGroupedFollowUpForReuse, readGroupedFollowUpState, seedMixedReuseGroupedCycleWithoutChild,
    resolveGroupedFollowUpNavigatorRoute, runPrescribedMaterializationCommand, blockedAttemptRecordPath,
    followUpArtifactPathFor, readTaskEvents, readTaskEventTypes, confirmedCommand, seedStuckGroupedChild
} from './review-follow-up-grouped-fixtures';
import { registerQueueTests, registerProfileAndEntryTests } from './review-follow-up-queue-cases';
import { registerGroupedLaneTests } from './review-follow-up-reuse-cases';
import { registerClosurePolicyTests } from './review-follow-up-closure-cases';
import { registerScopeEvidenceTests } from './review-follow-up-scope-cases';
import { registerGroupedMaterializationTests } from './review-follow-up-grouping-cases';
import { registerDispositionTests } from './review-follow-up-disposition-cases';
import { registerValidationAndReceiptTests } from './review-follow-up-validation-cases';

function removeTempRoots(): void {
    for (const tempRoot of tempRoots.splice(0)) {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

describe('review findings follow-up task materialization', () => {
    registerQueueTests();
    afterEach(removeTempRoots);
    registerProfileAndEntryTests();
    registerGroupedLaneTests();
    registerClosurePolicyTests();
    registerScopeEvidenceTests();
    registerGroupedMaterializationTests();
    registerDispositionTests();
    registerValidationAndReceiptTests();
});

describe('grouped review follow-up batch materialization', () => {
    afterEach(removeTempRoots);

    it('retains the original pending obligation across an empty sibling DELTA disposition', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, TASK_ID + '-preflight.json');
        const compilePath = path.join(reviewsRoot, TASK_ID + '-compile-gate.json');
        const compileAt = (timestamp: string) => {
            const preflight = readJson(preflightPath);
            writeJson(preflightPath, {
                ...preflight, timestamp_utc: timestamp, required_reviews: { code: true },
                profile_policy_snapshot: {
                    ...(preflight.profile_policy_snapshot as Record<string, unknown>),
                    review_finding_policy: {
                        schema_version: 1, policy_id: 'custom',
                        findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' },
                        residual_risk: 'create_follow_up'
                    }
                }
            });
            const digest = fileSha256(preflightPath);
            writeJson(compilePath, { ...readJson(compilePath), preflight_hash_sha256: digest, timestamp_utc: timestamp });
            appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {
                preflight_hash_sha256: digest, task_mode: { profile_policy_snapshot_hash: 'a'.repeat(64) }
            }, timestamp);
        };
        compileAt('2026-07-17T13:00:00.000Z');
        const first = seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true,
            evidenceLocations: ['src/gates/review/example.ts#L10', 'tests/node/gates/review/example.test.ts:20'],
            secondDeferredFinding: true, sameFindingTextAtDifferentLocation: true, residualRisk: true, includeBaselineScope: true });
        const firstReceiptSha256 = fileSha256(first.receiptPath);
        const firstSnapshot = first.receiptPath.replace(/\.json$/u, `-${firstReceiptSha256}.json`);
        const firstReceipt = readJson(first.receiptPath);
        const relevantFiles = ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts'];
        const baseline = buildReviewRemediationBaselineArtifact({
            taskId: TASK_ID, reviewType: REVIEW_TYPE, ...first,
            receipt: firstReceipt, reviewArtifactSha256: fileSha256(first.reviewArtifactPath),
            validationArtifact: readJson(first.validationArtifactPath) as unknown as ReviewFindingsValidationArtifact,
            dispositionArtifact: readJson(first.dispositionArtifactPath) as unknown as ReviewFindingsDispositionArtifact,
            profilePolicySnapshot: readJson(preflightPath).profile_policy_snapshot,
            withoutFixNowItems: true,
            deltaBase: buildReviewRemediationDeltaBase({ repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
                reviewTreeStateSha256: String(firstReceipt.review_tree_state_sha256), changedFiles: relevantFiles })
        });
        const baselineFile = path.join(reviewsRoot, TASK_ID + '-code-remediation-baseline.json');
        writeJson(baselineFile, baseline);

        const seedEmptyDelta = () => seedReviewArtifacts(repoRoot, {
            includeReuseScopeBindings: true, emptyFindings: true, reviewMode: 'DELTA'
        });
        const readPending = (artifacts: SeededReviewArtifacts) => readPendingDeltaFollowUps({
            repoRoot, reviewsRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            receiptSha256: fileSha256(artifacts.receiptPath), currentObligations: []
        });
        const pendingIds = (artifacts: SeededReviewArtifacts) => readPending(artifacts)?.obligations
            .map(item => item.disposition_item.id).sort();
        const { requiredTargets } = buildReviewRemediationFindingScope(baseline, [relevantFiles[1]], relevantFiles);
        const { resolvable_finding_ids } = buildReviewRemediationFindingReconciliation(baseline, requiredTargets);
        const recordInspection = (artifacts: SeededReviewArtifacts, targets = requiredTargets) => {
            appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'), TASK_ID, 'REVIEW_CYCLE_RESTARTED', 'PASS',
                'Record the historical DELTA scope for the test fixture.', {
                    task_id: TASK_ID, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED', preflight_sha256: fileSha256(preflightPath),
                    authoritative_review_classification: { delta: { review_type: REVIEW_TYPE,
                        baseline: { artifact_path: baselineFile, artifact_sha256: fileSha256(baselineFile) } } }
                }, { actor: 'orchestrator' });
            persistFollowUpReceiptEvent(repoRoot, artifacts, { ...readJson(artifacts.receiptPath),
                review_findings_report: { review_execution: { inspected_prior_finding_ids: resolvable_finding_ids,
                    covered_delta_targets: targets } } });
        };

        compileAt('2026-07-17T14:00:00.000Z');
        const empty = seedEmptyDelta();
        assert.deepEqual(pendingIds(empty), ['F-001', 'F-002', 'R-001']);
        recordInspection(empty, [relevantFiles[1]]);
        assert.deepEqual(pendingIds(empty), ['F-001', 'F-002', 'R-001']);
        recordInspection(empty);
        assert.deepEqual(pendingIds(empty), ['R-001']);
        fs.appendFileSync(baselineFile, ' ');
        assert.equal(readPending(empty), null);
        writeJson(baselineFile, baseline);
        persistFollowUpReceiptEvent(repoRoot, empty, { ...readJson(empty.receiptPath),
            review_findings_report: { review_execution: { inspected_prior_finding_ids: [], covered_delta_targets: relevantFiles } } });
        compileAt('2026-07-17T14:10:00.000Z');
        assert.deepEqual(pendingIds(seedEmptyDelta()), ['F-001', 'F-002', 'R-001']);
        compileAt('2026-07-17T14:20:00.000Z');
        const inspected = seedEmptyDelta();
        recordInspection(inspected);
        restartGroupedCycleWithAcceptedReuse(repoRoot, inspected, undefined, '2026-07-17T14:30:00.000Z');
        assert.deepEqual(pendingIds(inspected), ['R-001']);

        const firstReceiptBytes = fs.readFileSync(firstSnapshot);
        const requiredReviews = { code: true };
        const coverage = () => buildReviewCoverageAuditSummary({
            reviewsRoot, taskId: TASK_ID, requiredReviews, completionPassed: true
        });
        const unauthenticated = 'Pending DELTA follow-up obligations cannot be authenticated.';
        compileAt('2026-07-17T14:45:00.000Z');
        // Exercise the structured coverage reader with receipt-bound DELTA telemetry.
        seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true, emptyFindings: true, auditDeltaContext: true });
        const pendingCoverage = coverage();
        assert.deepEqual(pendingCoverage.pending_grouped_follow_up_lanes, [REVIEW_TYPE],
            JSON.stringify(pendingCoverage.entries));
        assert.ok(!pendingCoverage.entries[0].violations.includes(unauthenticated));
        fs.appendFileSync(firstSnapshot, ' ');
        assert.ok(coverage().entries[0].violations.includes(unauthenticated));
        fs.writeFileSync(firstSnapshot, firstReceiptBytes);

        compileAt('2026-07-17T15:00:00.000Z');
        const current = seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true, emptyFindings: true, reviewMode: 'DELTA',
            nativeLaunch: true });
        const receipt = { ...readJson(current.receiptPath), review_execution_mode: 'FULL' };
        const read = () => readPending(current);
        const carried = read();
        assert.ok(carried);
        assert.deepEqual(carried.obligations.map(item => item.disposition_item.id), ['R-001']);
        assert.deepEqual(carried.references[0].item_fingerprints, carried.obligations.map(item => item.fingerprint).sort());
        assert.equal(carried.references[0].receipt_sha256, firstReceiptSha256);
        assert.equal((readJson(current.dispositionArtifactPath).items as unknown[]).length, 0);
        const proposed = resolveGroupedFollowUpNavigatorRoute(repoRoot, [REVIEW_TYPE]);
        assert.equal(proposed.nextGate, 'materialize-review-follow-up-tasks', proposed.reason);
        assert.match(proposed.reason, /Add 1 deferred item/u);

        const deduped = readPendingDeltaFollowUps({ repoRoot, reviewsRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            receiptSha256: fileSha256(current.receiptPath), currentObligations: [
                { ...carried.obligations[0], fingerprint: 'f'.repeat(64) }
            ] });
        assert.equal(deduped?.obligations.length, 0);
        const queue = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(queue, fs.readFileSync(queue, 'utf8').replace('| IN_PROGRESS |', '| IN_REVIEW |'));
        const completionPaths = groupedCompletionPaths(repoRoot, TASK_ID);
        const preflight = readJson(preflightPath);
        const reviewEvidencePath = path.join(reviewsRoot, `${TASK_ID}-review-gate.json`);
        writeJson(reviewEvidencePath, { outcome: 'PASS', status: 'PASSED' });
        const checkCompletion = () => {
            const errors: string[] = [];
            const orderedEvents = collectOrderedTimelineEvents(completionPaths.timelinePath, errors);
            const evidence = collectRequiredReviewEvidence({
                reviewsRoot, taskId: TASK_ID, preflight, preflightPath, preflightSha256: fileSha256(preflightPath),
                reviewEvidencePath, requiredReviews, scopeCategory: null, orderedEvents, errors
            });
            return { groupedFollowUpRequired: evidence.groupedFollowUpRequired, errors };
        };
        assert.deepEqual(checkCompletion(), { groupedFollowUpRequired: true, errors: [] });
        const groupedEvidence = captureGroupedCompletionEvidence(repoRoot, TASK_ID);
        assert.ok(groupedEvidence);
        const completion = appendEvent(repoRoot, TASK_ID, 'COMPLETION_GATE_PASSED', 'PASS', {
            grouped_follow_up_closeout: true, grouped_completion_evidence: groupedEvidence,
            preflight_path: completionPaths.preflightPath, timeline_path: completionPaths.timelinePath
        });
        appendEvent(repoRoot, TASK_ID, GROUPED_PUBLICATION_AUTHORIZED_EVENT, 'PASS', {
            task_id: TASK_ID, completion_event_sha256: completion.event_sha256, queue_status_before: 'IN_REVIEW'
        });
        const state = readGroupedFollowUpState(repoRoot);
        const eventsRoot = path.dirname(completionPaths.timelinePath);
        assert.ok(state.ready, state.violations.join('\n'));
        const hidden = getHiddenReviewTimingTrustRemediation(eventsRoot, TASK_ID, state);
        assert.equal(hidden, null, String(hidden));
        const launch = getCurrentReviewerLaunchArtifactEvidenceForInvocation(repoRoot, eventsRoot, TASK_ID, state);
        assert.equal(launch.state, 'launched', JSON.stringify(launch));
        const materialized = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: [REVIEW_TYPE] });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        const published = readJson(followUpArtifactPathFor(current));
        assert.deepEqual(published.retained_reviews, carried.references);
        assert.equal((published.summary as Record<string, unknown>).follow_up_obligation_count, 1);
        const readFindingsAudit = () => buildReviewFindingsAuditSummary({
            repoRoot, reviewsRoot, taskId: TASK_ID, requiredReviews, currentPreflight: preflight,
            timelineEvents: readTaskTimelineEventWindow(eventsRoot, TASK_ID).events, reviewAttemptSummary: null
        });
        const audit = readFindingsAudit();
        assert.ok(audit);
        assert.equal(audit.status, 'CLEAR', JSON.stringify(audit.lanes));
        assert.equal(audit.finding_count, 0);
        assert.equal(audit.residual_risk_count, 0);
        assert.equal(audit.disposition_counts.create_follow_up, 0);
        assert.deepEqual(audit.lanes[0]?.findings.map(item => ({
            id: item.id, retained: item.retained_from_prior_review, child: item.follow_up_task_id
        })), [{ id: 'R-001', retained: true, child: child.taskId }]);

        const dispositionBytes = fs.readFileSync(current.dispositionArtifactPath);
        writeJson(current.dispositionArtifactPath, {});
        const malformedState = readGroupedFollowUpState(repoRoot);
        assert.ok(malformedState.violations.includes(unauthenticated));
        assert.equal(malformedState.ready, false);
        fs.writeFileSync(current.dispositionArtifactPath, dispositionBytes);

        fs.appendFileSync(firstSnapshot, ' ');
        assert.equal(read(), null);
        assert.ok(checkCompletion().errors.includes("Pending DELTA follow-up obligations cannot be authenticated for 'code'."));
        assert.ok(readGroupedFollowUpState(repoRoot).violations.includes(unauthenticated));
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child).status, 'invalid');
        const invalidAudit = readFindingsAudit();
        assert.equal(invalidAudit?.status, 'BLOCKED');
        assert.deepEqual(invalidAudit.lanes[0]?.findings, []);
        fs.writeFileSync(firstSnapshot, firstReceiptBytes);

        persistFollowUpReceiptEvent(repoRoot, current, receipt);
        assert.deepEqual(read(), { references: [], obligations: [] });
        compileAt('2026-07-17T16:00:00.000Z');
        assert.deepEqual(pendingIds(seedEmptyDelta()), []);
        compileAt('2026-07-17T16:10:00.000Z');
        const failedDelta = seedReviewArtifacts(repoRoot, {
            includeReuseScopeBindings: true, reviewMode: 'DELTA', emptyFindings: true,
            includeFixNowFinding: true, residualRisk: true
        });
        assert.equal((readJson(failedDelta.dispositionArtifactPath).summary as Record<string, unknown>).blocking_count, 1);
        compileAt('2026-07-17T16:20:00.000Z');
        const afterFailure = readPending(seedEmptyDelta());
        assert.deepEqual(afterFailure?.references.map(reference => reference.receipt_sha256), [failedDelta.receiptSha256]);
        assert.deepEqual(afterFailure?.obligations.map(item => item.disposition_item.id), ['R-001']);
    });

    // Field T-007-21: an evidence-only restart of the same preflight followed the DELTA restart that scoped the review.
    // It measures no fix, so the DELTA restart still authenticates the inspected prior findings.
    it('keeps the DELTA restart of a preflight authoritative across a later evidence-only restart', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, TASK_ID + '-preflight.json');
        const compilePath = path.join(reviewsRoot, TASK_ID + '-compile-gate.json');
        const compileAt = (timestamp: string) => {
            const preflight = readJson(preflightPath);
            writeJson(preflightPath, {
                ...preflight, timestamp_utc: timestamp, required_reviews: { code: true },
                profile_policy_snapshot: {
                    ...(preflight.profile_policy_snapshot as Record<string, unknown>),
                    review_finding_policy: {
                        schema_version: 1, policy_id: 'custom',
                        findings: { critical: 'fix_now', high: 'fix_now', medium: 'create_follow_up', low: 'ignore' },
                        residual_risk: 'create_follow_up'
                    }
                }
            });
            const digest = fileSha256(preflightPath);
            writeJson(compilePath, { ...readJson(compilePath), preflight_hash_sha256: digest, timestamp_utc: timestamp });
            appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {
                preflight_hash_sha256: digest, task_mode: { profile_policy_snapshot_hash: 'a'.repeat(64) }
            }, timestamp);
        };
        compileAt('2026-07-17T13:00:00.000Z');
        const first = seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true,
            secondDeferredFinding: true, sameFindingTextAtDifferentLocation: true, residualRisk: true, includeBaselineScope: true });
        const firstReceipt = readJson(first.receiptPath);
        const relevantFiles = ['src/gates/review/example.ts', 'tests/node/gates/review/example.test.ts'];
        const baselineFile = path.join(reviewsRoot, TASK_ID + '-code-remediation-baseline.json');
        writeJson(baselineFile, buildReviewRemediationBaselineArtifact({
            taskId: TASK_ID, reviewType: REVIEW_TYPE, ...first,
            receipt: firstReceipt, reviewArtifactSha256: fileSha256(first.reviewArtifactPath),
            validationArtifact: readJson(first.validationArtifactPath) as unknown as ReviewFindingsValidationArtifact,
            dispositionArtifact: readJson(first.dispositionArtifactPath) as unknown as ReviewFindingsDispositionArtifact,
            profilePolicySnapshot: readJson(preflightPath).profile_policy_snapshot,
            withoutFixNowItems: true,
            deltaBase: buildReviewRemediationDeltaBase({ repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
                reviewTreeStateSha256: String(firstReceipt.review_tree_state_sha256), changedFiles: relevantFiles })
        }));
        compileAt('2026-07-17T14:00:00.000Z');
        const delta = seedReviewArtifacts(repoRoot, { includeReuseScopeBindings: true, emptyFindings: true, reviewMode: 'DELTA' });
        const restart = (details: Record<string, unknown>) => appendTaskEvent(path.join(repoRoot, 'garda-agent-orchestrator'),
            TASK_ID, 'REVIEW_CYCLE_RESTARTED', 'PASS', 'Review cycle restarted.', {
                task_id: TASK_ID, event_type: 'REVIEW_CYCLE_RESTARTED', status: 'PASSED', preflight_sha256: fileSha256(preflightPath),
                ...details
            }, { actor: 'orchestrator' });
        restart({ remediation_category: 'test_coverage_only', authoritative_review_classification: { delta: { review_type: REVIEW_TYPE,
            baseline: { artifact_path: baselineFile, artifact_sha256: fileSha256(baselineFile) } } } });
        persistFollowUpReceiptEvent(repoRoot, delta, { ...readJson(delta.receiptPath),
            review_findings_report: { review_execution: { inspected_prior_finding_ids: ['F-001', 'F-002'],
                covered_delta_targets: relevantFiles } } });
        const pendingIds = () => readPendingDeltaFollowUps({ repoRoot, reviewsRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            receiptSha256: fileSha256(delta.receiptPath), currentObligations: [] })?.obligations.map(item => item.disposition_item.id).sort();
        assert.deepEqual(pendingIds(), ['R-001']);
        const evidenceOnly = { remediation_category: 'review_evidence_only', authoritative_review_classification: {
            source: 'runtime_fix', classification: { category: 'review_evidence_only', reason: 'A rejected reviewer lost its identity.',
                blocked_before_reuse: false, invalidated_review_types: ['security'] } } };
        restart(evidenceOnly);
        restart(evidenceOnly);
        assert.deepEqual(pendingIds(), ['R-001'], 'evidence-only restarts do not replace the DELTA restart of the preflight');
    });

    it('binds every deferred lane of a mixed fresh and reused cycle to one grouped child in one navigator step', () => {
        const repoRoot = makeRepo();
        const { lanes, artifacts } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId.startsWith(`${TASK_ID}-F`)), false);

        const prescribed: string[] = [];
        for (let step = 0; step < lanes.length; step++) {
            const route = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
            if (route.nextGate !== 'materialize-review-follow-up-tasks') break;
            const command = route.commands[0]?.command || '';
            prescribed.push(command);
            const result = runPrescribedMaterializationCommand(repoRoot, command);
            assert.equal(result.exitCode, 0, `${command}\n${result.outputLines.join('\n')}`);
        }

        assert.equal(prescribed.length, 1, prescribed.join('\n'));
        assert.match(prescribed[0], /--review-types "api,code,refactor"/u);
        assert.doesNotMatch(prescribed[0], /--review-type "/u);
        const groupedRows = taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`));
        assert.deepEqual(groupedRows.map((row) => row.taskId), [`${TASK_ID}-F1`]);
        const child = groupedRows[0];
        assert.deepEqual(
            [...child.notes.matchAll(/review_follow_up_lane_binding=([a-z]+):/gu)].map((match) => match[1]),
            ['api', 'code', 'refactor']
        );
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        for (const lane of ['api', 'code', 'refactor']) {
            assert.equal(readGroupedFollowUpState(repoRoot, lane).reviewFindingsFollowUpSatisfied, true, lane);
            assert.equal(readJson(followUpArtifactPathFor(artifacts[lane])).status, 'MATERIALIZED', lane);
        }
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');

        // Reruns over the mixed child stay idempotent for the batch and for a
        // single reused lane: the fresh refactor binding authenticates through
        // its current receipt instead of requiring reuse evidence.
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const batchRerun = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['refactor', 'code', 'api']
        });
        assert.equal(batchRerun.status, 'ALREADY_MATERIALIZED', batchRerun.output_lines.join('\n'));
        assert.deepEqual(batchRerun.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.deepEqual(batchRerun.created_task_ids, []);
        const singleRerun = materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'api' });
        assert.equal(singleRerun.status, 'ALREADY_MATERIALIZED', singleRerun.output_lines.join('\n'));
        assert.deepEqual(singleRerun.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, rowFor(repoRoot, `${TASK_ID}-F1`)).status, 'valid');
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
    });

    it('refuses a fresh single-lane publication when a prior grouped child already exists', () => {
        const repoRoot = makeRepo();
        const previous = seedPendingGroupedFollowUpForReuse(repoRoot);
        restartGroupedCycleWithAcceptedReuse(repoRoot, previous);
        const fresh = seedReviewArtifacts(repoRoot, { reviewType: 'refactor', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, fresh, readJson(fresh.receiptPath));
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath);
        const oldArtifact = fs.readFileSync(followUpArtifactPathFor(previous));
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'refactor'
        });
        assert.equal(result.status, 'BLOCKED');
        assert.deepEqual(fs.readFileSync(taskPath), queue);
        assert.deepEqual(fs.readFileSync(followUpArtifactPathFor(previous)), oldArtifact);
        assert.ok(!fs.existsSync(followUpArtifactPathFor(fresh)));
    });

    it('recovers the field stuck state through an operator-confirmed batch command', () => {
        const repoRoot = makeRepo();
        const { lanes, taskPath, queue } = seedStuckGroupedChild(repoRoot);

        const recoveryRoute = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(recoveryRoute.status, 'BLOCKED');
        assert.equal(recoveryRoute.nextGate, 'operator-maintenance', `${recoveryRoute.title} :: ${recoveryRoute.reason}`);
        assert.match(recoveryRoute.reason, /incomplete or inconsistent authenticated lane registry/u);
        assert.match(recoveryRoute.reason, /Ask the operator to confirm that these lanes were never materialized/u);
        assert.match(recoveryRoute.reason, /never fill them in without it/u);
        if (process.env.GARDA_STAND_CHECK_EVIDENCE) {
            const observer: typeof import('../../synthetic/engine/walk-routes') = require('../../synthetic/engine/walk-routes');
            observer.recordCompatibilityDecision(recoveryRoute);
        }
        assert.equal(recoveryRoute.commands.length, 1);
        const recoveryCommand = recoveryRoute.commands[0].command;
        assert.match(recoveryCommand, /--review-types "api,refactor"/u);
        assert.match(recoveryCommand, /--operator-confirmed-unmaterialized-lanes "api,refactor"/u);
        assert.match(recoveryCommand, /--operator-confirmed "<yes, only after genuine operator approval>"/u);
        assert.doesNotMatch(recoveryCommand, /--operator-confirmed yes|--operator-confirmed "yes"/u);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).commands[0]?.command, recoveryCommand);

        // The printed placeholders and a stale approval are rejected without writes.
        const eventsBefore = readTaskEventTypes(repoRoot);
        const unconfirmed = runPrescribedMaterializationCommand(repoRoot, recoveryCommand);
        assert.notEqual(unconfirmed.exitCode, 0);
        assert.match(unconfirmed.outputLines.join('\n'), /requires the exact value "yes"/u);
        const stale = runPrescribedMaterializationCommand(repoRoot, confirmedCommand(recoveryCommand,
            new Date(Date.now() - 11 * 60 * 1000).toISOString()));
        assert.notEqual(stale.exitCode, 0);
        assert.match(stale.outputLines.join('\n'), /stale/u);
        const missingTimestamp = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'refactor'], operatorConfirmed: 'yes'
        });
        assert.equal(missingTimestamp.status, 'BLOCKED');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(readTaskEventTypes(repoRoot), eventsBefore);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');

        const confirmedAtUtc = new Date().toISOString();
        const recovered = runPrescribedMaterializationCommand(repoRoot, confirmedCommand(recoveryCommand, confirmedAtUtc));
        assert.equal(recovered.exitCode, 0, recovered.outputLines.join('\n'));
        assert.ok(recovered.outputLines.some((line) => line.startsWith(
            `OperatorConfirmedLaneRecovery: lanes=api,refactor child=${TASK_ID}-F1 confirmed_at_utc=${confirmedAtUtc}`
        )), recovered.outputLines.join('\n'));
        const groupedRows = taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`));
        assert.deepEqual(groupedRows.map((row) => row.taskId), [`${TASK_ID}-F1`]);
        assert.deepEqual(
            [...groupedRows[0].notes.matchAll(/review_follow_up_lane_binding=([a-z]+):/gu)].map((match) => match[1]),
            ['api', 'code', 'refactor']
        );
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, groupedRows[0]).status, 'valid');
        const recoveryEvents = readTaskEvents(repoRoot).filter((event) => event.event_type === 'REVIEW_FOLLOW_UP_LANES_RECOVERED');
        assert.equal(recoveryEvents.length, 1);
        const details = recoveryEvents[0].details as Record<string, unknown>;
        assert.deepEqual(details.recovered_review_types, ['api', 'refactor']);
        assert.equal(details.child_task_id, `${TASK_ID}-F1`);
        assert.equal(details.operator_confirmed_at_utc, confirmedAtUtc);
        assert.match(String(details.group_fingerprint), /^[0-9a-f]{64}$/u);
        assert.match(String(details.cycle_id), /^[0-9a-f]{64}$/u);
        assert.ok(recoveryEvents[0].integrity, 'recovery event must be integrity-bound');
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), false);
        for (const lane of ['api', 'code', 'refactor']) {
            assert.equal(readGroupedFollowUpState(repoRoot, lane).reviewFindingsFollowUpSatisfied, true, lane);
        }
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');

        const recoveredQueue = fs.readFileSync(taskPath, 'utf8');
        const rerun = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor'] });
        assert.equal(rerun.status, 'ALREADY_MATERIALIZED', rerun.output_lines.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), recoveredQueue);
        assert.equal(readTaskEvents(repoRoot).filter((event) => event.event_type === 'REVIEW_FOLLOW_UP_LANES_RECOVERED').length, 1);
    });

    it('stops repeating a refused grouped materialization until an input changes', () => {
        const repoRoot = makeRepo();
        const { lanes, taskPath, queue } = seedStuckGroupedChild(repoRoot);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');
        // A changed input (here the queue rows) makes the old failure inapplicable.
        fs.writeFileSync(taskPath, queue.replace('Parent notes.', 'Parent notes changed.'));
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
        fs.writeFileSync(taskPath, queue);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');
        // So does a new parent timeline event.
        appendEvent(repoRoot, TASK_ID, 'OPERATOR_NOTE_RECORDED', 'INFO', { note: 'repaired input' });
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
    });

    it('fingerprints lane validation artifacts and the timeline tail of the refused attempt', () => {
        const repoRoot = makeRepo();
        const { lanes, artifacts } = seedStuckGroupedChild(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const input = { repoRoot, reviewsRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'] };
        const before = buildReviewFollowUpAttemptInputSha256(input);
        assert.match(String(before), /^[0-9a-f]{64}$/u);
        assert.equal(buildReviewFollowUpAttemptInputSha256(input), before);
        const validationBytes = fs.readFileSync(artifacts.refactor.validationArtifactPath);
        fs.writeFileSync(artifacts.refactor.validationArtifactPath, Buffer.concat([validationBytes, Buffer.from('\n')]));
        assert.notEqual(buildReviewFollowUpAttemptInputSha256(input), before);
        fs.writeFileSync(artifacts.refactor.validationArtifactPath, validationBytes);
        assert.equal(buildReviewFollowUpAttemptInputSha256(input), before);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');
    });

    it('keeps the navigator prescription after refused single-lane and explicit-path runs', () => {
        const repoRoot = makeRepo();
        const { lanes } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        const created = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code'] });
        assert.equal(created.status, 'MATERIALIZED', created.output_lines.join('\n'));
        const route = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(route.nextGate, 'materialize-review-follow-up-tasks');
        const command = route.commands[0]?.command || '';
        // A current-group child exists, so even one pending lane uses the batch form.
        assert.match(command, /--review-types "refactor"/u);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');

        const typo = runMaterializeReviewFollowUpTasksCommand({
            repoRoot, taskId: TASK_ID, reviewType: 'refactor',
            dispositionArtifactPath: path.join(reviewsRoot, `${TASK_ID}-refactor-typo-findings-disposition.json`)
        });

        assert.notEqual(typo.exitCode, 0);
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), false);
        const unchanged = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(unchanged.nextGate, 'materialize-review-follow-up-tasks');
        assert.equal(unchanged.commands[0]?.command, command);
        const prescribed = runPrescribedMaterializationCommand(repoRoot, command);
        assert.equal(prescribed.exitCode, 0, prescribed.outputLines.join('\n'));
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
    });

    it('offers the grouped materialization again once the operator removes a hand-written child row', () => {
        // Route side of walk coverage-hand-written-grouped-child: the walk reruns the refused command right after the
        // operator edit (its state hash ignores TASK.md), so the re-offer after the row fix is proven here.
        const repoRoot = makeRepo();
        const { lanes } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        const offered = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(offered.nextGate, 'materialize-review-follow-up-tasks');
        const command = offered.commands[0]?.command || '';
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const parent = queue.split('\n').find((line) => line.startsWith(`| ${TASK_ID} |`));
        assert.ok(parent, 'TASK.md has the parent row');
        const handWritten = parent.replace(`| ${TASK_ID} |`, `| ${TASK_ID}-F1 |`).replace(/\| [^|]* \|$/u, '| Written by hand. |');
        fs.writeFileSync(taskPath, queue.replace(parent, `${parent}\n${handWritten}`));

        const refused = runPrescribedMaterializationCommand(repoRoot, command);
        assert.notEqual(refused.exitCode, 0, refused.outputLines.join('\n'));
        const stopped = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(stopped.nextGate, 'operator-maintenance', `${stopped.title} :: ${stopped.reason}`);
        assert.equal(stopped.title, 'Grouped review follow-up materialization already failed for the current inputs.');
        assert.deepEqual(stopped.commands, []);

        // The operator removes the row: the attempt fingerprint changes and the same materialization is offered again.
        fs.writeFileSync(taskPath, queue);
        const reoffered = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(reoffered.nextGate, 'materialize-review-follow-up-tasks', `${reoffered.title} :: ${reoffered.reason}`);
        assert.equal(reoffered.commands[0]?.command, command);
        const published = runPrescribedMaterializationCommand(repoRoot, command);
        assert.equal(published.exitCode, 0, published.outputLines.join('\n'));
        assert.ok(rowFor(repoRoot, `${TASK_ID}-F1`));
    });

    it('recovers a stuck state with exactly one pending reused lane', () => {
        const repoRoot = makeRepo();
        const { lanes } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        // The child was created earlier without the reused api lane.
        const created = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: ['code', 'refactor'] });
        assert.equal(created.status, 'MATERIALIZED', created.output_lines.join('\n'));
        const route = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(route.nextGate, 'materialize-review-follow-up-tasks');
        const command = route.commands[0]?.command || '';
        assert.match(command, /--review-types "api"/u);
        const refused = runPrescribedMaterializationCommand(repoRoot, command);
        assert.notEqual(refused.exitCode, 0);
        assert.match(refused.outputLines.join('\n'), /incomplete or inconsistent authenticated lane registry/u);

        const recoveryRoute = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(recoveryRoute.nextGate, 'operator-maintenance', `${recoveryRoute.title} :: ${recoveryRoute.reason}`);
        const recoveryCommand = recoveryRoute.commands[0]?.command || '';
        assert.match(recoveryCommand, /--review-types "api" --operator-confirmed-unmaterialized-lanes "api"/u);
        const recovered = runPrescribedMaterializationCommand(repoRoot, confirmedCommand(recoveryCommand, new Date().toISOString()));
        assert.equal(recovered.exitCode, 0, recovered.outputLines.join('\n'));
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.deepEqual([...child.notes.matchAll(/review_follow_up_lane_binding=([a-z]+):/gu)].map((match) => match[1]),
            ['api', 'code', 'refactor']);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child).status, 'valid');
        const after = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate;
        assert.notEqual(after, 'materialize-review-follow-up-tasks');
        assert.notEqual(after, 'operator-maintenance');
    });

    it('keeps offering the correct recovery after a confirmed run with a different lane set was refused', () => {
        const repoRoot = makeRepo();
        const { lanes } = seedStuckGroupedChild(repoRoot);
        const offered = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).commands[0]?.command || '';
        assert.match(offered, /--operator-confirmed-unmaterialized-lanes "api,refactor"/u);
        const partial = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'], operatorConfirmedUnmaterializedLanes: ['api'],
            operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString()
        });
        assert.equal(partial.status, 'BLOCKED', partial.output_lines.join('\n'));
        assert.equal(partial.admission_refusal_code, 'current_registry');
        const stillOffered = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(stillOffered.nextGate, 'operator-maintenance');
        assert.equal(stillOffered.commands[0]?.command, offered);
    });

    it('binds the blocked-attempt fingerprint to the running Garda version', () => {
        const repoRoot = makeRepo();
        seedStuckGroupedChild(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const input = { repoRoot, reviewsRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'] };
        assert.notEqual(resolveGardaRuntimeVersion(), 'unknown');
        assert.equal(buildReviewFollowUpAttemptInputSha256(input),
            buildReviewFollowUpAttemptInputSha256({ ...input, runtimeVersion: resolveGardaRuntimeVersion() }));
        assert.notEqual(buildReviewFollowUpAttemptInputSha256(input),
            buildReviewFollowUpAttemptInputSha256({ ...input, runtimeVersion: '99.0.0' }));
        assert.ok(readMatchingReviewFollowUpBlockedAttempt(input));
        // After an upgrade the old refusal no longer matches, so the batch is prescribed again.
        assert.equal(readMatchingReviewFollowUpBlockedAttempt({ ...input, runtimeVersion: '99.0.0' }), null);
    });

    it('does not offer the same operator-confirmed recovery again after it was refused', () => {
        const repoRoot = makeRepo();
        const { lanes, artifacts } = seedStuckGroupedChild(repoRoot);
        const recoveryCommand = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).commands[0]?.command || '';
        assert.match(recoveryCommand, /--operator-confirmed-unmaterialized-lanes "api,refactor"/u);
        fs.writeFileSync(followUpArtifactPathFor(artifacts.api), '{invalid');

        const refused = runPrescribedMaterializationCommand(repoRoot, confirmedCommand(recoveryCommand, new Date().toISOString()));

        assert.notEqual(refused.exitCode, 0);
        assert.match(refused.outputLines.join('\n'), /has a follow-up artifact entry/u);
        const stopped = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(stopped.nextGate, 'operator-maintenance', `${stopped.title} :: ${stopped.reason}`);
        assert.deepEqual(stopped.commands, []);
        assert.match(stopped.reason, /has a follow-up artifact entry/u);
        assert.match(stopped.reason, /Operator recovery required; do not edit evidence or TASK\.md registries\./u);
    });

    it('rejects confirmation for a lane bound to any grouped child or linked from the parent', () => {
        const repoRoot = makeRepo();
        const { artifacts, taskPath, queue } = seedStuckGroupedChild(repoRoot);
        const confirmation = {
            reviewTypes: ['api', 'refactor'], operatorConfirmedUnmaterializedLanes: ['api', 'refactor'],
            operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString()
        };
        const childLine = queue.split('\n').find((line) => line.startsWith(`| ${TASK_ID}-F1 |`));
        assert.ok(childLine);
        const otherChild = `| ${TASK_ID}-F2 | TODO | P2 | workflow/review-follow-up-tasks | Older grouped follow-up | gpt-5.5 | ` +
            `2026-07-13 | balanced | Child of \`${TASK_ID}\`. review_follow_up_lane_binding=api:1:${'a'.repeat(64)}:` +
            `${'b'.repeat(64)}. |`;
        const withOtherChild = queue.replace(childLine, `${childLine}\n${otherChild}`);
        fs.writeFileSync(taskPath, withOtherChild);
        const boundElsewhere = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, ...confirmation });
        assert.equal(boundElsewhere.status, 'BLOCKED');
        assert.ok(boundElsewhere.violations.some((violation) => violation.includes(`lane 'api' is already bound to '${TASK_ID}-F2'`)),
            boundElsewhere.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), withOtherChild);

        const linkedQueue = queue.replace('Parent notes.', 'Parent notes. Review follow-up tasks materialized: `'
            + `${TASK_ID}-F9\`; artifact \`${normalizeForArtifact(followUpArtifactPathFor(artifacts.api))}\`.`);
        fs.writeFileSync(taskPath, linkedQueue);
        const linked = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, ...confirmation });
        assert.equal(linked.status, 'BLOCKED');
        assert.ok(linked.violations.some((violation) => violation.includes(`lane 'api' artifact is already linked from the parent`)),
            linked.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), linkedQueue);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('rejects a reused-lane rerun when a fresh binding is tampered, off-path or from another group', () => {
        const repoRoot = makeRepo();
        const { artifacts } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        assert.equal(materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor']
        }).status, 'MATERIALIZED');
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const freshPath = followUpArtifactPathFor(artifacts.refactor);
        const freshBytes = fs.readFileSync(freshPath);
        const rerunApi = () => materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'api' });
        assert.equal(rerunApi().status, 'ALREADY_MATERIALIZED');

        const tampered = readJson(freshPath);
        (tampered.source_receipt as Record<string, unknown>).receipt_sha256 = 'f'.repeat(64);
        writeJson(freshPath, tampered);
        assert.equal(rerunApi().status, 'BLOCKED');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.writeFileSync(freshPath, freshBytes);

        const copiedReceiptPath = path.join(path.dirname(artifacts.refactor.receiptPath), 'copied-refactor-receipt.json');
        fs.copyFileSync(artifacts.refactor.receiptPath, copiedReceiptPath);
        const offPath = readJson(freshPath);
        (offPath.source_receipt as Record<string, unknown>).receipt_path = normalizeForArtifact(copiedReceiptPath);
        writeJson(freshPath, offPath);
        assert.equal(rerunApi().status, 'BLOCKED');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.writeFileSync(freshPath, freshBytes);

        const otherGroup = queue.replace(/review_follow_up_group_fingerprint=[0-9a-f]{64}/u,
            `review_follow_up_group_fingerprint=${'c'.repeat(64)}`);
        fs.writeFileSync(taskPath, otherGroup);
        assert.equal(rerunApi().status, 'BLOCKED');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), otherGroup);
        fs.writeFileSync(taskPath, queue);
        assert.equal(rerunApi().status, 'ALREADY_MATERIALIZED');
    });

    it('keeps confirmed recovery blocked for a lane whose follow-up artifact entry exists but is corrupted', () => {
        const repoRoot = makeRepo();
        const { artifacts, taskPath, queue } = seedStuckGroupedChild(repoRoot);
        const corruptedPath = followUpArtifactPathFor(artifacts.api);
        fs.writeFileSync(corruptedPath, '{invalid');
        const eventsBefore = readTaskEventTypes(repoRoot);

        const result = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'refactor'],
            operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString()
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.ok(result.violations.some((violation) => violation.includes("lane 'api' has a follow-up artifact entry")),
            result.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.readFileSync(corruptedPath, 'utf8'), '{invalid');
        assert.deepEqual(readTaskEventTypes(repoRoot), eventsBefore);
    });

    it('rejects confirmed lanes outside the batch, without pending items or already bound', () => {
        const repoRoot = makeRepo();
        const { taskPath, queue } = seedStuckGroupedChild(repoRoot);
        const eventsBefore = readTaskEventTypes(repoRoot);
        const confirmation = { operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString() };
        const outsideBatch = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'security'], ...confirmation
        });
        assert.equal(outsideBatch.status, 'BLOCKED');
        assert.ok(outsideBatch.violations.some((violation) => violation.includes("'security' is not part of this --review-types batch")),
            outsideBatch.violations.join('\n'));
        const notPending = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'db', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'db'], ...confirmation
        });
        assert.equal(notPending.status, 'BLOCKED');
        assert.ok(notPending.violations.some((violation) => violation.includes("lane 'db' has no authenticated pending obligations")),
            notPending.violations.join('\n'));
        const alreadyBound = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'code'], ...confirmation
        });
        assert.equal(alreadyBound.status, 'BLOCKED');
        assert.ok(alreadyBound.violations.some((violation) => violation.includes(`lane 'code' is already bound to '${TASK_ID}-F1'`)),
            alreadyBound.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(readTaskEventTypes(repoRoot), eventsBefore);
    });

    it('keeps an erased already-bound lane blocked during confirmed recovery of other lanes', () => {
        const repoRoot = makeRepo();
        const { artifacts, taskPath, queue } = seedStuckGroupedChild(repoRoot);
        fs.unlinkSync(followUpArtifactPathFor(artifacts.code));
        const eventsBefore = readTaskEventTypes(repoRoot);

        const result = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor'],
            operatorConfirmedUnmaterializedLanes: ['api', 'refactor'],
            operatorConfirmed: 'yes', operatorConfirmedAtUtc: new Date().toISOString()
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.ok(result.violations.some((violation) => (
            violation.includes('incomplete or inconsistent authenticated lane registry')
        )), result.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.existsSync(followUpArtifactPathFor(artifacts.api)), false);
        assert.deepEqual(readTaskEventTypes(repoRoot), eventsBefore);
    });

    it('keeps an erased reused lane blocked when the batch extends an existing grouped child', () => {
        const repoRoot = makeRepo();
        const artifacts = seedPendingGroupedFollowUpForReuse(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test', includeReuseScopeBindings: true });
        persistFollowUpReceiptEvent(repoRoot, testArtifacts, readJson(testArtifacts.receiptPath));
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: 'test', dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        restartGroupedCycleWithAcceptedReuse(repoRoot, [artifacts, testArtifacts]);
        assert.equal(materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        }).status, 'ALREADY_MATERIALIZED');
        const erasedPath = followUpArtifactPathFor(testArtifacts);
        const erasedBytes = fs.readFileSync(erasedPath);
        fs.unlinkSync(erasedPath);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const originalQueue = fs.readFileSync(taskPath, 'utf8');
        const queue = originalQueue
            .replace(/review_follow_up_lane_binding=test:[^|]+?\.\s*/u, '')
            .replace(/review_follow_up_lane_artifact=test:`[^`]+`\.\s*/u, '')
            .replace('Review follow-up tasks materialized: `' + TASK_ID + '-F1`; artifact `'
                + normalizeForArtifact(erasedPath) + '`.', '');
        fs.writeFileSync(taskPath, queue);
        const canonicalPath = followUpArtifactPathFor(artifacts);
        const canonicalBytes = fs.readFileSync(canonicalPath);

        const blocked = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: [REVIEW_TYPE, 'test']
        });

        assert.equal(blocked.status, 'BLOCKED', blocked.output_lines.join('\n'));
        assert.ok(blocked.violations.some((violation) => (
            violation.includes('incomplete or inconsistent authenticated lane registry')
        )), blocked.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(fs.readFileSync(canonicalPath), canonicalBytes);
        assert.equal(fs.existsSync(erasedPath), false);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child).status, 'invalid');

        fs.writeFileSync(erasedPath, erasedBytes);
        fs.writeFileSync(taskPath, originalQueue);
        const restored = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: [REVIEW_TYPE, 'test']
        });
        assert.equal(restored.status, 'ALREADY_MATERIALIZED', restored.output_lines.join('\n'));
        assert.deepEqual(restored.reused_task_ids, [`${TASK_ID}-F1`]);
        const restoredChild = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(restoredChild);
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, restoredChild).status, 'valid');
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('publishes no lane and leaves TASK.md unchanged when one batch lane cannot be published', () => {
        const repoRoot = makeRepo();
        const { artifacts } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-batch-publish-outside-'));
        tempRoots.push(outsideRoot);
        const outsidePath = path.join(outsideRoot, 'preserved.txt');
        fs.writeFileSync(outsidePath, 'preserved outside data');
        fs.linkSync(outsidePath, followUpArtifactPathFor(artifacts.refactor));
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');

        const result = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor']
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.ok(result.violations.some((violation) => (
            violation.startsWith('[refactor] Review findings follow-up materialization artifact write failed')
        )), result.violations.join('\n'));
        assert.ok(result.violations.some((violation) => (
            violation.includes('TASK.md changes were rolled back after follow-up artifact write failure.')
        )), result.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'preserved outside data');
        for (const lane of ['api', 'code']) {
            assert.equal(fs.existsSync(followUpArtifactPathFor(artifacts[lane])), false, lane);
        }
        assert.deepEqual(result.created_task_ids, []);
        // A publication failure with rollback is not an admission refusal.
        assert.equal(result.admission_refusal_code, undefined);
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), false);
    });

    it('keeps prescribing the batch after a transient TASK.md lock failure', () => {
        const repoRoot = makeRepo();
        const { lanes } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        const route = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(route.nextGate, 'materialize-review-follow-up-tasks');
        const command = route.commands[0]?.command || '';
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const lockPath = `${taskPath}.garda-status-sync.lock`;
        fs.writeFileSync(lockPath, 'held by another writer');

        const failed = runPrescribedMaterializationCommand(repoRoot, command);

        assert.notEqual(failed.exitCode, 0);
        assert.match(failed.outputLines.join('\n'), /Could not acquire TASK\.md status-sync lock/u);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), false);
        const retryRoute = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes);
        assert.equal(retryRoute.nextGate, 'materialize-review-follow-up-tasks', `${retryRoute.title} :: ${retryRoute.reason}`);
        assert.equal(retryRoute.commands[0]?.command, command);

        fs.unlinkSync(lockPath);
        const retried = runPrescribedMaterializationCommand(repoRoot, command);
        assert.equal(retried.exitCode, 0, retried.outputLines.join('\n'));
        assert.deepEqual(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).map((row) => row.taskId),
            [`${TASK_ID}-F1`]);
        assert.notEqual(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
    });

    it('clears a recorded deterministic refusal when a later attempt fails transiently', () => {
        const repoRoot = makeRepo();
        const { lanes } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        assert.equal(materializeReviewFindingsFollowUpTasks({ repoRoot, taskId: TASK_ID, reviewType: 'code' }).status, 'MATERIALIZED');
        const command = resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).commands[0]?.command || '';
        const refused = runPrescribedMaterializationCommand(repoRoot, command);
        assert.notEqual(refused.exitCode, 0);
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), true);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'operator-maintenance');

        const lockPath = path.join(repoRoot, 'TASK.md.garda-status-sync.lock');
        fs.writeFileSync(lockPath, 'held by another writer');
        const transient = materializeReviewFindingsFollowUpTaskBatch({ repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'refactor'] });
        fs.unlinkSync(lockPath);
        assert.equal(transient.status, 'BLOCKED');
        assert.equal(transient.admission_refusal_code, undefined, transient.violations.join('\n'));
        assert.equal(fs.existsSync(blockedAttemptRecordPath(repoRoot)), false);
        assert.equal(resolveGroupedFollowUpNavigatorRoute(repoRoot, lanes).nextGate, 'materialize-review-follow-up-tasks');
    });

    it('blocks the whole batch before mutating TASK.md when one lane fails source validation', () => {
        const repoRoot = makeRepo();
        const { artifacts } = seedMixedReuseGroupedCycleWithoutChild(repoRoot);
        const receipt = readJson(artifacts.api.receiptPath);
        receipt.review_output_sha256 = 'f'.repeat(64);
        writeJson(artifacts.api.receiptPath, receipt);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');

        const result = materializeReviewFindingsFollowUpTaskBatch({
            repoRoot, taskId: TASK_ID, reviewTypes: ['api', 'code', 'refactor']
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.ok(result.violations.length > 0);
        assert.ok(result.violations.every((violation) => violation.startsWith('[api] ')), result.violations.join('\n'));
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        for (const lane of ['code', 'refactor']) {
            assert.equal(fs.existsSync(followUpArtifactPathFor(artifacts[lane])), false, lane);
        }
    });
});
