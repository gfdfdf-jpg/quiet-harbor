import * as fs from 'node:fs';

import { invocationFileExists, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { countNextStepWork } from '../../core/next-step-measurement';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { fileSha256 } from '../../gate-runtime/hash';
import { readReviewValidationBytes } from '../review-context/review-validation-invocation';
import {
    getReviewCoverageContractViolations,
    type ReviewCoverageContract
} from '../review/review-coverage-contract';
import {
    REVIEW_FINDINGS_DISPOSITION_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_DISPOSITION_ARTIFACT_TYPE,
    type ReviewFindingsDispositionArtifactItem
} from '../review/review-findings-disposition-artifact';
import {
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION,
    REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE,
    type ReviewFindingsValidationArtifact
} from '../review/review-findings-validation-artifact';
import { normalizePath } from '../shared/helpers';
import { acceptedInventory } from './review-remediation-baseline-inventory';
import {
    normalizeHash,
    SEVERITIES,
    type ReviewRemediationBaselineArtifact,
    type ReviewRemediationFixNowItem,
    type ReviewRemediationSnapshotBinding
} from './review-remediation-baseline-model';

export function getOriginCoverageContractViolations(
    value: unknown,
    reviewType: string,
    expectedSha256: unknown
): string[] {
    if (!isPlainRecord(value) || !Array.isArray(value.obligations)
        || !value.obligations.every((entry) => isPlainRecord(entry) && typeof entry.target === 'string')) {
        return ['origin_coverage_contract has invalid shape.'];
    }
    const obligations = value.obligations as ReviewCoverageContract['obligations'];
    const validationObligations = obligations.filter((entry) => entry.kind === 'validation');
    if (validationObligations.some((entry) => !isPlainRecord(entry.validation_binding)
        || typeof entry.validation_binding.id !== 'string'
        || !isPlainRecord(entry.validation_binding.source_identity))) {
        return ['origin_coverage_contract has invalid validation binding.'];
    }
    const violations = getReviewCoverageContractViolations(value, {
        reviewType,
        changedFiles: obligations.filter((entry) => entry.kind === 'file').map((entry) => entry.target),
        categoryIds: obligations.filter((entry) => entry.kind === 'category').map((entry) => entry.target),
        acceptanceCriteria: obligations.filter((entry) => entry.kind === 'criterion').map((entry) => entry.task_criterion!),
        validationObligations: validationObligations.map((entry) => entry.validation_binding!)
    });
    if (!normalizeHash(expectedSha256) || value.contract_sha256 !== normalizeHash(expectedSha256)) {
        violations.push('origin_coverage_contract does not match the authenticated findings-validation coverage hash.');
    }
    return violations;
}

export function validateSnapshotBinding(
    value: unknown,
    subject: string,
    violations: string[]
): value is ReviewRemediationSnapshotBinding {
    if (!isPlainRecord(value)) {
        violations.push(`${subject} must be an object.`);
        return false;
    }
    const artifactPath = normalizePath(String(value.artifact_path || '').trim());
    const snapshotPath = normalizePath(String(value.snapshot_path || '').trim());
    const artifactSha256 = normalizeHash(value.artifact_sha256);
    const snapshotSha256 = normalizeHash(value.snapshot_sha256);
    if (!artifactPath || !snapshotPath || !artifactSha256 || !snapshotSha256) {
        violations.push(`${subject} is incomplete.`);
        return false;
    }
    if (artifactSha256 !== snapshotSha256) {
        violations.push(`${subject} artifact and snapshot hashes differ.`);
    }
    validateBoundFileHash(snapshotPath, snapshotSha256, `${subject} snapshot`, violations);
    return true;
}

function validateBoundFileHash(
    filePath: string,
    expectedSha256: string,
    subject: string,
    violations: string[]
): void {
    try {
        readInvocationPathObservation(filePath);
        if (!invocationFileExists(filePath)) {
            violations.push(`${subject} '${filePath}' is missing.`);
            return;
        }
        const actualSha256 = fileSha256(filePath);
        if (actualSha256 !== expectedSha256) {
            violations.push(
                `${subject} hash mismatch: expected ${expectedSha256}, found ${actualSha256}.`
            );
        }
    } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        violations.push(`${subject} '${filePath}' could not be authenticated: ${detail}`);
    }
}

