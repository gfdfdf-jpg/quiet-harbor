import { createHash } from 'node:crypto';
import { countNextStepWork } from '../../core/next-step-measurement';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { isPlainRecord } from '../../core/records';
import type { ReviewRemediationModeAssessment } from '../../policy/review-remediation-mode-policy';
import { REVIEW_REMEDIATION_DELTA_CATEGORIES } from '../../policy/review-remediation-rerun-policy';
import { normalizePath } from '../shared/helpers';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';
import {
    isReviewRemediationReadableDiffPayloadRedacted,
    REVIEW_REMEDIATION_DELTA_DIFF_PAGE_MAX_BYTES,
    sha256ReviewRemediationReadableDiffPayload
} from './review-remediation-readable-diff';

function isSha256(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
}

function withoutHash<T extends Record<string, unknown>>(value: T, hashKey: keyof T): Record<string, unknown> {
    return Object.fromEntries(Object.entries(value).filter(([key]) => (countNextStepWork('visit:review-remediation-validation-evidence:event:206'), key !== hashKey)));
}

function validateCanonicalPath(value: unknown, label: string, violations: string[]): string | null {
    if (typeof value !== 'string' || !value.trim()) {
        violations.push(`${label} must be a non-empty path.`);
        return null;
    }
    const normalized = normalizePath(value);
    if (value !== normalized) {
        violations.push(`${label} must use canonical normalized path '${normalized}'.`);
    }
    if (normalized.split('/').some((segment) => segment === '.' || segment === '..')) {
        violations.push(`${label} must not contain '.' or '..' path segments.`);
    }
    return normalized;
}

function validateHash(value: unknown, label: string, violations: string[]): string | null {
    if (!isSha256(value)) {
        violations.push(`${label} must be a lowercase SHA-256 hex value.`);
        return null;
    }
    return value;
}

/** The list itself when it is already normalized, unique and sorted. */
function readCanonicalPathList(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
        return null;
    }
    const normalized = [...new Set(value.map((entry) => normalizePath(entry)).filter(Boolean))].sort();
    return JSON.stringify(normalized) === JSON.stringify(value) ? normalized : null;
}

function validateLaneDeltas(delta: ReviewRemediationDeltaClassification, violations: string[]): void {
    if (!isPlainRecord(delta.lane_deltas)) {
        violations.push('delta.lane_deltas must be an object.');
    } else {
        for (const [lane, candidate] of Object.entries(delta.lane_deltas)) {
            if (!/^[a-z][a-z0-9-]*$/u.test(lane) || lane === delta.review_type || !isPlainRecord(candidate)
                || candidate.task_id !== delta.task_id || candidate.review_type !== lane || candidate.lane_deltas !== undefined) {
                violations.push(`delta.lane_deltas.${lane} has an invalid task, lane, or nested lineage.`);
                continue;
            }
            violations.push(...getReviewRemediationDeltaClassificationViolations(candidate as unknown as ReviewRemediationDeltaClassification)
                .map((message) => `delta.lane_deltas.${lane}: ${message}`));
        }
    }
}

function validateModeAssessment(
    delta: ReviewRemediationDeltaClassification,
    assessment: ReviewRemediationModeAssessment,
    violations: string[]
): void {
    if (!isPlainRecord(assessment)) {
        violations.push('delta.mode_policy_assessment must be a JSON object.');
    } else {
        const { assessment_sha256: _, ...assessmentWithoutHash } = assessment;
        if (
            !/^[0-9a-f]{64}$/u.test(String(assessment.assessment_sha256 || ''))
            || assessment.assessment_sha256 !== sha256RedactedJsonPayload(assessmentWithoutHash)
        ) {
            violations.push('delta.mode_policy_assessment hash is invalid.');
        }
        if (!['FULL', 'DELTA'].includes(String(assessment.mode || ''))) {
            violations.push('delta.mode_policy_assessment mode must be FULL or DELTA.');
        }
        if (
            assessment.mode === 'FULL'
            && delta.full_review_required !== true
        ) {
            violations.push('delta.mode_policy_assessment FULL requires delta.full_review_required=true.');
        }
        if (
            assessment.mode === 'DELTA'
            && delta.full_review_required === true
        ) {
            violations.push('delta.mode_policy_assessment DELTA cannot accompany a FULL classification.');
        }
        if (
            !Array.isArray(assessment.full_review_reasons)
            || JSON.stringify(assessment.full_review_reasons) !== JSON.stringify(delta.full_review_reasons)
        ) {
            violations.push('delta.mode_policy_assessment reasons must match delta.full_review_reasons.');
        }
    }
}

