import { isPlainRecord } from '../core/records';

export type ReviewFindingDispositionAction = 'fix_now' | 'create_follow_up' | 'ignore';
export type CriticalReviewFindingDispositionAction = 'fix_now';
export type ReviewFindingPolicyId = 'soft' | 'balanced' | 'strict' | 'custom';

export interface ReviewFindingPolicy {
    schema_version: 1;
    policy_id: ReviewFindingPolicyId;
    findings: {
        critical: CriticalReviewFindingDispositionAction;
        high: ReviewFindingDispositionAction;
        medium: ReviewFindingDispositionAction;
        low: ReviewFindingDispositionAction;
    };
    residual_risk: ReviewFindingDispositionAction;
    fix_all_on_blocking?: boolean;
    try_follow_up_delta?: boolean;
}

export interface ReviewFindingPolicyResolution {
    policy: ReviewFindingPolicy;
    diagnostics: string[];
    migration_required: boolean;
}

const REVIEW_FINDING_POLICY_SCHEMA_VERSION = 1 as const;

const REVIEW_FINDING_POLICY_ACTIONS = new Set<ReviewFindingDispositionAction>([
    'fix_now',
    'create_follow_up',
    'ignore'
]);

const REVIEW_FINDING_POLICY_IDS = new Set<ReviewFindingPolicyId>([
    'soft',
    'balanced',
    'strict',
    'custom'
]);

export const REVIEW_FINDING_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;

export const REVIEW_FINDING_POLICY_PRESETS: Readonly<Record<'soft' | 'balanced' | 'strict', ReviewFindingPolicy>> = Object.freeze({
    soft: Object.freeze({
        schema_version: REVIEW_FINDING_POLICY_SCHEMA_VERSION,
        policy_id: 'soft',
        findings: Object.freeze({
            critical: 'fix_now',
            high: 'create_follow_up',
            medium: 'ignore',
            low: 'ignore'
        }),
        residual_risk: 'ignore'
    }),
    balanced: Object.freeze({
        schema_version: REVIEW_FINDING_POLICY_SCHEMA_VERSION,
        policy_id: 'balanced',
        findings: Object.freeze({
            critical: 'fix_now',
            high: 'fix_now',
            medium: 'fix_now',
            low: 'create_follow_up'
        }),
        residual_risk: 'create_follow_up'
    }),
    strict: Object.freeze({
        schema_version: REVIEW_FINDING_POLICY_SCHEMA_VERSION,
        policy_id: 'strict',
        findings: Object.freeze({
            critical: 'fix_now',
            high: 'fix_now',
            medium: 'fix_now',
            low: 'fix_now'
        }),
        residual_risk: 'fix_now'
    })
});

function cloneReviewFindingPolicy(policy: ReviewFindingPolicy): ReviewFindingPolicy {
    return {
        schema_version: policy.schema_version,
        policy_id: policy.policy_id,
        findings: { ...policy.findings },
        ...(policy.fix_all_on_blocking === undefined ? {} : { fix_all_on_blocking: policy.fix_all_on_blocking }),
        ...(policy.try_follow_up_delta === undefined ? {} : { try_follow_up_delta: policy.try_follow_up_delta }),
        residual_risk: policy.residual_risk
    };
}

export function isReviewFindingDispositionAction(value: unknown): value is ReviewFindingDispositionAction {
    return typeof value === 'string'
        && REVIEW_FINDING_POLICY_ACTIONS.has(value as ReviewFindingDispositionAction);
}

export function isReviewFindingPolicyId(value: unknown): value is ReviewFindingPolicyId {
    return typeof value === 'string'
        && REVIEW_FINDING_POLICY_IDS.has(value as ReviewFindingPolicyId);
}

export function isCriticalReviewFindingDispositionAction(
    value: unknown
): value is CriticalReviewFindingDispositionAction {
    return value === 'fix_now';
}

function formatReviewFindingPolicy(policy: ReviewFindingPolicy): string {
    return [
        `policy_id=${policy.policy_id}`,
        ...REVIEW_FINDING_SEVERITIES.map((severity) => `${severity}=${policy.findings[severity]}`),
        `residual_risk=${policy.residual_risk}`
    ].join(', ');
}

