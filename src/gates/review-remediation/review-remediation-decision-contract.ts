import { sha256RedactedJsonPayload } from '../../core/redaction';
import type { EffectiveReviewExecutionPolicyMode } from '../../core/review-execution-policy';
import type { CompiledReviewDependencyGraph } from '../../core/review-dependency-graph';
import { isPlainRecord } from '../../core/records';
import type { ReviewRemediationProtectedBoundarySignal } from '../../policy/review-remediation-mode-policy';
import type { ReviewRemediationDeltaClassification } from './review-remediation-delta';

export interface ReviewRemediationReusableReceipt {
    review_type: string;
    reuse_status: 'ACCEPTED' | 'REJECTED';
    findings_satisfied: boolean;
    evidence_kind?: 'REUSED' | 'FRESH';
    reason?: string | null;
}

export type ReviewRemediationDecisionMode = 'REUSE' | 'DELTA' | 'FULL';

export interface ReviewRemediationRuntimeFixClassification {
    category: string;
    reason: string;
    blocked_before_reuse: boolean;
    invalidated_review_types: string[];
}

export type ReviewRemediationDecisionClassification =
    | {
        source: 'delta';
        delta: ReviewRemediationDeltaClassification;
        profilePolicySnapshot: unknown;
        baselineProfilePolicySnapshotSha256: string;
    }
    | {
        source: 'runtime_fix';
        classification: ReviewRemediationRuntimeFixClassification;
    };

export interface ReviewRemediationLaneDecision {
    review_type: string;
    mode: ReviewRemediationDecisionMode;
    reuse_eligible: boolean;
    satisfied: boolean;
    satisfaction_source: 'REUSED' | 'FRESH' | null;
    invalidated: boolean;
    depends_on: string[];
    invalidated_downstream_review_types: string[];
    reason_code: string;
    reason: string;
    reason_sha256: string;
}

/** Interpret historical lane choices conservatively while retaining the original decision hashes. */
export function resolvePersistedReviewRemediationLaneDecision(
    classification: ReviewRemediationDecisionClassification | null | undefined,
    lane: ReviewRemediationLaneDecision
): ReviewRemediationLaneDecision {
    const assessment = classification?.source === 'delta' ? classification.delta.mode_policy_assessment : null;
    if (!assessment || Object.hasOwn(assessment, 'scope_review_types')) return lane;
    return { ...lane, mode: 'FULL', invalidated: true, reuse_eligible: false, satisfied: false,
        satisfaction_source: null, reason_code: 'unclassified_scope_requires_full',
        reason: 'Legacy remediation scope cannot be classified by review lane; a fresh FULL review is required.' };
}

export interface AuthoritativeReviewRemediationDecision {
    schema_version: 1;
    status: 'READY' | 'BLOCKED';
    task_id: string;
    current_review_type: string;
    classification_source: ReviewRemediationDecisionClassification['source'];
    classification_sha256: string;
    category: string;
    profile_policy_snapshot_sha256: string | null;
    policy_id: string;
    policy_legacy_fallback: boolean;
    invalidated_review_types: string[];
    preserved_review_types: string[];
    reused_review_types: string[];
    satisfied_review_types: string[];
    rejected_reuse_review_types: string[];
    dependency_edges: Array<{ review_type: string; depends_on: string[] }>;
    lane_decisions: ReviewRemediationLaneDecision[];
    blocked_reasons: string[];
    decision_sha256: string;
}

export interface ResolveAuthoritativeReviewRemediationDecisionOptions {
    taskId: string;
    currentReviewType: string;
    classification: ReviewRemediationDecisionClassification;
    requiredReviews: Record<string, boolean>;
    reviewExecutionPolicyMode: EffectiveReviewExecutionPolicyMode;
    reviewDependencyGraph?: CompiledReviewDependencyGraph | null;
    reusableReceipts?: readonly ReviewRemediationReusableReceipt[];
    modePolicyValidationInputs?: ReviewRemediationModePolicyValidationInputs | null;
    /**
     * Reviews an earlier restart of this task entry invalidated that have not passed since. A later restart measures
     * only its own fix, so it must not release them: they stay invalidated whatever the new fix reaches.
     */
    carriedInvalidatedReviewTypes?: readonly string[];
}

/** An evidence-only restart repeats such a lane in the mode the restart that invalidated it chose. */
export const EVIDENCE_ONLY_CARRIED_LANE_REASON_CODE = 'evidence_only_carried_lane';

export interface ReviewRemediationModePolicyValidationInputs {
    consecutiveDeltaReviews: number;
    protectedBoundarySignals: readonly ReviewRemediationProtectedBoundarySignal[];
    /** Reviews whose scope the fix reached; null when the fix could not be classified. */
    scopeReviewTypes?: readonly string[] | null;
    /** Other reviews that passed on the tree the failed review saw, within the DELTA chain limit. */
    deltaReadyReviewTypes?: readonly string[];
    /** Lanes with any earlier review in the authenticated timeline; diagnostic only, never DELTA authority. */
    reviewedReviewTypes?: readonly string[];
    /** Why a reviewed lane cannot run DELTA from its own last review; diagnostic only, never DELTA authority. */
    laneFullReviewReasons?: Readonly<Record<string, string>>;
    /**
     * The baseline review itself passed (authenticated receipt, baseline without fix-now items). It then repeats
     * only when the fix reaches its scope, like every other passed review.
     */
    originReviewPassed?: boolean;
    /**
     * Reviews whose recorded receipt or report is missing or damaged. Lost review evidence repeats that review in FULL
     * whatever the fix reaches; the reviews depending on it follow the fix like every other review.
     */
    lostEvidenceReviewTypes?: readonly string[];
    taskCriteriaChanged: boolean;
    policyChanged: boolean;
    uncertainCrossFileImpact: boolean;
}

