import { isPlainRecord } from '../core/records';
import type { ReviewFindingPolicy } from './profile-resolver';
import type {
    TaskProfileActiveFindingDisposition,
    TaskProfileFindingPolicySnapshot,
    TaskProfileRemediationPolicySnapshot,
    TaskProfileResidualRiskDisposition
} from './task-profile-policy-snapshot';
import { validateExactKeys, validateLiteral, validateStringArray } from './task-profile-snapshot-validators';

const DEFAULT_FINDING_POLICY = {
    schema_version: 1,
    policy_id: 'profile_review_finding_dispositions_v1',
    active_findings: {
        critical: 'block_until_resolved',
        high: 'block_until_resolved',
        medium: 'block_until_resolved',
        low: 'block_until_resolved'
    },
    residual_risks: 'block_unless_deferred_with_justification',
    deferred_findings: 'allowed_only_with_justification'
} as const satisfies TaskProfileFindingPolicySnapshot;

const LEGACY_STRICT_FINDING_POLICY_ID = 'legacy_strict_review_findings_v1';

export const DEFAULT_REMEDIATION_POLICY = {
    schema_version: 1,
    policy_id: 'current_cycle_review_remediation_v1',
    failed_review_requires_rework: true,
    active_findings_require_fix_before_pass: true,
    review_restarts_retain_profile_snapshot: true,
    remediation_restarts_retain_profile_snapshot: true
} as const satisfies TaskProfileRemediationPolicySnapshot;

const FINDING_POLICY_KEYS = [
    'schema_version',
    'policy_id',
    'active_findings',
    'residual_risks',
    'deferred_findings'
] as const;

const ACTIVE_FINDING_SEVERITY_KEYS = ['critical', 'high', 'medium', 'low'] as const;

const REMEDIATION_POLICY_KEYS = [
    'schema_version',
    'policy_id',
    'failed_review_requires_rework',
    'active_findings_require_fix_before_pass',
    'review_restarts_retain_profile_snapshot',
    'remediation_restarts_retain_profile_snapshot'
] as const;

const REVIEW_FINDING_POLICY_KEYS = [
    'schema_version',
    'policy_id',
    'findings',
    'residual_risk'
] as const;

const REVIEW_FINDING_POLICY_IDS = ['soft', 'balanced', 'strict', 'custom'] as const;
const REVIEW_FINDING_POLICY_ACTIONS = ['fix_now', 'create_follow_up', 'ignore'] as const;
const ACTIVE_FINDING_DISPOSITIONS = ['block_until_resolved', 'create_follow_up', 'ignore'] as const;
const RESIDUAL_RISK_DISPOSITIONS = ['block_unless_deferred_with_justification', 'create_follow_up', 'ignore'] as const;

function mapReviewFindingActionToActiveFindingDisposition(
    action: ReviewFindingPolicy['residual_risk']
): TaskProfileActiveFindingDisposition {
    return action === 'fix_now' ? 'block_until_resolved' : action;
}

function mapReviewFindingActionToResidualRiskDisposition(
    action: ReviewFindingPolicy['residual_risk']
): TaskProfileResidualRiskDisposition {
    return action === 'fix_now' ? 'block_unless_deferred_with_justification' : action;
}

export function buildTaskProfileFindingPolicySnapshot(
    reviewFindingPolicy: ReviewFindingPolicy
): TaskProfileFindingPolicySnapshot {
    // The action matrix is snapshot-owned once its hash is recorded. A named preset
    // may evolve for future tasks without retroactively invalidating active tasks.
    return {
        schema_version: DEFAULT_FINDING_POLICY.schema_version,
        policy_id: DEFAULT_FINDING_POLICY.policy_id,
        active_findings: {
            critical: 'block_until_resolved',
            high: mapReviewFindingActionToActiveFindingDisposition(reviewFindingPolicy.findings.high),
            medium: mapReviewFindingActionToActiveFindingDisposition(reviewFindingPolicy.findings.medium),
            low: mapReviewFindingActionToActiveFindingDisposition(reviewFindingPolicy.findings.low)
        },
        residual_risks: mapReviewFindingActionToResidualRiskDisposition(reviewFindingPolicy.residual_risk),
        deferred_findings: DEFAULT_FINDING_POLICY.deferred_findings
    };
}

