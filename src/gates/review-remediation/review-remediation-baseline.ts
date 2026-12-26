import * as path from 'node:path';

import { invocationFileExists, readInvocationPathObservation } from '../../core/invocation-file-observation';
import { createInvocationReadMemoKey } from '../../core/invocation-read-observation';
import { isPlainRecord } from '../../core/records';
import { sha256RedactedJsonPayload } from '../../core/redaction';
import { fileSha256 } from '../../gate-runtime/hash';
import type { ReviewFindingPolicy } from '../../policy/profile-resolver';
import { readReviewValidationBytes, readReviewValidationNode } from '../review-context/review-validation-invocation';
import type { ReviewCoverageContract } from '../review/review-coverage-contract';
import type { ReviewFindingsDispositionArtifact } from '../review/review-findings-disposition-artifact';
import type { ReviewFindingsValidationArtifact } from '../review/review-findings-validation-artifact';
import { normalizePath } from '../shared/helpers';
import { validateBaselineConsistency } from './review-remediation-baseline-consistency';
import { acceptedInventory, buildFixNowItems, buildPathLineInventory } from './review-remediation-baseline-inventory';
import {
    normalizeHash,
    REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE,
    REVIEW_REMEDIATION_BASELINE_LEGACY_SCHEMA_VERSION,
    REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION,
    type CurrentReviewRemediationBaselineArtifact,
    type ReviewRemediationBaselineArtifact,
    type ReviewRemediationBaselineArtifactCommon,
    type ReviewRemediationSnapshotBinding
} from './review-remediation-baseline-model';
import { getOriginCoverageContractViolations, validateExpectedHash } from './review-remediation-baseline-snapshots';
import {
    getReviewRemediationDeltaBaseViolations,
    type ReviewRemediationDeltaBase
} from './review-remediation-delta-contract';

export {
    REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE,
    REVIEW_REMEDIATION_BASELINE_LEGACY_SCHEMA_VERSION,
    REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION,
    type CurrentReviewRemediationBaselineArtifact,
    type LegacyReviewRemediationBaselineArtifact,
    type ReviewRemediationAcceptedFinding,
    type ReviewRemediationAcceptedResidualRisk,
    type ReviewRemediationBaselineArtifact,
    type ReviewRemediationFixNowItem,
    type ReviewRemediationPathLineInventoryEntry,
    type ReviewRemediationSnapshotBinding
} from './review-remediation-baseline-model';

export interface BuildReviewRemediationBaselineOptions {
    taskId: string;
    reviewType: string;
    reviewArtifactPath: string;
    reviewArtifactSha256: string;
    receiptPath: string;
    receiptSha256: string;
    receipt: Record<string, unknown>;
    validationArtifactPath: string;
    validationArtifactSha256: string;
    validationArtifact: ReviewFindingsValidationArtifact;
    dispositionArtifactPath: string;
    dispositionArtifactSha256: string;
    dispositionArtifact: ReviewFindingsDispositionArtifact;
    profilePolicySnapshot: unknown;
    deltaBase: ReviewRemediationDeltaBase;
    originCoverageContract?: ReviewCoverageContract;
    /**
     * A review without fix-now findings records its baseline too, so a later fix measures what changed after
     * that review. Its baseline has no fix-now items; a review with fix-now findings never takes this path.
     */
    withoutFixNowItems?: boolean;
}

export interface ReviewRemediationBaselineValidationOptions {
    artifactPath: string;
    expectedArtifactSha256?: string | null;
    expectedTaskId: string;
    expectedReviewType: string;
    expectedReceiptSha256?: string | null;
    expectedReviewContextSha256?: string | null;
    expectedReviewTreeStateSha256?: string | null;
    expectedScopeSha256?: string | null;
    expectedProfilePolicySnapshotSha256?: string | null;
}

export interface ReviewRemediationBaselineValidationResult {
    valid: boolean;
    artifact: ReviewRemediationBaselineArtifact | null;
    artifact_sha256: string | null;
    violations: string[];
}

const BASELINE_VALIDATIONS = createInvocationReadMemoKey<ReviewRemediationBaselineValidationResult>('remediation-baseline-validation');
const BASELINE_CONSISTENCY = createInvocationReadMemoKey<string[]>('remediation-baseline-consistency');