function validateDeltaScope(delta: ReviewRemediationDeltaClassification, violations: string[]): void {
    const scope = delta.scope;
    const fullReviewScope = readCanonicalPathList(scope?.full_review_scope);
    const requiredDeltaTargets = readCanonicalPathList(scope?.required_delta_targets);
    const optionalContextFiles = readCanonicalPathList(scope?.optional_context_files);
    if (!fullReviewScope || !requiredDeltaTargets || !optionalContextFiles) {
        violations.push('delta.scope path lists must be normalized, unique, and sorted.');
    } else {
        const combinedScope = [...new Set([...requiredDeltaTargets, ...optionalContextFiles])].sort();
        if (JSON.stringify(combinedScope) !== JSON.stringify(fullReviewScope)) {
            violations.push('delta.scope required targets and optional context must partition the full review scope.');
        }
        if (JSON.stringify(requiredDeltaTargets) !== JSON.stringify(delta.changed_files)) {
            violations.push('delta.scope.required_delta_targets must match delta.changed_files.');
        }
        if (JSON.stringify(optionalContextFiles) !== JSON.stringify(delta.unchanged_files)) {
            violations.push('delta.scope.optional_context_files must match delta.unchanged_files.');
        }
        const hashList = (value: readonly string[]): string => createHash('sha256').update(value.join('\n')).digest('hex');
        if (scope.full_review_scope_sha256 !== hashList(fullReviewScope)) {
            violations.push('delta.scope.full_review_scope_sha256 does not match full_review_scope.');
        }
        if (scope.required_delta_targets_sha256 !== hashList(requiredDeltaTargets)) {
            violations.push('delta.scope.required_delta_targets_sha256 does not match required_delta_targets.');
        }
        if (scope.optional_context_files_sha256 !== hashList(optionalContextFiles)) {
            violations.push('delta.scope.optional_context_files_sha256 does not match optional_context_files.');
        }
        if (typeof scope.membership_unchanged !== 'boolean') {
            violations.push('delta.scope.membership_unchanged must be boolean.');
        } else if (!scope.membership_unchanged && delta.full_review_required !== true) {
            violations.push(
                'delta.scope.membership_unchanged=false requires delta.full_review_required=true.'
            );
        }
    }
}

/** Check every page and return the distinct changed-line operations of each path, or null without canonical pages. */
function validateReadableDiff(
    readableDiff: ReviewRemediationDeltaClassification['readable_diff'],
    violations: string[]
): Map<string, Set<string>> | null {
    if (
        !readableDiff
        || readableDiff.schema_version !== 1
        || readableDiff.format !== 'redacted_line_operations_v1'
        || readableDiff.page_max_bytes !== REVIEW_REMEDIATION_DELTA_DIFF_PAGE_MAX_BYTES
        || !Array.isArray(readableDiff.pages)
        || readableDiff.page_count !== readableDiff.pages.length
    ) {
        violations.push('delta.readable_diff must be canonical paged redacted-line evidence.');
        return null;
    }
    const readableOperationsByPath = new Map<string, Set<string>>();
    for (const [index, page] of readableDiff.pages.entries()) {
        countNextStepWork('visit:review-remediation-validation-evidence:event:464');
        const { page_sha256: pageSha256, ...pageWithoutHash } = page;
        const normalizedPagePath = normalizePath(page.path);
        if (!normalizedPagePath || normalizedPagePath !== page.path) {
            violations.push(`delta.readable_diff.pages[${index}].path must be canonical.`);
        }
        const operations = readableOperationsByPath.get(normalizedPagePath) ?? new Set<string>();
        for (const line of page.lines) {
            if (line.operation === 'addition' || line.operation === 'deletion') {
                operations.add([
                    line.operation,
                    line.baseline_line,
                    line.current_line,
                    line.source_line_sha256
                ].join(':'));
            }
        }
        readableOperationsByPath.set(normalizedPagePath, operations);
        if (page.page_number !== index + 1 || page.page_count !== readableDiff.pages.length) {
            violations.push(`delta.readable_diff.pages[${index}] has invalid pagination.`);
        }
        if (
            !Number.isInteger(page.utf8_bytes)
            || page.utf8_bytes < 0
            || page.utf8_bytes > REVIEW_REMEDIATION_DELTA_DIFF_PAGE_MAX_BYTES
            || page.utf8_bytes !== page.lines.reduce(
                (total, line) => total + Buffer.byteLength(String(line.text || ''), 'utf8'),
                0
            )
        ) {
            violations.push(`delta.readable_diff.pages[${index}].utf8_bytes is invalid.`);
        }
        if (!isReviewRemediationReadableDiffPayloadRedacted(pageWithoutHash)) {
            violations.push(`delta.readable_diff.pages[${index}] must contain only redacted text.`);
        }
        if (sha256ReviewRemediationReadableDiffPayload(pageWithoutHash) !== pageSha256) {
            violations.push(`delta.readable_diff.pages[${index}].page_sha256 does not match the page payload.`);
        }
    }
    const { evidence_sha256: evidenceSha256, ...evidenceWithoutHash } = readableDiff;
    if (!isReviewRemediationReadableDiffPayloadRedacted(evidenceWithoutHash)) {
        violations.push('delta.readable_diff must contain only redacted text.');
    }
    if (sha256ReviewRemediationReadableDiffPayload(evidenceWithoutHash) !== evidenceSha256) {
        violations.push('delta.readable_diff.evidence_sha256 does not match the readable diff payload.');
    }
    return readableOperationsByPath;
}

