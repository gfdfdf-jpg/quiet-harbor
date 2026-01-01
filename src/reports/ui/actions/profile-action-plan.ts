import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
    assertValidProfileName,
    cloneProfileEntry,
    validateProfilesIntegrity
} from '../../../cli/commands/profile/profile-model';
import {
    getProfileEntry,
    isBuiltInProfile,
    readProfilesData,
    resolveProfilesPath
} from '../../../cli/commands/profile/profile-data';
import { buildProfileFindingPolicyPlan, hashProfilesData } from '../../../cli/commands/profile/profile-finding-policy';
import type { ProfilesData } from '../../../cli/commands/profile/profile-types';
import { joinOrchestratorPath } from '../../../gates/shared/helpers';
import { resolveBundleRoot } from './action-common';
import {
    buildFindingPolicyRequest,
    buildProfileEntryFromPayload,
    normalizeProfileName,
    type UiProfileRequest
} from './profile-action-request';

type ProfileOperation = 'create' | 'select' | 'save' | 'reset' | 'delete' | 'policy';

export interface ProfileActionPlan {
    operation: ProfileOperation;
    profileName: string;
    changedKeys: string[];
    beforeActiveProfile: string;
    proposedActiveProfile: string;
    command: string;
    apply: () => ProfilesData;
    proposedValue: Record<string, unknown>;
}

function profilesPath(repoRoot: string): string {
    return resolveProfilesPath(resolveBundleRoot(repoRoot));
}

function shippedProfilesPath(repoRoot: string): string {
    return joinOrchestratorPath(path.resolve(repoRoot), path.join('template', 'config', 'profiles.json'));
}

function cloneProfilesData(data: ProfilesData): ProfilesData {
    return JSON.parse(JSON.stringify(data)) as ProfilesData;
}

function loadShippedProfiles(repoRoot: string): ProfilesData | null {
    const templatePath = shippedProfilesPath(repoRoot);
    if (!fs.existsSync(templatePath) || !fs.statSync(templatePath).isFile()) {
        return null;
    }
    return readProfilesData(templatePath);
}

function assertProfilesValid(data: ProfilesData): void {
    const issues = validateProfilesIntegrity(data);
    if (issues.length > 0) {
        throw new Error(issues.join(' '));
    }
}

function buildDisplayCommand(plan: Pick<ProfileActionPlan, 'operation' | 'profileName'>): string {
    if (plan.operation === 'policy') {
        return `garda profile policy ${plan.profileName} preview --target-root "."`;
    }
    if (plan.operation === 'select') {
        return `garda profile use ${plan.profileName} --target-root "."`;
    }
    if (plan.operation === 'create') {
        return `garda ui profile create ${plan.profileName}`;
    }
    if (plan.operation === 'delete') {
        return `garda profile delete ${plan.profileName} --target-root "."`;
    }
    if (plan.operation === 'reset') {
        return `garda ui profile reset ${plan.profileName}`;
    }
    return `garda ui profile save ${plan.profileName}`;
}

function buildFindingPolicyPlan(repoRoot: string, data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const request = buildFindingPolicyRequest(payload);
    const policyPlan = buildProfileFindingPolicyPlan(
        data,
        request,
        request.reset ? loadShippedProfiles(repoRoot) : null
    );
    const sourceKey = isBuiltInProfile(data, request.targetProfile) ? 'built_in_profiles' : 'user_profiles';
    return {
        operation: 'policy',
        profileName: request.targetProfile,
        changedKeys: [`${sourceKey}.${request.targetProfile}.review_finding_policy`],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: data.active_profile,
        command: buildDisplayCommand({ operation: 'policy', profileName: request.targetProfile }),
        proposedValue: {
            policy: policyPlan.policy,
            policy_sha256: policyPlan.policy_sha256,
            plan_sha256: policyPlan.plan_sha256,
            source_profile: policyPlan.source_profile,
            changed: policyPlan.changed,
            migration: policyPlan.migration,
            task_effect: {
                scope: 'future_tasks_only',
                active_task_snapshots_changed: false
            }
        },
        apply: () => policyPlan.proposed_data
    };
}

function buildCreatePlan(data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const name = normalizeProfileName(payload.profile_name);
    assertValidProfileName(name);
    if (getProfileEntry(data, name)) {
        throw new Error(`Profile '${name}' already exists.`);
    }
    const copyFrom = typeof payload.copy_from === 'string' && payload.copy_from.trim()
        ? payload.copy_from.trim()
        : data.active_profile;
    const source = getProfileEntry(data, copyFrom);
    if (!source) {
        throw new Error(`Source profile '${copyFrom}' not found.`);
    }
    const entry = buildProfileEntryFromPayload(payload, source, `User profile: ${name}`);
    const proposed = cloneProfilesData(data);
    proposed.user_profiles[name] = entry;
    assertProfilesValid(proposed);
    return {
        operation: 'create',
        profileName: name,
        changedKeys: [`user_profiles.${name}`],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: proposed.active_profile,
        command: buildDisplayCommand({ operation: 'create', profileName: name }),
        proposedValue: { name, source: 'user', profile: entry },
        apply: () => proposed
    };
}