function presetMismatchReason(policy: ReviewFindingPolicy): string | null {
    if (policy.policy_id === 'custom') {
        return null;
    }
    const preset = REVIEW_FINDING_POLICY_PRESETS[policy.policy_id];
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        if (policy.findings[severity] !== preset.findings[severity]) {
            return `review_finding_policy.${severity} does not match ${policy.policy_id} preset.`;
        }
    }
    if (policy.residual_risk !== preset.residual_risk) {
        return `review_finding_policy.residual_risk does not match ${policy.policy_id} preset.`;
    }
    return null;
}

export function resolveReviewFindingPolicy(
    policyInput: unknown,
    profileName: string
): ReviewFindingPolicyResolution {
    const failClosed = (problem: string): ReviewFindingPolicyResolution => ({
        policy: cloneReviewFindingPolicy(REVIEW_FINDING_POLICY_PRESETS.strict),
        migration_required: true,
        diagnostics: [`Profile '${profileName}' ${problem}`]
    });

    if (policyInput === undefined) {
        return failClosed(
            'is missing review_finding_policy; resolved fail-closed to strict. Add review_finding_policy to migrate this legacy profile.'
        );
    }
    if (!isPlainRecord(policyInput)) {
        return failClosed('has invalid review_finding_policy; resolved fail-closed to strict.');
    }

    const allowedKeys = new Set(['schema_version', 'policy_id', 'findings', 'residual_risk', 'fix_all_on_blocking', 'try_follow_up_delta']);
    const policyId = policyInput.policy_id;
    if (
        policyInput.schema_version !== REVIEW_FINDING_POLICY_SCHEMA_VERSION
        || !isReviewFindingPolicyId(policyId)
        || (policyInput.fix_all_on_blocking !== undefined && typeof policyInput.fix_all_on_blocking !== 'boolean')
        || (policyInput.try_follow_up_delta !== undefined && typeof policyInput.try_follow_up_delta !== 'boolean')
        || Object.keys(policyInput).some((key) => !allowedKeys.has(key))
        || !isPlainRecord(policyInput.findings)
    ) {
        return failClosed('has malformed review_finding_policy; resolved fail-closed to strict.');
    }
    if (Object.keys(policyInput.findings).some((key) => !(REVIEW_FINDING_SEVERITIES as readonly string[]).includes(key))) {
        return failClosed('has malformed review_finding_policy findings; resolved fail-closed to strict.');
    }

    const findings: ReviewFindingPolicy['findings'] = {
        critical: 'fix_now',
        high: 'fix_now',
        medium: 'fix_now',
        low: 'fix_now'
    };
    for (const severity of REVIEW_FINDING_SEVERITIES) {
        const action = policyInput.findings[severity];
        if (!isReviewFindingDispositionAction(action)) {
            return failClosed(`has invalid review_finding_policy.findings.${severity}; resolved fail-closed to strict.`);
        }
        if (severity !== 'critical') {
            findings[severity] = action;
        } else if (!isCriticalReviewFindingDispositionAction(action)) {
            return failClosed(
                'attempted to weaken critical finding disposition; critical is an immutable safety floor. ' +
                'Resolved fail-closed to strict.'
            );
        }
    }
    if (!isReviewFindingDispositionAction(policyInput.residual_risk)) {
        return failClosed('has invalid review_finding_policy.residual_risk; resolved fail-closed to strict.');
    }

    const policy: ReviewFindingPolicy = {
        schema_version: REVIEW_FINDING_POLICY_SCHEMA_VERSION,
        policy_id: policyId,
        findings,
        ...(policyInput.fix_all_on_blocking === undefined ? {} : { fix_all_on_blocking: policyInput.fix_all_on_blocking }),
        ...(policyInput.try_follow_up_delta === undefined ? {} : { try_follow_up_delta: policyInput.try_follow_up_delta }),
        residual_risk: policyInput.residual_risk
    };
    const presetMismatch = presetMismatchReason(policy);
    if (presetMismatch) {
        return failClosed(
            `has inconsistent ${policy.policy_id} review_finding_policy; ${presetMismatch} Resolved fail-closed to strict.`
        );
    }
    return {
        policy,
        diagnostics: [`Profile '${profileName}' review_finding_policy resolved: ${formatReviewFindingPolicy(policy)}.`],
        migration_required: false
    };
}