function requireHash(value: unknown, subject: string): string {
    const normalized = normalizeHash(value);
    if (!normalized) {
        throw new Error(`Review remediation baseline requires ${subject} as a SHA-256 hash.`);
    }
    return normalized;
}

function requirePath(value: unknown, subject: string): string {
    const normalized = normalizePath(String(value || '').trim());
    if (!normalized) {
        throw new Error(`Review remediation baseline requires ${subject}.`);
    }
    return normalized;
}

function snapshotBinding(artifactPath: string, artifactSha256: string, snapshotPath: string): ReviewRemediationSnapshotBinding {
    const hash = requireHash(artifactSha256, `${artifactPath} artifact hash`);
    return {
        artifact_path: requirePath(artifactPath, 'artifact_path'),
        artifact_sha256: hash,
        snapshot_path: requirePath(snapshotPath, 'snapshot_path'),
        snapshot_sha256: hash
    };
}

function getProfilePolicySnapshotSha256(snapshot: unknown): string {
    if (isPlainRecord(snapshot)) {
        const declared = normalizeHash(snapshot.snapshot_hash);
        if (declared) {
            return declared;
        }
    }
    return sha256RedactedJsonPayload(snapshot ?? null);
}

function receiptString(receipt: Record<string, unknown>, key: string): string | null {
    const value = String(receipt[key] || '').trim();
    return value || null;
}

function assertReceiptBinding(
    receipt: Record<string, unknown>,
    key: string,
    expected: string,
    subject: string
): void {
    if (receiptString(receipt, key)?.toLowerCase() !== expected.toLowerCase()) {
        throw new Error(`Review remediation baseline ${subject} does not match the review receipt.`);
    }
}

export function getReviewRemediationBaselineArtifactPath(reviewArtifactPath: string): string {
    return String(reviewArtifactPath || '').replace(/\.md$/u, '-remediation-baseline.json');
}

export function getReviewRemediationBaselineSnapshotPath(artifactPath: string, artifactSha256: string): string {
    return String(artifactPath || '').replace(/\.json$/u, `-${artifactSha256}.json`);
}

function assertAcceptedSourceEvidence(
    options: BuildReviewRemediationBaselineOptions
): { validationSha256: string; dispositionSha256: string } {
    if (
        options.validationArtifact.validation_result.status !== 'accepted'
        || options.validationArtifact.validation_result.accepted !== true
    ) {
        throw new Error('Review remediation baseline requires accepted findings validation evidence.');
    }
    if (options.validationArtifact.task_id !== options.taskId || options.dispositionArtifact.task_id !== options.taskId) {
        throw new Error('Review remediation baseline evidence belongs to a foreign task.');
    }
    if (
        options.validationArtifact.review_type !== options.reviewType
        || options.dispositionArtifact.review_type !== options.reviewType
    ) {
        throw new Error('Review remediation baseline evidence belongs to a foreign review type.');
    }

    const validationSha256 = requireHash(options.validationArtifactSha256, 'validation artifact hash');
    const dispositionSha256 = requireHash(options.dispositionArtifactSha256, 'disposition artifact hash');
    if (options.dispositionArtifact.source_validation.artifact_sha256 !== validationSha256) {
        throw new Error('Review remediation baseline disposition evidence is inconsistent with validation evidence.');
    }
    if (
        options.dispositionArtifact.source_validation.validation_result_sha256
        !== options.validationArtifact.validation_result_sha256
    ) {
        throw new Error('Review remediation baseline disposition validation result hash is inconsistent.');
    }
    return { validationSha256, dispositionSha256 };
}

interface BaselineSourceFile {
    path: string;
    sha256: string;
}