function buildSelectPlan(data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const name = normalizeProfileName(payload.profile_name);
    if (!getProfileEntry(data, name)) {
        throw new Error(`Profile '${name}' not found.`);
    }
    const proposed = cloneProfilesData(data);
    proposed.active_profile = name;
    assertProfilesValid(proposed);
    return {
        operation: 'select',
        profileName: name,
        changedKeys: ['active_profile'],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: name,
        command: buildDisplayCommand({ operation: 'select', profileName: name }),
        proposedValue: { active_profile: name },
        apply: () => proposed
    };
}

function buildSavePlan(data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const name = normalizeProfileName(payload.profile_name);
    const current = getProfileEntry(data, name);
    if (!current) {
        throw new Error(`Profile '${name}' not found.`);
    }
    const sourceKey = isBuiltInProfile(data, name) ? 'built_in_profiles' : 'user_profiles';
    const source = sourceKey === 'built_in_profiles' ? 'built_in' : 'user';
    const entry = buildProfileEntryFromPayload(payload, current, current.description);
    const proposed = cloneProfilesData(data);
    proposed[sourceKey][name] = entry;
    assertProfilesValid(proposed);
    return {
        operation: 'save',
        profileName: name,
        changedKeys: [`${sourceKey}.${name}`],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: proposed.active_profile,
        command: buildDisplayCommand({ operation: 'save', profileName: name }),
        proposedValue: { name, source, profile: entry },
        apply: () => proposed
    };
}

function buildResetPlan(repoRoot: string, data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const name = normalizeProfileName(payload.profile_name);
    if (!isBuiltInProfile(data, name)) {
        throw new Error(`Only built-in profiles can be reset.`);
    }
    const shippedProfiles = loadShippedProfiles(repoRoot);
    const shipped = shippedProfiles?.built_in_profiles[name];
    if (!shipped) {
        throw new Error(`Shipped profile '${name}' not found.`);
    }
    const proposed = cloneProfilesData(data);
    proposed.built_in_profiles[name] = cloneProfileEntry(shipped);
    assertProfilesValid(proposed);
    return {
        operation: 'reset',
        profileName: name,
        changedKeys: [`built_in_profiles.${name}`],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: proposed.active_profile,
        command: buildDisplayCommand({ operation: 'reset', profileName: name }),
        proposedValue: { name, source: 'built_in', profile: proposed.built_in_profiles[name] },
        apply: () => proposed
    };
}

function buildDeletePlan(data: ProfilesData, payload: UiProfileRequest): ProfileActionPlan {
    const name = normalizeProfileName(payload.profile_name);
    if (isBuiltInProfile(data, name)) {
        throw new Error(`Built-in profile '${name}' cannot be deleted.`);
    }
    if (!Object.hasOwn(data.user_profiles, name)) {
        throw new Error(`User profile '${name}' not found.`);
    }
    const proposed = cloneProfilesData(data);
    delete proposed.user_profiles[name];
    if (proposed.active_profile === name) {
        proposed.active_profile = Object.keys(proposed.built_in_profiles)[0];
    }
    assertProfilesValid(proposed);
    return {
        operation: 'delete',
        profileName: name,
        changedKeys: ['user_profiles', ...(data.active_profile === name ? ['active_profile'] : [])],
        beforeActiveProfile: data.active_profile,
        proposedActiveProfile: proposed.active_profile,
        command: buildDisplayCommand({ operation: 'delete', profileName: name }),
        proposedValue: { name },
        apply: () => proposed
    };
}

export function buildProfileActionPlan(repoRoot: string, payload: UiProfileRequest): ProfileActionPlan {
    const operation = typeof payload.operation === 'string' ? payload.operation.trim() as ProfileOperation : 'save';
    if (!['create', 'select', 'save', 'reset', 'delete', 'policy'].includes(operation)) {
        throw new Error('Profile operation must be create, select, save, reset, delete, or policy.');
    }
    const data = readProfilesData(profilesPath(repoRoot));
    if (operation === 'policy') return buildFindingPolicyPlan(repoRoot, data, payload);
    if (operation === 'create') return buildCreatePlan(data, payload);
    if (operation === 'select') return buildSelectPlan(data, payload);
    if (operation === 'reset') return buildResetPlan(repoRoot, data, payload);
    if (operation === 'delete') return buildDeletePlan(data, payload);
    return buildSavePlan(data, payload);
}

export function buildProfilePreviewSha256(plan: ProfileActionPlan): string {
    return createHash('sha256').update(JSON.stringify({
        schema_version: 1,
        operation: plan.operation,
        profile_name: plan.profileName,
        proposed_config_sha256: hashProfilesData(plan.apply())
    }), 'utf8').digest('hex');
}
