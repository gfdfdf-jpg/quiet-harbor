import { normalizePathValue } from '../cli-helpers';
import type { ProfileFindingPolicyPlan } from './profile-finding-policy';

export interface ProfileFindingPolicyCommandPayload {
    action: 'profile_policy';
    mode: 'preview' | 'apply';
    status: 'PREVIEW' | 'APPLIED' | 'NO_CHANGE';
    operation: ProfileFindingPolicyPlan['operation'];
    target_profile: string;
    source_profile: string | null;
    policy: ProfileFindingPolicyPlan['policy'];
    policy_sha256: string;
    plan_sha256: string;
    before_policy_sha256: string;
    before_config_sha256: string;
    after_config_sha256: string;
    changed: boolean;
    migration: ProfileFindingPolicyPlan['migration'];
    diagnostics: string[];
    task_effect: {
        scope: 'future_tasks_only';
        active_task_snapshots_changed: false;
    };
    config_path: string;
    audit_path: string | null;
}

export function buildProfileFindingPolicyPayload(
    plan: ProfileFindingPolicyPlan,
    mode: 'preview' | 'apply',
    status: ProfileFindingPolicyCommandPayload['status'],
    configPath: string,
    auditPath: string | null
): ProfileFindingPolicyCommandPayload {
    const migration = mode === 'apply'
        ? {
            required: false,
            reason: 'Persisted review_finding_policy is current.',
            target_policy_id: plan.policy.policy_id
        }
        : plan.migration;
    return {
        action: 'profile_policy',
        mode,
        status,
        operation: plan.operation,
        target_profile: plan.target_profile,
        source_profile: plan.source_profile,
        policy: plan.policy,
        policy_sha256: plan.policy_sha256,
        plan_sha256: plan.plan_sha256,
        before_policy_sha256: plan.before_policy_sha256,
        before_config_sha256: plan.before_config_sha256,
        after_config_sha256: plan.after_config_sha256,
        changed: plan.changed,
        migration,
        diagnostics: mode === 'apply' ? plan.applied_diagnostics : plan.diagnostics,
        task_effect: {
            scope: 'future_tasks_only',
            active_task_snapshots_changed: false
        },
        config_path: normalizePathValue(configPath).replace(/\\/gu, '/'),
        audit_path: auditPath
    };
}

export function formatProfileFindingPolicyCommandOutput(
    payload: ProfileFindingPolicyCommandPayload,
    jsonMode: boolean
): string {
    if (jsonMode) {
        return JSON.stringify(payload, null, 2);
    }
    return [
        'GARDA_PROFILE_POLICY',
        `Mode: ${payload.mode}`,
        `Status: ${payload.status}`,
        `Operation: ${payload.operation}`,
        `TargetProfile: ${payload.target_profile}`,
        `SourceProfile: ${payload.source_profile || 'none'}`,
        `PolicyId: ${payload.policy.policy_id}`,
        `PolicySha256: ${payload.policy_sha256}`,
        `PlanSha256: ${payload.plan_sha256}`,
        `BeforeConfigSha256: ${payload.before_config_sha256}`,
        `AfterConfigSha256: ${payload.after_config_sha256}`,
        `Changed: ${payload.changed}`,
        `MigrationRequired: ${payload.migration.required}`,
        `MigrationReason: ${payload.migration.reason || 'none'}`,
        `Diagnostics: ${payload.diagnostics.length > 0 ? payload.diagnostics.join(' | ') : 'none'}`,
        'TaskEffect: future_tasks_only; active_task_snapshots_changed=false',
        `ConfigPath: ${payload.config_path}`,
        `AuditPath: ${payload.audit_path || 'none'}`
    ].join('\n');
}