function buildBaselineBindings(
    options: BuildReviewRemediationBaselineOptions,
    sources: Record<'receipt' | 'reviewArtifact' | 'validation' | 'disposition', BaselineSourceFile>,
    findingsReportSha256: string,
    policy: ReviewFindingPolicy
): ReviewRemediationBaselineArtifactCommon['bindings'] {
    const { scope, context, tree } = options.validationArtifact.validation_result.bindings;
    return {
        receipt: snapshotBinding(
            sources.receipt.path,
            sources.receipt.sha256,
            sources.receipt.path.replace(/\.json$/u, `-${sources.receipt.sha256}.json`)
        ),
        review_artifact: snapshotBinding(
            sources.reviewArtifact.path,
            sources.reviewArtifact.sha256,
            sources.reviewArtifact.path.replace(/\.md$/u, `-artifact-${sources.reviewArtifact.sha256}.md`)
        ),
        findings_validation: {
            ...snapshotBinding(
                sources.validation.path,
                sources.validation.sha256,
                sources.validation.path.replace(/\.json$/u, `-${sources.validation.sha256}.json`)
            ),
            validation_result_sha256: requireHash(
                options.validationArtifact.validation_result_sha256,
                'validation result hash'
            )
        },
        findings_disposition: {
            ...snapshotBinding(
                sources.disposition.path,
                sources.disposition.sha256,
                sources.disposition.path.replace(/\.json$/u, `-${sources.disposition.sha256}.json`)
            ),
            disposition_result_sha256: requireHash(
                options.dispositionArtifact.disposition_result_sha256,
                'disposition result hash'
            ),
            source_validation_artifact_sha256: sources.validation.sha256,
            source_validation_result_sha256: requireHash(
                options.validationArtifact.validation_result_sha256,
                'validation result hash'
            )
        },
        context: {
            review_context_path: requirePath(context.review_context_path, 'review context path'),
            review_context_sha256: requireHash(context.review_context_sha256, 'review context hash')
        },
        scope: {
            preflight_path: requirePath(scope.preflight_path, 'preflight path'),
            preflight_sha256: requireHash(scope.preflight_sha256, 'preflight hash'),
            scope_sha256: requireHash(scope.scope_sha256, 'scope hash'),
            review_scope_sha256: requireHash(scope.review_scope_sha256, 'review scope hash'),
            code_scope_sha256: scope.code_scope_sha256
                ? requireHash(scope.code_scope_sha256, 'code scope hash')
                : null
        },
        tree: {
            review_tree_state_sha256: requireHash(tree.review_tree_state_sha256, 'tree-state hash')
        },
        policy: {
            policy_id: options.dispositionArtifact.policy.policy_id,
            policy_source: options.dispositionArtifact.policy.policy_source,
            review_finding_policy: {
                ...policy,
                findings: { ...policy.findings }
            },
            review_finding_policy_sha256: sha256RedactedJsonPayload(policy),
            profile_policy_snapshot_sha256: getProfilePolicySnapshotSha256(options.profilePolicySnapshot)
        },
        findings_report_sha256: findingsReportSha256
    };
}

