import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import { parseCanonicalActiveTaskQueue } from '../../../../src/core/task-md-table';
import {
    TASK_ID, REVIEW_TYPE, sha256JsonPayload, fileSha256, textSha256, writeJson, readJson, makeRepo,
    seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import { taskRows, rowFor, seedGroupedPreflightForTask } from './review-follow-up-grouped-fixtures';

function closurePolicySnapshot(
    skipLowFindings: boolean,
    forbidChildTasks: boolean,
    provenance: 'per_finding' | 'grouped_by_parent',
    sourceNotes: string
): Record<string, unknown> {
    return {
        schema_version: 1,
        eligible: true,
        configured: true,
        valid: true,
        provenance,
        source_notes_sha256: textSha256(sourceNotes),
        skip_low_findings: skipLowFindings,
        forbid_child_tasks: forbidChildTasks,
        diagnostics: [`Frozen from explicit ${provenance} task metadata.`]
    };
}

function seedPerFindingClosurePreflight(
    repoRoot: string,
    taskId: string,
    skipLowFindings: boolean,
    forbidChildTasks: boolean
): void {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    writeJson(path.join(reviewsRoot, `${taskId}-preflight.json`), {
        task_id: taskId,
        profile_policy_snapshot: {
            schema_version: 1,
            snapshot_hash: 'a'.repeat(64),
            review_follow_up_policy: {
                schema_version: 1,
                materialization_mode: 'per_finding'
            },
            review_follow_up_task_profile_assignment: {
                parent_profile: 'fast',
                profile: 'fast',
                source: 'safe_inherit_parent',
                configured_mode: 'inherit_parent',
                diagnostics: []
            },
            review_follow_up_task_closure_policy: closurePolicySnapshot(
                skipLowFindings,
                forbidChildTasks,
                'per_finding',
                rowFor(repoRoot, taskId)?.notes || ''
            )
        }
    });
}

function addGroupedClosurePolicy(
    repoRoot: string,
    taskId: string,
    skipLowFindings: boolean,
    forbidChildTasks: boolean
): void {
    const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
    const preflightPath = path.join(reviewsRoot, `${taskId}-preflight.json`);
    const preflight = readJson(preflightPath);
    const snapshot = preflight.profile_policy_snapshot as Record<string, unknown>;
    snapshot.review_follow_up_task_closure_policy = closurePolicySnapshot(
        skipLowFindings,
        forbidChildTasks,
        'grouped_by_parent',
        rowFor(repoRoot, taskId)?.notes || ''
    );
    writeJson(preflightPath, preflight);
    const compileGatePath = path.join(reviewsRoot, `${taskId}-compile-gate.json`);
    const compileGate = readJson(compileGatePath);
    compileGate.preflight_hash_sha256 = fileSha256(preflightPath);
    writeJson(compileGatePath, compileGate);
}

export function registerClosurePolicyTests(): void {
    it('ignores follow-up-only closure controls for an ordinary task', () => {
        const repoRoot = makeRepo(TASK_ID, 'fast');
        seedPerFindingClosurePreflight(repoRoot, TASK_ID, false, true);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId: TASK_ID });
        const taskPath = path.join(repoRoot, 'TASK.md');
        fs.writeFileSync(
            taskPath,
            fs.readFileSync(taskPath, 'utf8').replace('Parent notes.', 'Replacement notes.'),
            'utf8'
        );

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, [`${TASK_ID}-F1`]);
        assert.ok(rowFor(repoRoot, `${TASK_ID}-F1`));
    });

    it('blocks nested follow-up materialization for an existing F task', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.match(result.violations.join(' '), /nested follow-up materialization remains fail-closed/u);
        assert.equal(parseCanonicalActiveTaskQueue(
            fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8')
        ).rows.length, 1);
    });

    it('allows an explicitly eligible F task to materialize descendants when both controls are off', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, false, false);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, [`${taskId}-F1`]);
        assert.ok(rowFor(repoRoot, `${taskId}-F1`));

        const rerun = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(rerun.status, 'ALREADY_MATERIALIZED', rerun.output_lines.join('\n'));
        assert.deepEqual(rerun.reused_task_ids, [`${taskId}-F1`]);
    });

    it('accepts base-policy provenance when skip-low does not change the low action', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, true, false);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, Record<string, unknown>[]>;
        findingsBySeverity.low.push({
            id: 'F-002',
            severity: 'low',
            title: 'Audited low finding',
            description: 'The base policy already ignores this accepted low finding.',
            evidence_locations: ['src/gates/review/low.ts:10'],
            coverage_obligation_ids: ['C-002']
        });
        inventory.finding_count = 2;
        validation.validation_result_sha256 = sha256JsonPayload(validationResult);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        const dispositionResult = disposition.disposition_result as Record<string, unknown>;
        const resultFindings = dispositionResult.findings as Record<string, Record<string, unknown>>;
        resultFindings.low.ids = ['F-002'];
        dispositionResult.counts_by_action = { fix_now: 0, create_follow_up: 1, ignore: 1 };
        disposition.disposition_result_sha256 = sha256JsonPayload(dispositionResult);
        (disposition.items as Record<string, unknown>[]).push({
            id: 'F-002',
            kind: 'finding',
            severity: 'low',
            action: 'ignore',
            source_rule: 'review_finding_policy.findings.low',
            policy_source: 'preflight_profile_policy_snapshot',
            blocking: false,
            materialization_status: 'audited_ignored',
            audit_status: 'retained_in_disposition_artifact'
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
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        contract.disposition_result_sha256 = disposition.disposition_result_sha256;
        writeJson(artifacts.receiptPath, receipt);

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, [`${taskId}-F1`]);
    });

    it('blocks a hash-consistent low follow-up action that bypasses frozen skip-low policy', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, true, false);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId, followUpSeverity: 'low' });
        const disposition = readJson(artifacts.dispositionArtifactPath);
        const policy = disposition.policy as Record<string, unknown>;
        const effectivePolicy = policy.review_finding_policy as Record<string, unknown>;
        const effectiveFindings = effectivePolicy.findings as Record<string, unknown>;
        effectiveFindings.low = 'ignore';
        const item = (disposition.items as Record<string, unknown>[])[0];
        item.source_rule = 'review_follow_up_task_closure_policy.skip_low_findings';
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);

        const receipt = readJson(artifacts.receiptPath);
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        writeJson(artifacts.receiptPath, receipt);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.match(result.violations.join(' '), /must use action 'ignore' under frozen skip_low_findings/u);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(rowFor(repoRoot, `${taskId}-F1`), null);
    });

    it('blocks eligible F-task descendants when live parent notes no longer match frozen policy evidence', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, false, false);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const originalTaskMd = fs.readFileSync(taskPath, 'utf8');
        fs.writeFileSync(taskPath, originalTaskMd.replace('Parent notes.', 'Replacement notes.'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.match(result.violations.join(' '), /source_notes_sha256/u);
        assert.equal(rowFor(repoRoot, `${taskId}-F1`), null);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), originalTaskMd.replace('Parent notes.', 'Replacement notes.'));
    });

    it('accepts a later eligible F-task review cycle frozen after an earlier materialization suffix', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, false, false);
        const firstArtifacts = seedReviewArtifacts(repoRoot, { taskId });
        const first = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: firstArtifacts.dispositionArtifactPath
        });
        assert.equal(first.status, 'MATERIALIZED', first.output_lines.join('\n'));

        seedPerFindingClosurePreflight(repoRoot, taskId, false, false);
        const laterArtifacts = seedReviewArtifacts(repoRoot, {
            taskId,
            reviewType: 'test',
            title: 'Persist later-cycle follow-up evidence'
        });
        const later = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: 'test',
            dispositionArtifactPath: laterArtifacts.dispositionArtifactPath
        });

        assert.equal(later.status, 'MATERIALIZED', later.output_lines.join('\n'));
        assert.deepEqual(later.created_task_ids, [`${taskId}-F2`]);
        assert.ok(rowFor(repoRoot, `${taskId}-F2`));
    });

    it('forbid child tasks blocks per-finding descendants after validating bound source evidence', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedPerFindingClosurePreflight(repoRoot, taskId, false, true);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.match(result.violations.join(' '), /closure policy forbids child tasks/u);
        assert.equal(taskRows(repoRoot).length, 1);
        const artifact = readJson(result.artifact_path);
        const sourceReceipt = artifact.source_receipt as Record<string, unknown>;
        const materializationPolicy = artifact.materialization_policy as Record<string, unknown>;
        const policy = materializationPolicy.review_follow_up_task_closure_policy as Record<string, unknown>;
        assert.equal(sourceReceipt.receipt_sha256, artifacts.receiptSha256);
        assert.equal(policy.forbid_child_tasks, true);
        assert.equal((artifact.items as Record<string, unknown>[])[0].materialization_status, 'blocked');
    });

    it('forbid child tasks blocks grouped descendants without mutating TASK.md', () => {
        const taskId = 'T-REVIEW-FOLLOWUP-F1';
        const repoRoot = makeRepo(taskId, 'fast');
        seedGroupedPreflightForTask(repoRoot, taskId, {
            parent_profile: 'fast',
            profile: 'fast',
            source: 'safe_inherit_parent',
            configured_mode: 'inherit_parent',
            diagnostics: []
        });
        addGroupedClosurePolicy(repoRoot, taskId, false, true);
        const artifacts = seedReviewArtifacts(repoRoot, { taskId });

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.match(result.violations.join(' '), /closure policy forbids child tasks/u);
        assert.equal(taskRows(repoRoot).length, 1);
        const artifact = readJson(result.artifact_path);
        assert.equal((artifact.materialization_policy as Record<string, unknown>).mode, 'grouped_by_parent');
    });
}
