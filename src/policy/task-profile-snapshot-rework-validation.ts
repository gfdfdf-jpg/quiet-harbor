import { isPlainRecord } from '../core/records';
import { getReviewFollowUpTaskClosurePolicySnapshotViolations } from '../core/review-follow-up-task-closure-policy';
import { getReviewRemediationModePolicyViolations } from './review-remediation-mode-policy';
import { getReviewRemediationRerunPolicyViolations } from './review-remediation-rerun-policy';
import { validateExactKeys, validateLiteral, validateStringArray } from './task-profile-snapshot-validators';

const REVIEW_FOLLOW_UP_MATERIALIZATION_MODES = ['per_finding', 'grouped_by_parent'] as const;

function validateReviewFollowUpPolicySnapshot(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot review_follow_up_policy must be a JSON object.');
        return;
    }
    for (const requiredKey of ['schema_version', 'materialization_mode']) {
        if (!Object.prototype.hasOwnProperty.call(value, requiredKey)) {
            violations.push(`Task profile policy snapshot review_follow_up_policy.${requiredKey} is required.`);
        }
    }
    for (const key of Object.keys(value)) {
        if (!['schema_version', 'materialization_mode', 'task_profile'].includes(key)) {
            violations.push(
                `Task profile policy snapshot review_follow_up_policy.${key} is not allowed by schema version 1.`
            );
        }
    }
    validateLiteral(value.schema_version, 1, 'review_follow_up_policy.schema_version', violations);
    if (!REVIEW_FOLLOW_UP_MATERIALIZATION_MODES.includes(value.materialization_mode as typeof REVIEW_FOLLOW_UP_MATERIALIZATION_MODES[number])) {
        violations.push('Task profile policy snapshot review_follow_up_policy.materialization_mode must be one of per_finding, grouped_by_parent.');
    }
    if (value.task_profile !== undefined) {
        if (!isPlainRecord(value.task_profile)) {
            violations.push('Task profile policy snapshot review_follow_up_policy.task_profile must be a JSON object.');
        } else {
            validateExactKeys(
                value.task_profile,
                ['mode', 'fixed_profile'],
                'review_follow_up_policy.task_profile',
                violations
            );
            if (!['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile'].includes(String(value.task_profile.mode || ''))) {
                violations.push(
                    'Task profile policy snapshot review_follow_up_policy.task_profile.mode must be one of ' +
                    'one_level_lighter, inherit_parent, by_severity, fixed_profile.'
                );
            }
            const fixedProfile = value.task_profile.fixed_profile;
            if (value.task_profile.mode === 'fixed_profile' && (typeof fixedProfile !== 'string' || !fixedProfile.trim())) {
                violations.push(
                    'Task profile policy snapshot review_follow_up_policy.task_profile.fixed_profile is required for fixed_profile mode.'
                );
            }
            if (value.task_profile.mode !== 'fixed_profile' && fixedProfile !== null) {
                violations.push(
                    'Task profile policy snapshot review_follow_up_policy.task_profile.fixed_profile must be null unless mode is fixed_profile.'
                );
            }
        }
    }
}

function validateReviewFollowUpTaskProfileAssignment(value: unknown, violations: string[]): void {
    if (!isPlainRecord(value)) {
        violations.push('Task profile policy snapshot review_follow_up_task_profile_assignment must be a JSON object.');
        return;
    }
    validateExactKeys(
        value,
        ['parent_profile', 'profile', 'source', 'configured_mode', 'diagnostics'],
        'review_follow_up_task_profile_assignment',
        violations
    );
    for (const key of ['parent_profile', 'profile'] as const) {
        if (typeof value[key] !== 'string' || !value[key].trim()) {
            violations.push(`Task profile policy snapshot review_follow_up_task_profile_assignment.${key} must be non-empty.`);
        }
    }
    if (!['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile', 'safe_inherit_parent'].includes(String(value.source || ''))) {
        violations.push('Task profile policy snapshot review_follow_up_task_profile_assignment.source is invalid.');
    }
    if (!['one_level_lighter', 'inherit_parent', 'by_severity', 'fixed_profile'].includes(String(value.configured_mode || ''))) {
        violations.push('Task profile policy snapshot review_follow_up_task_profile_assignment.configured_mode is invalid.');
    }
    validateStringArray(value.diagnostics, 'review_follow_up_task_profile_assignment.diagnostics', violations);
}

/** Follow-up and remediation policies are optional: older snapshots were recorded without them. */
export function validateReworkPolicySnapshots(snapshot: Record<string, unknown>, violations: string[]): void {
    if (snapshot.review_follow_up_policy !== undefined || snapshot.review_follow_up_policy_diagnostics !== undefined) {
        validateReviewFollowUpPolicySnapshot(snapshot.review_follow_up_policy, violations);
        validateStringArray(snapshot.review_follow_up_policy_diagnostics, 'review_follow_up_policy_diagnostics', violations);
    }
    if (snapshot.review_follow_up_task_profile_assignment !== undefined) {
        validateReviewFollowUpTaskProfileAssignment(snapshot.review_follow_up_task_profile_assignment, violations);
    }
    if (snapshot.review_follow_up_task_closure_policy !== undefined) {
        violations.push(...getReviewFollowUpTaskClosurePolicySnapshotViolations(
            snapshot.review_follow_up_task_closure_policy
        ).map((violation) => `Task profile policy snapshot ${violation}`));
    }
    if (
        snapshot.review_remediation_rerun_policy !== undefined
        || snapshot.review_remediation_rerun_policy_diagnostics !== undefined
    ) {
        violations.push(...getReviewRemediationRerunPolicyViolations(
            snapshot.review_remediation_rerun_policy
        ).map((violation) => `Task profile policy snapshot ${violation}`));
        validateStringArray(
            snapshot.review_remediation_rerun_policy_diagnostics,
            'review_remediation_rerun_policy_diagnostics',
            violations
        );
    }
    if (
        snapshot.review_remediation_mode_policy !== undefined
        || snapshot.review_remediation_mode_policy_diagnostics !== undefined
    ) {
        violations.push(...getReviewRemediationModePolicyViolations(
            snapshot.review_remediation_mode_policy
        ).map((violation) => `Task profile policy snapshot ${violation}`));
        validateStringArray(
            snapshot.review_remediation_mode_policy_diagnostics,
            'review_remediation_mode_policy_diagnostics',
            violations
        );
    }
}
