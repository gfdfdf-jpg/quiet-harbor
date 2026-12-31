import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { materializeReviewFindingsFollowUpTasks } from '../../../../src/gates/review/review-findings-follow-up-tasks';
import {
    TASK_ID, REVIEW_TYPE, tempRoots, normalizeForArtifact, sha256JsonPayload, fileSha256, writeJson, readJson,
    seedTaskQueue, makeRepo, type SeededReviewArtifacts, seedReviewArtifacts
} from './review-follow-up-artifact-fixtures';
import { taskRows, rowFor } from './review-follow-up-grouped-fixtures';

export function registerValidationAndReceiptTests(): void {
    it('does not reuse matching fingerprints from unrelated task rows', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const first = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(first.status, 'MATERIALIZED');
        const fingerprint = rowFor(repoRoot, `${TASK_ID}-F1`)?.notes.match(/review_follow_up_fingerprint=([0-9a-f]{64})/u)?.[1];
        assert.ok(fingerprint);

        seedTaskQueue(repoRoot);
        const taskPath = path.join(repoRoot, 'TASK.md');
        const taskMd = fs.readFileSync(taskPath, 'utf8');
        fs.writeFileSync(taskPath, taskMd.replace(
            /\n$/u,
            `\n| T-UNRELATED | TODO | P1 | workflow/review-follow-up-tasks | Unrelated row | gpt-5.5 | 2026-07-13 | strict | review_follow_up_fingerprint=${fingerprint}. |\n`
        ), 'utf8');

        const rerun = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(rerun.status, 'MATERIALIZED', rerun.output_lines.join('\n'));
        assert.deepEqual(rerun.created_task_ids, [`${TASK_ID}-F1`]);
        assert.deepEqual(rerun.reused_task_ids, []);
        assert.ok(rowFor(repoRoot, 'T-UNRELATED'));
        assert.ok(rowFor(repoRoot, `${TASK_ID}-F1`));
    });

    it('allocates a new F task when the accepted finding changes without overwriting the previous follow-up', () => {
        const repoRoot = makeRepo();
        let artifacts = seedReviewArtifacts(repoRoot, {
            title: 'Persist original follow-up evidence'
        });
        const first = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });
        assert.equal(first.status, 'MATERIALIZED');
        const firstNotes = rowFor(repoRoot, `${TASK_ID}-F1`)?.notes || '';

        artifacts = seedReviewArtifacts(repoRoot, {
            title: 'Persist changed follow-up evidence',
            description: 'The accepted finding changed and needs a separate backlog task.'
        });
        const second = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(second.status, 'MATERIALIZED', second.output_lines.join('\n'));
        assert.deepEqual(second.created_task_ids, [`${TASK_ID}-F2`]);
        assert.ok(rowFor(repoRoot, `${TASK_ID}-F1`));
        assert.ok(rowFor(repoRoot, `${TASK_ID}-F2`));
        assert.equal(rowFor(repoRoot, `${TASK_ID}-F1`)?.notes, firstNotes);
        assert.notEqual(
            rowFor(repoRoot, `${TASK_ID}-F1`)?.notes.match(/review_follow_up_fingerprint=([0-9a-f]{64})/u)?.[1],
            rowFor(repoRoot, `${TASK_ID}-F2`)?.notes.match(/review_follow_up_fingerprint=([0-9a-f]{64})/u)?.[1]
        );
    });

    it('blocks stale hash bindings and does not mutate TASK.md', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot, {
            dispositionSourceValidationSha256: 'a'.repeat(64)
        });
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('sha256 mismatch')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifact = readJson(result.artifact_path);
        assert.equal(artifact.status, 'BLOCKED');
        assert.equal((artifact.violations as string[]).some((violation) => violation.includes('sha256 mismatch')), true);
    });

    it('blocks rejected validation status even when the accepted flag and hashes match', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot, {
            validationStatus: 'rejected'
        });
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('status must be accepted')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks malformed disposition item shape without throwing or mutating TASK.md', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        disposition.items = [null];
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('invalid shape')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks disposition items whose action conflicts with the hashed disposition result', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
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
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('does not match disposition_result action')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks disposition_result ids that are omitted from disposition items', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        disposition.items = [];
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(
            result.violations.some((violation) => (
                violation.includes("disposition_result.findings.medium id 'F-001' is missing a matching disposition item")
            ))
        );
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks accepted inventory findings omitted from both disposition result and items', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        const dispositionResult = disposition.disposition_result as Record<string, unknown>;
        const findings = dispositionResult.findings as Record<string, Record<string, unknown>>;
        findings.medium.ids = [];
        dispositionResult.counts_by_action = { fix_now: 0, create_follow_up: 0, ignore: 0 };
        dispositionResult.blocking_count = 0;
        dispositionResult.verdict = 'pass_no_findings';
        disposition.disposition_result_sha256 = sha256JsonPayload(dispositionResult);
        disposition.items = [];
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => (
            violation.includes("Accepted validation inventory finding 'F-001' at severity 'medium' is missing from disposition_result")
        )));
        assert.ok(result.violations.some((violation) => (
            violation.includes("Accepted validation inventory finding 'F-001' at severity 'medium' is missing a disposition item")
        )));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks hash-consistent disposition items that omit required provenance fields', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const disposition = readJson(artifacts.dispositionArtifactPath);
        const items = disposition.items as Array<Record<string, unknown>>;
        delete items[0].source_rule;
        delete items[0].policy_source;
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('source_rule')));
        assert.ok(result.violations.some((violation) => violation.includes('policy_source')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks explicit artifact paths outside the reviews root before mutating TASK.md', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath,
            artifactPath: path.join(repoRoot, 'TASK.md')
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('ArtifactPath must stay inside reviews root')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks default follow-up artifact paths derived outside the reviews root', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const externalDispositionPath = path.join(repoRoot, 'tmp-artifacts', `${TASK_ID}-${REVIEW_TYPE}-findings-disposition.json`);
        fs.mkdirSync(path.dirname(externalDispositionPath), { recursive: true });
        fs.copyFileSync(artifacts.dispositionArtifactPath, externalDispositionPath);
        const externalFollowUpPath = path.join(repoRoot, 'tmp-artifacts', `${TASK_ID}-${REVIEW_TYPE}-findings-follow-ups.json`);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: externalDispositionPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('ArtifactPath must stay inside reviews root')));
        assert.equal(fs.existsSync(externalFollowUpPath), false);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('rolls back TASK.md when the final materialization artifact cannot be written', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const artifactDirectoryPath = path.join(
            repoRoot,
            'garda-agent-orchestrator',
            'runtime',
            'reviews',
            `${TASK_ID}-${REVIEW_TYPE}-findings-follow-ups.json`
        );
        fs.mkdirSync(artifactDirectoryPath, { recursive: true });
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath,
            artifactPath: artifactDirectoryPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('artifact write failed')));
        assert.ok(result.violations.some((violation) => violation.includes('TASK.md changes were rolled back')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks malformed accepted validation inventory shape without throwing or mutating TASK.md', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, unknown>;
        findingsBySeverity.medium = { malformed: true };
        validation.validation_result_sha256 = sha256JsonPayload(validation.validation_result);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);

        const receipt = readJson(artifacts.receiptPath);
        receipt.review_findings_disposition = disposition.disposition_result;
        const receiptValidation = receipt.review_findings_validation as Record<string, unknown>;
        receiptValidation.artifact_sha256 = validationArtifactSha256;
        receiptValidation.validation_result_sha256 = validation.validation_result_sha256;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        writeJson(artifacts.receiptPath, receipt);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('findings_by_severity.medium must be an array')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks disposition items that are absent from the accepted validation inventory', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, unknown>;
        findingsBySeverity.medium = [];
        validation.validation_result_sha256 = sha256JsonPayload(validation.validation_result);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);

        const receipt = readJson(artifacts.receiptPath);
        receipt.review_findings_disposition = disposition.disposition_result;
        const receiptValidation = receipt.review_findings_validation as Record<string, unknown>;
        receiptValidation.artifact_sha256 = validationArtifactSha256;
        receiptValidation.validation_result_sha256 = validation.validation_result_sha256;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
        writeJson(artifacts.receiptPath, receipt);
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('is not present in the accepted validation inventory')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('blocks duplicate accepted validation finding inventory ids before materializing ambiguous follow-ups', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, unknown>;
        const mediumFindings = findingsBySeverity.medium as Array<Record<string, unknown>>;
        const lowFindings = findingsBySeverity.low as Array<Record<string, unknown>>;
        lowFindings.push({
            ...mediumFindings[0],
            severity: 'low',
            title: 'Ambiguous duplicate follow-up evidence',
            description: 'The same accepted finding id appears twice and must not be silently overwritten.'
        });
        inventory.finding_count = 2;
        validation.validation_result_sha256 = sha256JsonPayload(validation.validation_result);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        writeJson(artifacts.dispositionArtifactPath, disposition);
        const dispositionArtifactSha256 = fileSha256(artifacts.dispositionArtifactPath);

        const receipt = readJson(artifacts.receiptPath);
        const receiptValidation = receipt.review_findings_validation as Record<string, unknown>;
        receiptValidation.artifact_sha256 = validationArtifactSha256;
        receiptValidation.validation_result_sha256 = validation.validation_result_sha256;
        const receiptDisposition = receipt.review_findings_disposition_artifact as Record<string, unknown>;
        receiptDisposition.artifact_sha256 = dispositionArtifactSha256;
        const contract = receipt.review_output_contract as Record<string, unknown>;
        contract.validation_artifact_sha256 = validationArtifactSha256;
        contract.validation_result_sha256 = validation.validation_result_sha256;
        contract.disposition_artifact_sha256 = dispositionArtifactSha256;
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
            result.violations.some((violation) => violation.includes("duplicate finding inventory id 'F-001'")),
            result.violations.join('\n')
        );
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    it('uses the accepted validation inventory index for large follow-up sets without scanning ambiguity', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        const targetFindingId = 'F-240';
        const validation = readJson(artifacts.validationArtifactPath);
        const validationResult = validation.validation_result as Record<string, unknown>;
        const inventory = validationResult.normalized_inventory as Record<string, unknown>;
        const findingsBySeverity = inventory.findings_by_severity as Record<string, unknown>;
        const largeFindings = Array.from({ length: 250 }, (_, index) => {
            const id = `F-${String(index + 1).padStart(3, '0')}`;
            return {
                id,
                severity: id === targetFindingId ? 'medium' : 'low',
                title: `Large inventory finding ${index + 1}`,
                description: `Large inventory entry ${index + 1} should remain addressable by id.`,
                evidence_locations: [`src/gates/review/large-inventory-${index + 1}.ts:10`],
                coverage_obligation_ids: [`C-${String(index + 1).padStart(3, '0')}`]
            };
        });
        findingsBySeverity.medium = largeFindings.filter((finding) => finding.severity === 'medium');
        findingsBySeverity.low = largeFindings.filter((finding) => finding.severity === 'low');
        inventory.finding_count = 250;
        validationResult.evidence_diagnostics = {
            validation_note_evidence_locations: [],
            coverage_evidence_locations: [],
            finding_evidence_locations: ['src/gates/review/large-inventory-240.ts:10'],
            residual_risk_evidence_locations: [],
            total_evidence_locations: 250
        };
        validation.validation_result_sha256 = sha256JsonPayload(validation.validation_result);
        writeJson(artifacts.validationArtifactPath, validation);
        const validationArtifactSha256 = fileSha256(artifacts.validationArtifactPath);

        const disposition = readJson(artifacts.dispositionArtifactPath);
        const sourceValidation = disposition.source_validation as Record<string, unknown>;
        sourceValidation.artifact_sha256 = validationArtifactSha256;
        sourceValidation.validation_result_sha256 = validation.validation_result_sha256;
        disposition.disposition_result = {
            findings: {
                critical: { action: 'fix_now', ids: [] },
                high: { action: 'fix_now', ids: [] },
                medium: { action: 'create_follow_up', ids: [targetFindingId] },
                low: {
                    action: 'ignore',
                    ids: largeFindings
                        .filter((finding) => finding.severity === 'low')
                        .map((finding) => finding.id)
                }
            },
            residual_risks: { action: 'ignore', ids: [] },
            counts_by_action: {
                fix_now: 0,
                create_follow_up: 1,
                ignore: 249
            },
            blocking_count: 0,
            verdict: 'follow_up_required'
        };
        disposition.disposition_result_sha256 = sha256JsonPayload(disposition.disposition_result);
        const dispositionItems = disposition.items as Array<Record<string, unknown>>;
        const followUpItem = { ...dispositionItems[0], id: targetFindingId };
        disposition.items = [
            followUpItem,
            ...largeFindings
                .filter((finding) => finding.severity === 'low')
                .map((finding) => ({
                    id: finding.id,
                    kind: 'finding',
                    severity: 'low',
                    action: 'ignore',
                    source_rule: 'review_finding_policy.findings.low',
                    policy_source: 'preflight_profile_policy_snapshot',
                    blocking: false,
                    materialization_status: 'audited_ignored',
                    audit_status: 'retained_in_disposition_artifact'
                }))
        ];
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
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'MATERIALIZED', result.output_lines.join('\n'));
        assert.deepEqual(result.created_task_ids, [`${TASK_ID}-F1`]);
        const childRow = rowFor(repoRoot, `${TASK_ID}-F1`);
        assert.ok(childRow);
        assert.match(childRow.title, /Large inventory finding 240/u);
        assert.match(childRow.notes, /src\/gates\/review\/large-inventory-240\.ts:10/u);
        assert.doesNotMatch(childRow.title, /Large inventory finding 1\b/u);
    });

    it('blocks missing receipts before writing follow-up task rows', () => {
        const repoRoot = makeRepo();
        const artifacts = seedReviewArtifacts(repoRoot);
        fs.rmSync(artifacts.receiptPath, { force: true });
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: TASK_ID,
            reviewType: REVIEW_TYPE,
            dispositionArtifactPath: artifacts.dispositionArtifactPath
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('Review receipt')));
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
    });

    const staleHash = 'f'.repeat(64);
    const receiptBindingTamperCases: Array<{
        name: string;
        expectedViolation: string;
        mutate: (receipt: Record<string, unknown>, artifacts: SeededReviewArtifacts) => void;
    }> = [
        {
            name: 'validation artifact path',
            expectedViolation: 'Review receipt review_findings_validation.artifact_path mismatch',
            mutate: (receipt, artifacts) => {
                const validationReference = receipt.review_findings_validation as Record<string, unknown>;
                validationReference.artifact_path = normalizeForArtifact(path.join(
                    path.dirname(artifacts.validationArtifactPath),
                    'stale-validation.json'
                ));
            }
        },
        {
            name: 'validation artifact hash',
            expectedViolation: 'Review receipt review_findings_validation.artifact_sha256 mismatch',
            mutate: (receipt) => {
                const validationReference = receipt.review_findings_validation as Record<string, unknown>;
                validationReference.artifact_sha256 = staleHash;
            }
        },
        {
            name: 'validation result hash',
            expectedViolation: 'Review receipt review_findings_validation.validation_result_sha256 mismatch',
            mutate: (receipt) => {
                const validationReference = receipt.review_findings_validation as Record<string, unknown>;
                validationReference.validation_result_sha256 = staleHash;
            }
        },
        {
            name: 'disposition artifact path',
            expectedViolation: 'Review receipt review_findings_disposition_artifact.artifact_path mismatch',
            mutate: (receipt, artifacts) => {
                const dispositionReference = receipt.review_findings_disposition_artifact as Record<string, unknown>;
                dispositionReference.artifact_path = normalizeForArtifact(path.join(
                    path.dirname(artifacts.dispositionArtifactPath),
                    'stale-disposition.json'
                ));
            }
        },
        {
            name: 'disposition artifact hash',
            expectedViolation: 'Review receipt review_findings_disposition_artifact.artifact_sha256 mismatch',
            mutate: (receipt) => {
                const dispositionReference = receipt.review_findings_disposition_artifact as Record<string, unknown>;
                dispositionReference.artifact_sha256 = staleHash;
            }
        },
        {
            name: 'disposition result hash',
            expectedViolation: 'Review receipt review_findings_disposition_artifact.disposition_result_sha256 mismatch',
            mutate: (receipt) => {
                const dispositionReference = receipt.review_findings_disposition_artifact as Record<string, unknown>;
                dispositionReference.disposition_result_sha256 = staleHash;
            }
        },
        {
            name: 'embedded disposition payload',
            expectedViolation: 'Review receipt review_findings_disposition payload sha256 mismatch',
            mutate: (receipt) => {
                const embeddedDisposition = receipt.review_findings_disposition as Record<string, unknown>;
                embeddedDisposition.verdict = 'stale_verdict';
            }
        },
        {
            name: 'missing embedded disposition payload',
            expectedViolation: 'Review receipt is missing review_findings_disposition evidence',
            mutate: (receipt) => {
                delete receipt.review_findings_disposition;
            }
        },
        {
            name: 'contract validation artifact hash',
            expectedViolation: 'Review receipt review_output_contract.validation_artifact_sha256 mismatch',
            mutate: (receipt) => {
                const contract = receipt.review_output_contract as Record<string, unknown>;
                contract.validation_artifact_sha256 = staleHash;
            }
        },
        {
            name: 'contract validation result hash',
            expectedViolation: 'Review receipt review_output_contract.validation_result_sha256 mismatch',
            mutate: (receipt) => {
                const contract = receipt.review_output_contract as Record<string, unknown>;
                contract.validation_result_sha256 = staleHash;
            }
        },
        {
            name: 'contract disposition artifact hash',
            expectedViolation: 'Review receipt review_output_contract.disposition_artifact_sha256 mismatch',
            mutate: (receipt) => {
                const contract = receipt.review_output_contract as Record<string, unknown>;
                contract.disposition_artifact_sha256 = staleHash;
            }
        },
        {
            name: 'contract disposition result hash',
            expectedViolation: 'Review receipt review_output_contract.disposition_result_sha256 mismatch',
            mutate: (receipt) => {
                const contract = receipt.review_output_contract as Record<string, unknown>;
                contract.disposition_result_sha256 = staleHash;
            }
        }
    ];

    for (const tamperCase of receiptBindingTamperCases) {
        it(`blocks stale receipt binding for ${tamperCase.name} before writing follow-up task rows`, () => {
            const repoRoot = makeRepo();
            const artifacts = seedReviewArtifacts(repoRoot);
            const receipt = readJson(artifacts.receiptPath);
            tamperCase.mutate(receipt, artifacts);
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
                result.violations.some((violation) => violation.includes(tamperCase.expectedViolation)),
                result.violations.join('\n')
            );
            assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
            assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        });
    }

    it('blocks traversal in default artifact path inputs before writing outside the repo', () => {
        const repoRoot = makeRepo();
        const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'garda-review-followups-outside-'));
        tempRoots.push(outsideRoot);
        const reviewsRoot = path.join(repoRoot, 'garda-agent-orchestrator', 'runtime', 'reviews');
        const outsideBasePath = path.join(outsideRoot, 'pwn');
        const traversalTaskId = path.relative(reviewsRoot, outsideBasePath);
        const oldTraversalArtifactPath = path.resolve(
            reviewsRoot,
            `${traversalTaskId}-${REVIEW_TYPE}-findings-follow-ups.json`
        );
        const originalTaskMd = fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8');

        const result = materializeReviewFindingsFollowUpTasks({
            repoRoot,
            taskId: traversalTaskId,
            reviewType: REVIEW_TYPE
        });

        assert.equal(result.status, 'BLOCKED');
        assert.ok(result.violations.some((violation) => violation.includes('must match semantic pattern')));
        assert.equal(fs.existsSync(oldTraversalArtifactPath), false);
        assert.equal(fs.readFileSync(path.join(repoRoot, 'TASK.md'), 'utf8'), originalTaskMd);
        assert.equal(taskRows(repoRoot).some((row) => row.taskId === `${TASK_ID}-F1`), false);
        const artifactRelativePath = path.relative(path.resolve(repoRoot), path.resolve(result.artifact_path));
        assert.ok(artifactRelativePath && !artifactRelativePath.startsWith('..') && !path.isAbsolute(artifactRelativePath));
    });
}