function validateFileLineTotals(
    delta: ReviewRemediationDeltaClassification,
    operationsByPath: ReadonlyMap<string, ReadonlySet<string>>,
    violations: string[]
): void {
    const fileDeltaPaths = readCanonicalPathList(delta.file_deltas?.map((entry) => entry.path));
    if (!fileDeltaPaths || JSON.stringify(fileDeltaPaths) !== JSON.stringify(delta.changed_files)) {
        violations.push('delta.file_deltas paths must match delta.changed_files.');
        return;
    }
    const changedFileSet = new Set(fileDeltaPaths);
    for (const pagePath of operationsByPath.keys()) {
        if (!changedFileSet.has(pagePath)) {
            violations.push(`delta.readable_diff path '${pagePath}' must identify a changed file.`);
        }
    }
    for (const fileDelta of delta.file_deltas) {
        const additions = fileDelta.additions;
        const deletions = fileDelta.deletions;
        const changedLines = fileDelta.changed_lines;
        if (
            additions === null
            || deletions === null
            || changedLines === null
            || !Number.isInteger(additions)
            || additions < 0
            || !Number.isInteger(deletions)
            || deletions < 0
            || !Number.isInteger(changedLines)
            || changedLines < 0
            || changedLines !== additions + deletions
        ) {
            if (additions !== null || deletions !== null || changedLines !== null) {
                violations.push(`delta.file_deltas '${fileDelta.path}' line totals must be all null or canonical non-negative integers.`);
            }
            continue;
        }
        const operations = operationsByPath.get(fileDelta.path) ?? new Set<string>();
        const actualAdditions = [...operations].filter((entry) => entry.startsWith('addition:')).length;
        const actualDeletions = [...operations].filter((entry) => entry.startsWith('deletion:')).length;
        if (actualAdditions !== additions || actualDeletions !== deletions) {
            violations.push(
                `delta.readable_diff operations for '${fileDelta.path}' must match delta.file_deltas line totals.`
            );
        }
    }
}

export function getReviewRemediationDeltaClassificationViolations(
    delta: ReviewRemediationDeltaClassification
): string[] {
    const violations: string[] = [];
    if (delta.lane_deltas !== undefined) validateLaneDeltas(delta, violations);
    if (delta.schema_version !== 1 || delta.status !== 'CLASSIFIED') {
        violations.push('delta must be a schema v1 CLASSIFIED remediation delta.');
    }
    const taskId = String(delta.task_id || '').trim();
    const reviewType = String(delta.review_type || '').trim().toLowerCase();
    if (!taskId || delta.task_id !== taskId) {
        violations.push('delta.task_id must be non-empty and canonical.');
    }
    if (!reviewType || delta.review_type !== reviewType) {
        violations.push('delta.review_type must be non-empty lowercase text.');
    }
    if (!REVIEW_REMEDIATION_DELTA_CATEGORIES.includes(delta.category)) {
        violations.push(`delta.category '${String(delta.category)}' is unsupported.`);
    }
    if (typeof delta.full_review_required !== 'boolean') {
        violations.push('delta.full_review_required must be boolean.');
    }
    if (
        !Array.isArray(delta.full_review_reasons)
        || delta.full_review_reasons.some((reason) => typeof reason !== 'string' || !reason.trim())
    ) {
        violations.push('delta.full_review_reasons must contain canonical non-empty strings.');
    } else if (delta.full_review_required !== (delta.full_review_reasons.length > 0)) {
        violations.push('delta.full_review_required must agree with full_review_reasons.');
    }
    if (delta.mode_policy_assessment !== undefined) {
        validateModeAssessment(delta, delta.mode_policy_assessment, violations);
    }
    validateDeltaScope(delta, violations);
    const readableOperations = validateReadableDiff(delta.readable_diff, violations);
    if (readableOperations) validateFileLineTotals(delta, readableOperations, violations);
    validateCanonicalPath(delta.baseline?.artifact_path, 'delta.baseline.artifact_path', violations);
    validateHash(delta.baseline?.artifact_sha256, 'delta.baseline.artifact_sha256', violations);
    validateHash(
        delta.baseline?.review_tree_state_sha256,
        'delta.baseline.review_tree_state_sha256',
        violations
    );
    validateHash(
        delta.baseline?.delta_base_snapshot_sha256,
        'delta.baseline.delta_base_snapshot_sha256',
        violations
    );
    validateHash(delta.current_snapshot_sha256, 'delta.current_snapshot_sha256', violations);
    const classificationHash = validateHash(
        delta.classification_sha256,
        'delta.classification_sha256',
        violations
    );
    if (
        classificationHash
        && sha256RedactedJsonPayload(withoutHash(
            delta as unknown as Record<string, unknown>,
            'classification_sha256'
        )) !== classificationHash
    ) {
        violations.push('delta.classification_sha256 does not match the delta payload.');
    }
    return violations;
}