export function validateExpectedHash(
    violations: string[],
    subject: string,
    actual: unknown,
    expected: unknown
): void {
    if (expected === undefined || expected === null) {
        return;
    }
    const expectedHash = normalizeHash(expected);
    if (!expectedHash) {
        violations.push(`${subject} expected value must be a SHA-256 hash.`);
        return;
    }
    if (normalizeHash(actual) !== expectedHash) {
        violations.push(`${subject} mismatch: expected ${expectedHash}, found ${String(actual || 'missing')}.`);
    }
}

function readAuthenticatedSnapshot(
    binding: unknown,
    subject: string,
    violations: string[]
): unknown | null {
    if (!isPlainRecord(binding)) {
        return null;
    }
    const snapshotPath = normalizePath(String(binding.snapshot_path || '').trim());
    const snapshotSha256 = normalizeHash(binding.snapshot_sha256);
    if (!snapshotPath || !snapshotSha256) {
        return null;
    }
    try {
        readInvocationPathObservation(snapshotPath);
        if (
            !fs.existsSync(snapshotPath)
            || !fs.statSync(snapshotPath).isFile()
            || fileSha256(snapshotPath) !== snapshotSha256
        ) {
            return null;
        }
    } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        violations.push(`${subject} snapshot '${snapshotPath}' could not be authenticated: ${detail}`);
        return null;
    }
    try {
        return JSON.parse(readReviewValidationBytes(snapshotPath).toString('utf8')) as unknown;
    } catch {
        violations.push(`${subject} snapshot '${snapshotPath}' is not valid JSON.`);
        return null;
    }
}

function readDispositionFixNowItems(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): ReviewFindingsDispositionArtifactItem[] | null {
    const binding = artifact.bindings.findings_disposition;
    const parsed = readAuthenticatedSnapshot(binding, 'bindings.findings_disposition', violations);
    if (
        !isPlainRecord(parsed)
        || parsed.schema_version !== REVIEW_FINDINGS_DISPOSITION_ARTIFACT_SCHEMA_VERSION
        || parsed.artifact_type !== REVIEW_FINDINGS_DISPOSITION_ARTIFACT_TYPE
        || !Array.isArray(parsed.items)
    ) {
        violations.push('bindings.findings_disposition snapshot has invalid shape.');
        return null;
    }
    if (parsed.task_id !== artifact.task_id || parsed.review_type !== artifact.review_type) {
        violations.push('bindings.findings_disposition snapshot belongs to a foreign task or review type.');
    }
    validateExpectedHash(
        violations,
        'findings disposition result hash',
        parsed.disposition_result_sha256,
        binding.disposition_result_sha256
    );
    const sourceValidation = isPlainRecord(parsed.source_validation) ? parsed.source_validation : null;
    validateExpectedHash(
        violations,
        'findings disposition snapshot source validation artifact hash',
        sourceValidation?.artifact_sha256,
        binding.source_validation_artifact_sha256
    );
    validateExpectedHash(
        violations,
        'findings disposition snapshot source validation result hash',
        sourceValidation?.validation_result_sha256,
        binding.source_validation_result_sha256
    );
    const fixNowItems: ReviewFindingsDispositionArtifactItem[] = [];
    const seenIds = new Set<string>();
    for (const [index, value] of parsed.items.entries()) {
        countNextStepWork('visit:review-remediation-baseline:event:859');
        if (!isPlainRecord(value) || value.action !== 'fix_now') {
            continue;
        }
        const id = typeof value.id === 'string' ? value.id.trim() : '';
        const kind = value.kind === 'finding' || value.kind === 'residual_risk' ? value.kind : null;
        const severity = typeof value.severity === 'string' ? value.severity : '';
        const sourceRule = typeof value.source_rule === 'string' ? value.source_rule.trim() : '';
        if (!id || !kind || !severity || !sourceRule) {
            violations.push(`bindings.findings_disposition.items[${index}] has an invalid fix_now shape.`);
            continue;
        }
        if (seenIds.has(id)) {
            violations.push(`bindings.findings_disposition fix_now item '${id}' is duplicated.`);
            continue;
        }
        seenIds.add(id);
        fixNowItems.push(value as unknown as ReviewFindingsDispositionArtifactItem);
    }
    const summary = isPlainRecord(parsed.summary) ? parsed.summary : null;
    if (summary?.fix_now_count !== fixNowItems.length) {
        violations.push('bindings.findings_disposition summary fix_now_count does not match its items.');
    }
    return fixNowItems;
}

