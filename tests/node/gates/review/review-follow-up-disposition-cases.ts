import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import {
    TASK_ID, REVIEW_TYPE, tempRoots, normalizeForArtifact, sha256JsonPayload, fileSha256, writeJson, readJson,
    makeRepo, emptyFindingsBySeverity, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import { taskRows, rowFor } from './review-follow-up-grouped-fixtures';

export function registerDispositionTests(): void {
    it('preserves fix_now disposition items as blocked without creating follow-up tasks', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        const policy = disposition.policy as Record<string, unknown>;
        const reviewFindingPolicy = (policy.review_finding_policy as Record<string, unknown>);
        const policyFindings = reviewFindingPolicy.findings as Record<string, unknown>;
        policyFindings.medium = 'fix_now';
        disposition.disposition_result = {
            findings: {
                critical: { action: 'fix_now', ids: [] },
                high: { action: 'fix_now', ids: [] },
                medium: { action: 'fix_now', ids: ['F-001'] },
                low: { action: 'ignore', ids: [] }
            },
            residual_risks: { action: 'ignore', ids: [] },
            counts_by_action: {
                fix_now: 1,
                create_follow_up: 0,
                ignore: 0
            },
            blocking_count: 1,
            verdict: 'fix_required'
        };
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        const dispositionItems = disposition.items as Array<Record<string, unknown>>;
        dispositionItems[0].action = 'fix_now';
        dispositionItems[0].blocking = true;
        dispositionItems[0].materialization_status = 'requires_fix_now';
        disposition.summary = {
            item_count: 1,
            fix_now_count: 1,
            follow_up_pending_count: 0,
            ignored_count: 0,
            blocking_count: 1,
            non_blocking_count: 0
        };
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);
        const receipt = readJson(artifacts.receiptPath);
        receipt.review_findings_disposition = disposition.disposition_result;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        receiptDisposition.disposition_result_sha256 = disposition.disposition_result_sha256;
        receiptDisposition.follow_up_pending_count = 0;
        receiptDisposition.blocking_count = 1;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        contract.disposition_result_sha256 = disposition.disposition_result_sha256;
        writeJson(artifacts.receiptPath, receipt);

        const canonicalPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const canonicalBytes = Buffer.from('preserved canonical provenance');
        fs.writeFileSync(canonicalPath, canonicalBytes);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, []);
        assert.deepEqual(result.reused_task_ids, []);
        assert.deepEqual(result.violations, []);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifact = readJson(result.artifact_path);
        const artifactItems = artifact.items as Array<Record<string, unknown>>;
        const summary = artifact.summary as Record<string, unknown>;
        assert.equal(artifact.status, 'BLOCKED');
        assert.equal(artifactItems[0].materialization_status, 'requires_fix_now');
        assert.equal(artifactItems[0].task_id, null);
        assert.equal(summary.follow_up_obligation_count, 0);
        assert.equal(summary.blocked_task_count, 1);
        assert.equal(summary.not_required_count, 0);
        assert.notEqual(result.artifact_path, normalizeForArtifact(canonicalPath));
        assert.deepEqual(fs.readFileSync(canonicalPath), canonicalBytes);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        fs.unlinkSync(canonicalPath);
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-fix-now-outside-'));
        tempRoots.push(outsideRoot);
        const outsidePath = path.join(outsideRoot, 'preserved.txt');
        fs.writeFileSync(outsidePath, canonicalBytes);
        fs.linkSync(outsidePath, canonicalPath);
        const linkedResult = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(linkedResult.status, 'BLOCKED', linkedResult.output_lines.join('\n'));
        assert.notEqual(linkedResult.artifact_path, normalizeForArtifact(canonicalPath));
        assert.deepEqual(fs.readFileSync(outsidePath), canonicalBytes);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
    });

    it('rolls back deferred child creation when canonical publication targets a hard link', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const canonicalPath = artifacts.dispositionArtifactPath.replace(/-findings-disposition\.json$/u, '-findings-follow-ups.json');
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-publish-outside-'));
        tempRoots.push(outsideRoot);
        const outsidePath = path.join(outsideRoot, 'preserved.txt');
        fs.writeFileSync(outsidePath, 'preserved outside data');
        fs.linkSync(outsidePath, canonicalPath);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const queue = fs.readFileSync(taskPath, 'utf8');
        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot, taskId: TASK_ID, reviewType: REVIEW_TYPE, dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.equal(fs.readFileSync(outsidePath, 'utf8'), 'preserved outside data');
        assert.equal(fs.readFileSync(taskPath, 'utf8'), queue);
        assert.deepEqual(result.created_task_ids, []);
        assert.notEqual(result.artifact_path, normalizeForArtifact(canonicalPath));
        assert.equal(readJson(result.artifact_path).status, 'BLOCKED');
    });

    it('blocks mixed fix_now and follow-up dispositions before mutating TASK.md', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot, { includeFixNowFinding: true });
        const taskPath = path.join(repoRoot, 'TASK.md');
        const taskBefore = fs.readFileSync(taskPath, 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, []);
        assert.deepEqual(result.reused_task_ids, []);
        assert.equal(fs.readFileSync(taskPath, 'utf8'), taskBefore);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifact = readJson(result.artifact_path);
        const artifactItems = artifact.items as Array<Record<string, unknown>>;
        const followUpItem = artifactItems.find((item) => item.source_item_id === 'F-001');
        const fixNowItem = artifactItems.find((item) => item.source_item_id === 'F-002');
        assert.equal(followUpItem?.materialization_status, 'blocked');
        assert.equal(followUpItem?.task_id, null);
        assert.equal(fixNowItem?.materialization_status, 'requires_fix_now');
        assert.equal(fixNowItem?.task_id, null);
    });

    it('records ignore-only disposition items as not required without creating follow-up tasks', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        const policy = disposition.policy as Record<string, unknown>;
        const reviewFindingPolicy = policy.review_finding_policy as Record<string, unknown>;
        const policyFindings = reviewFindingPolicy.findings as Record<string, unknown>;
        policyFindings.medium = 'ignore';
        disposition.disposition_result = {
            findings: {
                critical: { action: 'fix_now', ids: [] },
                high: { action: 'fix_now', ids: [] },
                medium: { action: 'ignore', ids: ['F-001'] },
                low: { action: 'ignore', ids: [] }
            },
            residual_risks: { action: 'ignore', ids: [] },
            counts_by_action: {
                fix_now: 0,
                create_follow_up: 0,
                ignore: 1
            },
            blocking_count: 0,
            verdict: 'no_action_required'
        };
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        const dispositionItems = disposition.items as Array<Record<string, unknown>>;
        dispositionItems[0].action = 'ignore';
        dispositionItems[0].blocking = false;
        dispositionItems[0].materialization_status = 'audited_ignored';
        disposition.summary = {
            item_count: 1,
            fix_now_count: 0,
            follow_up_pending_count: 0,
            ignored_count: 1,
            blocking_count: 0,
            non_blocking_count: 1
        };
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);
        const receipt = readJson(artifacts.receiptPath);
        receipt.review_findings_disposition = disposition.disposition_result;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        receiptDisposition.disposition_result_sha256 = disposition.disposition_result_sha256;
        receiptDisposition.follow_up_pending_count = 0;
        receiptDisposition.blocking_count = 0;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        contract.disposition_result_sha256 = disposition.disposition_result_sha256;
        writeJson(artifacts.receiptPath, receipt);

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'NOT_REQUIRED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, []);
        assert.deepEqual(result.reused_task_ids, []);
        assert.deepEqual(result.violations, []);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifact = readJson(result.artifact_path);
        const artifactItems = artifact.items as Array<Record<string, unknown>>;
        const summary = artifact.summary as Record<string, unknown>;
        assert.equal(artifact.status, 'NOT_REQUIRED');
        assert.equal(artifactItems[0].materialization_status, 'not_required');
        assert.equal(artifactItems[0].task_id, null);
        assert.equal(summary.follow_up_obligation_count, 0);
        assert.equal(summary.blocked_task_count, 0);
        assert.equal(summary.not_required_count, 1);
    });

    it('creates a follow-up task for residual risk disposition items', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        validationResult.normalized_inventory = {
            finding_count: 0,
            residual_risk_count: 1,
            findings_by_severity: emptyFindingsBySeverity(),
            residual_risks: [{
                id: 'R-001',
                description: 'Residual deployment risk needs owner confirmation before closeout.',
                evidence_locations: ['src/gates/review/residual-risk.ts:12']
            }]
        };
        validationResult.evidence_diagnostics = {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: [],
            residual_risk_evidence_locations: ['src/gates/review/residual-risk.ts:12'],
            total_evidence_locations: 1
        };
        validation.validation_result_sha256 = sha256JsonPayload(validationResult);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        const policy = disposition.policy as Record<string, unknown>;
        const reviewFindingPolicy = policy.review_finding_policy as Record<string, unknown>;
        reviewFindingPolicy.residual_risk = 'create_follow_up';
        disposition.disposition_result = {
            findings: {
                critical: { action: 'fix_now', ids: [] },
                high: { action: 'fix_now', ids: [] },
                medium: { action: 'create_follow_up', ids: [] },
                low: { action: 'ignore', ids: [] }
            },
            residual_risks: { action: 'create_follow_up', ids: ['R-001'] },
            counts_by_action: {
                fix_now: 0,
                create_follow_up: 1,
                ignore: 0
            },
            blocking_count: 0,
            verdict: 'follow_up_required'
        };
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        disposition.items = [{
            id: 'R-001',
            kind: 'residual_risk',
            severity: 'residual_risk',
            action: 'create_follow_up',
            source_rule: 'review_finding_policy.residual_risk',
            policy_source: 'preflight_profile_policy_snapshot',
            blocking: false,
            materialization_status: 'pending_follow_up_materialization',
            audit_status: 'retained_in_disposition_artifact'
        }];
        disposition.summary = {
            item_count: 1,
            fix_now_count: 0,
            follow_up_pending_count: 1,
            ignored_count: 0,
            blocking_count: 0,
            non_blocking_count: 1
        };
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
        receiptDisposition.follow_up_pending_count = 1;
        receiptDisposition.blocking_count = 0;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        contract.disposition_result_sha256 = disposition.disposition_result_sha256;
        writeJson(artifacts.receiptPath, receipt);

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, [`${TASK_ID}-F1`]);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        assert.match(childRow.title, /\[code\] Follow up residual risk R-001/u);
        assert.match(childRow.notes, /src\/gates\/review\/residual-risk\.ts:12/u);
        const artifact = readJson(result.artifact_path);
        const artifactItems = artifact.items as Array<Record<string, unknown>>;
        assert.equal(artifact.status, 'MATERIALIZED');
        assert.equal(artifactItems[0].source_item_kind, 'residual_risk');
        assert.equal(artifactItems[0].severity, 'residual_risk');
        assert.equal(artifactItems[0].materialization_status, 'created');
        assert.equal(artifactItems[0].task_id, `${TASK_ID}-F1`);
    });

    it('blocks duplicate accepted validation residual risk inventory ids before materializing ambiguous follow-ups', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        validationResult.normalized_inventory = {
            finding_count: 0,
            residual_risk_count: 2,
            findings_by_severity: emptyFindingsBySeverity(),
            residual_risks: [
                {
                    id: 'R-001',
                    description: 'Residual deployment risk needs owner confirmation before closeout.',
                    evidence_locations: ['src/gates/review/residual-risk.ts:12']
                },
                {
                    id: 'R-001',
                    description: 'Ambiguous duplicate residual deployment risk must fail closed.',
                    evidence_locations: ['src/gates/review/residual-risk-duplicate.ts:18']
                }
            ]
        };
        validationResult.evidence_diagnostics = {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: [],
            residual_risk_evidence_locations: [
                'src/gates/review/residual-risk.ts:12',
                'src/gates/review/residual-risk-duplicate.ts:18'
            ],
            total_evidence_locations: 2
        };
        validation.validation_result_sha256 = sha256JsonPayload(validationResult);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        const policy = disposition.policy as Record<string, unknown>;
        const reviewFindingPolicy = policy.review_finding_policy as Record<string, unknown>;
        reviewFindingPolicy.residual_risk = 'create_follow_up';
        disposition.disposition_result = {
            findings: {
                critical: { action: 'fix_now', ids: [] },
                high: { action: 'fix_now', ids: [] },
                medium: { action: 'create_follow_up', ids: [] },
                low: { action: 'ignore', ids: [] }
            },
            residual_risks: { action: 'create_follow_up', ids: ['R-001'] },
            counts_by_action: {
                fix_now: 0,
                create_follow_up: 1,
                ignore: 0
            },
            blocking_count: 0,
            verdict: 'follow_up_required'
        };
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        disposition.items = [{
            id: 'R-001',
            kind: 'residual_risk',
            severity: 'residual_risk',
            action: 'create_follow_up',
            source_rule: 'review_finding_policy.residual_risk',
            policy_source: 'preflight_profile_policy_snapshot',
            blocking: false,
            materialization_status: 'pending_follow_up_materialization',
            audit_status: 'retained_in_disposition_artifact'
        }];
        disposition.summary = {
            item_count: 1,
            fix_now_count: 0,
            follow_up_pending_count: 1,
            ignored_count: 0,
            blocking_count: 0,
            non_blocking_count: 1
        };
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
        receiptDisposition.follow_up_pending_count = 1;
        receiptDisposition.blocking_count = 0;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        contract.disposition_result_sha256 = disposition.disposition_result_sha256;
        writeJson(artifacts.receiptPath, receipt);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => violation.includes("duplicate residual risk inventory id 'R-001'")),
            result.violations.join('\n')
        );
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });
}