function isActiveFindingDisposition(value: unknown): value is TaskProfileActiveFindingDisposition {
    return typeof value === 'string'
        && (ACTIVE_FINDING_DISPOSITIONS as readonly string[]).includes(value);
}

function isResidualRiskDisposition(value: unknown): value is TaskProfileResidualRiskDisposition {
    return typeof value === 'string'
        && (RESIDUAL_RISK_DISPOSITIONS as readonly string[]).includes(value);
}

function isReviewFindingPolicyAction(value: unknown): value is ReviewFindingPolicy['residual_risk'] {
    return typeof value === 'string'
        && (REVIEW_FINDING_POLICY_ACTIONS as readonly string[]).includes(value);
}

function parseReviewFindingPolicySnapshot(value: unknown): ReviewFindingPolicy | null {
    if (!isPlainRecord(value) || value.schema_version !== 1) {
        return null;
    }
    if (
        typeof value.policy_id !== 'string'
        || !(REVIEW_FINDING_POLICY_IDS as readonly string[]).includes(value.policy_id)
        || !isPlainRecord(value.findings)
        || !isReviewFindingPolicyAction(value.residual_risk)
    ) {
        return null;
    }
    const findings: ReviewFindingPolicy['findings'] = {
        critical: 'fix_now',
        high: 'fix_now',
        medium: 'fix_now',
        low: 'fix_now'
    };
    for (const severity of ACTIVE_FINDING_SEVERITY_KEYS) {
        if (!isReviewFindingPolicyAction(value.findings[severity])) {
            return null;
        }
        if (severity === 'critical') {
            if (value.findings[severity] !== 'fix_now') {
                return null;
            }
            findings.critical = value.findings[severity];
            continue;
        }
        findings[severity] = value.findings[severity];
    }
    return {
        schema_version: 1,
        policy_id: value.policy_id as ReviewFindingPolicy['policy_id'],
        findings,
        ...(typeof value.fix_all_on_blocking === 'boolean' ? { fix_all_on_blocking: value.fix_all_on_blocking } : {}),
        ...(typeof value.try_follow_up_delta === 'boolean' ? { try_follow_up_delta: value.try_follow_up_delta } : {}),
        residual_risk: value.residual_risk
    };
}

function validateFindingPolicySnapshot(
    value: unknown,
    reviewFindingPolicy: ReviewFindingPolicy | null,
    violations: string[]
): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot finding_policy must be a JSON object.');
        return;
    }
    validateExactKeys(value, FINDING_POLICY_KEYS, 'finding_policy', violations);
    validateLiteral(value.schema_version, DEFAULT_FINDING_POLICY.schema_version, 'finding_policy.schema_version', violations);
    validateLiteral(value.policy_id, DEFAULT_FINDING_POLICY.policy_id, 'finding_policy.policy_id', violations);
    if (!isPlainRecord(value.active_findings)) {
        violations.push('Task profile policy snapshot finding_policy.active_findings must be a JSON object.');
    } else {
        validateExactKeys(
            value.active_findings,
            ACTIVE_FINDING_SEVERITY_KEYS,
            'finding_policy.active_findings',
            violations
        );
        for (const severity of ACTIVE_FINDING_SEVERITY_KEYS) {
            if (!isActiveFindingDisposition(value.active_findings[severity])) {
                violations.push(
                    `Task profile policy snapshot finding_policy.active_findings.${severity} must be one of ${ACTIVE_FINDING_DISPOSITIONS.join(', ')}.`
                );
            }
        }
        validateLiteral(value.active_findings.critical, 'block_until_resolved', 'finding_policy.active_findings.critical', violations);
    }
    if (!isResidualRiskDisposition(value.residual_risks)) {
        violations.push(
            `Task profile policy snapshot finding_policy.residual_risks must be one of ${RESIDUAL_RISK_DISPOSITIONS.join(', ')}.`
        );
    }
    validateLiteral(value.deferred_findings, DEFAULT_FINDING_POLICY.deferred_findings, 'finding_policy.deferred_findings', violations);
    if (reviewFindingPolicy && isPlainRecord(value.active_findings)) {
        const expected = buildTaskProfileFindingPolicySnapshot(reviewFindingPolicy);
        for (const severity of ACTIVE_FINDING_SEVERITY_KEYS) {
            validateLiteral(
                value.active_findings[severity],
                expected.active_findings[severity],
                `finding_policy.active_findings.${severity}`,
                violations
            );
        }
        validateLiteral(value.residual_risks, expected.residual_risks, 'finding_policy.residual_risks', violations);
    }
}