export function buildReviewRemediationBaselineArtifact(
    options: BuildReviewRemediationBaselineOptions
): CurrentReviewRemediationBaselineArtifact {
    const { validationSha256, dispositionSha256 } = assertAcceptedSourceEvidence(options);
    const inventory = acceptedInventory(options.validationArtifact);
    const fixNowItems = buildFixNowItems(options.dispositionArtifact, inventory.findings, inventory.residualRisks);
    if (options.withoutFixNowItems === true ? fixNowItems.length > 0 : fixNowItems.length === 0) {
        throw new Error(options.withoutFixNowItems === true
            ? 'A review baseline without fix-now findings cannot contain a fix_now disposition.'
            : 'Review remediation baseline requires at least one fix_now disposition.');
    }
    if (options.withoutFixNowItems === true && !options.deltaBase) {
        throw new Error('A review baseline without fix-now findings requires delta_base evidence.');
    }
    const pathLineInventory = buildPathLineInventory(fixNowItems);
    const receiptSha256 = requireHash(options.receiptSha256, 'receipt hash');
    const reviewArtifactSha256 = requireHash(options.reviewArtifactSha256, 'review artifact hash');
    const validationResult = options.validationArtifact.validation_result;
    const context = validationResult.bindings.context;
    const tree = validationResult.bindings.tree;
    const findingsReportSha256 = requireHash(
        options.receipt.review_findings_report_sha256,
        'review findings report hash'
    );
    assertReceiptBinding(options.receipt, 'task_id', options.taskId, 'task');
    assertReceiptBinding(options.receipt, 'review_type', options.reviewType, 'review type');
    assertReceiptBinding(options.receipt, 'review_findings_report_sha256', findingsReportSha256, 'findings report hash');
    assertReceiptBinding(options.receipt, 'review_artifact_sha256', reviewArtifactSha256, 'review artifact hash');
    assertReceiptBinding(options.receipt, 'review_context_sha256', requireHash(context.review_context_sha256, 'context hash'), 'context hash');
    assertReceiptBinding(options.receipt, 'review_tree_state_sha256', requireHash(tree.review_tree_state_sha256, 'tree-state hash'), 'tree-state hash');

    const receiptPath = requirePath(options.receiptPath, 'receipt path');
    const reviewArtifactPath = requirePath(options.reviewArtifactPath, 'review artifact path');
    const validationArtifactPath = requirePath(options.validationArtifactPath, 'validation artifact path');
    const dispositionArtifactPath = requirePath(options.dispositionArtifactPath, 'disposition artifact path');
    const policy = options.dispositionArtifact.policy.review_finding_policy;
    if (options.originCoverageContract !== undefined) {
        const violations = getOriginCoverageContractViolations(
            options.originCoverageContract, options.reviewType, validationResult.bindings.coverage_contract_sha256
        );
        if (violations.length > 0) {
            throw new Error(`Review remediation baseline origin coverage is invalid: ${violations.join(' ')}`);
        }
    }
    const deltaBaseViolations = getReviewRemediationDeltaBaseViolations(options.deltaBase, {
        taskId: options.taskId,
        reviewType: options.reviewType,
        reviewTreeStateSha256: tree.review_tree_state_sha256 || undefined
    });
    if (deltaBaseViolations.length > 0) {
        throw new Error(`Review remediation baseline delta_base is invalid: ${deltaBaseViolations.join(' ')}`);
    }
    const artifactCommon: ReviewRemediationBaselineArtifactCommon = {
        artifact_type: REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE,
        task_id: options.taskId,
        review_type: options.reviewType,
        accepted_findings: inventory.findings,
        accepted_residual_risks: inventory.residualRisks,
        accepted_inventory_sha256: sha256RedactedJsonPayload(inventory),
        fix_now_items: fixNowItems,
        fix_now_items_sha256: sha256RedactedJsonPayload(fixNowItems),
        path_line_inventory: pathLineInventory,
        path_line_inventory_sha256: sha256RedactedJsonPayload(pathLineInventory),
        ...(options.originCoverageContract !== undefined ? {
            origin_coverage_contract: structuredClone(options.originCoverageContract)
        } : {}),
        bindings: buildBaselineBindings(options, {
            receipt: { path: receiptPath, sha256: receiptSha256 },
            reviewArtifact: { path: reviewArtifactPath, sha256: reviewArtifactSha256 },
            validation: { path: validationArtifactPath, sha256: validationSha256 },
            disposition: { path: dispositionArtifactPath, sha256: dispositionSha256 }
        }, findingsReportSha256, policy)
    };
    return {
        schema_version: REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION,
        ...artifactCommon,
        delta_base: options.deltaBase
    };
}

function parseBaseline(value: unknown): ReviewRemediationBaselineArtifact | null {
    const isLegacy = isPlainRecord(value)
        && value.schema_version === REVIEW_REMEDIATION_BASELINE_LEGACY_SCHEMA_VERSION;
    const isCurrent = isPlainRecord(value)
        && value.schema_version === REVIEW_REMEDIATION_BASELINE_SCHEMA_VERSION;
    if (
        !isPlainRecord(value)
        || (!isLegacy && !isCurrent)
        || value.artifact_type !== REVIEW_REMEDIATION_BASELINE_ARTIFACT_TYPE
        || !Array.isArray(value.accepted_findings)
        || !Array.isArray(value.accepted_residual_risks)
        || !Array.isArray(value.fix_now_items)
        || !Array.isArray(value.path_line_inventory)
        || (isCurrent && !isPlainRecord(value.delta_base))
        || (value.delta_base !== undefined && !isPlainRecord(value.delta_base))
        || !isPlainRecord(value.bindings)
    ) {
        return null;
    }
    return value as unknown as ReviewRemediationBaselineArtifact;
}