export function normalizeSha256(value: unknown, label: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(normalized)) {
        throw new Error(`${label} must be a lowercase SHA-256 hash.`);
    }
    return normalized;
}

export function normalizeReviewType(value: unknown, label: string): string {
    const normalized = String(value || '').trim().toLowerCase();
    if (
        !normalized
        || value !== normalized
        || !/^[a-z][a-z0-9-]*$/u.test(normalized)
        || normalized === 'full-suite-validation'
    ) {
        throw new Error(`${label} must be a canonical review lane id.`);
    }
    return normalized;
}

function getLaneDecisionViolations(laneValue: Record<string, unknown>, seenReviewTypes: Set<string>): string[] {
    const violations: string[] = [];
    const reviewType = String(laneValue.review_type || '').trim().toLowerCase();
    if (!reviewType || laneValue.review_type !== reviewType || !/^[a-z][a-z0-9-]*$/u.test(reviewType)) {
        violations.push('authoritative remediation lane review_type must be canonical.');
    } else if (seenReviewTypes.has(reviewType)) {
        violations.push(`authoritative remediation lane '${reviewType}' is duplicated.`);
    } else {
        seenReviewTypes.add(reviewType);
    }
    if (!['REUSE', 'DELTA', 'FULL'].includes(String(laneValue.mode || ''))) {
        violations.push(`authoritative remediation lane '${reviewType || 'unknown'}' has an invalid mode.`);
    }
    if (
        typeof laneValue.reuse_eligible !== 'boolean'
        || typeof laneValue.invalidated !== 'boolean'
        || typeof laneValue.satisfied !== 'boolean'
    ) {
        violations.push(
            `authoritative remediation lane '${reviewType || 'unknown'}' must bind reuse, satisfaction, and invalidation booleans.`
        );
    }
    if (![null, 'REUSED', 'FRESH'].includes(laneValue.satisfaction_source as null | string)) {
        violations.push(
            `authoritative remediation lane '${reviewType || 'unknown'}' has an invalid satisfaction source.`
        );
    }
    if ((laneValue.satisfied === true) !== (laneValue.satisfaction_source !== null)) {
        violations.push(
            `authoritative remediation lane '${reviewType || 'unknown'}' has inconsistent satisfaction evidence.`
        );
    }
    if (!Array.isArray(laneValue.depends_on) || !Array.isArray(laneValue.invalidated_downstream_review_types)) {
        violations.push(
            `authoritative remediation lane '${reviewType || 'unknown'}' must bind dependency impact arrays.`
        );
    }
    if (!String(laneValue.reason_code || '').trim() || !String(laneValue.reason || '').trim()) {
        violations.push(`authoritative remediation lane '${reviewType || 'unknown'}' must contain a reason.`);
    }
    const laneWithoutHash = { ...laneValue };
    delete laneWithoutHash.reason_sha256;
    const expectedReasonSha256 = sha256RedactedJsonPayload(laneWithoutHash);
    if (String(laneValue.reason_sha256 || '').trim().toLowerCase() !== expectedReasonSha256) {
        violations.push(`authoritative remediation lane '${reviewType || 'unknown'}' reason hash is invalid.`);
    }
    return violations;
}

export function getAuthoritativeReviewRemediationDecisionViolations(
    value: unknown,
    options: { expectedTaskId?: string } = {}
): string[] {
    if (!isPlainRecord(value)) {
        return ['authoritative remediation decision must be an object.'];
    }
    const violations: string[] = [];
    if (value.schema_version !== 1) {
        violations.push('authoritative remediation decision schema_version must be 1.');
    }
    if (!['READY', 'BLOCKED'].includes(String(value.status || ''))) {
        violations.push('authoritative remediation decision status must be READY or BLOCKED.');
    }
    const taskId = String(value.task_id || '').trim();
    if (!taskId || value.task_id !== taskId) {
        violations.push('authoritative remediation decision task_id must be canonical.');
    }
    if (options.expectedTaskId && taskId !== options.expectedTaskId) {
        violations.push(
            `authoritative remediation decision belongs to task '${taskId || 'missing'}', not '${options.expectedTaskId}'.`
        );
    }
    const laneValues = Array.isArray(value.lane_decisions) ? value.lane_decisions : [];
    if (laneValues.length === 0) {
        violations.push('authoritative remediation decision must contain lane_decisions.');
    }
    const seenReviewTypes = new Set<string>();
    for (const laneValue of laneValues) {
        if (!isPlainRecord(laneValue)) {
            violations.push('authoritative remediation lane decision must be an object.');
            continue;
        }
        violations.push(...getLaneDecisionViolations(laneValue, seenReviewTypes));
    }
    for (const field of [
        'invalidated_review_types',
        'preserved_review_types',
        'reused_review_types',
        'satisfied_review_types',
        'rejected_reuse_review_types',
        'dependency_edges',
        'blocked_reasons'
    ]) {
        if (!Array.isArray(value[field])) {
            violations.push(`authoritative remediation decision ${field} must be an array.`);
        }
    }
    const decisionWithoutHash = { ...value };
    delete decisionWithoutHash.decision_sha256;
    const expectedDecisionSha256 = sha256RedactedJsonPayload(decisionWithoutHash);
    if (String(value.decision_sha256 || '').trim().toLowerCase() !== expectedDecisionSha256) {
        violations.push('authoritative remediation decision hash is invalid.');
    }
    return violations;
}