export function validateAcceptedInventorySnapshotBinding(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): void {
    const binding = artifact.bindings.findings_validation;
    const parsed = readAuthenticatedSnapshot(binding, 'bindings.findings_validation', violations);
    if (
        !isPlainRecord(parsed)
        || parsed.schema_version !== REVIEW_FINDINGS_VALIDATION_ARTIFACT_SCHEMA_VERSION
        || parsed.artifact_type !== REVIEW_FINDINGS_VALIDATION_ARTIFACT_TYPE
        || !isPlainRecord(parsed.validation_result)
    ) {
        if (parsed !== null) {
            violations.push('bindings.findings_validation snapshot has invalid shape.');
        }
        return;
    }
    if (parsed.task_id !== artifact.task_id || parsed.review_type !== artifact.review_type) {
        violations.push('bindings.findings_validation snapshot belongs to a foreign task or review type.');
    }
    const validationResult = parsed.validation_result;
    if (artifact.origin_coverage_contract !== undefined) {
        const validationBindings = isPlainRecord(validationResult.bindings) ? validationResult.bindings : null;
        violations.push(...getOriginCoverageContractViolations(
            artifact.origin_coverage_contract, artifact.review_type, validationBindings?.coverage_contract_sha256
        ));
    }
    if (validationResult.status !== 'accepted' || validationResult.accepted !== true) {
        violations.push('bindings.findings_validation snapshot is not accepted evidence.');
    }
    validateExpectedHash(
        violations,
        'findings validation result hash',
        parsed.validation_result_sha256,
        binding.validation_result_sha256
    );
    validateExpectedHash(
        violations,
        'findings validation result payload hash',
        parsed.validation_result_sha256,
        sha256RedactedJsonPayload(validationResult)
    );
    const inventory = isPlainRecord(validationResult.normalized_inventory)
        ? validationResult.normalized_inventory
        : null;
    const findingsBySeverity = inventory && isPlainRecord(inventory.findings_by_severity)
        ? inventory.findings_by_severity
        : null;
    if (
        !inventory
        || !findingsBySeverity
        || !SEVERITIES.every((severity) => Array.isArray(findingsBySeverity[severity]))
        || !Array.isArray(inventory.residual_risks)
    ) {
        violations.push('bindings.findings_validation normalized inventory has invalid shape.');
        return;
    }
    const authenticatedInventory = acceptedInventory(parsed as unknown as ReviewFindingsValidationArtifact);
    const baselineInventory = {
        findings: artifact.accepted_findings,
        residualRisks: artifact.accepted_residual_risks
    };
    if (JSON.stringify(authenticatedInventory) !== JSON.stringify(baselineInventory)) {
        violations.push('Accepted remediation inventory does not match the authenticated findings-validation snapshot.');
    }
}

export function validateFixNowDispositionCompleteness(
    artifact: ReviewRemediationBaselineArtifact,
    violations: string[]
): void {
    const dispositionItems = readDispositionFixNowItems(artifact, violations);
    if (!dispositionItems) {
        return;
    }
    const baselineItems = new Map<string, ReviewRemediationFixNowItem>();
    for (const value of artifact.fix_now_items as unknown[]) {
        if (isPlainRecord(value) && typeof value.id === 'string' && value.id.trim()) {
            baselineItems.set(value.id.trim(), value as unknown as ReviewRemediationFixNowItem);
        }
    }
    if (baselineItems.size !== dispositionItems.length) {
        violations.push(
            `fix_now_items count ${baselineItems.size} does not match authenticated disposition count ${dispositionItems.length}.`
        );
    }
    for (const dispositionItem of dispositionItems) {
        const baselineItem = baselineItems.get(dispositionItem.id);
        if (!baselineItem) {
            violations.push(`fix_now_items is missing authenticated disposition item '${dispositionItem.id}'.`);
            continue;
        }
        if (
            baselineItem.kind !== dispositionItem.kind
            || baselineItem.severity !== dispositionItem.severity
            || baselineItem.source_rule !== dispositionItem.source_rule
        ) {
            violations.push(`fix_now item '${dispositionItem.id}' does not match its authenticated disposition item.`);
        }
    }
}
