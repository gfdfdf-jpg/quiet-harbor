import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { resolveAuthenticatedGroupedReviewFollowUpScope } from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { readTaskTimelineEventWindow } from '../../../../src/gates/next-step/next-step-review-timeline-evidence';
import { appendEvent, markReviewEvidenceAsStrictReuse } from '../next-step/next-step-full-suite-fixtures';
import {
    TASK_ID, REVIEW_TYPE, sha256JsonPayload, fileSha256, writeJson, readJson, makeRepo, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import {
    taskRows, rowFor, seedGroupedPreflight, seedAuthenticatedPerFindingPreflight
} from './review-follow-up-grouped-fixtures';

export function registerScopeEvidenceTests(): void {
    it('creates exactly one hash-bound F task and reruns without duplicates', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot, { includeGroupedAttestation: true });

        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        assert.deepEqual(materialized.created_task_ids, [`${TASK_ID}-F1`]);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        assert.equal(childRow.status, '🟦 TODO');
        assert.equal(childRow.priority, 'P2');
        assert.equal(rowFor(repoRoot, TASK_ID)?.status, '🟨 IN_PROGRESS');
        assert.match(childRow.notes, /validation_sha256=/u);
        assert.match(childRow.notes, /validation_result_sha256=/u);
        assert.match(childRow.notes, /receipt_sha256=/u);
        assert.match(childRow.notes, /disposition_sha256=/u);
        assert.match(childRow.notes, /review_follow_up_fingerprint=[0-9a-f]{64}/u);
        assert.match(childRow.notes, /src\/gates\/review\/example\.ts:10/u);
        assert.match(childRow.notes, /Remediation:/u);
        assert.match(childRow.notes, new RegExp(artifacts.receiptSha256, 'u'));
        const perFindingScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(perFindingScope.status, 'valid', perFindingScope.diagnostics.join('\n'));
        assert.deepEqual(perFindingScope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);

        const artifact = readJson(materialized.artifact_path);
        assert.equal(artifact.status, 'MATERIALIZED');
        assert.equal((artifact.summary as Record<string, unknown>).created_task_count, 1);
        assert.equal((artifact.summary as Record<string, unknown>).reused_task_count, 0);
        assert.equal((artifact.source_validation as Record<string, unknown>).artifact_sha256, artifacts.validationArtifactSha256);
        assert.equal((artifact.source_receipt as Record<string, unknown>).receipt_sha256, artifacts.receiptSha256);

        const rerun = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(rerun.status, 'ALREADY_MATERIALIZED', rerun.output_lines.join('\n'));
        assert.deepEqual(rerun.created_task_ids, []);
        assert.deepEqual(rerun.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('resolves authenticated per-finding scope from custom bound review artifact paths', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot, {
            includeGroupedAttestation: true,
            artifactStem: 'custom-bound-code-review'
        });
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.deepEqual(scope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);
    });

    it('resolves a custom receipt snapshot outside the standard reviews root', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const customReceiptPath = path.join(repoRoot, 'custom-review-evidence', 'bound-code-receipt.json');
        const artifacts = seedReviewArtifacts(repoRoot, {
            includeGroupedAttestation: true,
            receiptPath: customReceiptPath
        });
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath,
            receiptPath: customReceiptPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.deepEqual(scope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);
    });

    it('resolves authenticated scope when a code lane does not require full-suite evidence', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot, {
            includeGroupedAttestation: true,
            includeFullSuiteValidation: false
        });
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.deepEqual(scope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);
    });

    it('rejects rerecording a non-reused no-full-suite context after a same-preflight recompile', () => {
        const repoRoot = makeRepo();
        seedAuthenticatedPerFindingPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot, {
            includeGroupedAttestation: true,
            includeFullSuiteValidation: false
        });
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));

        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflightSha256 = fileSha256(preflightPath);
        const currentCompileTimestamp = '2026-07-17T13:45:00.000Z';
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.timestamp_utc = currentCompileTimestamp;
        compileGate.preflight_hash_sha256 = preflightSha256;
        writeJson(compileGatePath, compileGate);
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {}, currentCompileTimestamp);

        const taskEventsPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${TASK_ID}.jsonl`
        );
        const historicalReviewRecorded = fs.readFileSync(taskEventsPath, 'utf8')
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .reverse()
            .find((event) => event.event_type === 'REVIEW_RECORDED');
        assert.ok(historicalReviewRecorded);
        appendEvent(
            repoRoot,
            TASK_ID,
            'REVIEW_RECORDED',
            'PASS',
            historicalReviewRecorded.details as Record<string, unknown>,
            '2026-07-17T13:46:00.000Z'
        );

        const currentCycleId = sha256JsonPayload({
            schema_version: 1,
            preflight_sha256: preflightSha256,
            compile_gate_timestamp: currentCompileTimestamp
        });
        const followUpArtifact = readJson(materialized.artifact_path);
        const materializationPolicy = followUpArtifact.materialization_policy as Record<string, unknown>;
        materializationPolicy.cycle_id = currentCycleId;
        writeJson(materialized.artifact_path, followUpArtifact);

        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'invalid');
        assert.deepEqual(scope.files, []);
        assert.ok(scope.diagnostics.some((diagnostic) => /reviewer invocation.*compile cycle/iu.test(diagnostic)));
    });

    it('rejects a reused receipt rerecorded without strict reuse telemetry after the current compile', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflight = readJson(preflightPath);
        preflight.metrics = {
            domain_scope_fingerprints: {
                legacy: {
                    review_scope_sha256: '6'.repeat(64),
                    code_scope_sha256: '7'.repeat(64)
                }
            }
        };
        writeJson(preflightPath, preflight);
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
        writeJson(compileGatePath, compileGate);

        const artifacts = seedReviewArtifacts(repoRoot);
        const originalMaterialization = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(originalMaterialization.status, 'MATERIALIZED', originalMaterialization.output_lines.join('\n'));
        markReviewEvidenceAsStrictReuse(repoRoot, TASK_ID, REVIEW_TYPE);
        const timelinePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'task-events',
            `${TASK_ID}.jsonl`
        );
        const reusedRecordedEvent = fs.readFileSync(timelinePath, 'utf8')
            .split(/\r?\n/u)
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
            .at(-1);
        assert.equal(reusedRecordedEvent?.event_type, 'REVIEW_RECORDED');
        const compileTimestamp = String(compileGate.timestamp_utc);
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {}, compileTimestamp);
        const genericRecordedDetails = {
            ...(reusedRecordedEvent?.details as Record<string, unknown>)
        };
        for (const key of [
            'reused_existing_review',
            'reused_from_receipt_path',
            'reused_from_receipt_sha256',
            'review_context_reuse_sha256',
            'reused_from_review_context_sha256',
            'reused_from_review_context_reuse_sha256',
            'reused_from_review_tree_state_sha256',
            'reused_from_review_scope_sha256',
            'reused_from_code_scope_sha256'
        ]) {
            delete genericRecordedDetails[key];
        }
        appendEvent(repoRoot, TASK_ID, 'REVIEW_RECORDED', 'PASS', genericRecordedDetails);
        const originalQueue = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'BLOCKED', materialized.output_lines.join('\n'));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalQueue);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'invalid');
        assert.deepEqual(scope.files, []);
        assert.ok(materialized.violations.some((diagnostic) => /strict|reuse|reused receipt/iu.test(diagnostic)));
    });

    it('does not raw-reread compile evidence outside the resolver artifact snapshot', (context) => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);

        const compileGatePath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'reviews',
            `${TASK_ID}-compile-gate.json`
        );
        const fsModule = require('node:fs') as typeof fs;
        const originalReadFileSync = fsModule.readFileSync;
        let rawCompileReadCount = 0;
        context.mock.method(fsModule, 'readFileSync', ((targetPath: fs.PathLike, ...args: unknown[]) => {
            if (path.resolve(String(targetPath)) === path.resolve(compileGatePath)) {
                rawCompileReadCount += 1;
                writeJson(compileGatePath, {
                    task_id: TASK_ID,
                    status: 'FAILED',
                    timestamp_utc: '2026-07-17T13:45:00.000Z',
                    preflight_hash_sha256: '0'.repeat(64)
                });
            }
            return (originalReadFileSync as (...parameters: unknown[]) => unknown)(targetPath, ...args);
        }) as typeof fs.readFileSync);

        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.equal(rawCompileReadCount, 0);
    });

    it('rejects a historical review chain relabeled with the current materialization cycle', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));

        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflight = readJson(preflightPath);
        const profilePolicySnapshot = preflight.profile_policy_snapshot as Record<string, unknown>;
        const currentSnapshotHash = 'b'.repeat(64);
        profilePolicySnapshot.snapshot_hash = currentSnapshotHash;
        writeJson(preflightPath, preflight);
        const currentPreflightSha256 = fileSha256(preflightPath);
        const currentCompileTimestamp = '2026-07-17T13:30:00.000Z';
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.preflight_hash_sha256 = currentPreflightSha256;
        compileGate.timestamp_utc = currentCompileTimestamp;
        writeJson(compileGatePath, compileGate);
        appendEvent(repoRoot, TASK_ID, 'COMPILE_GATE_PASSED', 'PASS', {}, currentCompileTimestamp);

        const currentCycleId = sha256JsonPayload({
            schema_version: 1,
            preflight_sha256: currentPreflightSha256,
            compile_gate_timestamp: currentCompileTimestamp
        });
        const currentGroupFingerprint = sha256JsonPayload({
            schema_version: 1,
            parent_task_id: TASK_ID,
            snapshot_hash: currentSnapshotHash,
            cycle_id: currentCycleId,
            materialization_mode: 'grouped_by_parent'
        });
        const followUpArtifact = readJson(materialized.artifact_path);
        const materializationPolicy = followUpArtifact.materialization_policy as Record<string, unknown>;
        materializationPolicy.snapshot_hash = currentSnapshotHash;
        materializationPolicy.cycle_id = currentCycleId;
        materializationPolicy.group_fingerprint = currentGroupFingerprint;
        writeJson(materialized.artifact_path, followUpArtifact);

        const taskPath = path.join(repoRoot, 'TASK.md');
        const relabeledTaskText = fs.readFileSync(taskPath, 'utf8')
            .replace(/review_follow_up_group_fingerprint=[0-9a-f]{64}/u, `review_follow_up_group_fingerprint=${currentGroupFingerprint}`)
            .replace(/review_follow_up_snapshot_sha256=[0-9a-f]{64}/u, `review_follow_up_snapshot_sha256=${currentSnapshotHash}`)
            .replace(/review_follow_up_cycle=[0-9a-f]{64}/u, `review_follow_up_cycle=${currentCycleId}`);
        fs.writeFileSync(taskPath, relabeledTaskText, 'utf8');

        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'invalid');
        assert.deepEqual(scope.files, []);
        assert.ok(scope.diagnostics.some((diagnostic) => /preflight|compile cycle/u.test(diagnostic)));
    });

    it('keeps grouped scope when the bounded parent timeline retains the latest compile', () => {
        const repoRoot = makeRepo();
        fs.mkdirSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events'),
            { recursive: true }
        );
        appendEvent(repoRoot, TASK_ID, 'HISTORICAL_PADDING', 'PASS', {
            payload: 'x'.repeat(2 * 1024 * 1024)
        });
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));

        const window = readTaskTimelineEventWindow(
            path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'task-events'), TASK_ID
        );
        assert.equal(window.truncated, true);
        assert.equal(window.invalidJson, false);
        assert.ok(window.events.some((event) => event.event_type === 'COMPILE_GATE_PASSED'));

        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(scope.status, 'valid', scope.diagnostics.join('\n'));
        assert.deepEqual(scope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);

        appendEvent(repoRoot, TASK_ID, 'RECENT_PADDING', 'PASS', {
            payload: 'y'.repeat(2 * 1024 * 1024)
        });
        const missingCompileScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(missingCompileScope.status, 'invalid');
        assert.deepEqual(missingCompileScope.files, []);
    });
}
