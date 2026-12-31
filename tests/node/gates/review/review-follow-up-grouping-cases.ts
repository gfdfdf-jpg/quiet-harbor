import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import {
    followUpArtifactMatchesCurrentTaskQueue, resolveAuthenticatedGroupedReviewFollowUpScope
} from '../../../../src/gates/next-step/next-step-review-artifact-readers';
import { buildBaselineOnlyPreImplementationRoute } from '../../../../src/gates/next-step/next-step-pre-implementation-routing';
import { resolveNextStep } from '../../../../src/gates/next-step/next-step';
import { readNextStepCommandExecution } from '../../../../src/gates/next-step/next-step-command-execution';
import {
    buildReviewFindingsDispositionArtifact, getReviewFindingsDispositionArtifactSnapshotPath
} from '../../../../src/gates/review/review-findings-disposition-artifact';
import {
    getReviewFindingsValidationArtifactSnapshotPath, type ReviewFindingsValidationArtifact
} from '../../../../src/gates/review/review-findings-validation-artifact';
import { resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence } from '../../../../src/gates/review/review-finding-disposition';
import {
    TASK_ID, REVIEW_TYPE, normalizeForArtifact, sha256JsonPayload, fileSha256, writeJson, readJson, makeRepo,
    seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import {
    taskRows, rowFor, seedGroupedPreflight, persistFollowUpReceiptEvent, publishNavigationFixture,
    seedGroupedPreflightForTask
} from './review-follow-up-grouped-fixtures';

export function registerGroupedMaterializationTests(): void {
    it('preserves accepted receipts when a validated completion retries finalization before publication', () => {
        const repoRoot = makeRepo();
        publishNavigationFixture(repoRoot, true);
        const child = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(child);
        assert.equal(child.status, '🟦 TODO');
        assert.equal(resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child).status, 'valid');
    });

    it('groups deferred items into one snapshot-bound pending child and reruns idempotently', () => {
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
        assert.deepEqual(materialized.created_task_ids, [`${TASK_ID}-F1`]);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        assert.equal(childRow.status, '🟦 TODO');
        assert.equal(childRow.profile, 'balanced');
        assert.match(childRow.notes, /review_follow_up_group_fingerprint=[0-9a-f]{64}/u);
        assert.match(childRow.notes, /review_follow_up_snapshot_sha256=a{64}/u);
        assert.match(childRow.notes, /review_follow_up_lane_binding=code:1:[0-9a-f]{64}:[0-9a-f]{64}\./u);
        assert.match(childRow.notes, /review_follow_up_task_profile=balanced/u);
        assert.match(childRow.notes, /review_follow_up_task_profile_source=one_level_lighter/u);
        assert.ok(childRow.notes.includes(
            `review_follow_up_lane_artifact=code:\`${normalizeForArtifact(path.relative(repoRoot, materialized.artifact_path))}\`.`
        ));

        const authenticatedScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(authenticatedScope.status, 'valid', authenticatedScope.diagnostics.join('\n'));
        assert.deepEqual(authenticatedScope.files, [
            'src/gates/review/example.ts',
            'tests/node/gates/review/example.test.ts'
        ]);
        const configRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'live', 'config');
        fs.mkdirSync(configRoot, { recursive: true });
        writeJson(path.join(configRoot, 'paths.json'), {
            protected_control_plane_roots: ['src/']
        });
        const baselineRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: childRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: childRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: [],
                zero_diff_guard: {
                    zero_diff_detected: true,
                    completion_requires_audited_no_op: true
                }
            },
            auditedNoOpPassed: false
        });
        assert.equal(baselineRoute?.nextGate, 'enter-task-mode');
        assert.match(baselineRoute?.reason || '', /protected orchestrator files/u);
        assert.ok(baselineRoute?.commands[0]?.command.includes('--orchestrator-work'));
        assert.ok(baselineRoute?.commands[0]?.command.includes('--planned-changed-file "src/gates/review/example.ts"'));
        assert.ok(baselineRoute?.commands[0]?.command.includes('--operator-confirmed yes'));
        // A pending group is not an authenticated publication, even with usable scope artifacts.
        assert.equal(resolveNextStep({ repoRoot, taskId: `${TASK_ID}-F1` }).next_gate, 'follow-up-scope-evidence');
        const publishedRepo = makeRepo();
        publishNavigationFixture(publishedRepo);
        const publishedConfig = path.join(publishedRepo, 'garda-agent-orchestrator', 'live', 'config');
        fs.mkdirSync(publishedConfig, { recursive: true });
        writeJson(path.join(publishedConfig, 'paths.json'), { protected_control_plane_roots: ['src/'] });
        // The published child must still take the protected entry route.
        // Under the self-guard of an installed project, entry refuses agent-declared orchestrator work outright.
        const guardedEntry = resolveNextStep({ repoRoot: publishedRepo, taskId: `${TASK_ID}-F1` });
        assert.equal(guardedEntry.next_gate, 'operator-maintenance', guardedEntry.reason);
        assert.match(guardedEntry.reason,
            /The authenticated review follow-up scope includes protected Garda control-plane files: src\/gates\/review\/example\.ts\./u);
        assert.doesNotMatch(guardedEntry.commands[0]?.command || '', /enter-task-mode/u);
        // A Garda source checkout lets the agent declare orchestrator work with the operator's confirmation.
        const sourceCheckoutMarker = path.join(publishedRepo, 'package.json');
        fs.writeFileSync(sourceCheckoutMarker, `${JSON.stringify({ name: 'garda-agent-orchestrator' })}\n`);
        const freshEntry = resolveNextStep({ repoRoot: publishedRepo, taskId: `${TASK_ID}-F1` });
        fs.rmSync(sourceCheckoutMarker);
        assert.equal(freshEntry.next_gate, 'enter-task-mode', freshEntry.reason);
        assert.match(freshEntry.reason,
            /The authenticated review follow-up scope includes protected orchestrator files: src\/gates\/review\/example\.ts\./u);
        assert.equal(freshEntry.commands.length, 1);
        const freshEntryCommand = freshEntry.commands[0].command;
        assert.match(freshEntryCommand, / --orchestrator-work /u);
        assert.ok(freshEntryCommand.includes('--planned-changed-file "src/gates/review/example.ts"'), freshEntryCommand);
        assert.ok(freshEntryCommand.includes('--planned-changed-file "tests/node/gates/review/example.test.ts"'), freshEntryCommand);
        assert.match(freshEntryCommand, /--operator-confirmed yes --operator-confirmed-at-utc "<ISO-8601 timestamp>"/u);
        assert.doesNotMatch(freshEntryCommand, /--upgrade-existing-task-mode|--workflow-config-work/u);
        // The operator's confirmation is never supplied by the navigator or run by a composite.
        assert.equal(readNextStepCommandExecution(freshEntry.commands[0])?.boundary, 'operator');
        const partialPlannedRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: childRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: childRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false,
                planned_changed_files: ['docs/ordinary.md']
            },
            preflight: {
                changed_files: [],
                zero_diff_guard: {
                    zero_diff_detected: true,
                    completion_requires_audited_no_op: true
                }
            },
            auditedNoOpPassed: false
        });
        assert.equal(partialPlannedRoute?.nextGate, 'enter-task-mode');
        assert.ok(partialPlannedRoute?.commands[0]?.command.includes('--planned-changed-file "docs/ordinary.md"'));
        assert.ok(partialPlannedRoute?.commands[0]?.command.includes('--planned-changed-file "src/gates/review/example.ts"'));
        const auditedNoOpRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: childRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: childRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: [],
                zero_diff_guard: {
                    zero_diff_detected: true,
                    completion_requires_audited_no_op: true
                }
            },
            auditedNoOpPassed: true
        });
        assert.equal(auditedNoOpRoute?.nextGate, 'enter-task-mode');
        assert.ok(auditedNoOpRoute?.commands[0]?.command.includes('--orchestrator-work'));
        const changedPreflightRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: childRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: childRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: ['src/gates/review/example.ts'],
                zero_diff_guard: {
                    zero_diff_detected: false,
                    completion_requires_audited_no_op: false
                }
            },
            auditedNoOpPassed: false
        });
        assert.equal(changedPreflightRoute?.nextGate, 'enter-task-mode');
        assert.ok(changedPreflightRoute?.commands[0]?.command.includes('--orchestrator-work'));

        const artifact = readJson(materialized.artifact_path);
        assert.equal((artifact.materialization_policy as Record<string, unknown>).mode, 'grouped_by_parent');
        assert.equal((artifact.materialization_policy as Record<string, unknown>).task_profile, 'balanced');
        assert.equal((artifact.materialization_policy as Record<string, unknown>).task_profile_source, 'one_level_lighter');
        assert.equal((artifact.summary as Record<string, unknown>).created_task_count, 1);

        const dispositionArtifact = readJson(artifacts.dispositionArtifactPath);
        const matchesCurrentQueue = () => followUpArtifactMatchesCurrentTaskQueue({
            artifact: readJson(materialized.artifact_path),
            dispositionArtifact,
            dispositionArtifactSha256: artifacts.dispositionArtifactSha256,
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            expectedFollowUpCount: 1,
            materializationMode: 'grouped_by_parent',
            followUpArtifactPath: materialized.artifact_path
        });
        assert.equal(matchesCurrentQueue(), true);

        const originalFollowUpArtifact = fs.readFileSync(materialized.artifact_path, 'utf8');
        const substitutedValidationPath = path.join(
            path.dirname(artifacts.validationArtifactPath),
            `${TASK_ID}-${REVIEW_TYPE}-substituted-findings-validation.json`
        );
        fs.copyFileSync(artifacts.validationArtifactPath, substitutedValidationPath);
        const substitutedFollowUpArtifact = readJson(materialized.artifact_path);
        (substitutedFollowUpArtifact.source_validation as Record<string, unknown>).artifact_path =
            normalizeForArtifact(substitutedValidationPath);
        writeJson(materialized.artifact_path, substitutedFollowUpArtifact);
        assert.equal(matchesCurrentQueue(), true);
        const substitutedScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(substitutedScope.status, 'invalid');
        assert.deepEqual(substitutedScope.files, []);
        fs.writeFileSync(materialized.artifact_path, originalFollowUpArtifact, 'utf8');

        const taskPath = path.join(repoRoot, 'TASK.md');
        const currentTaskText = fs.readFileSync(taskPath, 'utf8');
        const originalReceiptArtifact = fs.readFileSync(artifacts.receiptPath, 'utf8');
        const historicalSnapshotHash = 'b'.repeat(64);
        const historicalCycleId = 'c'.repeat(64);
        const historicalGroupFingerprint = sha256JsonPayload({
            schema_version: 1,
            parent_task_id: TASK_ID,
            snapshot_hash: historicalSnapshotHash,
            cycle_id: historicalCycleId,
            materialization_mode: 'grouped_by_parent'
        });
        const historicalFollowUpArtifact = JSON.parse(originalFollowUpArtifact) as Record<string, unknown>;
        const historicalMaterializationPolicy = historicalFollowUpArtifact.materialization_policy as Record<string, unknown>;
        historicalMaterializationPolicy.snapshot_hash = historicalSnapshotHash;
        historicalMaterializationPolicy.cycle_id = historicalCycleId;
        historicalMaterializationPolicy.group_fingerprint = historicalGroupFingerprint;
        writeJson(materialized.artifact_path, historicalFollowUpArtifact);
        const historicalTaskText = currentTaskText
            .replace(/review_follow_up_group_fingerprint=[0-9a-f]{64}/u, `review_follow_up_group_fingerprint=${historicalGroupFingerprint}`)
            .replace(/review_follow_up_snapshot_sha256=[0-9a-f]{64}/u, `review_follow_up_snapshot_sha256=${historicalSnapshotHash}`)
            .replace(/review_follow_up_cycle=[0-9a-f]{64}/u, `review_follow_up_cycle=${historicalCycleId}`);
        fs.writeFileSync(taskPath, historicalTaskText, 'utf8');
        const historicalChildRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(historicalChildRow);
        const historicalScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, historicalChildRow);
        assert.equal(historicalScope.status, 'invalid');
        assert.deepEqual(historicalScope.files, []);
        fs.writeFileSync(materialized.artifact_path, originalFollowUpArtifact, 'utf8');
        fs.writeFileSync(taskPath, currentTaskText, 'utf8');
        const staleValidationPath = path.join(
            path.dirname(artifacts.validationArtifactPath),
            `${TASK_ID}-${REVIEW_TYPE}-stale-findings-validation.json`
        );
        const staleValidation = readJson(artifacts.validationArtifactPath);
        const staleValidationResult = staleValidation.validation_result as Record<string, unknown>;
        const staleInventory = staleValidationResult.normalized_inventory as Record<string, unknown>;
        const staleFindings = staleInventory.findings_by_severity as Record<string, Record<string, unknown>[]>;
        staleFindings.medium[0].evidence_locations = ['docs/reduced-safe-scope.md:1'];
        staleValidation.validation_result_sha256 = sha256JsonPayload(staleValidationResult);
        writeJson(staleValidationPath, staleValidation);
        const staleValidationArtifactSha256 = fileSha256(staleValidationPath);
        const staleValidationSnapshotPath = getReviewFindingsValidationArtifactSnapshotPath(
            staleValidationPath,
            staleValidationArtifactSha256
        );
        fs.copyFileSync(staleValidationPath, staleValidationSnapshotPath);

        const staleDispositionPath = path.join(
            path.dirname(artifacts.dispositionArtifactPath),
            `${TASK_ID}-${REVIEW_TYPE}-stale-findings-disposition.json`
        );
        const staleDisposition = readJson(artifacts.dispositionArtifactPath);
        const staleDispositionSourceValidation = staleDisposition.source_validation as Record<string, unknown>;
        staleDispositionSourceValidation.artifact_path = normalizeForArtifact(staleValidationPath);
        staleDispositionSourceValidation.artifact_sha256 = staleValidationArtifactSha256;
        staleDispositionSourceValidation.validation_result_sha256 = staleValidation.validation_result_sha256;
        writeJson(staleDispositionPath, staleDisposition);
        const staleDispositionArtifactSha256 = fileSha256(staleDispositionPath);
        const staleDispositionSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(
            staleDispositionPath,
            staleDispositionArtifactSha256
        );
        fs.copyFileSync(staleDispositionPath, staleDispositionSnapshotPath);

        const substitutedReceipt = JSON.parse(originalReceiptArtifact) as Record<string, unknown>;
        const substitutedReceiptValidation = substitutedReceipt.review_findings_validation as Record<string, unknown>;
        substitutedReceiptValidation.artifact_path = normalizeForArtifact(staleValidationPath);
        substitutedReceiptValidation.artifact_sha256 = staleValidationArtifactSha256;
        substitutedReceiptValidation.snapshot_path = normalizeForArtifact(staleValidationSnapshotPath);
        substitutedReceiptValidation.snapshot_sha256 = staleValidationArtifactSha256;
        substitutedReceiptValidation.validation_result_sha256 = staleValidation.validation_result_sha256;
        const substitutedReceiptDisposition = substitutedReceipt.review_findings_disposition_artifact as Record<string, unknown>;
        substitutedReceiptDisposition.artifact_path = normalizeForArtifact(staleDispositionPath);
        substitutedReceiptDisposition.artifact_sha256 = staleDispositionArtifactSha256;
        substitutedReceiptDisposition.snapshot_path = normalizeForArtifact(staleDispositionSnapshotPath);
        substitutedReceiptDisposition.snapshot_sha256 = staleDispositionArtifactSha256;
        const substitutedReceiptContract = substitutedReceipt.review_output_contract as Record<string, unknown>;
        substitutedReceiptContract.validation_artifact_sha256 = staleValidationArtifactSha256;
        substitutedReceiptContract.validation_result_sha256 = staleValidation.validation_result_sha256;
        substitutedReceiptContract.disposition_artifact_sha256 = staleDispositionArtifactSha256;
        writeJson(artifacts.receiptPath, substitutedReceipt);
        const substitutedReceiptSha256 = fileSha256(artifacts.receiptPath);

        const staleFollowUp = JSON.parse(originalFollowUpArtifact) as Record<string, unknown>;
        const staleFollowUpSourceValidation = staleFollowUp.source_validation as Record<string, unknown>;
        staleFollowUpSourceValidation.artifact_path = normalizeForArtifact(staleValidationPath);
        staleFollowUpSourceValidation.artifact_sha256 = staleValidationArtifactSha256;
        staleFollowUpSourceValidation.validation_result_sha256 = staleValidation.validation_result_sha256;
        const staleFollowUpSourceDisposition = staleFollowUp.source_disposition as Record<string, unknown>;
        staleFollowUpSourceDisposition.artifact_path = normalizeForArtifact(staleDispositionPath);
        staleFollowUpSourceDisposition.artifact_sha256 = staleDispositionArtifactSha256;
        const staleFollowUpSourceReceipt = staleFollowUp.source_receipt as Record<string, unknown>;
        staleFollowUpSourceReceipt.receipt_sha256 = substitutedReceiptSha256;
        const staleDispositionItem = (staleDisposition.items as Record<string, unknown>[])[0];
        const staleFingerprint = sha256JsonPayload({
            schema_version: 1,
            parent_task_id: TASK_ID,
            review_type: REVIEW_TYPE,
            item_id: staleDispositionItem.id,
            item_kind: staleDispositionItem.kind,
            severity: staleDispositionItem.severity,
            action: staleDispositionItem.action,
            source_rule: staleDispositionItem.source_rule,
            validation_artifact_sha256: staleValidationArtifactSha256,
            validation_result_sha256: staleValidation.validation_result_sha256,
            disposition_artifact_sha256: staleDispositionArtifactSha256,
            disposition_result_sha256: staleDisposition.disposition_result_sha256
        });
        ((staleFollowUp.items as Record<string, unknown>[])[0]).fingerprint = staleFingerprint;
        writeJson(materialized.artifact_path, staleFollowUp);
        const staleItemFingerprintsSha256 = sha256JsonPayload([staleFingerprint]);
        const staleSourceBindingSha256 = sha256JsonPayload({
            schema_version: 1,
            review_type: REVIEW_TYPE,
            validation_artifact_sha256: staleValidationArtifactSha256,
            validation_result_sha256: staleValidation.validation_result_sha256,
            receipt_sha256: substitutedReceiptSha256,
            disposition_artifact_sha256: staleDispositionArtifactSha256,
            disposition_result_sha256: staleDisposition.disposition_result_sha256
        });
        const substitutedTaskText = currentTaskText.replace(
            /review_follow_up_lane_binding=code:1:[0-9a-f]{64}:[0-9a-f]{64}\./u,
            `review_follow_up_lane_binding=code:1:${staleItemFingerprintsSha256}:${staleSourceBindingSha256}.`
        );
        assert.notEqual(substitutedTaskText, currentTaskText);
        fs.writeFileSync(taskPath, substitutedTaskText, 'utf8');
        assert.equal(followUpArtifactMatchesCurrentTaskQueue({
            artifact: staleFollowUp,
            dispositionArtifact: staleDisposition,
            dispositionArtifactSha256: staleDispositionArtifactSha256,
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            expectedFollowUpCount: 1,
            materializationMode: 'grouped_by_parent',
            followUpArtifactPath: materialized.artifact_path
        }), true);
        const substitutedDispositionScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(substitutedDispositionScope.status, 'invalid');
        assert.deepEqual(substitutedDispositionScope.files, []);
        assert.ok(substitutedDispositionScope.diagnostics.some((diagnostic) => (
            /receipt|validation source binding|disposition/u.test(diagnostic)
        )));
        fs.writeFileSync(materialized.artifact_path, originalFollowUpArtifact, 'utf8');
        fs.writeFileSync(artifacts.receiptPath, originalReceiptArtifact, 'utf8');
        fs.writeFileSync(taskPath, currentTaskText, 'utf8');

        const missingLaneTaskText = currentTaskText
            .replace(/review_follow_up_lane_binding=code:[^|]+?\.\s*/u, '')
            .replace(/review_follow_up_lane_artifact=code:`[^`]+`\.\s*/u, '');
        assert.notEqual(missingLaneTaskText, currentTaskText);
        fs.writeFileSync(taskPath, missingLaneTaskText, 'utf8');
        const missingLaneRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(missingLaneRow);
        const missingLaneScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, missingLaneRow);
        assert.equal(missingLaneScope.status, 'invalid');
        assert.deepEqual(missingLaneScope.files, []);
        const missingLaneRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: missingLaneRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: missingLaneRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: [],
                zero_diff_guard: {
                    zero_diff_detected: true,
                    completion_requires_audited_no_op: true
                }
            },
            auditedNoOpPassed: false
        });
        assert.equal(missingLaneRoute?.nextGate, 'follow-up-scope-evidence');
        assert.deepEqual(missingLaneRoute?.commands, []);
        const missingLaneAuditedNoOpRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: missingLaneRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: missingLaneRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: [],
                zero_diff_guard: {
                    zero_diff_detected: true,
                    completion_requires_audited_no_op: true
                }
            },
            auditedNoOpPassed: true
        });
        assert.equal(missingLaneAuditedNoOpRoute?.nextGate, 'follow-up-scope-evidence');
        assert.deepEqual(missingLaneAuditedNoOpRoute?.commands, []);
        const missingLaneChangedPreflightRoute = buildBaselineOnlyPreImplementationRoute({
            repoRoot,
            cliPrefix: 'node bin/garda.js',
            taskEntry: missingLaneRow,
            taskMode: {
                task_id: `${TASK_ID}-F1`,
                task_summary: missingLaneRow.title,
                provider: 'Codex',
                requested_depth: 2,
                orchestrator_work: false
            },
            preflight: {
                changed_files: ['src/gates/review/example.ts'],
                zero_diff_guard: {
                    zero_diff_detected: false,
                    completion_requires_audited_no_op: false
                }
            },
            auditedNoOpPassed: false
        });
        assert.equal(missingLaneChangedPreflightRoute?.nextGate, 'follow-up-scope-evidence');
        assert.deepEqual(missingLaneChangedPreflightRoute?.commands, []);
        fs.writeFileSync(taskPath, currentTaskText, 'utf8');

        fs.writeFileSync(
            taskPath,
            currentTaskText.replace(
                /review_follow_up_group_fingerprint=[0-9a-f]{64}/u,
                `review_follow_up_group_fingerprint=${'0'.repeat(64)}`
            ),
            'utf8'
        );
        assert.equal(matchesCurrentQueue(), false);
        const tamperedScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow);
        assert.equal(tamperedScope.status, 'invalid');
        assert.deepEqual(tamperedScope.files, []);
        fs.writeFileSync(taskPath, currentTaskText, 'utf8');

        const rerun = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(rerun.status, 'ALREADY_MATERIALIZED', rerun.output_lines.join('\n'));
        assert.deepEqual(rerun.reused_task_ids, [`${TASK_ID}-F1`]);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);

        const testArtifacts = seedReviewArtifacts(repoRoot, {
            reviewType: 'test',
            title: 'Deferred test-lane finding',
            followUpSeverity: 'medium'
        });
        const secondLane = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: 'test',
            dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });
        assert.equal(secondLane.status, 'ALREADY_MATERIALIZED', secondLane.output_lines.join('\n')
            + '\n' + resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, childRow).diagnostics.join('\n'));
        assert.deepEqual(secondLane.reused_task_ids, [`${TASK_ID}-F1`]);
        const updatedChild = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(updatedChild);
        assert.equal(updatedChild.priority, 'P2');
        assert.match(updatedChild.notes, /review_follow_up_lane_binding=code:1:[0-9a-f]{64}:[0-9a-f]{64}\./u);
        assert.match(updatedChild.notes, /review_follow_up_lane_binding=test:1:[0-9a-f]{64}:[0-9a-f]{64}\./u);
        assert.equal((updatedChild.notes.match(/review_follow_up_lane_binding=/gu) || []).length, 2);
        assert.ok(updatedChild.notes.includes(
            `review_follow_up_lane_artifact=code:\`${normalizeForArtifact(path.relative(repoRoot, materialized.artifact_path))}\`.`
        ));
        assert.ok(updatedChild.notes.includes(
            `review_follow_up_lane_artifact=test:\`${normalizeForArtifact(path.relative(repoRoot, secondLane.artifact_path))}\`.`
        ));
        const updatedParent = rowFor(repoRoot, TASK_ID);
        assert.ok(updatedParent);
        assert.ok(updatedParent.notes.includes(
            `artifact \`${normalizeForArtifact(secondLane.artifact_path)}\`.`
        ));
        assert.equal((updatedChild.notes.match(/review_follow_up_lane_artifact=/gu) || []).length, 2);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
        const twoLaneTaskText = fs.readFileSync(taskPath, 'utf8');
        const narrowedLaneTaskText = twoLaneTaskText
            .replace(/review_follow_up_lane_binding=code:[^|]+?\.\s*/u, '')
            .replace(/review_follow_up_lane_artifact=code:`[^`]+`\.\s*/u, '');
        assert.notEqual(narrowedLaneTaskText, twoLaneTaskText);
        fs.writeFileSync(taskPath, narrowedLaneTaskText, 'utf8');
        const narrowedLaneRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(narrowedLaneRow);
        const narrowedLaneScope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, narrowedLaneRow);
        assert.equal(narrowedLaneScope.status, 'invalid');
        assert.deepEqual(narrowedLaneScope.files, []);
        fs.writeFileSync(taskPath, twoLaneTaskText, 'utf8');

        seedGroupedPreflight(repoRoot, '2026-07-17T13:30:00.000Z');
        const staleCycle = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(staleCycle.status, 'BLOCKED');
        assert.ok(
            staleCycle.violations.some((violation) => violation.includes('compile gate timestamp mismatch')),
            staleCycle.violations.join('\n')
        );
        const nextCycleArtifacts = seedReviewArtifacts(repoRoot);
        const nextCycle = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: nextCycleArtifacts.dispositionArtifactPath
        });
        assert.equal(nextCycle.status, 'BLOCKED', nextCycle.output_lines.join('\n'));
        assert.deepEqual(nextCycle.created_task_ids, []);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), twoLaneTaskText);
        assert.equal(taskRows(repoRoot).filter((row) => row.taskId.startsWith(`${TASK_ID}-F`)).length, 1);
    });

    it('materializes inherited, fixed, and safe fallback child profiles', () => {
        const scenarios = [
            {
                taskId: 'T-FOLLOWUP-INHERIT',
                parentProfile: 'strict',
                expectedProfile: 'strict',
                source: 'inherit_parent' as const,
                configuredMode: 'inherit_parent' as const
            },
            {
                taskId: 'T-FOLLOWUP-FIXED',
                parentProfile: 'strict',
                expectedProfile: 'fast',
                source: 'fixed_profile' as const,
                configuredMode: 'fixed_profile' as const
            },
            {
                taskId: 'T-FOLLOWUP-CUSTOM',
                parentProfile: 'custom-review',
                expectedProfile: 'custom-review',
                source: 'safe_inherit_parent' as const,
                configuredMode: 'one_level_lighter' as const
            }
        ];

        for (const scenario of scenarios) {
            const repoRoot = makeRepo(scenario.taskId, scenario.parentProfile);
            seedGroupedPreflightForTask(repoRoot, scenario.taskId, {
                parent_profile: scenario.parentProfile,
                profile: scenario.expectedProfile,
                source: scenario.source,
                configured_mode: scenario.configuredMode,
                diagnostics: [`Resolved ${scenario.source}.`]
            });
            const artifacts = seedReviewArtifacts(repoRoot, { taskId: scenario.taskId });

            const materialized = materializeReviewFindingsFollowUpTasks({
                repoRoot,
                taskId: scenario.taskId,
                reviewType: REVIEW_TYPE,
                dispositionArtifactPath: artifacts.dispositionArtifactPath
            });

            assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
            const childTaskId = `${scenario.taskId}-F1`;
            const childRow = rowFor(repoRoot, childTaskId);
            assert.ok(childRow);
            assert.equal(childRow.profile, scenario.expectedProfile);
            assert.match(childRow.notes, new RegExp(`review_follow_up_task_profile=${scenario.expectedProfile}`, 'u'));
            assert.match(childRow.notes, new RegExp(`review_follow_up_task_profile_source=${scenario.source}`, 'u'));
            const artifact = readJson(materialized.artifact_path);
            const materializationPolicy = artifact.materialization_policy as Record<string, unknown>;
            assert.equal(materializationPolicy.task_profile, scenario.expectedProfile);
            assert.equal(materializationPolicy.task_profile_source, scenario.source);
        }
    });

    it('recovers from a missing canonical lower profile with the frozen safe fallback', () => {
        const taskId = 'T-FOLLOWUP-SAFE-FALLBACK';
        const parentProfile = 'custom-review';
        const repoRoot = makeRepo(taskId, parentProfile);
        seedGroupedPreflightForTask(repoRoot, taskId, {
            parent_profile: parentProfile,
            profile: parentProfile,
            source: 'safe_inherit_parent',
            configured_mode: 'one_level_lighter',
            diagnostics: ['No canonical lower profile exists; safely inherited the parent profile.']
        });
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        const childRow = rowFor(repoRoot, `${taskId}-F1`);
        assert.ok(childRow);
        assert.equal(childRow.profile, parentProfile);
        assert.match(childRow.notes, /review_follow_up_task_profile_source=safe_inherit_parent/u);
    });

    it('keeps representative large grouped materialization bounded and deterministic', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        const itemCount = 200;
        const itemIds = Array.from({ length: itemCount }, (_, index) => `F-${String(index + 1).padStart(3, '0')}`);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, unknown>;
        findingsBySeverity.medium = itemIds.map((id, index) => ({
            id,
            severity: 'medium',
            title: `Grouped deferred finding ${index + 1}`,
            description: `Grouped deferred finding ${index + 1} must retain its source metadata.`,
            evidence_locations: [`src/gates/review/grouped-evidence-${index + 1}.ts:10`],
            coverage_obligation_ids: [`C-${String(index + 1).padStart(3, '0')}`]
        }));
        inventory.finding_count = itemCount;
        validationResult.evidence_diagnostics = {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: itemIds.map((_, index) => `src/gates/review/grouped-evidence-${index + 1}.ts:10`),
            residual_risk_evidence_locations: [],
            total_evidence_locations: itemCount
        };
        validation.validation_result_sha256 = sha256JsonPayload(validation.validation_result);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = buildReviewFindingsDispositionArtifact({
            taskId: TASK_ID, reviewType: REVIEW_TYPE,
            validationArtifact: validation as unknown as ReviewFindingsValidationArtifact,
            validationArtifactPath: artifacts.validationArtifactPath,
            validationArtifactSha256,
            policyResolution: resolveLockedReviewFindingPolicyFromReceiptDispositionEvidence(readJson(artifacts.receiptPath))
        });
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);

        const receipt = readJson(artifacts.receiptPath);
        receipt.review_findings_disposition = disposition.disposition_result;
        const receiptValidation = receipt.review_findings_validation as Record<string, unknown>;
        receiptValidation.artifact_sha256 = validationArtifactSha256;
        receiptValidation.validation_result_sha256 = validation.validation_result_sha256;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        receiptDisposition.disposition_result_sha256 = disposition.disposition_result_sha256;
        receiptDisposition.follow_up_pending_count = itemCount;
        const receiptContract = receipt.review_output_contract as Record<string, unknown>;
        receiptContract.validation_artifact_sha256 = validationArtifactSha256;
        receiptContract.validation_result_sha256 = validation.validation_result_sha256;
        receiptContract.disposition_artifact_sha256 = dispositionArtifactSha256;
        receiptContract.disposition_result_sha256 = disposition.disposition_result_sha256;
        const validationSnapshotPath = getReviewFindingsValidationArtifactSnapshotPath(
            artifacts.validationArtifactPath, validationArtifactSha256
        );
        fs.copyFileSync(artifacts.validationArtifactPath, validationSnapshotPath);
        receiptValidation.snapshot_path = normalizeForArtifact(validationSnapshotPath);
        receiptValidation.snapshot_sha256 = validationArtifactSha256;
        const dispositionSnapshotPath = getReviewFindingsDispositionArtifactSnapshotPath(
            artifacts.dispositionArtifactPath, dispositionArtifactSha256
        );
        fs.copyFileSync(artifacts.dispositionArtifactPath, dispositionSnapshotPath);
        receiptDisposition.snapshot_path = normalizeForArtifact(dispositionSnapshotPath);
        receiptDisposition.snapshot_sha256 = dispositionArtifactSha256;
        persistFollowUpReceiptEvent(repoRoot, artifacts, receipt);

        const startedAt = process.hrtime.bigint();
        const materialized = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;

        assert.equal(materialized.status, 'MATERIALIZED', materialized.output_lines.join('\n'));
        assert.ok(elapsedMs < 10_000, `grouped materialization took ${elapsedMs.toFixed(1)}ms`);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        assert.ok(childRow.notes.length < 1000, childRow.notes);
        assert.match(childRow.notes, /review_follow_up_lane_binding=code:200:[0-9a-f]{64}:[0-9a-f]{64}\./u);
        assert.match(childRow.notes, /review_follow_up_lane_artifact=code:`[^`]+`\./u);
        assert.doesNotMatch(childRow.notes, /Grouped deferred finding 200/u);
        assert.doesNotMatch(childRow.notes, /grouped-evidence-200/u);

        const followUpArtifact = readJson(materialized.artifact_path);
        const materializedItems = followUpArtifact.items as Array<Record<string, unknown>>;
        assert.equal(materializedItems.length, itemCount);
        assert.equal(materializedItems[199].source_item_id, 'F-200');
        assert.deepEqual(materializedItems[199].evidence_locations, ['src/gates/review/grouped-evidence-200.ts:10']);
        assert.equal((followUpArtifact.source_validation as Record<string, unknown>).artifact_sha256, validationArtifactSha256);
        assert.equal((followUpArtifact.source_disposition as Record<string, unknown>).artifact_sha256, dispositionArtifactSha256);
        assert.equal((followUpArtifact.source_receipt as Record<string, unknown>).receipt_sha256, fileSha256(artifacts.receiptPath));

        const stableMaterializationItems = (items: unknown): string => JSON.stringify(
            (Array.isArray(items) ? items : []).map((item) => Object.fromEntries(
                Object.entries(item as Record<string, unknown>)
                    .filter(([key]) => key !== 'materialization_status')
            ))
        );
        const firstMaterializationItems = stableMaterializationItems(followUpArtifact.items);
        const rerunStartedAt = process.hrtime.bigint();
        const rerun = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        const rerunElapsedMs = Number(process.hrtime.bigint() - rerunStartedAt) / 1_000_000;
        assert.equal(rerun.status, 'ALREADY_MATERIALIZED', rerun.output_lines.join('\n'));
        assert.ok(rerunElapsedMs < 10_000, `grouped materialization rerun took ${rerunElapsedMs.toFixed(1)}ms`);
        assert.equal(stableMaterializationItems(readJson(materialized.artifact_path).items), firstMaterializationItems);
    });

    for (const runtime of [false, true]) it('docs-only follow-up checks actual execution triggers: ' + runtime, () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const root = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflight = path.join(root, TASK_ID + '-preflight.json');
        const compile = path.join(root, TASK_ID + '-compile-gate.json');
        writeJson(preflight, { ...readJson(preflight), scope_category: 'docs-only',
            changed_files: ['docs/guide.md'], triggers: { runtime_code_changed: runtime } });
        writeJson(compile, { ...readJson(compile), preflight_hash_sha256: fileSha256(preflight) });
        const artifacts = seedReviewArtifacts(repoRoot, {
            includeGroupedAttestation: true, includeFullSuiteValidation: false,
            evidenceLocations: ['docs/guide.md#L10']
        });
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        if (runtime) {
            assert.equal(result.status, 'BLOCKED');
            assert.match(result.violations.join(' '), /task-test/u);
            assert.ok(!rowFor(repoRoot, TASK_ID + '-F1'));
            return;
        }
        assert.equal(result.status, 'MATERIALIZED', result.violations.join(' '));
        const child = rowFor(repoRoot, TASK_ID + '-F1');
        assert.ok(child);
        const scope = resolveAuthenticatedGroupedReviewFollowUpScope(repoRoot, child);
        assert.equal(scope.status, 'valid', scope.diagnostics.join(' '));
        assert.deepEqual(scope.files, ['docs/guide.md']);
    });

    it('uses the canonical compile timeline timestamp when the artifact timestamp differs', () => {
        const repoRoot = makeRepo();
        const timelineTimestamp = '2026-07-17T12:30:00.000Z';
        seedGroupedPreflight(repoRoot, timelineTimestamp, '2026-07-17T12:30:00.999Z');
        const artifacts = seedReviewArtifacts(repoRoot);

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.violations.join('\n'));
        const artifact = readJson(result.artifact_path);
        assert.equal(
            (artifact.materialization_policy as Record<string, unknown>).compile_gate_timestamp,
            timelineTimestamp
        );
    });

    it('blocks explicit grouped mode when its current compile-cycle binding is missing', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const artifacts = seedReviewArtifacts(repoRoot);
        fs.rmSync(
            path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews', `${TASK_ID}-compile-gate.json`),
            { force: true }
        );

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => violation.includes('current materialization cycle is incomplete')),
            result.violations.join('\n')
        );
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifact = readJson(result.artifact_path);
        assert.equal((artifact.materialization_policy as Record<string, unknown>).mode, 'grouped_by_parent');
    });

    it('blocks grouped materialization until every current required review lane is complete', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflight = readJson(preflightPath);
        preflight.required_reviews = { code: true, test: true };
        writeJson(preflightPath, preflight);
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
        writeJson(compileGatePath, compileGate);
        const artifacts = seedReviewArtifacts(repoRoot);

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => violation.includes("required review lane 'test' is not complete")),
            result.violations.join('\n')
        );
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks direct grouped materialization when ready review artifacts lack independent attestation', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflight = readJson(preflightPath);
        preflight.required_reviews = { code: true };
        writeJson(preflightPath, preflight);
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
        writeJson(compileGatePath, compileGate);
        const artifacts = seedReviewArtifacts(repoRoot, { includeGroupedAttestation: false });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => (
                violation.includes("required review lane 'code'")
                && violation.includes('independently attested evidence')
            )),
            result.violations.join('\n')
        );
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks grouped materialization for a lane outside current required_reviews', () => {
        const repoRoot = makeRepo();
        seedGroupedPreflight(repoRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const preflightPath = path.join(reviewsRoot, `${TASK_ID}-preflight.json`);
        const preflight = readJson(preflightPath);
        preflight.required_reviews = { code: true };
        writeJson(preflightPath, preflight);
        const compileGatePath = path.join(reviewsRoot, `${TASK_ID}-compile-gate.json`);
        const compileGate = readJson(compileGatePath);
        compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
        writeJson(compileGatePath, compileGate);
        seedReviewArtifacts(repoRoot);
        const testArtifacts = seedReviewArtifacts(repoRoot, { reviewType: 'test' });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: 'test',
            dispositionArtifactPath: testArtifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => violation.includes("lane 'test' is not configured in current required_reviews")),
            result.violations.join('\n')
        );
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });
}