export function validateReviewRemediationBaselineArtifact(
    options: ReviewRemediationBaselineValidationOptions
): ReviewRemediationBaselineValidationResult {
    const artifactPath = normalizePath(options.artifactPath);
    // Observe absence and aliases without changing the legacy exists/stat error contract.
    readInvocationPathObservation(artifactPath);
    if (!invocationFileExists(artifactPath)) {
        return {
            valid: false,
            artifact: null,
            artifact_sha256: null,
            violations: [`Review remediation baseline '${artifactPath}' is missing.`]
        };
    }
    const artifactSha256 = fileSha256(artifactPath);
    const validate = () => validatePinnedReviewRemediationBaselineArtifact(options, artifactPath, artifactSha256);
    if (!artifactSha256) return validate();
    // Describe the options themselves, so accessors and opaque values fall back to uncached validation.
    return readReviewValidationNode(BASELINE_VALIDATIONS,
        () => [path.resolve(artifactPath), artifactPath, artifactSha256, options], validate);
}

function validatePinnedReviewRemediationBaselineArtifact(
    options: ReviewRemediationBaselineValidationOptions, artifactPath: string, artifactSha256: string | null
): ReviewRemediationBaselineValidationResult {
    const violations: string[] = [];
    validateExpectedHash(violations, 'remediation baseline artifact hash', artifactSha256, options.expectedArtifactSha256);
    let parsed: unknown;
    try {
        parsed = JSON.parse(readReviewValidationBytes(artifactPath).toString('utf8')) as unknown;
    } catch {
        return {
            valid: false,
            artifact: null,
            artifact_sha256: artifactSha256,
            violations: [...violations, `Review remediation baseline '${artifactPath}' is not valid JSON.`]
        };
    }
    const artifact = parseBaseline(parsed);
    if (!artifact) {
        return {
            valid: false,
            artifact: null,
            artifact_sha256: artifactSha256,
            violations: [...violations, `Review remediation baseline '${artifactPath}' has invalid shape.`]
        };
    }
    if (artifact.task_id !== options.expectedTaskId) {
        violations.push(
            `Review remediation baseline task_id mismatch: expected ${options.expectedTaskId}, found ${artifact.task_id || 'missing'}.`
        );
    }
    if (artifact.review_type !== options.expectedReviewType) {
        violations.push(
            `Review remediation baseline review_type mismatch: expected ${options.expectedReviewType}, found ${artifact.review_type || 'missing'}.`
        );
    }
    const consistency = () => {
        const found: string[] = [];
        validateBaselineConsistency(artifact, found);
        return found;
    };
    // The authenticated snapshots and their absence are observed on the first pass too.
    // Expected bindings can differ by caller; consistency itself depends on the pinned baseline.
    violations.push(...(artifactSha256 ? readReviewValidationNode(BASELINE_CONSISTENCY,
        () => [path.resolve(artifactPath), artifactPath, artifactSha256], consistency) : consistency()));
    validateExpectedHash(violations, 'receipt_sha256', artifact.bindings.receipt?.artifact_sha256, options.expectedReceiptSha256);
    validateExpectedHash(
        violations,
        'review_context_sha256',
        artifact.bindings.context?.review_context_sha256,
        options.expectedReviewContextSha256
    );
    validateExpectedHash(
        violations,
        'review_tree_state_sha256',
        artifact.bindings.tree?.review_tree_state_sha256,
        options.expectedReviewTreeStateSha256
    );
    validateExpectedHash(violations, 'scope_sha256', artifact.bindings.scope?.scope_sha256, options.expectedScopeSha256);
    validateExpectedHash(
        violations,
        'profile_policy_snapshot_sha256',
        artifact.bindings.policy?.profile_policy_snapshot_sha256,
        options.expectedProfilePolicySnapshotSha256
    );
    return {
        valid: violations.length === 0,
        artifact,
        artifact_sha256: artifactSha256,
        violations
    };
}