function isLegacyStrictFindingPolicySnapshot(value: unknown): value is Record<string, unknown> {
    if (!isPlainRecord(value) || !isPlainRecord(value.active_findings)) {
        return false;
    }
    return value.schema_version === DEFAULT_FINDING_POLICY.schema_version
        && value.policy_id === LEGACY_STRICT_FINDING_POLICY_ID
        && value.active_findings.critical === 'block_until_resolved'
        && value.active_findings.high === 'block_until_resolved'
        && value.active_findings.medium === 'block_until_resolved'
        && value.active_findings.low === 'block_until_resolved'
        && value.residual_risks === 'block_unless_deferred_with_justification'
        && value.deferred_findings === 'allowed_only_with_justification';
}

export function isLegacyStrictReviewFindingPolicySnapshot(value: Record<string, unknown>): boolean {
    return value.review_finding_policy == null
        && value.review_finding_policy_diagnostics == null
        && isLegacyStrictFindingPolicySnapshot(value.finding_policy);
}

function validateLegacyStrictFindingPolicySnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot finding_policy must be a JSON object.');
        return;
    }
    validateExactKeys(value, FINDING_POLICY_KEYS, 'finding_policy', violations);
    validateLiteral(value.schema_version, DEFAULT_FINDING_POLICY.schema_version, 'finding_policy.schema_version', violations);
    validateLiteral(value.policy_id, LEGACY_STRICT_FINDING_POLICY_ID, 'finding_policy.policy_id', violations);
    if (!isPlainRecord(value.active_findings)) {
        violations.push('Task profile policy snapshot finding_policy.active_findings must be a JSON object.');
        return;
    }
    validateExactKeys(
        value.active_findings,
        ACTIVE_FINDING_SEVERITY_KEYS,
        'finding_policy.active_findings',
        violations
    );
    for (const severity of ACTIVE_FINDING_SEVERITY_KEYS) {
        validateLiteral(
            value.active_findings[severity],
            'block_until_resolved',
            `finding_policy.active_findings.${severity}`,
            violations
        );
    }
    validateLiteral(
        value.residual_risks,
        'block_unless_deferred_with_justification',
        'finding_policy.residual_risks',
        violations
    );
    validateLiteral(
        value.deferred_findings,
        'allowed_only_with_justification',
        'finding_policy.deferred_findings',
        violations
    );
}

function validateReviewFindingPolicySnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot review_finding_policy must be a JSON object.');
        return;
    }
    const { fix_all_on_blocking, try_follow_up_delta, ...required } = value;
    validateExactKeys(required, REVIEW_FINDING_POLICY_KEYS, 'review_finding_policy', violations);
    if (fix_all_on_blocking !== undefined && typeof fix_all_on_blocking !== 'boolean') {
        violations.push('Task profile policy snapshot review_finding_policy.fix_all_on_blocking must be a boolean.');
    }
    if (try_follow_up_delta !== undefined && typeof try_follow_up_delta !== 'boolean') {
        violations.push('Task profile policy snapshot review_finding_policy.try_follow_up_delta must be a boolean.');
    }
    validateLiteral(value.schema_version, 1, 'review_finding_policy.schema_version', violations);
    if (
        typeof value.policy_id !== 'string'
        || !(REVIEW_FINDING_POLICY_IDS as readonly string[]).includes(value.policy_id)
    ) {
        violations.push(
            `Task profile policy snapshot review_finding_policy.policy_id must be one of ${REVIEW_FINDING_POLICY_IDS.join(', ')}.`
        );
    }
    if (!isPlainRecord(value.findings)) {
        violations.push('Task profile policy snapshot review_finding_policy.findings must be a JSON object.');
    } else {
        validateExactKeys(
            value.findings,
            ACTIVE_FINDING_SEVERITY_KEYS,
            'review_finding_policy.findings',
            violations
        );
        for (const severity of ACTIVE_FINDING_SEVERITY_KEYS) {
            if (!isReviewFindingPolicyAction(value.findings[severity])) {
                violations.push(
                    `Task profile policy snapshot review_finding_policy.findings.${severity} must be one of ${REVIEW_FINDING_POLICY_ACTIONS.join(', ')}.`
                );
            }
        }
        validateLiteral(value.findings.critical, 'fix_now', 'review_finding_policy.findings.critical', violations);
    }
    if (!isReviewFindingPolicyAction(value.residual_risk)) {
        violations.push(
            `Task profile policy snapshot review_finding_policy.residual_risk must be one of ${REVIEW_FINDING_POLICY_ACTIONS.join(', ')}.`
        );
    }
    // Do not compare a snapshot-owned matrix with today's named preset. The profile
    // config validator enforces current presets before a new snapshot is created.
}

export function validateRemediationPolicySnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot remediation_policy must be a JSON object.');
        return;
    }
    validateExactKeys(value, REMEDIATION_POLICY_KEYS, 'remediation_policy', violations);
    validateLiteral(value.schema_version, DEFAULT_REMEDIATION_POLICY.schema_version, 'remediation_policy.schema_version', violations);
    validateLiteral(value.policy_id, DEFAULT_REMEDIATION_POLICY.policy_id, 'remediation_policy.policy_id', violations);
    validateLiteral(
        value.failed_review_requires_rework,
        DEFAULT_REMEDIATION_POLICY.failed_review_requires_rework,
        'remediation_policy.failed_review_requires_rework',
        violations
    );
    validateLiteral(
        value.active_findings_require_fix_before_pass,
        DEFAULT_REMEDIATION_POLICY.active_findings_require_fix_before_pass,
        'remediation_policy.active_findings_require_fix_before_pass',
        violations
    );
    validateLiteral(
        value.review_restarts_retain_profile_snapshot,
        DEFAULT_REMEDIATION_POLICY.review_restarts_retain_profile_snapshot,
        'remediation_policy.review_restarts_retain_profile_snapshot',
        violations
    );
    validateLiteral(
        value.remediation_restarts_retain_profile_snapshot,
        DEFAULT_REMEDIATION_POLICY.remediation_restarts_retain_profile_snapshot,
        'remediation_policy.remediation_restarts_retain_profile_snapshot',
        violations
    );
}

/** A snapshot from before the review-finding policy carries only the strict legacy finding policy. */
export function validateFindingPolicySnapshots(snapshot: Record<string, unknown>, violations: string[]): void {
    if (isLegacyStrictReviewFindingPolicySnapshot(snapshot)) {
        validateLegacyStrictFindingPolicySnapshot(snapshot.finding_policy, violations);
    } else {
        validateReviewFindingPolicySnapshot(snapshot.review_finding_policy, violations);
        validateStringArray(snapshot.review_finding_policy_diagnostics, 'review_finding_policy_diagnostics', violations);
        validateFindingPolicySnapshot(snapshot.finding_policy, parseReviewFindingPolicySnapshot(snapshot.review_finding_policy), violations);
    }
}
